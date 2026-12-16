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

    // Anthropic 原生协议供应商不暴露生图
    expect(isImageCapableModel({ modelId: "gpt-image-1", type: "IMAGE" }, { type: "anthropic" })).toBe(false);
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

    const imagen4 = resolveImageModelCapability(googleProvider, { modelId: "imagen-4.0-generate-001" });
    expect(imagen4.dialect).toBe("google_imagen_predict");
    expect(imagen4.canEdit).toBe(false);
    expect(imagen4.maxReferenceImages).toBe(0);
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
  });

  test("火山 Seedream / 硅基流动 / 智谱 CogView / 阿里百炼 / Grok 协议方言与参数清洗", () => {
    const ark = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
      { modelId: "doubao-seedream-4-5-251128" },
    );
    expect(ark.dialect).toBe("volcengine_ark");
    expect(ark.canEdit).toBe(true);
    expect(ark.resolutions).toEqual(["1K", "2K", "4K"]);

    const sf = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
      { modelId: "Qwen/Qwen-Image-Edit-2509" },
    );
    expect(sf.dialect).toBe("siliconflow");
    expect(sf.canEdit).toBe(true);
    expect(sf.maxReferenceImages).toBe(3);
    expect(sf.canNegativePrompt).toBe(true);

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
