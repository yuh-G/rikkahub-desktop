// media/image-service.test.ts — 统一生图服务 (ImageService) 回归测试：
// 覆盖「场景模型优先 → 主对话生图模型智能兜底 → 纯文本主模型拦截」模型解析规则、画室/会话双域归属拆分、Copy-on-Edit 克隆与参考图只读解析。
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rk-imgsvc-test-"));
process.env.RIKKAHUB_PC_DATA_DIR ??= isolatedDataDir;

const { defaultState } = await import("../app-config/defaults");
const { filesDir } = await import("../foundation/paths");
const jsonStore = await import("../persistence/json-store");
const { ImageService, parseLocalStoredFileId, resolveReferenceImageInput } = await import("./image-service");

const priorState = jsonStore.state;

function makeTinyPng(width = 64, height = 64): Buffer {
  const buf = Buffer.alloc(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

const TINY_PNG_B64 = makeTinyPng(96, 64).toString("base64");

beforeEach(() => {
  mkdirSync(filesDir, { recursive: true });
  const fresh = defaultState();
  fresh.settings.providers = [
    {
      id: "prov-openai",
      name: "OpenAI",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-openai",
      enabled: true,
      builtIn: false,
      shortDescription: "",
      description: "",
      balanceOption: { enabled: false, apiPath: "", resultPath: "" },
      models: [
        {
          id: "uuid-gpt-image",
          modelId: "gpt-image-1",
          displayName: "GPT Image 1",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
        {
          id: "uuid-gpt-text",
          modelId: "gpt-4.1",
          displayName: "GPT-4.1",
          type: "CHAT",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-google",
      name: "Google Gemini",
      type: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "gk-gemini",
      enabled: true,
      builtIn: false,
      shortDescription: "",
      description: "",
      balanceOption: { enabled: false, apiPath: "", resultPath: "" },
      models: [
        {
          id: "uuid-gemini-image",
          modelId: "gemini-2.5-flash-image",
          displayName: "Nano Banana Flash",
          type: "CHAT",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT", "IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
  ];
  fresh.settings.imageGenerationModelId = "uuid-gpt-image";
  fresh.settings.chatModelId = "uuid-gpt-text";
  jsonStore.setState(fresh);
});

afterAll(async () => {
  await jsonStore.flushSaveState();
  if (priorState) jsonStore.setState(priorState);
  try {
    rmSync(isolatedDataDir, { recursive: true, force: true });
  } catch {
    // Windows 句柄延迟释放安全忽略
  }
});

describe("ImageService model resolution priority", () => {
  test("prefers settings.imageGenerationModelId (scene default) even when chat model is also image-capable", () => {
    jsonStore.state.settings.imageGenerationModelId = "uuid-gpt-image";
    jsonStore.state.settings.chatModelId = "uuid-gemini-image";

    const resolved = ImageService.resolveModel({
      fallbackChatModelUuid: "uuid-gemini-image",
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.modelUuid).toBe("uuid-gpt-image");
    expect(resolved!.source).toBe("scene_default");
  });

  test("falls back to active chat model when scene default is unset and chat model is image-capable", () => {
    jsonStore.state.settings.imageGenerationModelId = "";
    jsonStore.state.settings.chatModelId = "uuid-gpt-text";

    const resolved = ImageService.resolveModel({
      fallbackChatModelUuid: "uuid-gemini-image",
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.modelUuid).toBe("uuid-gemini-image");
    expect(resolved!.source).toBe("chat_model_fallback");
  });

  test("falls back to global settings.chatModelId when scene default provider is disabled", () => {
    jsonStore.state.settings.providers[0]!.enabled = false; // disable OpenAI (scene default)
    jsonStore.state.settings.chatModelId = "uuid-gemini-image";

    const resolved = ImageService.resolveModel();
    expect(resolved).not.toBeNull();
    expect(resolved!.modelUuid).toBe("uuid-gemini-image");
    expect(resolved!.source).toBe("chat_model_fallback");
  });

  test("does NOT fall back to a pure text chat model when scene default is unset", () => {
    jsonStore.state.settings.imageGenerationModelId = "";
    jsonStore.state.settings.chatModelId = "uuid-gpt-text";

    const resolved = ImageService.resolveModel({
      fallbackChatModelUuid: "uuid-gpt-text",
    });
    expect(resolved).toBeNull();
  });

  test("explicit overrideModelUuid takes precedence over scene default", () => {
    jsonStore.state.settings.imageGenerationModelId = "uuid-gpt-image";
    const resolved = ImageService.resolveModel({
      overrideModelUuid: "uuid-gemini-image",
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.modelUuid).toBe("uuid-gemini-image");
    expect(resolved!.source).toBe("override");
  });
});

describe("ImageService domain split: studio ledger vs conversation-owned files", () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  test("studio generation writes the studio ledger and links parentImageId on edits", async () => {
    const first = await ImageService.generateStudio({
      prompt: "A minimalist ceramic mug on oak table",
      fetchImpl: fakeFetch,
    });
    expect(first).toHaveLength(1);
    expect(first[0]!.origin?.surface).toBe("studio");
    expect(first[0]!.parentImageId).toBeUndefined();
    expect(jsonStore.state.generatedImages).toHaveLength(1);

    const edited = await ImageService.generateStudio({
      prompt: "Change the ceramic mug color to matte forest green",
      referenceFileIds: [first[0]!.fileId],
      fetchImpl: fakeFetch,
    });
    expect(edited).toHaveLength(1);
    expect(edited[0]!.type).toBe("image_edit");
    expect(edited[0]!.parentImageId).toBe(first[0]!.id);
  });

  test("conversation generation only registers an owned file and never touches the studio ledger", async () => {
    const out = await ImageService.generateForConversation({
      prompt: "A shiba inu wearing aviator goggles",
      aspectRatio: "16:9",
      fetchImpl: fakeFetch,
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.artworkId).toMatch(/^cimg_/);
    expect(out[0]!.url).toBe(`/api/files/${out[0]!.fileId}/content`);
    expect(out[0]!.fileName.startsWith("convimg-")).toBe(true);
    expect(out[0]!.width).toBe(96);
    expect(out[0]!.aspectRatio).toBe("16:9");
    expect(jsonStore.state.generatedImages).toHaveLength(0);
    expect(jsonStore.state.imageSessions ?? []).toHaveLength(0);
    expect(jsonStore.state.files.some((f) => f.id === out[0]!.fileId)).toBe(true);
  });

  test("cloneAssetForStudio always copies into a brand-new independent file", async () => {
    expect(parseLocalStoredFileId("/api/files/42/content?token=secret")).toBe(42);
    expect(parseLocalStoredFileId("http://127.0.0.1:4191/api/files/7/content")).toBe(7);

    const diskPath = join(filesDir, "existing-test.png");
    writeFileSync(diskPath, makeTinyPng(48, 48));
    jsonStore.state.files.push({ id: 42, path: diskPath, fileName: "existing-test.png", mime: "image/png", size: 33 });
    const filesCountBefore = jsonStore.state.files.length;

    const cloned = await ImageService.cloneAssetForStudio({ url: "/api/files/42/content?webAuth=123" });
    expect(cloned.id).not.toBe(42);
    expect(cloned.path).not.toBe(diskPath);
    expect(cloned.fileName.startsWith("studioref-")).toBe(true);
    expect(jsonStore.state.files.length).toBe(filesCountBefore + 1);

    const fromData = await ImageService.cloneAssetForStudio({ url: `data:image/png;base64,${TINY_PNG_B64}` });
    expect(fromData.id).toBeGreaterThan(0);
    expect(fromData.mime).toBe("image/png");
    expect(jsonStore.state.files.length).toBe(filesCountBefore + 2);
  });

  test("resolveReferenceImageInput reads local files zero-copy and decodes other sources in memory without polluting state.files", async () => {
    const diskPath = join(filesDir, "ref-test.png");
    writeFileSync(diskPath, makeTinyPng(32, 32));
    jsonStore.state.files.push({ id: 77, path: diskPath, fileName: "ref-test.png", mime: "image/png", size: 33 });
    const countBefore = jsonStore.state.files.length;

    const local = await resolveReferenceImageInput("/api/files/77/content");
    expect(local).toEqual({ kind: "stored", fileId: 77 });
    expect(jsonStore.state.files.length).toBe(countBefore);

    const inline = await resolveReferenceImageInput(`data:image/png;base64,${TINY_PNG_B64}`);
    expect(inline.kind).toBe("payload");
    if (inline.kind === "payload") {
      expect(inline.payload.mime).toBe("image/png");
      expect(inline.payload.bytes.byteLength).toBeGreaterThan(0);
    }
    expect(jsonStore.state.files.length).toBe(countBefore);
  });
});