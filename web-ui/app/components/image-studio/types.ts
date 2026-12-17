import type {
  GeneratedImage,
  GeneratedImageOrigin,
} from "@server/foundation/types";
import type {
  ImageAspectRatio,
  ImageBackgroundOption,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageOutputFormat,
  ImageQualityOption,
  ImageResolutionTier,
  ImageStyleOption,
} from "@server/media/image-capabilities";
import { fileExtensionFromMime } from "~/lib/image-download";
import { appendWebAuthQuery } from "~/services/api";
import type { ProviderModel } from "~/types";

export type {
  GeneratedImage,
  GeneratedImageOrigin,
  ImageAspectRatio,
  ImageBackgroundOption,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageOutputFormat,
  ImageQualityOption,
  ImageResolutionTier,
  ImageStyleOption,
};

export interface UploadedImageAsset {
  id: number;
  url: string;
  fileName: string;
  mime: string;
  size?: number;
}

export interface DraftInpaintMask {
  targetKey: string;
  baseAsset: UploadedImageAsset;
  blob: Blob;
}

export type ImageModelOption = ProviderModel & {
  providerId: string;
  providerName: string;
  providerType?: string;
  providerBaseUrl?: string;
  providerOAuthFlow?: string;
  capability: ImageModelCapabilitySpec;
};

export type ImageStudioPrimaryMode = "studio" | "library";
export type ImageGalleryFilter = "all" | "studio" | "chat" | "edit";

export interface PendingImageBatch {
  batchId: string;
  parentImageId?: string;
  prompt: string;
  modelUuid: string;
  modelLabel: string;
  providerName: string;
  count: number;
  params: ImageGenerationParams;
  referenceImages: UploadedImageAsset[];
  maskAsset?: UploadedImageAsset | null;
  draftMaskBlob?: Blob | null;
  startedAtIso: string;
  status: "running" | "failed";
  error?: string;
  controller: AbortController;
}

export interface StudioInspirationTemplate {
  id: string;
  titleKey: string;
  promptKey: string;
  aspectRatio: ImageAspectRatio;
}

export const STUDIO_INSPIRATION_TEMPLATES: readonly StudioInspirationTemplate[] = [
  {
    id: "cinema",
    titleKey: "common:image_page.tpl_cinema_title",
    promptKey: "common:image_page.tpl_cinema_prompt",
    aspectRatio: "16:9",
  },
  {
    id: "watercolor",
    titleKey: "common:image_page.tpl_watercolor_title",
    promptKey: "common:image_page.tpl_watercolor_prompt",
    aspectRatio: "4:3",
  },
  {
    id: "isometric",
    titleKey: "common:image_page.tpl_isometric_title",
    promptKey: "common:image_page.tpl_isometric_prompt",
    aspectRatio: "1:1",
  },
  {
    id: "product",
    titleKey: "common:image_page.tpl_product_title",
    promptKey: "common:image_page.tpl_product_prompt",
    aspectRatio: "3:4",
  },
  {
    id: "editorial",
    titleKey: "common:image_page.tpl_editorial_title",
    promptKey: "common:image_page.tpl_editorial_prompt",
    aspectRatio: "2:3",
  },
  {
    id: "scifi",
    titleKey: "common:image_page.tpl_scifi_title",
    promptKey: "common:image_page.tpl_scifi_prompt",
    aspectRatio: "21:9",
  },
];

export function resolveMasonryColumnCount(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 4;
  if (containerWidth < 520) return 1;
  if (containerWidth < 820) return 2;
  if (containerWidth < 1120) return 3;
  if (containerWidth < 1440) return 4;
  return 5;
}

/**
 * 将按时间倒序排列的作品按「先行后列 (Row-First)」均匀分发至 N 条纵向瀑布流轨道：
 * 既完整保留每张作品的原始自然宽高比，又保证最新作品从左向右严格满足人类阅读与灯箱 `← / →` 视觉顺序。
 */
export function distributeIntoColumns<T>(items: readonly T[], columnCount: number): T[][] {
  const safeCount = Math.max(1, Math.floor(columnCount) || 1);
  const columns: T[][] = Array.from({ length: safeCount }, () => []);
  for (let i = 0; i < items.length; i += 1) {
    columns[i % safeCount]!.push(items[i]!);
  }
  return columns;
}

/**
 * 查找某幅精修作品对应的直接前驱原图 URL（优先匹配 `parentImageId`，次选 `sourceFileIds[0]`），
 * 供主画板「前后滑动分割对比 (Before/After Split Compare)」与灯箱原图比对同源调用。
 */
export function resolveArtworkSourceUrl(
  artwork: GeneratedImage | null | undefined,
  allImages: readonly GeneratedImage[],
): string | null {
  if (!artwork) return null;
  if (artwork.parentImageId) {
    const parent = allImages.find((it) => it.id === artwork.parentImageId);
    if (parent?.url) return parent.url;
  }
  const firstSourceId = artwork.sourceFileIds?.[0];
  if (typeof firstSourceId === "number" && Number.isFinite(firstSourceId)) {
    return `/api/files/${firstSourceId}/content`;
  }
  return null;
}

/**
 * 跨平台（Windows WebView2 / Linux WebKitGTK / 浏览器）稳健的 Blob 下载保存：
 * 先经受鉴权 URL 拉取字节生成同源 ObjectURL 再触发下载，彻底规避 WebKitGTK 对跨域/动态 API 路由忽略 download 属性的缺陷。
 */
export async function downloadArtworkBlob(
  rawUrl: string,
  preferredName?: string,
  fallbackMime = "image/png",
): Promise<void> {
  const authedUrl = appendWebAuthQuery(rawUrl);
  const response = await fetch(authedUrl);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const ext = fileExtensionFromMime(blob.type || fallbackMime);
  const baseName = (preferredName || `rikkahub-artwork-${Date.now()}`)
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .slice(0, 80);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = `${baseName}.${ext}`;
    anchor.rel = "noreferrer";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  }
}

/**
 * 将任意格式作品（PNG / WebP / JPEG）无损写入系统剪贴板（自动归一化为剪贴板标准 `image/png`）。
 */
export async function copyArtworkToClipboard(rawUrl: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.write) {
    throw new Error("Clipboard API unavailable");
  }
  const authedUrl = appendWebAuthQuery(rawUrl);
  const response = await fetch(authedUrl);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();

  let pngBlob = blob;
  if (blob.type !== "image/png") {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed"));
        el.src = objectUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas context unavailable");
      ctx.drawImage(img, 0, 0);
      pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("PNG encode failed"))), "image/png");
      });
      canvas.width = 0;
      canvas.height = 0;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}
