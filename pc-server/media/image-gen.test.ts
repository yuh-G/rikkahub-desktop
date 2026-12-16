// media/image-gen.test.ts — 多协议生图工作室引擎回归锁
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rk-imggen-test-"));
process.env.RIKKAHUB_PC_DATA_DIR ??= isolatedDataDir;

const { defaultState } = await import("../app-config/defaults");
const { filesDir } = await import("../foundation/paths");
const jsonStore = await import("../persistence/json-store");
const {
  callImageGeneration,
  deleteGeneratedImagesById,
  deleteImageSession,
  importReferenceImageFromUrl,
  isGrokImageHost,
  isOpenRouterImageHost,
  openRouterImageEditBody,
  sniffImageDimensions,
  upsertImageSession,
  wantsImageSize,
} = await import("./image-gen");

const priorState = jsonStore.state;

// 构造合法的最小 PNG (32x18) 供魔数与宽高嗅探验证
function makeTinyPng(width = 32, height = 18): Buffer {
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

const TINY_PNG_B64 = makeTinyPng(128, 72).toString("base64");

beforeEach(() => {
  mkdirSync(filesDir, { recursive: true });
  const fresh = defaultState();
  fresh.settings.providers = [
    {
      id: "prov-google",
      name: "Google Gemini",
      type: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "test-google-key",
      enabled: true,
      models: [
        {
          id: "uuid-gemini-img",
          modelId: "gemini-3-pro-image-preview",
          displayName: "Gemini 3 Pro Image",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT", "IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-openrouter",
      name: "OpenRouter",
      type: "openai",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-or-key",
      enabled: true,
      models: [
        {
          id: "uuid-or-gemini",
          modelId: "google/gemini-3-pro-image-preview",
          displayName: "OR Gemini 3 Image",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT", "IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-openai",
      name: "OpenAI",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-oa-key",
      enabled: true,
      models: [
        {
          id: "uuid-dalle3",
          modelId: "dall-e-3",
          displayName: "DALL·E 3",
          type: "IMAGE",
          inputModalities: ["TEXT"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
        {
          id: "uuid-gpt-img",
          modelId: "gpt-image-1.5",
          displayName: "GPT Image 1.5",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-sf",
      name: "SiliconFlow",
      type: "openai",
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "test-sf-key",
      enabled: true,
      models: [
        {
          id: "uuid-sf-qwen",
          modelId: "Qwen/Qwen-Image-Edit-2509",
          displayName: "Qwen Image Edit",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-ark",
      name: "火山引擎",
      type: "openai",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: "test-ark-key",
      enabled: true,
      models: [
        {
          id: "uuid-ark-seedream",
          modelId: "doubao-seedream-4-5-251128",
          displayName: "Seedream 4.5",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
  ] as any;
  fresh.settings.imageGenerationModelId = "uuid-gpt-img";
  jsonStore.setState(fresh);
});

afterAll(async () => {
  await jsonStore.flushSaveState().catch(() => {
    /* 刷新测试写盘队列 */
  });
  if (priorState) {
    jsonStore.setState(priorState);
  }
  try {
    rmSync(isolatedDataDir, { recursive: true, force: true });
  } catch {
    /* Windows 临时文件句柄延迟释放:忽略 */
  }
});

describe("isGrokImageHost / wantsImageSize / isOpenRouterImageHost / openRouterImageEditBody", () => {
  test("x.ai 本体、子域及模型名含 grok 均命中，中转域名含 x.ai 子串不误判", () => {
    expect(isGrokImageHost("https://api.x.ai/v1", "gpt-image-2")).toBe(true);
    expect(isGrokImageHost("https://image.x.ai/v1", "gpt-image-2")).toBe(true);
    expect(isGrokImageHost("https://xxx-max.ai/v1", "gpt-image-2")).toBe(false);
    expect(isGrokImageHost("https://openrouter.ai/api/v1", "x-ai/grok-4-image")).toBe(true);
  });

  test("wantsImageSize: auto 与空串省略，具体分辨率透传", () => {
    expect(wantsImageSize("1024x1024")).toBe(true);
    expect(wantsImageSize("auto")).toBe(false);
    expect(wantsImageSize("  ")).toBe(false);
  });

  test("isOpenRouterImageHost & openRouterImageEditBody", () => {
    expect(isOpenRouterImageHost("https://openrouter.ai/api/v1")).toBe(true);
    expect(isOpenRouterImageHost("https://openrouter.ai.evil.com/v1")).toBe(false);

    const pngBytes = Buffer.from([1, 2, 3]);
    const body = openRouterImageEditBody({
      modelId: "bytedance-seed/seedream-4.5",
      prompt: "make it watercolor",
      count: 1,
      size: "2048x2048",
      seed: 123,
      references: [{ data: pngBytes, mime: "image/png" }],
    });
    expect(body.size).toBe("2048x2048");
    expect(body.seed).toBe(123);
    expect(body.input_references).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
    ]);
  });
});

describe("sniffImageDimensions 像素头嗅探", () => {
  test("精准识别 PNG / GIF / JPEG 真实宽高", () => {
    expect(sniffImageDimensions(makeTinyPng(1536, 1024))).toEqual({
      width: 1536,
      height: 1024,
      mime: "image/png",
    });

    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x90, 0x01, 0x2c, 0x01, 0x00]);
    expect(sniffImageDimensions(gif)).toEqual({ width: 400, height: 300, mime: "image/gif" });

    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03,
    ]);
    expect(sniffImageDimensions(jpeg)).toEqual({ width: 1280, height: 720, mime: "image/jpeg" });
  });
});

describe("多协议生图与改图管线 (callImageGeneration)", () => {
  test("Gemini Native (:generateContent): 支持多参考图编辑、跳过 thought 草稿图、并发拆单与安全拦截提示", async () => {
    const refPath = join(filesDir, "ref-1.png");
    writeFileSync(refPath, makeTinyPng(64, 64));
    jsonStore.state.files.push({
      id: 1,
      path: refPath,
      fileName: "ref-1.png",
      mime: "image/png",
      size: 33,
    });
    jsonStore.state.nextFileId = 2;

    const calls: { url: string; body: any }[] = [];
    const draftPngB64 = makeTinyPng(16, 16).toString("base64");
    const finalPngB64 = makeTinyPng(2048, 1152).toString("base64");

    const results = await callImageGeneration({
      prompt: "Turn into studio Ghibli sunset",
      overrideModelUuid: "uuid-gemini-img",
      numberOfImages: 2,
      aspectRatio: "16:9",
      resolution: "2K",
      referenceFileIds: [1],
      sessionId: "sess-1",
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  parts: [
                    { thought: true, inlineData: { mimeType: "image/png", data: draftPngB64 } },
                    { text: "Rendered warm twilight lighting" },
                    { inlineData: { mimeType: "image/png", data: finalPngB64 } },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    expect(calls.length).toBe(2);
    expect(calls[0]!.url).toContain("/models/gemini-3-pro-image-preview:generateContent");
    expect(calls[0]!.body.generationConfig.imageConfig).toEqual({
      aspectRatio: "16:9",
      imageSize: "2K",
    });
    expect(calls[0]!.body.contents[0].parts.length).toBe(2); // 1 inlineData ref + 1 text

    expect(results.length).toBe(2);
    expect(results[0]!.width).toBe(2048);
    expect(results[0]!.height).toBe(1152);
    expect(results[0]!.type).toBe("image_edit");
    expect(results[0]!.revisedPrompt).toBe("Rendered warm twilight lighting");
    expect(results[0]!.sessionId).toBe("sess-1");
    expect(jsonStore.state.imageSessions?.[0]?.title).toContain("Turn into studio Ghibli");

    // 验证 IMAGE_SAFETY 安全策略可读报错
    await expect(
      callImageGeneration({
        prompt: "blocked content",
        overrideModelUuid: "uuid-gemini-img",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }] }),
            { status: 200 },
          ),
      }),
    ).rejects.toThrow("IMAGE_SAFETY");
  });

  test("OpenRouter 多模态对话生图 + DALL·E 3 自动拆单 + SiliconFlow images[] 响应 + 火山 Seedream JSON 改图", async () => {
    // 1. OpenRouter chat/completions modalities
    let orBody: any = null;
    const orRes = await callImageGeneration({
      prompt: "Minimalist glass perfume bottle",
      overrideModelUuid: "uuid-or-gemini",
      aspectRatio: "4:3",
      resolution: "2K",
      fetchImpl: async (url, init) => {
        expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
        orBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Studio macro shot",
                  images: [{ image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(orBody.modalities).toEqual(["image", "text"]);
    expect(orBody.image_config).toEqual({ aspect_ratio: "4:3", image_size: "2K" });
    expect(orRes[0]!.width).toBe(128);

    // 2. DALL-E 3 count=2 -> 2 parallel n=1 calls with 1792x1024
    const dalleBodies: any[] = [];
    const dalleRes = await callImageGeneration({
      prompt: "Architectural pavilion",
      overrideModelUuid: "uuid-dalle3",
      numberOfImages: 2,
      aspectRatio: "landscape",
      quality: "hd",
      style: "natural",
      fetchImpl: async (_url, init) => {
        dalleBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            data: [{ b64_json: TINY_PNG_B64, revised_prompt: "Expanded pavilion prompt" }],
          }),
          { status: 200 },
        );
      },
    });
    expect(dalleBodies.length).toBe(2);
    expect(dalleBodies[0]!.n).toBe(1);
    expect(dalleBodies[0]!.size).toBe("1792x1024");
    expect(dalleBodies[0]!.style).toBe("natural");
    expect(dalleRes.length).toBe(2);
    expect(dalleRes[0]!.revisedPrompt).toBe("Expanded pavilion prompt");

    // 3. SiliconFlow images[] + negative_prompt + Volcengine Seedream JSON ref edit
    const refFile = dalleRes[0]!.fileId;
    let sfBody: any = null;
    const sfRes = await callImageGeneration({
      prompt: "Add morning mist",
      overrideModelUuid: "uuid-sf-qwen",
      negativePrompt: "lowres, watermark",
      seed: 777,
      referenceFileIds: [refFile],
      fetchImpl: async (url, init) => {
        if (url.endsWith("/images/generations")) {
          sfBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response(
            JSON.stringify({ images: [{ url: "https://cdn.siliconflow.cn/out.png" }] }),
            { status: 200 },
          );
        }
        return new Response(Buffer.from(makeTinyPng(512, 512)), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });
    expect(sfBody.negative_prompt).toBe("lowres, watermark");
    expect(sfBody.seed).toBe(777);
    expect(String(sfBody.image)).toStartWith("data:image/png;base64,");
    expect(sfRes[0]!.width).toBe(512);

    let arkBody: any = null;
    await callImageGeneration({
      prompt: "Oil painting texture",
      overrideModelUuid: "uuid-ark-seedream",
      referenceFileIds: [refFile],
      fetchImpl: async (_url, init) => {
        arkBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), { status: 200 });
      },
    });
    expect(String(arkBody.image)).toStartWith("data:image/png;base64,");
    expect(arkBody.watermark).toBe(false);
  });

  test("引用计数安全删图与 SSRF 外链参考图拦截: 被派生图作为 sourceFileIds 引用的原图在派生图存活期保留物理字节", async () => {
    // 拦截内网/回环 SSRF 外链参考图
    await expect(importReferenceImageFromUrl("http://127.0.0.1:8080/secret.png")).rejects.toThrow();
    await expect(importReferenceImageFromUrl("http://localhost/secret.png")).rejects.toThrow();

    const sess = upsertImageSession({ title: "角色设定集" });
    const baseImgs = await callImageGeneration({
      prompt: "Base character",
      overrideModelUuid: "uuid-gpt-img",
      sessionId: sess.id,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), { status: 200 }),
    });
    const baseImg = baseImgs[0]!;
    const baseFilePath = jsonStore.state.files.find((f) => f.id === baseImg.fileId)!.path;
    expect(existsSync(baseFilePath)).toBe(true);

    // 以 baseImg 作为参考图生成派生编辑图
    const derivedImgs = await callImageGeneration({
      prompt: "Add glasses",
      overrideModelUuid: "uuid-gpt-img",
      referenceFileIds: [baseImg.fileId],
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), { status: 200 }),
    });
    const derivedImg = derivedImgs[0]!;

    // 先删 baseImg: 因为 derivedImg.sourceFileIds 仍引用 baseImg.fileId，物理文件保留不裂图
    deleteGeneratedImagesById([baseImg.id]);
    expect(existsSync(baseFilePath)).toBe(true);

    // 再删 derivedImg: 引用归零，baseFilePath 与 derivedFilePath 一并干净回收
    deleteGeneratedImagesById([derivedImg.id]);
    expect(existsSync(baseFilePath)).toBe(false);

    const delOutcome = deleteImageSession(sess.id, true);
    expect(delOutcome.deletedSession).toBe(true);
  });
});
