// model-providers/usage/http.ts — 探针出站 HTTP 单一层：全局 fetch 壳（代理/UA/超时）、
// 防重定向（redirect: "error"，阻断 302 泄露 Authorization / AK-SK 签名）、
// 流式体量上限（防大响应体 OOM）、请求日志（kind "provider:usage"，不计入模型统计）
// 与结构化失败映射都在这里，探针本体只写协议。

import { fetchWithTimeout } from "../../foundation/net";
import { addLog } from "../../api/logs";
import { textBody } from "../index";
import type { Provider } from "../../foundation/types";
import { UsageProbeError } from "./types";

const USAGE_HTTP_TIMEOUT_MS = 20_000;
/** 单次用量/余额响应最大允许读取字节数（1 MiB），防止误配 HTML/大文件打爆内存。 */
export const MAX_USAGE_RESPONSE_BYTES = 1024 * 1024;

export interface UsageHttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  /** 原始响应体（未截断，但受 MAX_USAGE_RESPONSE_BYTES 上限保护）；preview 截断由执行器统一做。 */
  readonly text: string;
  /** 响应体 JSON 解析结果；解析失败为 null（探针自行决定报错形态）。 */
  readonly json: unknown;
}

export interface UsageHttpInit {
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly logKind?: "provider:usage" | "provider:balance";
  /** 试探性探测（中转站嗅探 / OpenRouter /credits 回落前试探）：未命中或网络错误时不写入统计日志，
   *  防止 404/403 刷屏污染「统计日志」页；2xx 命中仍照常记日志。 */
  readonly suppressFailureLog?: boolean;
}

export type UsageHttp = (url: string, init?: UsageHttpInit) => Promise<UsageHttpResponse>;

/** 有界读取响应体文本，超限立即取消流并抛 parse_error。 */
async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new UsageProbeError(`响应体超过上限（>${Math.round(maxBytes / 1024)} KB）`, "unavailable", "parse_error");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // 响应体已超限并准备抛错，取消流时的二次异常可安全忽略。
        });
        throw new UsageProbeError(`响应体超过上限（>${Math.round(maxBytes / 1024)} KB）`, "unavailable", "parse_error");
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof UsageProbeError) throw err;
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    throw new UsageProbeError(`读取响应体中断：${detail}`, "transient", "network");
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

/** 探针出站 HTTP：固定走 foundation/net 全局 fetch 壳 + redirect:"error" + 有界读取。
 *  网络层失败 / 超时 / 流中断 → transient(network)；重定向被拒 → unavailable(auth_rejected)。 */
export async function usageFetchJsonIn(
  provider: Provider,
  url: string,
  init: UsageHttpInit = {},
  recordLog: typeof addLog = addLog,
): Promise<UsageHttpResponse> {
  const started = Date.now();
  const method = init.method ?? "GET";
  const logKind = init.logKind ?? "provider:usage";
  const providerId = provider.id ?? "";
  const providerName = provider.name ?? "";
  const suppressFailureLog = init.suppressFailureLog === true;

  let response: Response;
  try {
    response = await fetchWithTimeout(url, {
      method,
      headers: init.headers,
      redirect: "error",
      ...(init.body !== undefined ? { body: init.body } : {}),
      timeoutMs: init.timeoutMs ?? USAGE_HTTP_TIMEOUT_MS,
    });
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    if (!suppressFailureLog) {
      recordLog({
        providerId,
        providerName,
        url,
        ok: false,
        status: 0,
        kind: logKind,
        durationMs: Date.now() - started,
        method,
        requestHeaders: init.headers ?? {},
        error: detail,
      });
    }
    if (/redirect/i.test(detail)) {
      throw new UsageProbeError(`用量接口触发重定向，已拒绝以防凭据泄露：${detail}`, "unavailable", "auth_rejected");
    }
    throw new UsageProbeError(`请求未能发出：${detail}`, "transient", "network");
  }

  let text: string;
  try {
    text = await readResponseTextBounded(response, MAX_USAGE_RESPONSE_BYTES);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (!suppressFailureLog) {
      recordLog({
        providerId,
        providerName,
        url,
        ok: false,
        status: response.status,
        kind: logKind,
        durationMs: Date.now() - started,
        method,
        requestHeaders: init.headers ?? {},
        responseHeaders: Object.fromEntries(response.headers.entries()),
        error: detail,
      });
    }
    throw err;
  }

  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 响应体保持 json: null，由探针按协议判断是否视为未命中或 parse_error。
    json = null;
  }

  if (response.ok || !suppressFailureLog) {
    recordLog({
      providerId,
      providerName,
      url,
      ok: response.ok,
      status: response.status,
      kind: logKind,
      durationMs: Date.now() - started,
      method,
      requestHeaders: init.headers ?? {},
      responseHeaders: Object.fromEntries(response.headers.entries()),
      responseBody: textBody(text),
      error: response.ok ? undefined : textBody(text),
    });
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, json };
}

/** Retry-After（秒数或 HTTP 日期）→ 距 now 的毫秒；无/不可解析返回 undefined。 */
export function usageRetryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : Math.max(0, parsed - now);
}

/** 非 2xx → UsageProbeError 的统一映射（带结构化 code 与 Retry-After）：
 *  - 401/403 → unavailable(auth_rejected)
 *  - 429     → transient(rate_limited) + retryAfterMs
 *  - 5xx     → transient(upstream_error) + retryAfterMs
 *  - 其余 4xx → unavailable(upstream_error) */
export function usageHttpFailure(
  status: number,
  text: string,
  retryAfterHeader: string | null,
  now: number,
): UsageProbeError {
  if (status === 401 || status === 403) {
    return new UsageProbeError(`凭据被拒（HTTP ${status}）`, "unavailable", "auth_rejected");
  }
  if (status === 429) {
    const retryAfterMs = usageRetryAfterMs(retryAfterHeader, now);
    return new UsageProbeError(
      `上游限流，请稍后再试（HTTP 429）${text.trim() ? `：${text.trim().slice(0, 300)}` : ""}`,
      "transient",
      "rate_limited",
      retryAfterMs !== undefined ? { retryAfterMs: now + retryAfterMs } : undefined,
    );
  }
  if (status >= 500) {
    const retryAfterMs = usageRetryAfterMs(retryAfterHeader, now);
    return new UsageProbeError(
      `上游暂时不可用（HTTP ${status}）${text.trim() ? `：${text.trim().slice(0, 300)}` : ""}`,
      "transient",
      "upstream_error",
      retryAfterMs !== undefined ? { retryAfterMs: now + retryAfterMs } : undefined,
    );
  }
  return new UsageProbeError(
    `查询失败（HTTP ${status}）${text.trim() ? `：${text.trim().slice(0, 300)}` : ""}`,
    "unavailable",
    "upstream_error",
  );
}
