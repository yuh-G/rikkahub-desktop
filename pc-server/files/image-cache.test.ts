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

describe("超限极长图子进程旁车生成与全协议物化", () => {
  test("320×9600 超限极长图经 image-worker 落盘重叠分片后，materializeMessageParts 同步输出全部 3 张满宽分片", async () => {
    const ultraTall = await encodeTestPng(320, 9600, (_x, y) =>
      y % 64 < 6 ? [25, 30, 40, 255] : [250, 250, 252, 255],
    );
    const fileId = 980_002;
    const filePath = join(scratch, "tall-320x9600.png");
    writeFileSync(filePath, ultraTall);
    state.files.push({
      id: fileId,
      path: filePath,
      fileName: "tall-320x9600.png",
      mime: "image/png",
      size: ultraTall.byteLength,
    });
    createdFileIds.push(fileId);

    await ensureModelImageFileReady(filePath, "image/png");
    const wireKey = computeModelImageCacheKey(filePath);
    expect(wireKey).not.toBeNull();
    expect(existsSync(join(modelImagesCacheDir, `${wireKey}.json`))).toBe(true);

    const visionModel = { inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;
    const materialized = materializeMessageParts(
      [{ type: "image", url: `/api/files/${fileId}/content` }],
      visionModel,
    );
    expect(materialized.length).toBe(4); // 1 条结构说明文本 + 3 张重叠切片
    expect(materialized[0]).toMatchObject({ kind: "text" });
    const imgItems = materialized.filter((m) => m.kind === "image");
    expect(imgItems).toHaveLength(3);
    for (const item of imgItems) {
      if (item.kind !== "image") continue;
      expect(item.parsed).not.toBeNull();
      const sliceBytes = Uint8Array.from(Buffer.from(item.parsed!.data, "base64"));
      const header = sniffImageHeader(sliceBytes);
      expect(header?.width).toBe(320);
      expect(header?.height).toBeLessThanOrEqual(7680);
    }
  }, 30_000);

  test("pruneModelImagesCacheLru 按访问时间淘汰最旧旁车组", () => {
    mkdirSync(modelImagesCacheDir, { recursive: true });
    const oldKey = "aaaa0000aaaa0000aaaa0000aaaa0000";
    const newKey = "bbbb1111bbbb1111bbbb1111bbbb1111";
    const oldJson = join(modelImagesCacheDir, `${oldKey}.json`);
    const oldBin = join(modelImagesCacheDir, `${oldKey}-0.bin`);
    const newJson = join(modelImagesCacheDir, `${newKey}.json`);
    const newBin = join(modelImagesCacheDir, `${newKey}-0.bin`);

    try {
      writeFileSync(oldBin, new Uint8Array(4096));
      writeFileSync(oldJson, JSON.stringify({ version: 1, slices: [{ file: `${oldKey}-0.bin` }] }));
      const pastSec = (Date.now() - 120_000) / 1000;
      utimesSync(oldJson, pastSec, pastSec);

      writeFileSync(newBin, new Uint8Array(4096));
      writeFileSync(newJson, JSON.stringify({ version: 1, slices: [{ file: `${newKey}-0.bin` }] }));

      // 设极小阈值迫使淘汰最老组（保留最新或清理至水位内）
      const evicted = pruneModelImagesCacheLru(5000);
      expect(evicted).toBeGreaterThanOrEqual(1);
      expect(existsSync(oldJson)).toBe(false);
      expect(existsSync(oldBin)).toBe(false);
    } finally {
      for (const f of [oldJson, oldBin, newJson, newBin]) {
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
  test("突破文本 512KB 读上限的大体积 PNG（> 600KB）可被 read 工具正常读取并按同源线规收敛；纯文本模型安全跳过像素载荷", async () => {
    // 构造伪随机色彩 PNG 使其体积 > 600KB（突破文本 512KB 闸门）
    let rng = 0x5f3759df;
    const largePng = await encodeTestPng(520, 520, () => {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      return [(rng >>> 16) & 0xff, (rng >>> 8) & 0xff, rng & 0xff, 255];
    });
    expect(largePng.byteLength).toBeGreaterThan(512 * 1024);

    const imgPath = join(scratch, "workspace-600kb.png");
    writeFileSync(imgPath, largePng);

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
    const imageBlocks = visionResult.content.filter((b) => b.type === "image");
    expect(imageBlocks).toHaveLength(1);

    // 2) 非视觉模型快速跳过像素读取，返回明确提示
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
