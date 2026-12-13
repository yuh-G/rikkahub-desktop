// model-providers/claude-auth.ts — 第三方 Anthropic 兼容中转站鉴权头自动协商（x-api-key ↔ Authorization: Bearer）。
//
// 生态现实：
// 1. Anthropic 官方（api.anthropic.com）及纯反代（使用 sk-ant- 密钥）只认 x-api-key，若附带
//    Authorization: Bearer 会被官方误判为 OAuth 令牌而 401，因此严禁双发或切换；
// 2. 绝大多数第三方 Claude Code 中转站（OpenAI 路由中间件系网关、OneAPI/NewAPI 衍生站、云网关等）遵循
//    ANTHROPIC_AUTH_TOKEN（Authorization: Bearer）口径：有的在 /v1/models 忽略 x-api-key 报「未提供令牌」，
//    有的甚至在 /v1/messages 也只认 Bearer；
// 3. 本模块在非官方域且非 sk-ant- 密钥下提供「x-api-key 优先 → 401/403 自动改发纯 Bearer →
//    成功后按 origin+keyHash 进程内记忆」的无感协商，彻底消除手动切换鉴权头的配置负担。

import { createHash } from "node:crypto";
import type { Provider } from "../foundation/types";
import { hostOfProvider } from "../inference-engine/message-builder";
import { providerCustomHeaderRecords } from "./index";

const MAX_BEARER_CACHE_ENTRIES = 256;
const claudeMessagesBearerCache = new Map<string, true>();

/** 清理 API Key 两侧空白与误粘贴的 Bearer 前缀；空串/纯空白原样返回以保旧测试口径。 */
export function cleanProviderApiKey(raw: string | undefined): string {
  const text = String(raw ?? "");
  const trimmed = text.trim();
  if (!trimmed) return text;
  return trimmed.replace(/^Bearer\s+/i, "").trim();
}

export function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() === "authorization" && String(value ?? "").trim() !== "",
  );
}

/** 构造纯 Bearer 鉴权头（剥除 x-api-key，避免被 Bearer 严格网关或双头冲突拦截）。 */
export function toClaudeBearerOnlyHeaders(
  headers: Record<string, string>,
  cleanedKey: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "x-api-key") continue;
    next[key] = value;
  }
  next.Authorization = `Bearer ${cleanedKey}`;
  return next;
}

function hasCustomAuthOverride(providerItem: Provider): boolean {
  return providerCustomHeaderRecords(providerItem).some((header) => {
    const name = String(header.name ?? header.key ?? "").trim().toLowerCase();
    return name === "authorization" || name === "x-api-key";
  });
}

/** 是否允许对当前 Claude 供应商执行 401/403 → Bearer 自动协商：
 *  严格排除 OAuth 订阅、api.anthropic.com 官方域、sk-ant- 官方密钥与用户手工指定鉴权头的场景。 */
export function canNegotiateClaudeBearer(
  providerItem: Provider,
  headers: Record<string, string>,
): boolean {
  if (providerItem.type !== "claude") return false;
  if (providerItem.authMode === "oauth") return false;
  if (hostOfProvider(providerItem) === "api.anthropic.com") return false;
  const cleanedKey = cleanProviderApiKey(providerItem.apiKey);
  if (!cleanedKey || cleanedKey.startsWith("sk-ant-")) return false;
  if (hasAuthorizationHeader(headers)) return false;
  if (hasCustomAuthOverride(providerItem)) return false;
  return true;
}

function bearerCacheKey(baseUrl: string, cleanedKey: string): string {
  let origin = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  try {
    origin = new URL(origin).origin;
  } catch {
    // 非法 URL 回退原串做缓存键。
  }
  const keyHash = createHash("sha256").update(cleanedKey, "utf8").digest("hex").slice(0, 12);
  return `${origin}|${keyHash}`;
}

function rememberClaudeBearer(key: string): void {
  if (claudeMessagesBearerCache.size >= MAX_BEARER_CACHE_ENTRIES && !claudeMessagesBearerCache.has(key)) {
    const oldest = claudeMessagesBearerCache.keys().next().value;
    if (oldest !== undefined) claudeMessagesBearerCache.delete(oldest);
  }
  claudeMessagesBearerCache.set(key, true);
}

/** 测试隔离用：清空进程内 Bearer 协商记忆。 */
export function clearClaudeBearerCacheForTest(): void {
  claudeMessagesBearerCache.clear();
}

/** 统一包装 Claude POST /v1/messages 请求：
 *  - 若本 (origin, keyHash) 已协商确认为 Bearer 通道，首包直发纯 Authorization: Bearer；
 *  - 否则先发既有 x-api-key，遇 401/403 自动改发纯 Authorization: Bearer 重试一次，2xx 即记入缓存。 */
export async function fetchClaudeMessagesWithBearerFallback(
  providerItem: Provider,
  headers: Record<string, string>,
  doFetch: (effectiveHeaders: Record<string, string>) => Promise<Response>,
): Promise<{ response: Response; usedHeaders: Record<string, string> }> {
  if (!canNegotiateClaudeBearer(providerItem, headers)) {
    const response = await doFetch(headers);
    return { response, usedHeaders: headers };
  }

  const cleanedKey = cleanProviderApiKey(providerItem.apiKey);
  const cacheKey = bearerCacheKey(providerItem.baseUrl, cleanedKey);
  if (claudeMessagesBearerCache.has(cacheKey)) {
    const bearerHeaders = toClaudeBearerOnlyHeaders(headers, cleanedKey);
    const response = await doFetch(bearerHeaders);
    return { response, usedHeaders: bearerHeaders };
  }

  const first = await doFetch(headers);
  if (first.status !== 401 && first.status !== 403) {
    return { response: first, usedHeaders: headers };
  }

  // 释放首包响应体避免底层连接挂起，再以纯 Bearer 头重试。
  first.body?.cancel().catch(() => {
    // 已关闭的响应体 cancel 可能抛错，安全忽略。
  });
  const bearerHeaders = toClaudeBearerOnlyHeaders(headers, cleanedKey);
  const second = await doFetch(bearerHeaders);
  if (second.ok) {
    rememberClaudeBearer(cacheKey);
  }
  return { response: second, usedHeaders: bearerHeaders };
}
