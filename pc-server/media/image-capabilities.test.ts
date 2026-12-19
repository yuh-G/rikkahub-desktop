import { describe, expect, test } from "bun:test";
import {
  isImageCapableModel,
  normalizeImageAspectRatio,
  resolveDialectPixelSize,
  resolveImageModelCapability,
  sanitizeParamsForCapability,
} from "./image-capabilities";
import { inferOutputModalities } from "../model-providers";

describe("image-capabilities — 跨供应商生图能力识别与协议方言契约", () => {
  test("国内外全系生图模型(含 Seedream / CogView / Kolors / Qwen-Image / Wanx / Gemini Native / Nano Banana)自动识别为生图能力，且绝不误伤纯视觉/对话模型", () => {
    const imageIds = [
      "gpt-image-1.5",
      "dall-e-3",
      "gemini-2.5-flash-image",
      "gemini-3-pro-image-preview",
      "nano-banana-pro-preview",
      "imagen-4.0-generate-001",
      "doubao-seedream-4-5-251128",
      "bytedance-seed/seedream-4.5",
      "cogview-4-250304",
      "glm-image",
      "Kwai-Kolors/Kolors",
      "Qwen/Qwen-Image-Edit-2509",
      "wanx2.1-t2i-turbo",
      "black-forest-labs/FLUX.1-kontext-pro",
      "ideogram-v3",
      "recraft-v3",
      "x-ai/grok-2-image",
      "hy-image-v2",
      "image-01",
    ];
    for (const modelId of imageIds) {
      expect(isImageCapableModel({ modelId }, { type: "openai" })).toBe(true);
      expect(inferOutputModalities(modelId)).toContain("IMAGE");
    }

    // 纯多模态视觉输入对话模型不得误识别为生图模型
    const nonImageChatIds = [
      "gpt-4o",
      "gpt-5.2",
      "claude-sonnet-4-5",
      "gemini-2.5-pro",
      "qwen2.5-vl-72b-instruct",
      "deepseek-v3.2",
      "pixtral-large-latest",
      "grok-3",
    ];
    for (const modelId of nonImageChatIds) {
      expect(isImageCapableModel({ modelId }, { type: "openai" })).toBe(false);
    }

    // Anthropic 官方域名与纯聊天/代码订阅不暴露生图；但切到 Anthropic 聊天格式的多协议厂商(MiniMax/智谱/火山/百炼)仍保留各自生图模型能力
    expect(
      isImageCapableModel(
        { modelId: "gpt-image-1.5", type: "IMAGE" },
        { type: "claude", baseUrl: "https://api.anthropic.com/v1" },
      ),
    ).toBe(false);
    expect(
      isImageCapableModel(
        { modelId: "gpt-image-1.5", type: "IMAGE" },
        { type: "openai", oauthFlow: "openai-codex", baseUrl: "https://chatgpt.com/backend-api/codex" },
      ),
    ).toBe(false);
    expect(
      isImageCapableModel(
        { modelId: "image-01" },
        { type: "claude", baseUrl: "https://api.minimax.cn/anthropic/v1" },
      ),
    ).toBe(true);
    expect(
      isImageCapableModel(
        { modelId: "glm-image" },
        { type: "claude", baseUrl: "https://open.bigmodel.cn/api/anthropic" },
      ),
    ).toBe(true);
    // 含 image 字样的嵌入/重排模型不得被误判为生图模型
    expect(isImageCapableModel({ modelId: "bge-reranker-image-v2" }, { type: "openai" })).toBe(false);
    // 历史备份残留的模型内置 tools:[{type:"image_generation"}] 不得把纯聊天模型误判为生图模型
    expect(
      isImageCapableModel(
        { modelId: "gpt-4.1", tools: [{ type: "image_generation" }] } as never,
        { type: "openai" },
      ),
    ).toBe(false);
    expect(inferOutputModalities("gpt-4o", { modalities: ["text", "image"] })).toEqual(["TEXT"]);
  });

  test("Google 协议双轨分流: Gemini Native Image 走 generateContent 并支持多图参考编辑，Imagen 走 predict 纯文生图", () => {
    const googleProvider = { type: "google", baseUrl: "https://generativelanguage.googleapis.com/v1beta" };

    const geminiFlash = resolveImageModelCapability(googleProvider, { modelId: "gemini-2.5-flash-image" });
    expect(geminiFlash.dialect).toBe("google_gemini_content");
    expect(geminiFlash.canEdit).toBe(true);
    expect(geminiFlash.maxReferenceImages).toBeGreaterThanOrEqual(4);
    expect(geminiFlash.nativeBatchLimit).toBe(1);
    expect(geminiFlash.aspectRatios).toContain("21:9");

    const gemini3Pro = resolveImageModelCapability(googleProvider, { modelId: "gemini-3-pro-image-preview" });
    expect(gemini3Pro.dialect).toBe("google_gemini_content");
    expect(gemini3Pro.resolutions).toEqual(["1K", "2K", "4K"]);
    expect(gemini3Pro.maxReferenceImages).toBe(14);

    // 用户在 Gemini 供应商里切到 OpenAI 兼容格式(/v1beta/openai)时，Gemini Native Image 依然自愈路由回 google_gemini_content
    const googleOpenAICompat = {
      type: "openai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    };
    const healedGemini = resolveImageModelCapability(googleOpenAICompat, {
      modelId: "gemini-nano-banana-2.1",
    });
    expect(healedGemini.dialect).toBe("google_gemini_content");
    expect(healedGemini.resolutions).toEqual(["1K", "2K", "4K"]);
    expect(healedGemini.backgrounds).toEqual([]);
  });

  test("OpenRouter 双轨分流: Gemini/GPT-5 多模态模型走 chat_modalities，Flux/Seedream 走 openrouter_images", () => {
    const openRouter = { type: "openai", baseUrl: "https://openrouter.ai/api/v1" };

    const orGemini = resolveImageModelCapability(openRouter, { modelId: "google/gemini-3-pro-image-preview" });
    expect(orGemini.dialect).toBe("openrouter_chat_modalities");
    expect(orGemini.canEdit).toBe(true);
    expect(orGemini.resolutions).toEqual(["1K", "2K", "4K"]);

    const orSeedream = resolveImageModelCapability(openRouter, { modelId: "bytedance-seed/seedream-4.5" });
    expect(orSeedream.dialect).toBe("openrouter_images");
    expect(orSeedream.canEdit).toBe(true);
    expect(orSeedream.canSeed).toBe(true);
  });

  test("OpenAI 家族精细区分: DALL-E 3 专属 1792x1024 且禁编辑/单次 n=1；GPT-Image 支持透明背景、遮罩与 16 张参考图", () => {
    const openai = { type: "openai", baseUrl: "https://api.openai.com/v1" };

    const dalle3 = resolveImageModelCapability(openai, { modelId: "dall-e-3" });
    expect(dalle3.dialect).toBe("openai_dalle3");
    expect(dalle3.canEdit).toBe(false);
    expect(dalle3.nativeBatchLimit).toBe(1);
    expect(dalle3.styles).toEqual(["vivid", "natural"]);
    expect(resolveDialectPixelSize("openai_dalle3", "landscape")).toBe("1792x1024");
    expect(resolveDialectPixelSize("openai_dalle3", "portrait")).toBe("1024x1792");

    const gptImage = resolveImageModelCapability(openai, { modelId: "gpt-image-1.5" });
    expect(gptImage.dialect).toBe("openai_gpt_image");
    expect(gptImage.canEdit).toBe(true);
    expect(gptImage.canMask).toBe(true);
    expect(gptImage.maxReferenceImages).toBe(16);
    expect(gptImage.backgrounds).toEqual(["auto", "opaque", "transparent"]);
    expect(resolveDialectPixelSize("openai_gpt_image", "16:9")).toBe("1536x1024");
    // OpenAI 官方约束: background=transparent 时 outputFormat 不得为 jpeg，自动纠偏为 png
    expect(
      sanitizeParamsForCapability(
        { background: "transparent", outputFormat: "jpeg" },
        gptImage,
      ).outputFormat,
    ).toBe("png");
  });

  test("火山 Seedream / 硅基流动 / 智谱 CogView / 阿里百炼 / Grok 协议方言与参数清洗", () => {
    const ark = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
      { modelId: "doubao-seedream-4-5-251128" },
    );
    expect(ark.dialect).toBe("volcengine_ark");
    expect(ark.canEdit).toBe(true);
    // Seedream 4.5 官方像素下限 >= 2K，自动收窄档位防止 1K 400 报错
    expect(ark.resolutions).toEqual(["2K", "4K"]);
    expect(
      resolveDialectPixelSize("volcengine_ark", "16:9", "2K", "doubao-seedream-4-5-251128"),
    ).toBe("2560x1440");

    const sf = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
      { modelId: "Qwen/Qwen-Image-Edit-2509" },
    );
    expect(sf.dialect).toBe("siliconflow");
    expect(sf.canEdit).toBe(true);
    expect(sf.requiresReferenceImages).toBe(true);
    expect(sf.maxReferenceImages).toBe(3);
    expect(sf.canNegativePrompt).toBe(true);
    expect(
      resolveDialectPixelSize("siliconflow", "auto", undefined, "Qwen/Qwen-Image-Edit"),
    ).toBe("");
    expect(
      resolveDialectPixelSize("siliconflow", "3:4", undefined, "Kwai-Kolors/Kolors"),
    ).toBe("960x1280");

    const glmImage = resolveImageModelCapability(
      { type: "claude", baseUrl: "https://open.bigmodel.cn/api/anthropic" },
      { modelId: "glm-image" },
    );
    expect(glmImage.dialect).toBe("zhipu_cogview");
    expect(glmImage.qualities).toEqual(["hd"]);
    expect(resolveDialectPixelSize("zhipu_cogview", "16:9", undefined, "glm-image")).toBe(
      "1728x960",
    );

    const minimax = resolveImageModelCapability(
      { type: "claude", baseUrl: "https://api.minimax.cn/anthropic/v1" },
      { modelId: "image-01" },
    );
    expect(minimax.dialect).toBe("minimax_native");
    expect(minimax.canEdit).toBe(true);
    expect(minimax.maxReferenceImages).toBe(1);

    const cogview = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
      { modelId: "cogview-4" },
    );
    expect(cogview.dialect).toBe("zhipu_cogview");
    expect(resolveDialectPixelSize("zhipu_cogview", "16:9", "1K")).toBe("1344x768");

    const dashscope = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://dashscope.aliyuncs.com/api/v1" },
      { modelId: "qwen-image" },
    );
    expect(dashscope.dialect).toBe("dashscope_native");
    expect(resolveDialectPixelSize("dashscope_native", "16:9", "2K")).toBe("1664*928");

    // 切换模型时自动剥离旧模型专有参数
    const dirtyParams = {
      aspectRatio: "landscape",
      resolution: "4K" as const,
      quality: "high" as const,
      background: "transparent" as const,
      style: "vivid" as const,
      negativePrompt: "blurry, watermark",
      seed: 42,
    };
    expect(normalizeImageAspectRatio("landscape")).toBe("16:9");
    const sanitizedForDalle3 = sanitizeParamsForCapability(dirtyParams, resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.openai.com/v1" },
      { modelId: "dall-e-3" },
    ));
    expect(sanitizedForDalle3).toEqual({
      aspectRatio: "16:9",
      quality: "standard",
      style: "vivid",
    });
  });
});
