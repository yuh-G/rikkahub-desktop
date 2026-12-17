// media/image-capabilities.ts — 纯浏览器安全(零 node: / bun: 依赖)的生图模型识别、协议方言路由与动态参数契约引擎
// 供 pc-server(media/image-gen.ts、provider/test/image)与 web-ui(经 @server/media/image-capabilities)同源复用：
// 1. 自动识别官方供应商、多协议切换态(如 Anthropic 聊天格式下的 MiniMax / 智谱 / 火山 / 百炼)与第三方中转站下的生图/改图模型；
// 2. 严格对齐 2026 各厂商官方 API 文档推导协议方言与合法参数集(画幅比例、分辨率档位、画质、透明背景、输出格式、风格、反向提示词、随机种子、参考图上限、纯改图模型必填参考图守卫与涂抹遮罩支持)。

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
  | "minimax_native"
  | "openai_compatible";

export interface ImageProviderLike {
  id?: string;
  name?: string;
  type?: string;
  baseUrl?: string;
  authMode?: string;
  oauthFlow?: string;
  oauth?: { flow?: string | null } | null;
  oauthStatus?: { flow?: string | null; chatCapable?: boolean } | null;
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
  providerOverwrite?: {
    type?: string;
    baseUrl?: string;
  } | null;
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
  /** 是否为专用改图模型(如 Qwen-Image-Edit / Wanx-ImageEdit / Seedream-I2I)：无参考图时禁止空跑文生图。 */
  requiresReferenceImages?: boolean;
  maxReferenceImages: number;
  canMask: boolean;
  canNegativePrompt: boolean;
  canSeed: boolean;
}

/**
 * 覆盖国内外主流文生图/多模态生图家族的精确模型 ID 识别正则。
 * 注意避免误匹配纯视觉理解模型(vision / vl / pixtral / llava)或向量/重排模型。
 */
export const IMAGE_GENERATION_MODEL_ID_RE =
  /(?:dall-?e|gpt-image|chatgpt-image|gpt-4o-image|chatgpt-4o-image|sora[_-]image|(?:^|[-_/:.])imagen(?:$|[-_.\d])|gemini-[^/\s]*image|nano-?banana|(?:^|[-_/:.])flux(?:$|[-_.\d])|stable-diffusion|(?:^|[-_/:.])(?:sdxl|sd3(?:\.\d)?)(?:$|[-_.\d])|seedream|cogview|glm-image|qwen-image|(?:^|[-_/:.])wanx?(?:$|[-_.\d]|2\.\d-(?:t2i|i2i|image))|kolors|ideogram|recraft|midjourney|grok-[^/\s]*image|grok-imagine|(?:^|[-_/:.])(?:hy-image|hunyuan-image|hunyuan-dit|image-01|mai-image)(?:$|[-_.\d])|janus-pro|hidream|luma-photon|playground-v\d|riverflow)/i;

const NON_IMAGE_EMBED_OR_AUDIO_RE =
  /(?:^|[-_/:.])(?:bge-|rerank|embed|embedding|clip-|siglip|whisper|tts|speech|transcribe|moderation)(?:$|[-_.\d])/i;

/** 不具备生图端点的纯聊天/代码订阅 OAuth flow 集合。 */
const NON_IMAGE_OAUTH_FLOWS = new Set([
  "anthropic",
  "openai-codex",
  "github-copilot",
  "kimi-coding",
]);

export function resolveEffectiveImageProvider(
  provider?: ImageProviderLike | null,
  model?: ImageModelLike | null,
): ImageProviderLike {
  const base = provider ?? {};
  const overwrite = model?.providerOverwrite;
  if (!overwrite || typeof overwrite !== "object") return base;
  return {
    ...base,
    ...(overwrite.type ? { type: overwrite.type } : {}),
    ...(overwrite.baseUrl ? { baseUrl: overwrite.baseUrl } : {}),
  };
}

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
  const effProvider = resolveEffectiveImageProvider(provider, model);
  const host = parseProviderHostname(effProvider.baseUrl);
  const oauthFlow = String(
    effProvider.oauth?.flow ?? effProvider.oauthStatus?.flow ?? effProvider.oauthFlow ?? "",
  )
    .trim()
    .toLowerCase();

  // Anthropic 官方域名与不支持生图的订阅通道一律排除；
  // 注意不能仅凭 provider.type === "claude" 一刀切排除——MiniMax(默认即 claude 格式)、智谱、火山、百炼及多协议网关在切到 Anthropic 聊天格式时仍拥有各自的生图 API。
  if (
    host === "api.anthropic.com" ||
    host.endsWith(".anthropic.com") ||
    NON_IMAGE_OAUTH_FLOWS.has(oauthFlow)
  ) {
    return false;
  }

  if (NON_IMAGE_EMBED_OR_AUDIO_RE.test(model.modelId)) {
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

export type ImageModelPickSource = "override" | "scene_default" | "chat_model_fallback";

/**
 * 生图模型解析的单一权威口径（浏览器安全纯函数，服务端执行与前端卡片展示同源复用）：
 * 1. 显式覆盖 (`overrideModelId`)：画板局部选定 / 卡片原地选模型 / 连通性测试；优先启用中的供应商，找不到再放宽；
 * 2. 场景模型 (`sceneModelId`)：【设置 → 模型 → 场景模型 → 图像生成】，要求供应商启用；
 * 3. 主模型兜底 (`fallbackChatModelId`)：仅当它本身具备原生生图能力 (`isImageCapableModel`) 时借用。
 * 模型按内部 UUID 或上游 modelId 匹配；空值与 `auto` 视为未指定。
 */
export function pickImageGenerationModel<
  P extends ImageProviderLike & { models: readonly (ImageModelLike & { id: string })[] },
>(
  providers: readonly P[],
  options: {
    overrideModelId?: string | null;
    sceneModelId?: string | null;
    fallbackChatModelId?: string | null;
  },
): { provider: P; model: P["models"][number]; source: ImageModelPickSource } | null {
  const find = (wanted: string | null | undefined, requireEnabled: boolean, requireImageCapable: boolean) => {
    const trimmed = String(wanted ?? "").trim();
    if (!trimmed || trimmed === "auto") return null;
    for (const provider of providers) {
      if (requireEnabled && provider.enabled === false) continue;
      const model = provider.models.find((item) => item.id === trimmed || item.modelId === trimmed);
      if (!model) continue;
      if (requireImageCapable && !isImageCapableModel(model, provider)) continue;
      return { provider, model };
    }
    return null;
  };

  const override = find(options.overrideModelId, true, false) ?? find(options.overrideModelId, false, false);
  if (override) return { ...override, source: "override" };
  const scene = find(options.sceneModelId, true, false);
  if (scene) return { ...scene, source: "scene_default" };
  const chat = find(options.fallbackChatModelId, true, true);
  if (chat) return { ...chat, source: "chat_model_fallback" };
  return null;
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
const GLM_IMAGE_RATIOS: readonly ImageAspectRatio[] = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
];

function isGeminiNativeImageModelId(lowerId: string): boolean {
  return (
    /gemini-[^/\s]*image|nano-?banana/i.test(lowerId) &&
    !/(?:^|[-_/:.])imagen(?:$|[-_.\d])/i.test(lowerId)
  );
}

export function isMultimodalChatImageModelId(lowerId: string): boolean {
  return (
    isGeminiNativeImageModelId(lowerId) ||
    /(?:gpt-4o-image|chatgpt-4o-image|chatgpt-4o|sora[_-]image|openai\/gpt-5)/i.test(lowerId)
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

function isMiniMaxHost(host: string): boolean {
  return (
    host === "minimax.cn" ||
    host.endsWith(".minimax.cn") ||
    host === "minimax.io" ||
    host.endsWith(".minimax.io") ||
    host === "minimaxi.com" ||
    host.endsWith(".minimaxi.com") ||
    host === "minimax.chat" ||
    host.endsWith(".minimax.chat")
  );
}

function isSeedreamModelId(lowerId: string): boolean {
  return /seedream/i.test(lowerId);
}

function isCogviewModelId(lowerId: string): boolean {
  return /cogview|glm-image/i.test(lowerId);
}

function isFluxEditCapableModelId(lowerId: string): boolean {
  return /kontext|flux-2|fill|redux|canny|depth|edit|inpaint/i.test(lowerId);
}

function isDedicatedEditOnlyModelId(lowerId: string): boolean {
  return /(?:qwen-image-edit|imageedit|seedream-3[^/\s]*i2i|flux[^/\s]*(?:fill|inpaint|canny|depth))/i.test(
    lowerId,
  );
}

export function resolveImageModelCapability(
  provider: ImageProviderLike | null | undefined,
  model: ImageModelLike | null | undefined,
): ImageModelCapabilitySpec {
  const effProvider = resolveEffectiveImageProvider(provider, model);
  const providerType = String(effProvider.type ?? "openai").trim().toLowerCase();
  const host = parseProviderHostname(effProvider.baseUrl);
  const rawModelId = String(model?.modelId ?? "").trim();
  const lowerId = rawModelId.toLowerCase();

  // 1. Google 官方原生协议通道 (含用户在 Gemini 供应商里切到 OpenAI 兼容格式 /v1beta/openai 的自愈路由)
  if (providerType === "google" || host === "generativelanguage.googleapis.com") {
    if (isImagenModelId(lowerId)) {
      const isImagen4Ultra = /ultra/i.test(lowerId);
      const isImagen4 = /imagen-4/i.test(lowerId);
      return {
        dialect: "google_imagen_predict",
        aspectRatios: IMAGEN_RATIOS,
        defaultAspectRatio: "1:1",
        resolutions: isImagen4 ? ["1K", "2K"] : [],
        defaultResolution: isImagen4 ? "1K" : undefined,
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

    // 官方 Gemini Discovery v1beta Schema: ImageConfig 仅含 aspectRatio 与 imageSize(无 background 字段)
    const supportsHighRes = /gemini-3|nano-?banana-(?:pro|2|3)/i.test(lowerId);
    const isLite = /flash-lite-image|nano-?banana-2-lite/i.test(lowerId);
    return {
      dialect: "google_gemini_content",
      aspectRatios: ["auto", ...STANDARD_WIDE_RATIOS],
      defaultAspectRatio: "1:1",
      resolutions: supportsHighRes ? ["1K", "2K", "4K"] : [],
      defaultResolution: supportsHighRes ? "1K" : undefined,
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1, // generateContent 单次产出一张,多张由后端并发聚合
      canEdit: true,
      maxReferenceImages: isLite ? 1 : supportsHighRes ? 14 : 4,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 2. OpenRouter 双轨协议:多模态对话生图(Gemini / Nano Banana / GPT-5 Image)走 /chat/completions modalities;专用生图模型走 /images/generations
  if (host === "openrouter.ai") {
    if (isMultimodalChatImageModelId(lowerId)) {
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

    const editOnly = isDedicatedEditOnlyModelId(lowerId);
    const pureT2I = isDalle3ModelId(lowerId) || isImagenModelId(lowerId);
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
      canEdit: !pureT2I,
      requiresReferenceImages: editOnly,
      maxReferenceImages: pureT2I ? 0 : 8,
      canMask: false,
      canNegativePrompt: false,
      canSeed: true,
    };
  }

  // 3. MiniMax 官方原生生图接口 (POST /v1/image_generation, 兼容 MiniMax 默认 Anthropic 聊天格式)
  if (isMiniMaxHost(host)) {
    return {
      dialect: "minimax_native",
      aspectRatios: STANDARD_WIDE_RATIOS,
      defaultAspectRatio: "1:1",
      resolutions: [],
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 4,
      canEdit: true,
      maxReferenceImages: 1, // subject_reference 角色/主体一致性参考
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 4. xAI / Grok (严禁发送 size 字段；grok-imagine 支持 aspect_ratio、小写 1k/2k resolution 与 JSON /images/edits；旧版 grok-2-image 仅支持无比例参数文生图)
  if (isGrokImageModelOrHost(host, lowerId)) {
    const isLegacyGrok2 = /grok-2-image/i.test(lowerId);
    const isOfficialXai = host === "x.ai" || host.endsWith(".x.ai");
    return {
      dialect: "xai_grok",
      aspectRatios: isLegacyGrok2 ? ["1:1"] : ["auto", ...STANDARD_WIDE_RATIOS],
      defaultAspectRatio: "1:1",
      resolutions: isLegacyGrok2 ? [] : ["1K", "2K"],
      defaultResolution: isLegacyGrok2 ? undefined : "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 4,
      canEdit: !isLegacyGrok2 && isOfficialXai,
      maxReferenceImages: !isLegacyGrok2 && isOfficialXai ? 3 : 0,
      canMask: false,
      canNegativePrompt: false,
      canSeed: false,
    };
  }

  // 5. 硅基流动 SiliconFlow (严格区分 Kolors 枚举尺寸、Qwen-Image 枚举尺寸与基础版 Qwen-Image-Edit 禁传 image_size)
  if (
    host === "siliconflow.cn" ||
    host.endsWith(".siliconflow.cn") ||
    host === "siliconflow.com" ||
    host.endsWith(".siliconflow.com")
  ) {
    const isKolors = /kolors/i.test(lowerId);
    const isBaseQwenEdit = /qwen-image-edit(?!-\d)/i.test(lowerId);
    const editOnly = isDedicatedEditOnlyModelId(lowerId);
    const canEditModel = editOnly || /edit|kontext|kolors|i2i/i.test(lowerId);
    const maxRefs = /qwen-image-edit-\d/i.test(lowerId) ? 3 : canEditModel ? 1 : 0;
    return {
      dialect: "siliconflow",
      aspectRatios: isBaseQwenEdit
        ? ["auto"]
        : isKolors
          ? ["1:1", "3:4", "9:16"]
          : ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
      defaultAspectRatio: isBaseQwenEdit ? "auto" : "1:1",
      resolutions: !isBaseQwenEdit && !isKolors && /flux/i.test(lowerId) ? ["1K", "2K"] : [],
      defaultResolution: !isBaseQwenEdit && !isKolors && /flux/i.test(lowerId) ? "1K" : undefined,
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: /flux|qwen-image/i.test(lowerId) ? 1 : 4,
      canEdit: canEditModel,
      requiresReferenceImages: editOnly,
      maxReferenceImages: maxRefs,
      canMask: false,
      canNegativePrompt: true,
      canSeed: true,
    };
  }

  // 6. 火山方舟 Volcengine Ark / 豆包 Seedream (JSON /images/generations + image[] 参考图字段；Seedream 4.5 强制 >= 2K 像素下限)
  if (host.endsWith(".volces.com") || host === "volces.com" || isSeedreamModelId(lowerId)) {
    const isSeedream45 = /seedream-4[-._]?5/i.test(lowerId);
    const isSeedream4Plus = /seedream-[45]/i.test(lowerId);
    const isPureT2ISeedream3 = /seedream-3.*t2i/i.test(lowerId);
    const editOnly = isDedicatedEditOnlyModelId(lowerId);
    return {
      dialect: "volcengine_ark",
      aspectRatios: STANDARD_WIDE_RATIOS,
      defaultAspectRatio: "1:1",
      resolutions: isSeedream45
        ? ["2K", "4K"]
        : isSeedream4Plus
          ? ["1K", "2K", "4K"]
          : ["1K", "2K"],
      defaultResolution: isSeedream4Plus ? "2K" : "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1,
      canEdit: !isPureT2ISeedream3,
      requiresReferenceImages: editOnly,
      maxReferenceImages: isPureT2ISeedream3 ? 0 : isSeedream4Plus ? 10 : 1,
      canMask: false,
      canNegativePrompt: false,
      canSeed: !isSeedream45,
    };
  }

  // 7. 智谱 BigModel / CogView-3 / CogView-4 / GLM-Image (区分 glm-image 仅 hd + >=1024px 32 倍数枚举，且不强传需免责声明的 watermark_enabled:false)
  if (host.endsWith("bigmodel.cn") || isCogviewModelId(lowerId)) {
    const isGlmImage = /glm-image/i.test(lowerId);
    const isCogview4 = /cogview-4/i.test(lowerId);
    return {
      dialect: "zhipu_cogview",
      aspectRatios: isGlmImage ? GLM_IMAGE_RATIOS : COGVIEW_RATIOS,
      defaultAspectRatio: "1:1",
      resolutions: isCogview4 ? ["1K", "2K"] : [],
      defaultResolution: isCogview4 ? "1K" : undefined,
      qualities: isGlmImage ? ["hd"] : isCogview4 ? ["standard", "hd"] : [],
      defaultQuality: isGlmImage ? "hd" : isCogview4 ? "standard" : undefined,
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

  // 8. 阿里云百炼 DashScope (自动兼容 compatible-mode/v1 与 apps/anthropic 配置；区分同步 multimodal-generation 与异步 wanx2.1 image-synthesis)
  if (host.endsWith("aliyuncs.com")) {
    const editOnly = isDedicatedEditOnlyModelId(lowerId);
    const isAsyncWanxOrFlux = /^(?:wanx|flux)/i.test(lowerId) && !editOnly;
    const canEditModel = editOnly || /qwen-image-2|wan2\.[56]-image/i.test(lowerId);
    return {
      dialect: "dashscope_native",
      aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
      defaultAspectRatio: "1:1",
      resolutions: isAsyncWanxOrFlux ? ["1K"] : ["1K", "2K"],
      defaultResolution: "1K",
      qualities: [],
      backgrounds: [],
      styles: [],
      outputFormats: [],
      maxCount: 4,
      nativeBatchLimit: 1,
      canEdit: canEditModel,
      requiresReferenceImages: editOnly,
      maxReferenceImages: canEditModel ? 3 : 0,
      canMask: false,
      canNegativePrompt: true,
      canSeed: true,
    };
  }

  // 9. DALL·E 3 (单请求强制 n=1，专属 1024/1792 尺寸表，支持 quality 与 style，不支持参考图编辑)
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

  // 10. DALL·E 2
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

  // 11. OpenAI GPT-Image 家族 (gpt-image-1 / 1.5 / 2 — 禁传 response_format，支持透明背景、质量档位、输出格式、多参考图与遮罩重绘)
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

  // 12. 第三方 OpenAI 兼容网关上的多模态生图模型 (如 NewAPI / OneAPI / 钠API 中转 gemini-*-image / nano-banana / gpt-4o-image)
  if (isMultimodalChatImageModelId(lowerId)) {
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

  // 13. 通用 OpenAI 兼容端点 (/images/generations + /images/edits, 兼容 Flux / SD / Kolors / Qwen-Image 中转)
  const editOnly = isDedicatedEditOnlyModelId(lowerId);
  const isPureT2IFluxOrImagen =
    isImagenModelId(lowerId) || (/flux/i.test(lowerId) && !isFluxEditCapableModelId(lowerId));
  const supportsDiffusionExtras =
    /flux|stable-diffusion|sdxl|sd3|kolors|qwen-image|wanx|ideogram/i.test(lowerId);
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
    requiresReferenceImages: editOnly,
    maxReferenceImages: isPureT2IFluxOrImagen ? 0 : 8,
    canMask: !isPureT2IFluxOrImagen && !supportsDiffusionExtras,
    canNegativePrompt: supportsDiffusionExtras,
    canSeed: supportsDiffusionExtras,
  };
}

/**
 * 将抽象画幅比例与分辨率档位解析为对应方言及具体模型严格合法的像素尺寸字符串(`WxH` 或 DashScope `W*H` 或 `""` / `"auto"`)。
 */
export function resolveDialectPixelSize(
  dialect: ImageProtocolDialect,
  rawAspectRatio?: string | null,
  resolution?: ImageResolutionTier,
  modelId?: string,
): string {
  const ratio = normalizeImageAspectRatio(rawAspectRatio);
  const lowerId = String(modelId ?? "").toLowerCase();
  if (dialect === "siliconflow" && /qwen-image-edit(?!-\d)/i.test(lowerId)) {
    return "";
  }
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
    // GLM-Image 官方枚举(单边 >= 1024px 或推荐枚举,32 的整数倍)
    if (/glm-image/i.test(lowerId)) {
      switch (ratio) {
        case "16:9":
        case "21:9":
          return "1728x960";
        case "9:16":
          return "960x1728";
        case "4:3":
          return "1472x1088";
        case "3:4":
          return "1088x1472";
        case "3:2":
          return "1568x1056";
        case "2:3":
          return "1056x1568";
        case "1:1":
        default:
          return "1280x1280";
      }
    }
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

  if (dialect === "volcengine_ark") {
    // 火山方舟 Seedream 官方推荐精确像素表 ([1280x720, 4096x4096]; Seedream 4.5 >= 2K)
    const effectiveTier: ImageResolutionTier =
      /seedream-4[-._]?5/i.test(lowerId) && (!resolution || resolution === "1K")
        ? "2K"
        : (resolution ?? (/seedream-[45]/i.test(lowerId) ? "2K" : "1K"));

    if (effectiveTier === "4K") {
      switch (ratio) {
        case "16:9":
          return "3840x2160";
        case "9:16":
          return "2160x3840";
        case "4:3":
          return "3456x2592";
        case "3:4":
          return "2592x3456";
        case "3:2":
          return "3600x2400";
        case "2:3":
          return "2400x3600";
        case "21:9":
          return "4032x1728";
        case "1:1":
        default:
          return "4096x4096";
      }
    }
    if (effectiveTier === "2K") {
      switch (ratio) {
        case "16:9":
          return "2560x1440";
        case "9:16":
          return "1440x2560";
        case "4:3":
          return "2304x1728";
        case "3:4":
          return "1728x2304";
        case "3:2":
          return "2496x1664";
        case "2:3":
          return "1664x2496";
        case "21:9":
          return "3024x1296";
        case "1:1":
        default:
          return "2048x2048";
      }
    }
    switch (ratio) {
      case "16:9":
        return "1280x720";
      case "9:16":
        return "720x1280";
      case "4:3":
        return "1152x864";
      case "3:4":
        return "864x1152";
      case "3:2":
        return "1248x832";
      case "2:3":
        return "832x1248";
      case "21:9":
        return "1512x648";
      case "1:1":
      default:
        return "1024x1024";
    }
  }

  if (dialect === "siliconflow") {
    // 基础版 Qwen-Image-Edit 不支持 image_size 参数
    if (/qwen-image-edit(?!-\d)/i.test(lowerId)) {
      return "";
    }
    if (/kolors/i.test(lowerId)) {
      if (ratio === "3:4" || ratio === "2:3") return "960x1280";
      if (ratio === "9:16") return "720x1280";
      return "1024x1024";
    }
    if (/qwen-image/i.test(lowerId)) {
      switch (ratio) {
        case "16:9":
        case "21:9":
          return "1664x928";
        case "9:16":
          return "928x1664";
        case "4:3":
          return "1472x1140";
        case "3:4":
          return "1140x1472";
        case "3:2":
          return "1584x1056";
        case "2:3":
          return "1056x1584";
        case "1:1":
        default:
          return "1328x1328";
      }
    }
  }

  if (dialect === "dashscope_native") {
    const isAsyncWanx = /^(?:wanx|flux)/i.test(lowerId) && !/imageedit/i.test(lowerId);
    const hi = !isAsyncWanx && resolution === "2K";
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

  // OpenRouter / 通用高分辨率像素表(严格 64 倍数对齐扩散模型潜空间)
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
  if (dialect === "openai_compatible" && (!resolution || resolution === "1K")) {
    if (ratio === "16:9") return "1536x1024";
    if (ratio === "9:16") return "1024x1536";
  }
  return `${align64(bw * scale)}x${align64(bh * scale)}`;
}

/**
 * 按当前模型能力规范清洗生成参数：切换模型后自动剔除旧模型不支持的残留参数，回落到合法默认值。
 * 同时守护 OpenAI 官方铁律：`background === "transparent"` 时输出格式绝不能为 `"jpeg"`。
 */
export function sanitizeParamsForCapability(
  raw: ImageGenerationParams,
  cap: ImageModelCapabilitySpec,
  options?: { preserveDraftText?: boolean },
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

  let outputFormat =
    cap.outputFormats.length > 0
      ? raw.outputFormat && cap.outputFormats.includes(raw.outputFormat)
        ? raw.outputFormat
        : cap.defaultOutputFormat
      : undefined;

  if (background === "transparent" && outputFormat === "jpeg") {
    outputFormat = cap.outputFormats.includes("png")
      ? "png"
      : cap.outputFormats.includes("webp")
        ? "webp"
        : outputFormat;
  }

  const negativePrompt = cap.canNegativePrompt && typeof raw.negativePrompt === "string"
    ? options?.preserveDraftText
      ? raw.negativePrompt.length > 0
        ? raw.negativePrompt
        : undefined
      : raw.negativePrompt.trim() || undefined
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
