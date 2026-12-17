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
    {
      id: "prov-minimax-claude",
      name: "MiniMax",
      type: "claude",
      baseUrl: "https://api.minimax.cn/anthropic/v1",
      apiKey: "test-mm-key",
      enabled: true,
      models: [
        {
          id: "uuid-mm-img",
          modelId: "image-01",
          displayName: "MiniMax Image 01",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-zhipu-claude",
      name: "智谱",
      type: "claude",
      baseUrl: "https://open.bigmodel.cn/api/anthropic",
      apiKey: "test-zp-key",
      enabled: true,
      models: [
        {
          id: "uuid-glm-img",
          modelId: "glm-image",
          displayName: "GLM Image",
          type: "IMAGE",
          inputModalities: ["TEXT"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-google-openai",
      name: "Gemini OpenAI Format",
      type: "openai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "AIza-test-key",
      enabled: true,
      models: [
        {
          id: "uuid-gemini-healed",
          modelId: "gemini-nano-banana-2.1",
          displayName: "Nano Banana 2.1",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT", "IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-relay",
      name: "NewAPI Relay",
      type: "openai",
      baseUrl: "https://relay.example.org/v1",
      apiKey: "test-relay-key",
      enabled: true,
      models: [
        {
          id: "uuid-relay-gemini",
          modelId: "gemini-3.1-flash-image",
          displayName: "Relay Gemini 3.1 Image",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT", "IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-dashscope-claude",
      name: "阿里云百炼",
      type: "claude",
      baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic",
      apiKey: "test-ds-key",
      enabled: true,
      models: [
        {
          id: "uuid-ds-wanx",
          modelId: "wanx2.1-t2i-turbo",
          displayName: "Wanx 2.1 Turbo",
          type: "IMAGE",
          inputModalities: ["TEXT"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
        {
          id: "uuid-ds-wan26",
          modelId: "wan2.6-image",
          displayName: "Wan 2.6 Image",
          type: "IMAGE",
          inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["IMAGE"],
          abilities: [],
          tools: [],
        },
      ],
    },
    {
      id: "prov-xai",
      name: "xAI",
      type: "openai",
      baseUrl: "https://api.x.ai/v1",
      apiKey: "test-xai-key",
      enabled: true,
      models: [
        {
          id: "uuid-xai-imagine",
          modelId: "grok-imagine-image-2.0",
          displayName: "Grok Imagine 2.0",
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
  // 使用高位文件 ID 段，避免与同进程其他测试遗留在共享 conversations.db 中的低位 /api/files/1 引用撞号
  fresh.nextFileId = 900_000;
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

  test("多协议自愈与官方协议契约: Anthropic 模式下的 MiniMax/智谱、OpenAI 模式下的 Gemini、中转站 404 回退及无污染连通性测试", async () => {
    // 1. MiniMax 默认 type=claude (/anthropic/v1) 自动还原 /v1/image_generation + Bearer 鉴权 + data.image_urls 解析
    let mmReq: { url: string; headers: any; body: any } | null = null;
    const mmRes = await callImageGeneration({
      prompt: "A futuristic glass tower",
      overrideModelUuid: "uuid-mm-img",
      aspectRatio: "21:9",
      fetchImpl: async (url, init) => {
        if (url.endsWith("/image_generation")) {
          mmReq = {
            url,
            headers: init?.headers,
            body: JSON.parse(String(init?.body ?? "{}")),
          };
          return new Response(
            JSON.stringify({
              base_resp: { status_code: 0, status_msg: "success" },
              data: { image_urls: ["https://cdn.minimax.cn/img01.png"] },
            }),
            { status: 200 },
          );
        }
        return new Response(Buffer.from(makeTinyPng(1344, 576)), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });
    expect(mmReq!.url).toBe("https://api.minimax.cn/v1/image_generation");
    expect(mmReq!.headers.Authorization).toBe("Bearer test-mm-key");
    expect(mmReq!.headers["x-api-key"]).toBeUndefined();
    expect(mmReq!.body.aspect_ratio).toBe("21:9");
    expect(mmRes[0]!.width).toBe(1344);

    // MiniMax HTTP 200 业务错误码显式抛出
    await expect(
      callImageGeneration({
        prompt: "Insufficient balance test",
        overrideModelUuid: "uuid-mm-img",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ base_resp: { status_code: 1008, status_msg: "insufficient balance" } }),
            { status: 200 },
          ),
      }),
    ).rejects.toThrow("1008");

    // 2. 智谱 type=claude (/api/anthropic) 自动还原 /api/paas/v4/images/generations，glm-image 走 1728x960 + quality:hd 且不带 watermark_enabled
    let zpReq: { url: string; headers: any; body: any } | null = null;
    await callImageGeneration({
      prompt: "水墨山水画",
      overrideModelUuid: "uuid-glm-img",
      aspectRatio: "16:9",
      fetchImpl: async (url, init) => {
        zpReq = { url, headers: init?.headers, body: JSON.parse(String(init?.body ?? "{}")) };
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), { status: 200 });
      },
    });
    expect(zpReq!.url).toBe("https://open.bigmodel.cn/api/paas/v4/images/generations");
    expect(zpReq!.headers.Authorization).toBe("Bearer test-zp-key");
    expect(zpReq!.body.size).toBe("1728x960");
    expect(zpReq!.body.quality).toBe("hd");
    expect(zpReq!.body.watermark_enabled).toBeUndefined();

    // 3. Gemini 官方域名在 OpenAI 格式(/v1beta/openai)下自愈到 /v1beta/models/...:generateContent + x-goog-api-key，且 ImageConfig 绝不含非法 background 字段
    let gHealed: { url: string; headers: any; body: any } | null = null;
    await callImageGeneration({
      prompt: "Botanical illustration",
      overrideModelUuid: "uuid-gemini-healed",
      aspectRatio: "3:2",
      resolution: "4K",
      background: "transparent",
      fetchImpl: async (url, init) => {
        gHealed = { url, headers: init?.headers, body: JSON.parse(String(init?.body ?? "{}")) };
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: { parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }] },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(gHealed!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-2.1:generateContent",
    );
    expect(gHealed!.headers["x-goog-api-key"]).toBe("AIza-test-key");
    expect(gHealed!.headers.Authorization).toBeUndefined();
    expect(gHealed!.body.generationConfig.imageConfig).toEqual({
      aspectRatio: "3:2",
      imageSize: "4K",
    });

    // 4. 第三方 NewAPI 中转站上 gemini-3.1-flash-image 在 /images/generations 返回 404 时自动无缝降级 /chat/completions
    const relayUrls: string[] = [];
    const relayRes = await callImageGeneration({
      prompt: "A cozy bookstore",
      overrideModelUuid: "uuid-relay-gemini",
      fetchImpl: async (url) => {
        relayUrls.push(url);
        if (url.endsWith("/images/generations")) {
          return new Response(JSON.stringify({ error: "Invalid URL" }), { status: 404 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `![img](data:image/png;base64,${TINY_PNG_B64})`,
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(relayUrls).toEqual([
      "https://relay.example.org/v1/images/generations",
      "https://relay.example.org/v1/chat/completions",
    ]);
    expect(relayRes).toHaveLength(1);

    // 5. ephemeralTest 模式：纯改图模型自动补合成参考图，返回 data:URI 且零污染 state.generatedImages
    const countBeforeTest = jsonStore.state.generatedImages.length;
    const testRes = await callImageGeneration({
      prompt: "Provider connectivity test",
      overrideModelUuid: "uuid-sf-qwen",
      ephemeralTest: true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ images: [{ b64_json: TINY_PNG_B64 }] }), { status: 200 }),
    });
    expect(testRes[0]!.url).toStartWith("data:image/png;base64,");
    expect(jsonStore.state.generatedImages.length).toBe(countBeforeTest);

    // 6. 阿里云百炼(claude 格式 /apps/anthropic 自愈)：wanx2.1-t2i 异步任务提交 + task_id 轮询；wan2.6-image 纯文生图混排 SSE
    const dsCalls: { url: string; headers: any; body?: any }[] = [];
    const wanxRes = await callImageGeneration({
      prompt: "江南烟雨花店",
      overrideModelUuid: "uuid-ds-wanx",
      aspectRatio: "16:9",
      fetchImpl: async (url, init) => {
        dsCalls.push({
          url,
          headers: init?.headers,
          ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
        });
        if (url.endsWith("/text2image/image-synthesis")) {
          return new Response(
            JSON.stringify({ output: { task_id: "task-123", task_status: "PENDING" } }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/v1/tasks/task-123")) {
          return new Response(
            JSON.stringify({
              output: {
                task_id: "task-123",
                task_status: "SUCCEEDED",
                results: [{ url: `data:image/png;base64,${TINY_PNG_B64}` }],
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(dsCalls[0]!.url).toBe(
      "https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis",
    );
    expect(dsCalls[0]!.headers["X-DashScope-Async"]).toBe("enable");
    expect(dsCalls[0]!.headers.Authorization).toBe("Bearer test-ds-key");
    expect(dsCalls[0]!.body.parameters.size).toBe("1280*720");
    expect(dsCalls[1]!.url).toBe("https://dashscope.aliyuncs.com/api/v1/tasks/task-123");
    expect(wanxRes).toHaveLength(1);

    let wan26Req: { headers: any; body: any } | null = null;
    const wan26Res = await callImageGeneration({
      prompt: "水彩插画猫咪",
      overrideModelUuid: "uuid-ds-wan26",
      fetchImpl: async (_url, init) => {
        wan26Req = { headers: init?.headers, body: JSON.parse(String(init?.body ?? "{}")) };
        const ssePayload = `data: ${JSON.stringify({
          output: {
            choices: [
              { message: { content: [{ image: `data:image/png;base64,${TINY_PNG_B64}` }] } },
            ],
          },
        })}\n\n`;
        return new Response(ssePayload, { status: 200 });
      },
    });
    expect(wan26Req!.headers["X-DashScope-Sse"]).toBe("enable");
    expect(wan26Req!.body.parameters.enable_interleave).toBe(true);
    expect(wan26Res).toHaveLength(1);

    // 7. xAI grok-imagine-image-2.0: 严格发送小写 resolution="2k" + aspect_ratio 且禁传 size
    let xaiBody: any = null;
    await callImageGeneration({
      prompt: "Mars colony sunrise",
      overrideModelUuid: "uuid-xai-imagine",
      aspectRatio: "16:9",
      resolution: "2K",
      fetchImpl: async (_url, init) => {
        xaiBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), { status: 200 });
      },
    });
    expect(xaiBody.aspect_ratio).toBe("16:9");
    expect(xaiBody.resolution).toBe("2k");
    expect(xaiBody.size).toBeUndefined();
  });
});
