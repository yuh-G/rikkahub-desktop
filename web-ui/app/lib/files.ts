import { appendWebAuthQuery } from "~/services/api";

const LOCAL_FILE_CONTENT_RE = /^\/?api\/files\/[^/?#]+\/content(?:[?#]|$)/;

/**
 * Convert file URL to a loadable form.
 * - data: / http(s) URLs are returned as-is
 * - /api/... URLs get the web-auth query appended
 * - Anything else is returned as-is. 后端不存在按路径取文件的端点——历史版本曾把安卓
 *   file:///…/upload/<name> 引用映射到虚构的 /api/files/path/,注定 404;这类引用现已
 *   由服务端在导入与加载时改写为 /api/files/<id>/content(专题3 H-1),前端无需兜底。
 */
export function resolveFileUrl(url: string): string {
  if (url.startsWith("/api/")) {
    return appendWebAuthQuery(url);
  }
  if (url.startsWith("api/")) {
    return appendWebAuthQuery(`/${url}`);
  }
  return url;
}

/**
 * 将本地托管文件 URL 转换为 `128×128` 物理缩略图旁车地址（`?thumb=1`），
 * 专供输入框与消息列表中的 `32×32` 紧凑附件胶囊使用，避免为微缩胶囊完整解码 4K/8K 原图挤占核显显存。
 * 外部 `http(s):` 与 `data:` 地址则原样交由 `resolveFileUrl` 处理。
 */
export function resolveThumbnailFileUrl(url: string): string {
  if (LOCAL_FILE_CONTENT_RE.test(url)) {
    const normalized = url.startsWith("/") ? url : `/${url}`;
    const [beforeHash = normalized, hashPart] = normalized.split("#", 2);
    const hasThumb = /(?:[?&])thumb=1(?:&|$)/.test(beforeHash);
    const withThumb = hasThumb
      ? beforeHash
      : `${beforeHash}${beforeHash.includes("?") ? "&" : "?"}thumb=1`;
    const full = hashPart !== undefined ? `${withThumb}#${hashPart}` : withThumb;
    return appendWebAuthQuery(full);
  }
  return resolveFileUrl(url);
}
