import i18n from "~/i18n";

const DEFAULT_MAX_IMAGE_DIMENSION = 10_000;
const DEFAULT_MAX_IMAGE_PIXELS = 16_000_000;

/**
 * 四大通用视觉格式：入库 100% 原字节 0ms 直通保存（保留 4K/8K 原分辨率、透明通道与原始文件名），
 * 大模型协议尺寸/体积适配统一由后端 `foundation/image-wire.ts` 出站旁车层按需处理。
 */
export const LOSSLESS_PASSTHROUGH_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

// Chromium / WebKit Canvas 安全上限：仅在非常规格式（AVIF / BMP / ICO / SVG / TIFF）转封装为无损 PNG 时兜底保护
const MAX_CANVAS_TRANSCODE_DIMENSION = 16_384;
const MAX_CANVAS_TRANSCODE_PIXELS = 64_000_000;
const DEFAULT_SVG_RASTER_LONG_EDGE = 2048;

export function calculateImageSampleSize(
  width: number,
  height: number,
  maxDimension = DEFAULT_MAX_IMAGE_DIMENSION,
  maxPixels = DEFAULT_MAX_IMAGE_PIXELS,
) {
  if (width <= 0 || height <= 0) return 1;

  let sampleSize = 1;
  while (
    height / sampleSize > maxDimension ||
    width / sampleSize > maxDimension ||
    (width / sampleSize) * (height / sampleSize) > maxPixels
  ) {
    sampleSize *= 2;
  }
  return sampleSize;
}

async function decodeImageFromObjectUrl(file: File): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(file);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(i18n.t("common:errors.decode_image_failed")));
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type));
}

function resolveTranscodeDimensions(
  rawWidth: number,
  rawHeight: number,
  mime: string,
): { width: number; height: number } {
  let width = rawWidth;
  let height = rawHeight;

  if (width <= 0 || height <= 0) {
    width = DEFAULT_SVG_RASTER_LONG_EDGE;
    height = DEFAULT_SVG_RASTER_LONG_EDGE;
  } else if (mime === "image/svg+xml" && width === 300 && height === 150) {
    // 无固有宽高属性的纯比例 SVG 在浏览器默认返回 300×150，按长边 2048px 高清光栅化
    width = DEFAULT_SVG_RASTER_LONG_EDGE;
    height = Math.round(DEFAULT_SVG_RASTER_LONG_EDGE / 2);
  }

  const dimScale = MAX_CANVAS_TRANSCODE_DIMENSION / Math.max(width, height);
  const pixelScale = Math.sqrt(MAX_CANVAS_TRANSCODE_PIXELS / (width * height));
  const scale = Math.min(1, dimScale, pixelScale);

  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/**
 * 前端图片无损入库归一化：
 * - `PNG / JPEG / WebP / GIF`：无论 100 KB 还是 20 MB，一律 0ms 原字节直通落盘（`image/jpg` 仅修正 MIME 字符串）；
 * - 非常规浏览器可解码图像（`AVIF / BMP / ICO / SVG / TIFF`）：利用浏览器原生解码器在清底透明画布上
 *   按 1:1 原始像素无损封装为标准 `image/png`，确保本地预览、画室与后端 Photon 引擎 100% 通吃且零黑底。
 */
export async function normalizeImageForModelUpload(file: File): Promise<File> {
  const rawMime = (file.type || "").trim().toLowerCase();
  if (!rawMime.startsWith("image/")) {
    return file;
  }

  if (rawMime === "image/jpg") {
    return new File([file], file.name, {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  }

  if (LOSSLESS_PASSTHROUGH_IMAGE_MIMES.has(rawMime)) {
    return file;
  }

  if (
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return file;
  }

  const image = await decodeImageFromObjectUrl(file);
  const { width: targetWidth, height: targetHeight } = resolveTranscodeDimensions(
    image.naturalWidth || image.width,
    image.naturalHeight || image.height,
    rawMime,
  );

  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  try {
    const context = canvas.getContext("2d");
    if (!context) return file;

    context.clearRect(0, 0, targetWidth, targetHeight);
    context.drawImage(image, 0, 0, targetWidth, targetHeight);
    const blob = await canvasToBlob(canvas, "image/png");
    if (!blob) return file;

    const stem = file.name.replace(/\.[^.]+$/, "") || "image";
    return new File([blob], `${stem}.png`, {
      type: "image/png",
      lastModified: file.lastModified,
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
