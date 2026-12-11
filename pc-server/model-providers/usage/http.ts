// model-providers/usage/http.ts — 探针出站 HTTP 单一层:全局 fetch 壳(代理/UA/超时)、
// 请求日志(kind "provider:usage")与瞬时/确定性失败映射都在这里,探针本体只写协议。
//
// fetch 经 UsageHttp 注入(执行器默认绑全局壳,测试绑 mock)——探针与执行器都不直接
// 触碰 globalThis.fetch,与 engines/model-outlet 的出站纪律同向。

import { fetchWithTimeout } from "../../foundation/net";
import { addLog } from "../../api/logs";
import { textBody } from "../index";
import type { Provider } from "../../foundation/types";
import { UsageProbeError } from "./types";

const USAGE_HTTP_TIMEOUT_MS = 20_000;

export interface UsageHttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  /** 原始响应体(未截断);preview 截断由执行器统一做。 */
  readonly text: string;
  /** 响应体 JSON 解析结果;解析失败为 null(探针自行决定报错形态)。 */
  readonly json: unknown;
}

export interface UsageHttpInit {
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export type UsageHttp = (url: string, init?: UsageHttpInit) => Promise<UsageHttpResponse>;

/** 网络层失败(连不上/超时/中断)是唯一的 throw 出口 → 一律 transient。
 *  出站固定走 foundation/net 全局 fetch 壳(代理/UA/SSE 压缩协商);测试不在此层注入,
 *  而是在执行器/探针的 UsageHttp 参数位绑假件。 */
export async function usageFetchJsonIn(
  provider: Provider,
  url: string,
  init: UsageHttpInit = {},
): Promise<UsageHttpResponse> {
  const started = Date.now();
  const method = init.method ?? "GET";
  let response: Response;
  try {
    response = await fetchWithTimeout(url, {
      method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      timeoutMs: init.timeoutMs ?? USAGE_HTTP_TIMEOUT_MS,
    });
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: provider.id,
      providerName: provider.name,
      url,
      ok: false,
      status: 0,
      kind: "provider:usage",
      durationMs: Date.now() - started,
      method,
      requestHeaders: init.headers ?? {},
      error: detail,
    });
    throw new UsageProbeError(`请求未能发出：${detail}`, "transient");
  }
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  addLog({
    providerId: provider.id,
    providerName: provider.name,
    url,
    ok: response.ok,
    status: response.status,
    kind: "provider:usage",
    durationMs: Date.now() - started,
    method,
    requestHeaders: init.headers ?? {},
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  return { status: response.status, ok: response.ok, headers: response.headers, text, json };
}

/** Retry-After(秒数或 HTTP 日期)→ 距 now 的毫秒;无/不可解析返回 undefined。 */
export function usageRetryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : Math.max(0, parsed - now);
}

/** 非 2xx → UsageProbeError 的统一映射:鉴权被拒与业务拒绝 = unavailable(干净的查不到,
 *  不吓人);429/5xx = transient(保留旧读数允许重试,携带 Retry-After 门槛);其余 4xx =
 *  unavailable 带响应体切片。 */
export function usageHttpFailure(
  status: number,
  text: string,
  retryAfterHeader: string | null,
  now: number,
): UsageProbeError {
  if (status === 401 || status === 403) {
    return new UsageProbeError(`凭据被拒（HTTP ${status}）`, "unavailable");
  }
  if (status === 429 || status >= 500) {
    const retryAfterMs = usageRetryAfterMs(retryAfterHeader, now);
    return new UsageProbeError(
      `上游暂时不可用（HTTP ${status}）${text.trim() ? `：${text.trim().slice(0, 300)}` : ""}`,
      "transient",
      retryAfterMs !== undefined ? now + retryAfterMs : undefined,
    );
  }
  return new UsageProbeError(
    `查询失败（HTTP ${status}）${text.trim() ? `：${text.trim().slice(0, 300)}` : ""}`,
    "unavailable",
  );
}
