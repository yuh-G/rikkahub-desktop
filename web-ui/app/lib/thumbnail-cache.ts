import * as React from "react";

import { resolveThumbnailFileUrl } from "~/lib/files";

const INLINE_DATA_URI_THUMB_THRESHOLD = 65_536;
const THUMB_TARGET_SIDE = 128;
const TALL_TOP_CROP_RATIO = 2.2;
const MAX_INLINE_THUMB_LRU = 64;

const inlineThumbCache = new Map<string, string>();
const inlineThumbInFlight = new Map<string, Promise<string>>();
let serialThumbChain: Promise<void> = Promise.resolve();

function getCachedInlineThumb(dataUri: string): string | null {
  const hit = inlineThumbCache.get(dataUri);
  if (!hit) return null;
  // 刷新 LRU 访问次序
  inlineThumbCache.delete(dataUri);
  inlineThumbCache.set(dataUri, hit);
  return hit;
}

function putCachedInlineThumb(dataUri: string, blobUrl: string): void {
  const existing = inlineThumbCache.get(dataUri);
  if (existing && existing !== blobUrl) {
    URL.revokeObjectURL(existing);
  }
  inlineThumbCache.delete(dataUri);
  inlineThumbCache.set(dataUri, blobUrl);

  while (inlineThumbCache.size > MAX_INLINE_THUMB_LRU) {
    const oldestKey = inlineThumbCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestUrl = inlineThumbCache.get(oldestKey);
    inlineThumbCache.delete(oldestKey);
    if (oldestUrl) {
      URL.revokeObjectURL(oldestUrl);
    }
  }
}

function isLargeInlineImageDataUri(rawUrl: string): boolean {
  return rawUrl.startsWith("data:image/") && rawUrl.length > INLINE_DATA_URI_THUMB_THRESHOLD;
}

function enqueueInlineDataUriThumb(dataUri: string): Promise<string> {
  const cached = getCachedInlineThumb(dataUri);
  if (cached) return Promise.resolve(cached);

  const pending = inlineThumbInFlight.get(dataUri);
  if (pending) return pending;

  const job = new Promise<string>((resolve) => {
    serialThumbChain = serialThumbChain
      .then(async () => {
        const already = getCachedInlineThumb(dataUri);
        if (already) {
          resolve(already);
          return;
        }
        try {
          const res = await fetch(dataUri);
          const blob = await res.blob();
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement("canvas");
          try {
            const width = bitmap.width;
            const height = bitmap.height;
            if (width <= 0 || height <= 0) {
              resolve(dataUri);
              return;
            }
            const cropSide = Math.min(width, height);
            const cropX = Math.floor((width - cropSide) / 2);
            const cropY =
              height / width >= TALL_TOP_CROP_RATIO ? 0 : Math.floor((height - cropSide) / 2);
            const targetSide = Math.min(THUMB_TARGET_SIDE, cropSide);

            canvas.width = targetSide;
            canvas.height = targetSide;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
              resolve(dataUri);
              return;
            }
            ctx.clearRect(0, 0, targetSide, targetSide);
            ctx.drawImage(bitmap, cropX, cropY, cropSide, cropSide, 0, 0, targetSide, targetSide);

            const thumbBlob = await new Promise<Blob | null>((done) =>
              canvas.toBlob(done, "image/webp", 0.82),
            );
            if (!thumbBlob) {
              resolve(dataUri);
              return;
            }
            const blobUrl = URL.createObjectURL(thumbBlob);
            putCachedInlineThumb(dataUri, blobUrl);
            resolve(blobUrl);
          } finally {
            bitmap.close();
            canvas.width = 0;
            canvas.height = 0;
          }
        } catch {
          resolve(dataUri);
        }
      })
      .finally(() => {
        inlineThumbInFlight.delete(dataUri);
      });
  });

  inlineThumbInFlight.set(dataUri, job);
  return job;
}

/**
 * 为 `32×32` 紧凑图片胶囊解析低显存缩略图地址：
 * - 本地 `/api/files/<id>/content`：0ms 同步返回 `?thumb=1` 服务端 `128×128` 旁车地址；
 * - 极少数历史遗留未外部化的大体积 `data:image/...`（`> 64 KB`）：经串行队列生成 `128×128` WebP Blob URL 并纳入 64 条 LRU 缓存。
 */
export function useThumbnailImageSrc(rawUrl: string): string {
  const needsInlineThumb = isLargeInlineImageDataUri(rawUrl);
  const syncSrc = React.useMemo(() => {
    if (!rawUrl) return "";
    if (!needsInlineThumb) return resolveThumbnailFileUrl(rawUrl);
    return getCachedInlineThumb(rawUrl) ?? rawUrl;
  }, [needsInlineThumb, rawUrl]);

  const [asyncBlobUrl, setAsyncBlobUrl] = React.useState<string | null>(() =>
    needsInlineThumb ? getCachedInlineThumb(rawUrl) : null,
  );

  const prevUrlRef = React.useRef(rawUrl);
  if (prevUrlRef.current !== rawUrl) {
    prevUrlRef.current = rawUrl;
    const nextCached = needsInlineThumb ? getCachedInlineThumb(rawUrl) : null;
    if (asyncBlobUrl !== nextCached) {
      setAsyncBlobUrl(nextCached);
    }
  }

  React.useEffect(() => {
    if (!needsInlineThumb) return;
    if (typeof window === "undefined" || typeof createImageBitmap !== "function") return;
    if (getCachedInlineThumb(rawUrl)) return;

    let cancelled = false;
    void enqueueInlineDataUriThumb(rawUrl).then((resolved) => {
      if (!cancelled && resolved !== rawUrl) {
        setAsyncBlobUrl(resolved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [needsInlineThumb, rawUrl]);

  return needsInlineThumb ? (asyncBlobUrl ?? syncSrc) : syncSrc;
}
