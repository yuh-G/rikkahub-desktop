// files/image-cache.test.ts — 缩略图路由、模型旁车缓存、256MB LRU 淘汰与工作区 read 工具同源集成测试
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleFileRoutes } from "../api/handlers/files";
import { loadPhoton, sniffImageHeader } from "../foundation/image-wire";
import { modelImagesCacheDir } from "../foundation/paths";
import type { Model, State } from "../foundation/types";
import { materializeMessageParts } from "../inference-engine/message-builder";
import { setState, state } from "../persistence/json-store";
import { createPiBuiltinTools } from "../pi-engine/builtin-tools";
import {
  computeModelImageCacheKey,
  ensureModelImageFileReady,
  pruneModelImagesCacheLru,
  purgeCachedImageArtifactsForFile,
  thumbnailCachePath,
} from "./image-cache";

const scratch = mkdtempSync(join(tmpdir(), "rkh-image-cache-"));
const createdFileIds: number[] = [];
let hadInitialState = false;

beforeAll(() => {
  hadInitialState = Boolean(state && Array.isArray(state.files));
  if (!hadInitialState) {
    setState({ files: [], generatedImages: [], logs: [], stats: {} } as unknown as State);
  }
});

afterAll(() => {
  for (const fid of createdFileIds) {
    const entry = state?.files?.find((f) => f.id === fid);
    purgeCachedImageArtifactsForFile(fid, entry?.path ?? null);
    if (state?.files) {
      state.files = state.files.filter((f) => f.id !== fid);
    }
  }
  if (!hadInitialState) {
    setState(undefined as unknown as State);
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function encodeTestPng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number],
): Promise<Uint8Array> {
  const photon = await loadPhoton();
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = pixel(x, y);
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  const img = new photon.PhotonImage(rgba, width, height);
  try {
    return img.get_bytes();
  } finally {
    img.free();
  }
}

describe("物理缩略图路由 (?thumb=1) 与 100% 无损原图隔离", () => {
  test("GET /api/files/:id/content 返回 100% 原字节，?thumb=1 生成并返回 128×128 物理微缩略图，删除时连带回收旁车", async () => {
    const rawPng = await encodeTestPng(640, 480, (x, y) => [x & 0xff, y & 0xff, 180, 255]);
    const fileId = 980_001;
    const filePath = join(scratch, "lossless-640x480.png");
    writeFileSync(filePath, rawPng);
    state.files.push({
      id: fileId,
      path: filePath,
      fileName: "lossless-640x480.png",
      mime: "image/png",
      size: rawPng.byteLength,
    });
    createdFileIds.push(fileId);

    // 1) 无参数读取：100% 原始 PNG 字节
    const origUrl = new URL(`http://127.0.0.1/api/files/${fileId}/content`);
    const origRes = await handleFileRoutes(new Request(origUrl), origUrl, `files/${fileId}/content`);
    expect(origRes).not.toBeNull();
    const origBytes = new Uint8Array(await origRes!.arrayBuffer());
    expect(origBytes.byteLength).toBe(rawPng.byteLength);
    expect(Buffer.compare(origBytes, rawPng)).toBe(0);

    // 2) ?thumb=1 读取：生成 128×128 JPEG 物理微缩略图
    const thumbUrl = new URL(`http://127.0.0.1/api/files/${fileId}/content?thumb=1`);
    const thumbRes = await handleFileRoutes(new Request(thumbUrl), thumbUrl, `files/${fileId}/content`);
    expect(thumbRes).not.toBeNull();
    expect(thumbRes!.headers.get("Content-Type")).toBe("image/jpeg");
    expect(thumbRes!.headers.get("Cache-Control")).toContain("immutable");
    const thumbBytes = new Uint8Array(await thumbRes!.arrayBuffer());
    expect(sniffImageHeader(thumbBytes)).toEqual({
      mime: "image/jpeg",
      width: 128,
      height: 128,
      orientation: 1,
    });
    expect(existsSync(thumbnailCachePath(fileId, filePath))).toBe(true);

    // 3) 清理时物理缩略图同步移除
    purgeCachedImageArtifactsForFile(fileId, filePath);
    expect(existsSync(thumbnailCachePath(fileId, filePath))).toBe(false);
  }, 30_000);
});

describe("超限大图子进程旁车生成（2000×2000 单档）与全协议零污染物化", () => {
  test("3840×2160 4K 截图经 image-worker 落盘单文件旁车后，materializeMessageParts 同步输出单张 2000×1125 无损 PNG（0 注入文本），原图保持 3840×2160", async () => {
    const screenshot4k = await encodeTestPng(3840, 2160, (x, y) =>
      y % 40 < 4 && x > 100 && x < 3400 ? [97, 175, 239, 255] : [30, 34, 42, 255],
    );
    const fileId = 980_002;
    const filePath = join(scratch, "ide-3840x2160.png");
    writeFileSync(filePath, screenshot4k);
    state.files.push({
      id: fileId,
      path: filePath,
      fileName: "ide-3840x2160.png",
      mime: "image/png",
      size: screenshot4k.byteLength,
    });
    createdFileIds.push(fileId);

    await ensureModelImageFileReady(filePath, "image/png");
    const wireKey = computeModelImageCacheKey(filePath);
    expect(wireKey).not.toBeNull();
    expect(existsSync(join(modelImagesCacheDir, `${wireKey}.json`))).toBe(true);
    expect(existsSync(join(modelImagesCacheDir, `${wireKey}.bin`))).toBe(true);

    const visionModel = { inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;
    const materialized = materializeMessageParts(
      [{ type: "image", url: `/api/files/${fileId}/content` }],
      visionModel,
    );
    // 1 张图恒出 1 张图，绝不注入任何合成文本说明
    expect(materialized).toHaveLength(1);
    const item = materialized[0]!;
    expect(item.kind).toBe("image");
    if (item.kind === "image") {
      expect(item.parsed).not.toBeNull();
      expect(item.parsed!.mime).toBe("image/png");
      const wireBytes = Uint8Array.from(Buffer.from(item.parsed!.data, "base64"));
      expect(sniffImageHeader(wireBytes)).toEqual({
        mime: "image/png",
        width: 2000,
        height: 1125,
        orientation: 1,
      });
    }

    // 原图接口仍返回 100% 未缩放的 3840×2160 原字节
    const origUrl = new URL(`http://127.0.0.1/api/files/${fileId}/content`);
    const origRes = await handleFileRoutes(new Request(origUrl), origUrl, `files/${fileId}/content`);
    const origBytes = new Uint8Array(await origRes!.arrayBuffer());
    expect(sniffImageHeader(origBytes)?.width).toBe(3840);
    expect(sniffImageHeader(origBytes)?.height).toBe(2160);
  }, 30_000);

  test("pruneModelImagesCacheLru 同时兼容淘汰旧版 v1 分片组与新版 v2 单文件旁车组", () => {
    mkdirSync(modelImagesCacheDir, { recursive: true });
    const legacyV1Key = "aaaa0000aaaa0000aaaa0000aaaa0000";
    const oldV2Key = "bbbb1111bbbb1111bbbb1111bbbb1111";
    const freshV2Key = "cccc2222cccc2222cccc2222cccc2222";
    const legacyJson = join(modelImagesCacheDir, `${legacyV1Key}.json`);
    const legacyBin = join(modelImagesCacheDir, `${legacyV1Key}-0.bin`);
    const oldV2Json = join(modelImagesCacheDir, `${oldV2Key}.json`);
    const oldV2Bin = join(modelImagesCacheDir, `${oldV2Key}.bin`);
    const freshV2Json = join(modelImagesCacheDir, `${freshV2Key}.json`);
    const freshV2Bin = join(modelImagesCacheDir, `${freshV2Key}.bin`);

    try {
      writeFileSync(legacyBin, new Uint8Array(4096));
      writeFileSync(legacyJson, JSON.stringify({ version: 1, slices: [{ file: `${legacyV1Key}-0.bin` }] }));
      const oldestSec = (Date.now() - 240_000) / 1000;
      utimesSync(legacyJson, oldestSec, oldestSec);

      writeFileSync(oldV2Bin, new Uint8Array(4096));
      writeFileSync(oldV2Json, JSON.stringify({ version: 2, file: `${oldV2Key}.bin` }));
      const olderSec = (Date.now() - 120_000) / 1000;
      utimesSync(oldV2Json, olderSec, olderSec);

      writeFileSync(freshV2Bin, new Uint8Array(4096));
      writeFileSync(freshV2Json, JSON.stringify({ version: 2, file: `${freshV2Key}.bin` }));

      const evicted = pruneModelImagesCacheLru(5000);
      expect(evicted).toBeGreaterThanOrEqual(2);
      expect(existsSync(legacyJson)).toBe(false);
      expect(existsSync(legacyBin)).toBe(false);
      expect(existsSync(oldV2Json)).toBe(false);
      expect(existsSync(oldV2Bin)).toBe(false);
    } finally {
      for (const f of [legacyJson, legacyBin, oldV2Json, oldV2Bin, freshV2Json, freshV2Bin]) {
        try {
          if (existsSync(f)) rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  });
});

describe("工作区 pi-engine read 工具同源图像线规", () => {
  test("突破文本 512KB 读上限的大图、4K 截图与极小精灵图均按同源 2000×2000 线规处理；纯文本模型安全跳过像素载荷", async () => {
    let rng = 0x5f3759df;
    const largePng = await encodeTestPng(520, 520, () => {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      return [(rng >>> 16) & 0xff, (rng >>> 8) & 0xff, rng & 0xff, 255];
    });
    expect(largePng.byteLength).toBeGreaterThan(512 * 1024);

    const imgPath = join(scratch, "workspace-600kb.png");
    writeFileSync(imgPath, largePng);

    const sprite4x4 = await encodeTestPng(4, 4, () => [255, 100, 0, 128]);
    writeFileSync(join(scratch, "sprite-4x4.png"), sprite4x4);

    const wide2400 = await encodeTestPng(2400, 1200, () => [30, 34, 42, 255]);
    writeFileSync(join(scratch, "wide-2400x1200.png"), wide2400);

    const tools = createPiBuiltinTools({
      cwd: scratch,
      root: scratch,
      approve: async () => ({ scope: "default" }),
    });
    const readTool = tools.find((t) => t.name === "read")!;
    expect(readTool).toBeDefined();

    // 1) 视觉模型正常读取 >512KB 图片
    const visionResult = await readTool.execute(
      "call_img_vision",
      { path: "workspace-600kb.png" } as never,
      undefined,
      undefined,
      { cwd: scratch, model: { input: ["text", "image"] } } as never,
    );
    expect(visionResult.content.filter((b) => b.type === "image")).toHaveLength(1);

    // 2) 4×4 极小精灵图在任何域名（含 volces.com）下均原尺寸无损直通，不画白框
    const spriteResult = await readTool.execute(
      "call_sprite",
      { path: "sprite-4x4.png" } as never,
      undefined,
      undefined,
      { cwd: scratch, model: { baseUrl: "https://ark.cn-beijing.volces.com/api/v3", input: ["text", "image"] } } as never,
    );
    const spriteImg = spriteResult.content.find((b) => b.type === "image") as { data: string } | undefined;
    expect(spriteImg).toBeDefined();
    expect(sniffImageHeader(Uint8Array.from(Buffer.from(spriteImg!.data, "base64")))).toMatchObject({
      width: 4,
      height: 4,
    });

    // 3) >2000px 大图等比收敛到 2000×1000 并附带坐标倍率说明
    const resizedResult = await readTool.execute(
      "call_wide",
      { path: "wide-2400x1200.png" } as never,
      undefined,
      undefined,
      { cwd: scratch, model: { input: ["text", "image"] } } as never,
    );
    const resizedText = resizedResult.content.find((b) => b.type === "text") as { text: string } | undefined;
    expect(resizedText?.text).toContain("original 2400x1200, displayed at 2000x1000");

    // 4) 非视觉模型快速跳过像素读取，返回明确提示
    const textOnlyResult = await readTool.execute(
      "call_img_textonly",
      { path: "workspace-600kb.png" } as never,
      undefined,
      undefined,
      { cwd: scratch, model: { input: ["text"] } } as never,
    );
    expect(textOnlyResult.content.filter((b) => b.type === "image")).toHaveLength(0);
    const note = textOnlyResult.content.find((b) => b.type === "text");
    expect(note && "text" in note ? note.text : "").toContain("does not support images");
  }, 30_000);
});
