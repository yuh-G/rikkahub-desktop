// media/image-capabilities.ts — 纯浏览器安全(零 node: / bun: 依赖)的生图模型识别、协议方言路由与动态参数契约引擎
// 供 pc-server(media/image-gen.ts、provider/test/image)与 web-ui(经 @server/media/image-capabilities)同源复用：
// 1. 自动识别官方供应商、订阅通道与未知第三方中转站下的生图/改图模型(含 Seedream / CogView / Kolors / Qwen-Image / Wanx / Flux / Imagen / Gemini Native Image / Nano Banana / GPT-Image / Grok 等)；
// 2. 按「供应商端点 × 模型家族」推导精确协议方言与合法参数集(画幅比例、分辨率档位、画质、透明背景、风格、反向提示词、随机种子、参考图上限与涂抹遮罩支持)，前端据此动态渲染控件，后端据此编码请求体，彻底消除 400 参数报错与能力错配。

export type ImageAspectRatio =
  | "auto"
  | "1:1"
  | "16:9"
  | "9:16"
  | "4:3"
  | "3:4"
  | "3:2"
  | "2:3"
  | "21:9";

export type ImageResolutionTier = "1K" | "2K" | "4K";
export type ImageQualityOption = "auto" | "standard" | "hd" | "low" | "medium" | "high";
export type ImageBackgroundOption = "auto" | "opaque" | "transparent";
export type ImageStyleOption = "vivid" | "natural";
export type ImageOutputFormat = "png" | "jpeg" | "webp";

export type ImageProtocolDialect =
  | "google_gemini_content"
  | "google_imagen_predict"
  | "openrouter_chat_modalities"
  | "openrouter_images"
  | "openai_gpt_image"
  | "openai_dalle3"
  | "openai_dalle2"
  | "xai_grok"
  | "volcengine_ark"
  | "siliconflow"
  | "zhipu_cogview"
  | "dashscope_native"
  | "openai_compatible";

export interface ImageProviderLike {
  id?: string;
  name?: string;
  type?: string;
  baseUrl?: string;
  oauthFlow?: string;
  oauthStatus?: { chatCapable?: boolean } | null;
  enabled?: boolean;
}

export interface ImageModelLike {
  id?: string;
  modelId: string;
  displayName?: string;
  type?: string;
  inputModalities?: readonly string[];
  outputModalities?: readonly string[];
  tools?: readonly unknown[];
}

export interface ImageGenerationParams {
  aspectRatio?: string;
  resolution?: ImageResolutionTier;
  quality?: ImageQualityOption;
  background?: ImageBackgroundOption;
  style?: ImageStyleOption;
  outputFormat?: ImageOutputFormat;
  negativePrompt?: string;
  seed?: number | null;
}

export interface ImageModelCapabilitySpec {
  dialect: ImageProtocolDialect;
  aspectRatios: readonly ImageAspectRatio[];
  defaultAspectRatio: ImageAspectRatio;
  resolutions: readonly ImageResolutionTier[];
  defaultResolution?: ImageResolutionTier;
  qualities: readonly ImageQualityOption[];
  defaultQuality?: ImageQualityOption;
  backgrounds: readonly ImageBackgroundOption[];
  defaultBackground?: ImageBackgroundOption;
  styles: readonly ImageStyleOption[];
  defaultStyle?: ImageStyleOption;
  outputFormats: readonly ImageOutputFormat[];
  defaultOutputFormat?: ImageOutputFormat;
  maxCount: number;
  /** 单次上游 HTTP 请求原生支持的出图张数上限(若小于用户选择的 count,后端自动并发拆单聚合)。 */
  nativeBatchLimit: number;
  canEdit: boolean;
  maxReferenceImages: number;
  canMask: boolean;
  canNegativePrompt: boolean;
  canSeed: boolean;
}

/**
 * 覆盖国内外主流文生图/多模态生图家族的精确模型 ID 识别正则。
 * 注意避免误匹配纯视觉理解模型(vision / vl / pixtral / llava)。
 */
export const IMAGE_GENERATION_MODEL_ID_RE =
  /(?:dall-?e|gpt-image|chatgpt-image|(?:^|[-_/:.])imagen(?:$|[-_.\d])|gemini-[^/\s]*image|nano-?banana|(?:^|[-_/:.])flux(?:$|[-_.\d])|stable-diffusion|(?:^|[-_/:.])(?:sdxl|sd3(?:\.\d)?)(?:$|[-_.\d])|seedream|cogview|glm-image|qwen-image|(?:^|[-_/:.])wanx?(?:$|[-_.\d]|2\.\d-(?:t2i|i2i|image))|kolors|ideogram|recraft|midjourney|grok-[^/\s]*image|grok-imagine|(?:^|[-_/:.])(?:hy-image|hunyuan-image|hunyuan-dit|image-01|mai-image)(?:$|[-_.\d])|janus-pro|hidream|luma-photon|playground-v\d|riverflow)/i;

export function parseProviderHostname(baseUrl?: string | null): string {
  const raw = String(baseUrl ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(`https://${raw}`);
    return parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

export function normalizeImageAspectRatio(raw?: string | null): ImageAspectRatio {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v || v === "square" || v === "1:1") return "1:1";
  if (v === "landscape" || v === "16:9") return "16:9";
  if (v === "portrait" || v === "9:16") return "9:16";
  if (v === "auto") return "auto";
  if (v === "4:3" || v === "3:4" || v === "3:2" || v === "2:3" || v === "21:9") {
    return v;
  }
  return "1:1";
}

export function aspectRatioNumericValue(ratio: ImageAspectRatio): number {
  switch (ratio) {
    case "16:9":
      return 16 / 9;
    case "9:16":
      return 9 / 16;
    case "4:3":
      return 4 / 3;
    case "3:4":
      return 3 / 4;
    case "3:2":
      return 3 / 2;
    case "2:3":
      return 2 / 3;
    case "21:9":
      return 21 / 9;
    case "1:1":
    case "auto":
    default:
      return 1;
  }
}

export function isImageCapableModel(
  model: ImageModelLike | null | undefined,
  provider?: ImageProviderLike | null,
): boolean {
  if (!model || !model.modelId) return false;
  const providerType = String(provider?.type ?? "").trim().toLowerCase();
  // Anthropic 原生协议无生图端点
  if (providerType === "anthropic" || provider?.oauthFlow === "anthropic") {
    return false;
  }
  if (String(model.type ?? "").toUpperCase() === "IMAGE") return true;
  if (
    Array.isArray(model.outputModalities) &&
    model.outputModalities.some((m) => String(m).toUpperCase() === "IMAGE")
  ) {
    return true;
  }
  if (
    Array.isArray(model.tools) &&
    model.tools.some((tool) => {
      if (!tool || typeof tool !== "object") return false;
      return String((tool as { type?: unknown }).type ?? "").toLowerCase() === "image_generation";
    })
  ) {
    return true;
  }
  return IMAGE_GENERATION_MODEL_ID_RE.test(model.modelId);
}

const STANDARD_WIDE_RATIOS: readonly ImageAspectRatio[] = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
];

const DALLE3_RATIOS: readonly ImageAspectRatio[] = ["1:1", "16:9", "9:16"];
const IMAGEN_RATIOS: readonly ImageAspectRatio[] = ["1:1", "16:9", "9:16", "4:3", "3:4"];
const COGVIEW_RATIOS: readonly ImageAspectRatio[] = ["1:1", "16:9", "9:16", "4:3", "3:4"];

function isGeminiNativeImageModelId(lowerId: string): boolean {
  return (
    /gemini-[^/\s]*image|nano-?banana/i.test(lowerId) &&
    !/(?:^|[-_/:.])imagen(?:$|[-_.\d])/i.test(lowerId)
  );
}

function isImagenModelId(lowerId: string): boolean {
  return /(?:^|[-_/:.])imagen(?:$|[-_.\d])/i.test(lowerId);
}

function isGptImageModelId(lowerId: string): boolean {
  return /(?:gpt-image|chatgpt-image|gpt-5[^/\s]*image)/i.test(lowerId);
}

function isDalle3ModelId(lowerId: string): boolean {
  return /dall-?e-?3/i.test(lowerId);
}

function isDalle2ModelId(lowerId: string): boolean {
  return /dall-?e-?2/i.test(lowerId);
}

function isGrokImageModelOrHost(host: string, lowerId: string): boolean {
  return host === "x.ai" || host.endsWith(".x.ai") || /grok/i.test(lowerId);
}

function isSeedreamModelId(lowerId: string): boolean {
  return /seedream/i.test(lowerId);
}

function isCogviewModelId(lowerId: string): boolean {
  return /cogview|glm-image/i.test(lowerId);
}

function isFluxEditCapableModelId(lowerId: string): boolean {
  return /kontext|flux-2|fill|redux|canny|depth|edit/i.test(lowerId);
}

export function resolveImageModelCapability(
  provider: ImageProviderLike | null | undefined,
  model: ImageModelLike | null | undefined,
): ImageModelCapabilitySpec {
  const providerType = String(provider?.type ?? "openai").trim().toLowerCase();
  const host = parseProviderHostname(provider?.baseUrl);
  const rawModelId = String(model?.modelId ?? "").trim();
  const lowerId = rawModelId.toLowerCase();

  // 1. Google 原生协议通道 (Gemini Native :generateContent vs Imagen :predict)
  if (providerType === "google") {
    if (isImagenModelId(lowerId)) {
      const isImagen4Ultra = /ultra/i.test(lowerId);
      return {
        dialect: "google_imagen_predict",
        aspectRatios: IMAGEN_RATIOS,
        defaultAspectRatio: "1:1",
        resolutions: /imagen-4/i.test(lowerId) ? ["1K", "2K"] : [],
        defaultResolution: /imagen-4/i.test(lowerId) ? "1K" : undefined,
        qualities: [],
        backgrounds: [],
        styles: [],
        outputFormats: [],
        maxCount: 4,
        nativeBatchLimit: isImagen4Ultra ? 1 : 4,
        canEdit: false,
        maxReferenceImages: 0,
        canMask: false,
        canNegativePrompt: false,
        canSeed: false,
      };
    }

    const supportsHighRes = /gemini-3|nano-?banana-(?:pro|2|3)/i.test(lowerId);
    const isNanoBanana3 = /nano-?banana-3/i.test(lowerId);
    return {
      dialect: "google_gemini_content",
      aspectRatios: ["auto", ...STANDARD_WIDE_RATIOS],
      defaultAspectRatio: "1:1",
      resolutions: supportsHighRes ? ["1K", "2K", "4K"] : [],
      defaultResolution: supportsHighRes ? "1K" : undefined,
      qualities: [],
      backgrounds: isNanoBanana3 ? ["auto", "opaque", "transparent"] : [],
      defaultBackground: isNanoBanana3 ? "auto" : undefined,
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1, // generateContent 单次产出一张,多张由后端并发聚合
      canEdit: true,
      maxReferenceImages: supportsHighRes ? 14 : 4,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 2. OpenRouter 双轨协议:多模态对话生图(Gemini/GPT-5 Image)走 /chat/completions modalities;专用生图模型走 /images/generations
  if (host === "openrouter.ai") {
    if (isGeminiNativeImageModelId(lowerId) || /openai\/gpt-5|chatgpt-4o/i.test(lowerId)) {
      const supportsHighRes = /gemini-3|nano-?banana-(?:pro|2|3)/i.test(lowerId);
      return {
        dialect: "openrouter_chat_modalities",
        aspectRatios: ["auto", ...STANDARD_WIDE_RATIOS],
        defaultAspectRatio: "1:1",
        resolutions: supportsHighRes ? ["1K", "2K", "4K"] : ["1K"],
        defaultResolution: "1K",
        qualities: [],
        backgrounds: [],
        styles: [],
        outputFormats: [],
        maxCount: 4,
        nativeBatchLimit: 1,
        canEdit: true,
        maxReferenceImages: 8,
        canMask: false,
        canNegativePrompt: false,
        canSeed: false,
      };
    }

    return {
      dialect: "openrouter_images",
      aspectRatios: ["auto", ...STANDARD_WIDE_RATIOS],
      defaultAspectRatio: "1:1",
      resolutions: ["1K", "2K"],
      defaultResolution: "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: isDalle3ModelId(lowerId) ? 1 : 4,
      canEdit: !isDalle3ModelId(lowerId) && !isImagenModelId(lowerId),
      maxReferenceImages: isDalle3ModelId(lowerId) || isImagenModelId(lowerId) ? 0 : 8,
      canMask: false,
      canNegativePrompt: false,
      canSeed: true,
    };
  }

  // 3. xAI / Grok (严禁发送 size 字段，改发 aspect_ratio + JSON 编辑端点)
  if (isGrokImageModelOrHost(host, lowerId)) {
    return {
      dialect: "xai_grok",
      aspectRatios: ["auto", ...STANDARD_WIDE_RATIOS],
      defaultAspectRatio: "1:1",
      resolutions: [],
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 4,
      canEdit: host === "x.ai" || host.endsWith(".x.ai"),
      maxReferenceImages: host === "x.ai" || host.endsWith(".x.ai") ? 4 : 0,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 4. 硅基流动 SiliconFlow (image_size / batch_size / negative_prompt / seed / images[] 响应)
  if (host === "siliconflow.cn" || host.endsWith(".siliconflow.cn") || host === "siliconflow.com" || host.endsWith(".siliconflow.com")) {
    const canEditModel = /edit|kontext|kolors|i2i/i.test(lowerId);
    const maxRefs = /qwen-image-edit/i.test(lowerId) ? 3 : canEditModel ? 1 : 0;
    return {
      dialect: "siliconflow",
      aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
      defaultAspectRatio: "1:1",
      resolutions: /qwen-image|flux/i.test(lowerId) ? ["1K", "2K"] : [],
      defaultResolution: /qwen-image|flux/i.test(lowerId) ? "1K" : undefined,
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: /flux/i.test(lowerId) ? 1 : 4,
      canEdit: canEditModel,
      maxReferenceImages: maxRefs,
      canMask: false,
      canNegativePrompt: true,
      canSeed: true,
    };
  }

  // 5. 火山方舟 Volcengine Ark / 豆包 Seedream (JSON /images/generations + image 参考图字段, 无 /images/edits)
  if (host.endsWith(".volces.com") || host === "volces.com" || isSeedreamModelId(lowerId)) {
    const isSeedream4Plus = /seedream-[45]/i.test(lowerId);
    return {
      dialect: "volcengine_ark",
      aspectRatios: STANDARD_WIDE_RATIOS,
      defaultAspectRatio: "1:1",
      resolutions: isSeedream4Plus ? ["1K", "2K", "4K"] : ["1K", "2K"],
      defaultResolution: isSeedream4Plus ? "2K" : "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1, // Seedream 单请求默认单张,并发拆单最稳且兼容第三方聚合网关
      canEdit: true,
      maxReferenceImages: isSeedream4Plus ? 6 : 1,
      canMask: false,
      canNegativePrompt: false,
      canSeed: true,
    };
  }

  // 6. 智谱 BigModel / CogView-3 / CogView-4 / GLM-Image
  if (host.endsWith("bigmodel.cn") || isCogviewModelId(lowerId)) {
    const isCogview4 = /cogview-4|glm-image/i.test(lowerId);
    return {
      dialect: "zhipu_cogview",
      aspectRatios: COGVIEW_RATIOS,
      defaultAspectRatio: "1:1",
      resolutions: isCogview4 ? ["1K", "2K"] : [],
      defaultResolution: isCogview4 ? "1K" : undefined,
      qualities: isCogview4 ? ["standard", "hd"] : [],
      defaultQuality: isCogview4 ? "standard" : undefined,
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1,
      canEdit: false,
      maxReferenceImages: 0,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 7. 阿里云百炼 DashScope 原生多模态生图端点 (非 compatible-mode 时走 multimodal-generation)
  if (
    (host.endsWith("aliyuncs.com") && !String(provider?.baseUrl ?? "").includes("compatible-mode")) ||
    (host.endsWith("aliyuncs.com") && /qwen-image|wanx|wan2/i.test(lowerId))
  ) {
    const canEditModel = /qwen-image|i2i|edit/i.test(lowerId);
    return {
      dialect: "dashscope_native",
      aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
      defaultAspectRatio: "1:1",
      resolutions: ["1K", "2K"],
      defaultResolution: "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1,
      canEdit: canEditModel,
      maxReferenceImages: canEditModel ? 3 : 0,
      canMask: false,
      canNegativePrompt: true,
      canSeed: true,
    };
  }

  // 8. DALL·E 3 (单请求强制 n=1，专属 1024/1792 尺寸表，支持 quality 与 style，不支持参考图编辑)
  if (isDalle3ModelId(lowerId)) {
    return {
      dialect: "openai_dalle3",
      aspectRatios: DALLE3_RATIOS,
      defaultAspectRatio: "1:1",
      resolutions: [],
      qualities: ["standard", "hd"],
      defaultQuality: "standard",
      backgrounds: [],
      styles: ["vivid", "natural"],
      defaultStyle: "vivid",
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1,
      canEdit: false,
      maxReferenceImages: 0,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 9. DALL·E 2
  if (isDalle2ModelId(lowerId)) {
    return {
      dialect: "openai_dalle2",
      aspectRatios: ["1:1"],
      defaultAspectRatio: "1:1",
      resolutions: [],
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 4,
      canEdit: true,
      maxReferenceImages: 1,
      canMask: true,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 10. OpenAI GPT-Image 家族 (gpt-image-1 / 1.5 / 2 — 禁传 response_format，支持透明背景、质量档位、多参考图与遮罩重绘)
  if (isGptImageModelId(lowerId) || rawModelId === "auto") {
    return {
      dialect: "openai_gpt_image",
      aspectRatios: ["1:1", "16:9", "9:16", "3:2", "2:3", "auto"],
      defaultAspectRatio: "1:1",
      resolutions: [],
      qualities: ["auto", "high", "medium", "low"],
      defaultQuality: "auto",
      backgrounds: ["auto", "opaque", "transparent"],
      defaultBackground: "auto",
      styles: [],
      outputFormats: ["png", "webp", "jpeg"],
      defaultOutputFormat: "png",
      maxCount: 4,
      nativeBatchLimit: 4,
      canEdit: true,
      maxReferenceImages: 16,
      canMask: true,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 11. 第三方 OpenAI 兼容网关上的 Gemini Native Image (如 NewAPI / OneAPI 中转 gemini-2.5-flash-image / gemini-3-pro-image)
  if (isGeminiNativeImageModelId(lowerId)) {
    return {
      dialect: "openai_compatible",
      aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
      defaultAspectRatio: "1:1",
      resolutions: ["1K", "2K"],
      defaultResolution: "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1,
      canEdit: true,
      maxReferenceImages: 8,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 12. 通用 OpenAI 兼容端点 (/images/generations + /images/edits, 兼容 Flux / SD / Kolors / Qwen-Image 中转)
  const isPureT2IFluxOrImagen =
    isImagenModelId(lowerId) || (/flux/i.test(lowerId) && !isFluxEditCapableModelId(lowerId));
  const supportsDiffusionExtras = /flux|stable-diffusion|sdxl|sd3|kolors|qwen-image|wanx|ideogram/i.test(lowerId);
  return {
    dialect: "openai_compatible",
    aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
    defaultAspectRatio: "1:1",
    resolutions: supportsDiffusionExtras ? ["1K", "2K"] : [],
    defaultResolution: supportsDiffusionExtras ? "1K" : undefined,
    qualities: [],
    backgrounds: [],
    styles: [],
    outputFormats: [],
    maxCount: 4,
    nativeBatchLimit: isPureT2IFluxOrImagen ? 1 : 4,
    canEdit: !isPureT2IFluxOrImagen,
    maxReferenceImages: isPureT2IFluxOrImagen ? 0 : 8,
    canMask: !isPureT2IFluxOrImagen && !supportsDiffusionExtras,
    canNegativePrompt: supportsDiffusionExtras,
    canSeed: supportsDiffusionExtras,
  };
}

/**
 * 将抽象画幅比例与分辨率档位解析为对应方言严格合法的像素尺寸字符串(`WxH` 或 DashScope `W*H` 或 `"auto"`)。
 */
export function resolveDialectPixelSize(
  dialect: ImageProtocolDialect,
  rawAspectRatio?: string | null,
  resolution?: ImageResolutionTier,
): string {
  const ratio = normalizeImageAspectRatio(rawAspectRatio);
  if (ratio === "auto") return "auto";

  if (dialect === "openai_dalle3") {
    if (ratio === "16:9" || ratio === "4:3" || ratio === "3:2" || ratio === "21:9") return "1792x1024";
    if (ratio === "9:16" || ratio === "3:4" || ratio === "2:3") return "1024x1792";
    return "1024x1024";
  }

  if (dialect === "openai_dalle2") {
    return "1024x1024";
  }

  if (dialect === "openai_gpt_image") {
    // OpenAI GPT-Image 严格仅接受 1024x1024 / 1536x1024 / 1024x1536 / auto
    if (ratio === "16:9" || ratio === "4:3" || ratio === "3:2" || ratio === "21:9") return "1536x1024";
    if (ratio === "9:16" || ratio === "3:4" || ratio === "2:3") return "1024x1536";
    return "1024x1024";
  }

  if (dialect === "zhipu_cogview") {
    const hi = resolution === "2K";
    switch (ratio) {
      case "16:9":
      case "21:9":
        return hi ? "1440x720" : "1344x768";
      case "9:16":
        return hi ? "720x1440" : "768x1344";
      case "4:3":
      case "3:2":
        return "1152x864";
      case "3:4":
      case "2:3":
        return "864x1152";
      case "1:1":
      default:
        return hi ? "1440x1440" : "1024x1024";
    }
  }

  if (dialect === "dashscope_native") {
    const hi = resolution === "2K";
    switch (ratio) {
      case "16:9":
      case "21:9":
        return hi ? "1664*928" : "1280*720";
      case "9:16":
        return hi ? "928*1664" : "720*1280";
      case "4:3":
      case "3:2":
        return hi ? "1472*1140" : "1024*768";
      case "3:4":
      case "2:3":
        return hi ? "1140*1472" : "768*1024";
      case "1:1":
      default:
        return hi ? "1328*1328" : "1024*1024";
    }
  }

  // Volcengine Seedream / SiliconFlow / OpenRouter / 通用高分辨率像素表(严格 64 倍数对齐扩散模型潜空间)
  const scale = resolution === "4K" ? 2 : resolution === "2K" ? 1.5 : 1;
  const align64 = (n: number) => Math.max(512, Math.round(n / 64) * 64);
  const baseTable: Record<Exclude<ImageAspectRatio, "auto">, [number, number]> = {
    "1:1": [1024, 1024],
    "16:9": [1344, 768],
    "9:16": [768, 1344],
    "4:3": [1152, 896],
    "3:4": [896, 1152],
    "3:2": [1216, 832],
    "2:3": [832, 1216],
    "21:9": [1536, 640],
  };
  const [bw, bh] = baseTable[ratio] ?? [1024, 1024];
  // OpenAI 兼容网关若未指定高分档位，16:9 / 9:16 保持经典的 1536x1024 / 1024x1536 兼容主流代理
  if (dialect === "openai_compatible" && (!resolution || resolution === "1K")) {
    if (ratio === "16:9") return "1536x1024";
    if (ratio === "9:16") return "1024x1536";
  }
  return `${align64(bw * scale)}x${align64(bh * scale)}`;
}

/**
 * 按当前模型能力规范清洗生成参数：切换模型后自动剔除旧模型不支持的残留参数，回落到合法默认值。
 */
export function sanitizeParamsForCapability(
  raw: ImageGenerationParams,
  cap: ImageModelCapabilitySpec,
): Required<Pick<ImageGenerationParams, "aspectRatio">> & Omit<ImageGenerationParams, "aspectRatio"> {
  const normalizedRatio = normalizeImageAspectRatio(raw.aspectRatio);
  const aspectRatio = cap.aspectRatios.includes(normalizedRatio)
    ? normalizedRatio
    : cap.defaultAspectRatio;

  const resolution =
    cap.resolutions.length > 0
      ? raw.resolution && cap.resolutions.includes(raw.resolution)
        ? raw.resolution
        : cap.defaultResolution
      : undefined;

  const quality =
    cap.qualities.length > 0
      ? raw.quality && cap.qualities.includes(raw.quality)
        ? raw.quality
        : cap.defaultQuality
      : undefined;

  const background =
    cap.backgrounds.length > 0
      ? raw.background && cap.backgrounds.includes(raw.background)
        ? raw.background
        : cap.defaultBackground
      : undefined;

  const style =
    cap.styles.length > 0
      ? raw.style && cap.styles.includes(raw.style)
        ? raw.style
        : cap.defaultStyle
      : undefined;

  const outputFormat =
    cap.outputFormats.length > 0
      ? raw.outputFormat && cap.outputFormats.includes(raw.outputFormat)
        ? raw.outputFormat
        : cap.defaultOutputFormat
      : undefined;

  const negativePrompt =
    cap.canNegativePrompt && typeof raw.negativePrompt === "string" && raw.negativePrompt.trim()
      ? raw.negativePrompt.trim()
      : undefined;

  const seed =
    cap.canSeed && typeof raw.seed === "number" && Number.isFinite(raw.seed) && raw.seed >= 0
      ? Math.floor(raw.seed)
      : undefined;

  return {
    aspectRatio,
    ...(resolution ? { resolution } : {}),
    ...(quality ? { quality } : {}),
    ...(background ? { background } : {}),
    ...(style ? { style } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    ...(negativePrompt ? { negativePrompt } : {}),
    ...(seed !== undefined ? { seed } : {}),
  };
}
