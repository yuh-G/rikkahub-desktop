// foundation/model-timeouts.ts — 全应用大模型推理传输空闲超时单源与看门狗
//
// 设计准则（对齐 Pi `httpIdleTimeoutMs` / Codex `stream_idle_timeout_ms` / Rikkahub-Android 10m 基线）：
//   1. 单一物理概念（Idle Timeout）：上游在返回 HTTP 响应头前静默推理，还是先刷出 200 头再在 SSE / WebSocket 流中
//      静默推理，对客户端而言都是「上游无数据产出的最大允许静默时长」。统一收敛为唯一模型空闲超时
//      MODEL_IDLE_TIMEOUT_MS（默认 600_000ms = 10 分钟），不设整包总时长上限（正常持续吐字的长流可跨任意时长）。
//   2. 完整继承 Pi #5294 的 `0` / `"disabled"` 关闭语义：
//      环境变量 RIKKAHUB_MODEL_IDLE_TIMEOUT_MS 设为 `0` 或 `disabled` 时返回 0（我方看门狗零定时器直通，
//      Pi SDK 内部自动将 0 映射为 int32 上限 2147483647 传给第三方 SDK），覆盖超慢本地 CPU 推理（如 llama.cpp）。
//      其余正整数须落在 [5000, 2147483647]，防止把“秒”（如 600 / 1800）误填为毫秒导致全站秒挂；非法值回落默认 600s。
//   3. 严格按需拉取（highWaterMark: 0）：响应体流包装仅在消费方实际读取下一分片时计时，不提前预读、不泄漏悬空定时器；
//      超时同时取消 ReadableStream reader 与底层连接 AbortController，彻底回收半开黑洞连接。

export const MIN_MODEL_IDLE_TIMEOUT_MS = 5_000;
export const MAX_MODEL_IDLE_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_MODEL_IDLE_TIMEOUT_MS = 600_000;

export function parseModelIdleTimeoutMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === "0" || trimmed.toLowerCase() === "disabled") {
    return 0;
  }
  if (!/^\d+$/.test(trimmed)) return undefined;
  const ms = Number(trimmed);
  return ms >= MIN_MODEL_IDLE_TIMEOUT_MS && ms <= MAX_MODEL_IDLE_TIMEOUT_MS ? ms : undefined;
}

export const MODEL_IDLE_TIMEOUT_MS =
  parseModelIdleTimeoutMs(process.env.RIKKAHUB_MODEL_IDLE_TIMEOUT_MS) ?? DEFAULT_MODEL_IDLE_TIMEOUT_MS;

export function formatHeaderTimeoutMessage(timeoutMs: number): string {
  return `响应头超时:${Math.max(1, Math.round(timeoutMs / 1000))}s 内未收到上游响应`;
}

export function formatStreamIdleTimeoutMessage(timeoutMs: number): string {
  return `流空闲超时:${Math.max(1, Math.round(timeoutMs / 1000))}s 未收到上游数据`;
}

/** 将 string / URL / Request 统一拆解为字符串 URL + RequestInit，确保 foundation/net.ts 始终命中 timeout:0、UA 与 SSE identity 头注入。 */
export async function normalizeModelFetchInput(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<{ url: string; init: RequestInit }> {
  if (!(input instanceof Request)) {
    const url = typeof input === "string" ? input : input.href;
    return { url, init: { ...init, headers: new Headers(init?.headers) } };
  }
  const body = init?.body ?? (input.body !== null ? await input.clone().text() : undefined);
  return {
    url: input.url,
    init: {
      method: input.method,
      signal: input.signal,
      ...init,
      headers: new Headers(init?.headers ?? input.headers),
      ...(body !== undefined ? { body } : {}),
    },
  };
}

const watchedResponses = new WeakSet<Response>();

/** 阶段 2：按需零缓冲透传包装 2xx 响应体流（highWaterMark: 0），每次拉取分片重新计时；0 表示关闭看门狗，已包装响应幂等直通。 */
export function wrapResponseBodyWithIdleTimeout(
  response: Response,
  idleTimeoutMs: number = MODEL_IDLE_TIMEOUT_MS,
  onIdleTimeout?: (error: Error) => void,
): Response {
  if (!response.ok || !response.body || idleTimeoutMs <= 0 || watchedResponses.has(response)) {
    return response;
  }
  const reader = response.body.getReader();
  type ReadPart = Awaited<ReturnType<typeof reader.read>>;
  const watched = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          const part = await new Promise<ReadPart>((resolve, reject) => {
            timer = setTimeout(() => {
              const err = new Error(formatStreamIdleTimeoutMessage(idleTimeoutMs));
              onIdleTimeout?.(err);
              void reader.cancel(err).catch(() => {});
              reject(err);
            }, idleTimeoutMs);
            reader.read().then(resolve, reject);
          });
          if (part.done) {
            controller.close();
            return;
          }
          controller.enqueue(part.value);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  const wrapped = new Response(watched, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  if (response.url) {
    Object.defineProperty(wrapped, "url", { value: response.url, configurable: true });
  }
  watchedResponses.add(wrapped);
  return wrapped;
}

export interface ModelWatchdogOptions {
  /** 空闲超时（毫秒）；缺省取 MODEL_IDLE_TIMEOUT_MS，<= 0 表示关闭看门狗。 */
  idleTimeoutMs?: number;
  /** 仅测试需要区分两阶段时可单独覆盖响应头阶段超时。 */
  headerTimeoutMs?: number;
  /** 仅测试需要区分两阶段时可单独覆盖响应体流阶段超时。 */
  streamIdleTimeoutMs?: number;
}

/** 完整两阶段模型请求空闲看门狗（响应头等待 + 响应体流分片空闲，超时联动 abort 底层连接）。 */
export async function fetchWithModelWatchdog(
  fetchFn: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  options?: ModelWatchdogOptions,
): Promise<Response> {
  const baseIdle = options?.idleTimeoutMs ?? MODEL_IDLE_TIMEOUT_MS;
  const headerTimeoutMs = options?.headerTimeoutMs ?? baseIdle;
  const streamIdleTimeoutMs = options?.streamIdleTimeoutMs ?? baseIdle;
  if (headerTimeoutMs <= 0 && streamIdleTimeoutMs <= 0) {
    return fetchFn(input, init);
  }

  const headerController = headerTimeoutMs > 0 ? new AbortController() : null;
  const chunkController = streamIdleTimeoutMs > 0 ? new AbortController() : null;
  const headerTimer =
    headerController && headerTimeoutMs > 0
      ? setTimeout(
          () => headerController.abort(new Error(formatHeaderTimeoutMessage(headerTimeoutMs))),
          headerTimeoutMs,
        )
      : null;

  const signals = [init?.signal, headerController?.signal, chunkController?.signal].filter(
    (item): item is AbortSignal => item != null,
  );
  const combinedSignal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);

  const response = await fetchFn(input, { ...init, signal: combinedSignal }).finally(() => {
    if (headerTimer) clearTimeout(headerTimer);
  });

  return wrapResponseBodyWithIdleTimeout(response, streamIdleTimeoutMs, (err) => chunkController?.abort(err));
}
