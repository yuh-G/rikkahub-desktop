// model-providers/model-spec/fallback-fetch.ts — 零正常路径损耗的 HTTP 400 推理参数单次剥离自愈包装器。
//
// 设计纪律：
// 1. 正常响应（status !== 400）直接原样返回，零 JSON 解析、零 clone、零延迟开销；
// 2. 仅当满足以下全部三项严苛前置条件时，才剥离推理控制参数并单次自动重试（至多 1 次）：
//    a) HTTP 状态码严格等于 400；
//    b) 出站请求 JSON 确实携带了我们注入的推理控制字段（reasoning_effort / reasoning / thinking /
//       output_config / enable_thinking / thinking_budget / thinking_mode / thinkingConfig / thinking_level）；
//    c) 上游 400 错误报文（结构化 error.param / error.parameter / error.field，或明确的参数拒收文本）
//       点名指认上述推理参数非法或不被支持；
// 3. 任何其他业务 400（如模型不存在、上下文超限、API Key 错误、tools schema 错误、max_tokens 非思考越界等）
//    100% 原样透传，绝不掩盖真实故障或浪费重试请求。

import { isRecord } from "../../foundation/utils";

const QUICK_REASONING_BODY_MARKER_RE =
  /"(?:reasoning_effort|reasoning|thinking|output_config|enable_thinking|thinking_budget|thinking_mode|thinkingConfig|thinking_level|thinking_summaries)"/;

const REASONING_PARAM_NAME_RE =
  /^(?:reasoning_effort|reasoning(?:\.[a-z0-9_]+)?|thinking(?:\.[a-z0-9_]+)?|output_config(?:\.effort)?|enable_thinking|thinking_budget|thinking_mode|extra_body\.google\.thinking_config(?:\.[a-z0-9_]+)?|generationConfig\.thinkingConfig(?:\.[a-zA-Z0-9_]+)?|config\.thinkingConfig(?:\.[a-zA-Z0-9_]+)?|generation_config\.thinking_(?:level|summaries)|include(?:\[\d+\])?)$/i;

const NON_REASONING_EXPLICIT_PARAM_RE =
  /^(?:model|messages|input|tools|tool_choice|temperature|top_p|top_k|max_tokens|max_completion_tokens|max_?output_?tokens|response_format|modalities|stop|stream|store)$/i;

const REASONING_TOKEN_IN_MESSAGE_RE =
  /\b(?:reasoning_effort|reasoning\.effort|reasoning\.summary|reasoning\.encrypted_content|thinking_budget|enable_thinking|thinking_mode|thinking_level|thinking_summaries|thinking_config|thinkingConfig|thinkingBudget|thinkingLevel|output_config|budget_tokens|between_tools)\b|["'`]?(?:thinking|reasoning|effort|adaptive)["'`]?\s*(?:parameter|field|mode|type|option|is not|not supported|unsupported|invalid|cannot|must)/i;

const REJECTION_PHRASE_RE =
  /(?:unknown|unrecognized|unsupported|not\s+supported|extra\s+inputs\s+are\s+not\s+permitted|unexpected|invalid[_\s-]*value|invalid[_\s-]*parameter|invalid[_\s-]*argument|illegal|must\s+be\s+one\s+of|does\s+not\s+support|cannot\s+disable\s+thinking|thinking\s+cannot\s+be\s+disabled|budget_tokens.*max_tokens|max_tokens.*budget_tokens|参数非法|不支持|未知参数|非法参数|不在可选范围)/i;

function extractStructuredErrorInfo(errorText: string): {
  explicitParam: string | null;
  combinedMessage: string;
} {
  let explicitParam: string | null = null;
  const parts: string[] = [];
  try {
    const parsed = JSON.parse(errorText);
    if (isRecord(parsed)) {
      const errObj = isRecord(parsed.error) ? parsed.error : parsed;
      const rawParam = errObj.param ?? errObj.parameter ?? errObj.field;
      if (typeof rawParam === "string" && rawParam.trim()) {
        explicitParam = rawParam.trim();
      }
      for (const candidate of [errObj.message, errObj.code, errObj.type, parsed.message, parsed.detail]) {
        if (typeof candidate === "string" && candidate.trim()) {
          parts.push(candidate.trim());
        }
      }
      if (Array.isArray(errObj.details)) {
        for (const item of errObj.details) {
          if (isRecord(item)) {
            if (typeof item.message === "string") parts.push(item.message);
            if (Array.isArray(item.fieldViolations)) {
              for (const fv of item.fieldViolations) {
                if (isRecord(fv)) {
                  if (!explicitParam && typeof fv.field === "string") explicitParam = fv.field;
                  if (typeof fv.description === "string") parts.push(fv.description);
                }
              }
            }
          }
        }
      }
      if (Array.isArray(parsed.detail)) {
        // FastAPI / Pydantic v2 validation errors: [{ loc: ["body", "reasoning_effort"], msg: "..." }]
        for (const d of parsed.detail) {
          if (isRecord(d)) {
            if (Array.isArray(d.loc)) {
              const locPath = d.loc
                .filter((seg) => seg !== "body")
                .map((seg) => String(seg))
                .join(".");
              if (!explicitParam && locPath) explicitParam = locPath;
            }
            if (typeof d.msg === "string") parts.push(d.msg);
          }
        }
      }
    }
  } catch {
    // 非 JSON 纯文本错误体：直接走文本匹配
  }
  if (parts.length === 0) parts.push(errorText);
  return { explicitParam, combinedMessage: parts.join(" | ") };
}

function isReasoningParamBlamed(errorText: string): boolean {
  if (!errorText || !errorText.trim()) return false;
  const { explicitParam, combinedMessage } = extractStructuredErrorInfo(errorText);

  if (explicitParam) {
    if (REASONING_PARAM_NAME_RE.test(explicitParam)) {
      if (/^include/i.test(explicitParam)) {
        return /encrypted_content|reasoning/i.test(combinedMessage);
      }
      return true;
    }
    if (
      NON_REASONING_EXPLICIT_PARAM_RE.test(explicitParam) &&
      !/budget_tokens/i.test(combinedMessage)
    ) {
      return false;
    }
  }

  return REASONING_TOKEN_IN_MESSAGE_RE.test(combinedMessage) && REJECTION_PHRASE_RE.test(combinedMessage);
}

/**
 * 若 `responseStatus === 400` 且上游明确指认请求体中的推理控制参数非法/不支持，
 * 返回剥离全部推理控制参数后的干净 JSON 字符串；否则返回 `null`。
 */
export function stripRejectedReasoningParamsFromBody(
  rawBodyText: string | null | undefined,
  responseStatus: number,
  responseBodyText: string,
): string | null {
  if (responseStatus !== 400) return null;
  if (typeof rawBodyText !== "string" || !QUICK_REASONING_BODY_MARKER_RE.test(rawBodyText)) {
    return null;
  }
  if (!isReasoningParamBlamed(responseBodyText)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBodyText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const clone: Record<string, unknown> = { ...parsed };
  let strippedAny = false;

  for (const key of [
    "reasoning_effort",
    "reasoning",
    "thinking",
    "output_config",
    "enable_thinking",
    "thinking_budget",
    "thinking_mode",
  ]) {
    if (key in clone) {
      delete clone[key];
      strippedAny = true;
    }
  }

  if (Array.isArray(clone.include)) {
    const filtered = clone.include.filter((item) => item !== "reasoning.encrypted_content");
    if (filtered.length !== clone.include.length) {
      strippedAny = true;
      if (filtered.length > 0) clone.include = filtered;
      else delete clone.include;
    }
  }

  if (isRecord(clone.extra_body) && isRecord(clone.extra_body.google) && "thinking_config" in clone.extra_body.google) {
    const nextGoogle = { ...clone.extra_body.google };
    delete nextGoogle.thinking_config;
    const nextExtra = { ...clone.extra_body };
    if (Object.keys(nextGoogle).length > 0) nextExtra.google = nextGoogle;
    else delete nextExtra.google;
    if (Object.keys(nextExtra).length > 0) clone.extra_body = nextExtra;
    else delete clone.extra_body;
    strippedAny = true;
  }

  if (isRecord(clone.generationConfig) && "thinkingConfig" in clone.generationConfig) {
    const nextGen = { ...clone.generationConfig };
    delete nextGen.thinkingConfig;
    clone.generationConfig = nextGen;
    strippedAny = true;
  }

  if (
    isRecord(clone.generation_config) &&
    ("thinking_level" in clone.generation_config || "thinking_summaries" in clone.generation_config)
  ) {
    const nextGen = { ...clone.generation_config };
    delete nextGen.thinking_level;
    delete nextGen.thinking_summaries;
    clone.generation_config = nextGen;
    strippedAny = true;
  }

  return strippedAny ? JSON.stringify(clone) : null;
}

async function extractRequestBodyString(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<string | null> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array || init?.body instanceof ArrayBuffer) {
    return new TextDecoder().decode(init.body);
  }
  if (input instanceof Request && init?.body === undefined && input.body !== null) {
    try {
      return await input.clone().text();
    } catch {
      return null;
    }
  }
  return null;
}

export type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
) => Promise<Response>;

/**
 * 包装任意 `fetch` 实现，为未知中转站/过时网关提供 HTTP 400 推理参数单次剥离重试保护。
 * 正常 2xx 及非推理 4xx/5xx 响应零额外开销原样返回。
 */
export function withReasoningParamFallback(
  baseFetch: FetchLike = (input, init) => globalThis.fetch(input, init),
): typeof fetch {
  const wrapped = async function fetchWithReasoningFallback(
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> {
    const rawBodyText = await extractRequestBodyString(input, init);
    const firstResponse = await baseFetch(input, init);
    if (firstResponse.status !== 400 || !rawBodyText || !QUICK_REASONING_BODY_MARKER_RE.test(rawBodyText)) {
      return firstResponse;
    }

    let errorText = "";
    try {
      errorText = await firstResponse.clone().text();
    } catch {
      return firstResponse;
    }

    const strippedBody = stripRejectedReasoningParamsFromBody(rawBodyText, 400, errorText);
    if (!strippedBody) {
      return firstResponse;
    }

    firstResponse.body?.cancel().catch(() => {});

    if (input instanceof Request) {
      const url = input.url;
      const mergedInit: RequestInit = {
        method: init?.method ?? input.method,
        headers: init?.headers ?? input.headers,
        signal: init?.signal ?? input.signal,
        ...init,
        body: strippedBody,
      };
      return baseFetch(url, mergedInit);
    }

    return baseFetch(input, { ...init, body: strippedBody });
  };

  return wrapped as typeof fetch;
}
