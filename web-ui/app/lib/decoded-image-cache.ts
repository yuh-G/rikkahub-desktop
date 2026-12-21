/**
 * 已解码图片 URL 的会话级有界 LRU 登记表。
 *
 * 解决虚拟列表（Virtuoso）滚出视口卸载、滚回重挂载时的两类高度跳变与闪烁：
 * 1. 图片已在浏览器内存缓存中解码完成，但组件重新挂载时初值 `loaded=false` 先渲染固定高度
 *    `<Skeleton>`、等异步 `onLoad` 再跳变至真实图片高度（超出 Virtuoso 50ms 向上锚定窗口即造成视口位移）；
 * 2. 缓存命中图片在首次提交期同步触发 `onLoad` 后若被副作用重置，会导致永久卡在骨架屏。
 */

const MAX_DECODED_IMAGE_URLS = 512;
const decodedImageUrls = new Set<string>();

export function isImageUrlDecoded(url: string): boolean {
  if (!url) return false;
  if (!decodedImageUrls.has(url)) return false;
  // LRU 续期：提升为最新访问项
  decodedImageUrls.delete(url);
  decodedImageUrls.add(url);
  return true;
}

export function markImageUrlDecoded(url: string): void {
  if (!url) return;
  if (decodedImageUrls.has(url)) {
    decodedImageUrls.delete(url);
  } else if (decodedImageUrls.size >= MAX_DECODED_IMAGE_URLS) {
    const oldest = decodedImageUrls.values().next().value;
    if (typeof oldest === "string") {
      decodedImageUrls.delete(oldest);
    }
  }
  decodedImageUrls.add(url);
}

/** 仅供单测隔离全局缓存使用。 */
export function clearDecodedImageUrlCacheForTests(): void {
  decodedImageUrls.clear();
}
