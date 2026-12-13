// model-providers/usage/probes/volcengine-coding-plan.ts — 火山方舟 Agent Plan / Coding Plan
// 用量探针（控制面 OpenAPI + 火山签名 V4）。
//
// 签名变体（区别于标准 AWS SigV4）：
//   ① canonical headers 固定顺序 host;x-date;x-content-sha256;content-type（不按字母序）；
//   ② algorithm 为 HMAC-SHA256（无 AWS4 前缀）、credential scope 结尾 request、kDate=HMAC(SK, date)。
// 双 Plan 自动探测：先 GetAFPUsage（Agent Plan），空结果回落 GetCodingPlanUsage（Coding Plan）。
// HTTP 429/5xx 立即按 transient 失败并携带 Retry-After，绝不继续打第二次请求。

import { createHmac, createHash } from "node:crypto";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord } from "../parse-utils";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  rollingWindowResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";
import type { Provider } from "../../../foundation/types";

const VOLCENGINE_OPENAPI_HOST = "open.volcengineapi.com";
const VOLCENGINE_API_VERSION = "2024-01-01";
const VOLCENGINE_DEFAULT_REGION = "cn-beijing";
const VOLCENGINE_SERVICE = "ark";
const VOLCENGINE_CONTENT_TYPE = "application/json; charset=utf-8";
const VOLCENGINE_SIGNED_HEADERS = "host;x-date;x-content-sha256;content-type";
const VOLCENGINE_AKSK_HINT = "请检查 AccessKey ID / Secret 是否正确，且账号有方舟用量查询（OpenAPI）权限";

/** 数据面 baseUrl → 控制面 Region（ark.cn-beijing.volces.com → cn-beijing）。 */
export function volcengineRegionOf(baseUrl: string): string {
  const host = hostOfBaseUrl(baseUrl) ?? "";
  return host.split(".").find((part) => part.startsWith("cn-") || part.startsWith("ap-")) ?? VOLCENGINE_DEFAULT_REGION;
}

/** RFC3986 非保留字符之外全部 %XX（大写十六进制），canonical query 用。 */
function volcUriEncode(input: string): string {
  let out = "";
  for (const byte of Buffer.from(input, "utf8")) {
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d ||
      byte === 0x5f ||
      byte === 0x2e ||
      byte === 0x7e
    ) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** canonical query 按 key 字母序；同一份字符串既用于签名也用于实际 URL（逐字一致）。 */
export function volcengineCanonicalQuery(action: string, region: string): string {
  return [
    ["Action", action],
    ["Region", region],
    ["Version", VOLCENGINE_API_VERSION],
  ]
    .sort((left, right) => (left[0] < right[0] ? -1 : 1))
    .map(([key, value]) => `${volcUriEncode(key)}=${volcUriEncode(value)}`)
    .join("&");
}

const hmacSha256 = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();
const sha256Hex = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");

/** 火山签名 V4（变体差异见头注）；date 作参数注入，测试可锁定向量。 */
export function volcengineSignIn(
  accessKeyId: string,
  secretAccessKey: string,
  region: string,
  canonicalQuery: string,
  body: string,
  date: Date,
): { authorization: string; xDate: string; xContentSha256: string } {
  const xDate = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const shortDate = xDate.slice(0, 8);
  const xContentSha256 = sha256Hex(body);
  const canonicalHeaders = `host:${VOLCENGINE_OPENAPI_HOST}\nx-date:${xDate}\nx-content-sha256:${xContentSha256}\ncontent-type:${VOLCENGINE_CONTENT_TYPE}\n`;
  const canonicalRequest = `POST\n/\n${canonicalQuery}\n${canonicalHeaders}\n${VOLCENGINE_SIGNED_HEADERS}\n${xContentSha256}`;
  const credentialScope = `${shortDate}/${region}/${VOLCENGINE_SERVICE}/request`;
  const stringToSign = `HMAC-SHA256\n${xDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmacSha256(secretAccessKey, shortDate);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, VOLCENGINE_SERVICE);
  const kSigning = hmacSha256(kService, "request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");
  return {
    authorization: `HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${VOLCENGINE_SIGNED_HEADERS}, Signature=${signature}`,
    xDate,
    xContentSha256,
  };
}

function isVolcAuthErrorCode(code: string): boolean {
  const lowered = code.toLowerCase();
  return ["auth", "signature", "accessdenied", "denied", "unauthorized", "forbidden", "credential", "token"].some(
    (needle) => lowered.includes(needle),
  );
}

function isVolcRateLimitCode(code: string): boolean {
  const lowered = code.toLowerCase();
  return lowered.includes("throttl") || lowered.includes("flowlimit") || lowered.includes("ratelimit");
}

function volcWindow(kind: UsageWindowKind, windowMinutes: number, usedPercent: number, resetsAt: unknown): UsageWindow {
  const reset = rollingWindowResetTimestamp(usedPercent, resetsAt);
  return { kind, usedPercent, windowMinutes, ...(reset !== null ? { resetsAt: reset } : {}) };
}

/** GetAFPUsage 的 Result：绝对额度折百分比；Quota<=0 的窗口跳过（AFPDaily 故意忽略）。 */
function parseAfpWindows(result: Record<string, unknown>): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const [key, kind, minutes] of [
    ["AFPFiveHour", "session", USAGE_SESSION_MINUTES],
    ["AFPWeekly", "weekly", USAGE_WEEKLY_MINUTES],
    ["AFPMonthly", "monthly", USAGE_MONTHLY_MINUTES],
  ] as const) {
    const entry = isRecord(result[key]) ? result[key] : null;
    if (!entry) continue;
    const quota = asFiniteNumber(entry.Quota) ?? 0;
    if (quota <= 0) continue;
    const used = asFiniteNumber(entry.Used) ?? 0;
    const usedPercent = usagePercent((used / quota) * 100);
    if (usedPercent === null) continue;
    windows.push(volcWindow(kind, minutes, usedPercent, entry.ResetTime));
  }
  return windows;
}

/** GetCodingPlanUsage 的 Result：已用百分比直读，Level 归一，字段名防御式多匹配。 */
function parseCodingPlanWindows(result: Record<string, unknown>): UsageWindow[] {
  const raw = Array.isArray(result.QuotaUsage)
    ? result.QuotaUsage
    : Array.isArray(result.Usages)
      ? result.Usages
      : Array.isArray(result.Details)
        ? result.Details
        : [];
  const windows: UsageWindow[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const label = String(item.Level ?? item.Type ?? item.Period ?? item.Label ?? item.Window ?? "").toLowerCase();
    let kind: UsageWindowKind | null = null;
    let minutes = 0;
    if (["session", "5h", "fivehour", "five_hour", "rolling_5h"].includes(label)) {
      kind = "session";
      minutes = USAGE_SESSION_MINUTES;
    } else if (["weekly", "week", "7d"].includes(label)) {
      kind = "weekly";
      minutes = USAGE_WEEKLY_MINUTES;
    } else if (["monthly", "month"].includes(label)) {
      kind = "monthly";
      minutes = USAGE_MONTHLY_MINUTES;
    }
    if (kind === null) continue;
    const percent = usagePercent(
      asFiniteNumber(item.Percent) ??
        asFiniteNumber(item.UsedPercent) ??
        asFiniteNumber(item.UsagePercent) ??
        Number.NaN,
    );
    if (percent === null) continue;
    windows.push(volcWindow(kind, minutes, percent, item.ResetTime ?? item.ResetTimestamp));
  }
  return windows;
}

/** 一次 OpenAPI 调用：签名 → POST → 瞬时 HTTP 429/5xx 优先失败 → 信封鉴权/业务错误分类。 */
async function volcCall(
  ctx: UsageProbeContext,
  provider: Provider,
  region: string,
  action: string,
): Promise<{ result: Record<string, unknown> | null; envelopeError: string | null; rawText: string }> {
  const credentials = provider.usageOption?.credentials ?? {};
  const accessKeyId = String(credentials.volcengine_access_key_id ?? "").trim();
  const secretAccessKey = String(credentials.volcengine_secret_access_key ?? "").trim();
  if (!accessKeyId) {
    throw new UsageProbeError("火山用量查询缺少 AccessKey ID", "unavailable", "missing_credentials", {
      missingField: "volcengine_access_key_id",
    });
  }
  if (!secretAccessKey) {
    throw new UsageProbeError("火山用量查询缺少 Secret AccessKey", "unavailable", "missing_credentials", {
      missingField: "volcengine_secret_access_key",
    });
  }
  const canonicalQuery = volcengineCanonicalQuery(action, region);
  const { authorization, xDate, xContentSha256 } = volcengineSignIn(
    accessKeyId,
    secretAccessKey,
    region,
    canonicalQuery,
    "",
    new Date(ctx.now()),
  );
  const response = await ctx.http(`https://${VOLCENGINE_OPENAPI_HOST}/?${canonicalQuery}`, {
    method: "POST",
    headers: {
      "X-Date": xDate,
      "X-Content-Sha256": xContentSha256,
      "Content-Type": VOLCENGINE_CONTENT_TYPE,
      Authorization: authorization,
    },
    body: "",
  });
  // HTTP 429 / 5xx 属于瞬时网关故障，立即按 transient 失败并透出 Retry-After，不继续打回落请求。
  if (response.status === 429 || response.status >= 500) {
    throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
  }
  if (!isRecord(response.json)) {
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    throw new UsageProbeError("火山用量响应不是 JSON 对象", "unavailable", "parse_error");
  }
  const envelope = response.json;
  const error =
    isRecord(envelope.ResponseMetadata) && isRecord(envelope.ResponseMetadata.Error)
      ? envelope.ResponseMetadata.Error
      : null;
  if (error) {
    const code = String(error.Code ?? "");
    const message = String(error.Message ?? "");
    if (isVolcAuthErrorCode(code)) {
      throw new UsageProbeError(`鉴权失败（${code}）：${message}。${VOLCENGINE_AKSK_HINT}`, "unavailable", "auth_rejected");
    }
    if (isVolcRateLimitCode(code)) {
      throw new UsageProbeError(`火山 OpenAPI 限流（${code}）：${message}`, "transient", "rate_limited");
    }
    return { result: null, envelopeError: `${code}: ${message}`, rawText: response.text };
  }
  if (!response.ok) {
    throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
  }
  return { result: isRecord(envelope.Result) ? envelope.Result : null, envelopeError: null, rawText: response.text };
}

export const volcengineCodingPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.volcengineCodingPlan,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.volcengineCodingPlan.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const region = volcengineRegionOf(provider.baseUrl);
    // 双 Plan 自动探测：Agent Plan（绝对额度）先行，空结果回落 Coding Plan（百分比）。
    const afp = await volcCall(ctx, provider, region, "GetAFPUsage");
    const afpWindows = afp.result ? parseAfpWindows(afp.result) : [];
    if (afpWindows.length > 0) {
      return { windows: afpWindows, planType: "Agent Plan", preview: afp.rawText };
    }
    const coding = await volcCall(ctx, provider, region, "GetCodingPlanUsage");
    const codingWindows = coding.result ? parseCodingPlanWindows(coding.result) : [];
    if (codingWindows.length > 0) {
      return { windows: codingWindows, planType: "Coding Plan", preview: coding.rawText };
    }
    const detail = afp.envelopeError ?? coding.envelopeError;
    throw new UsageProbeError(
      detail ? `火山未返回可用额度：${detail}` : "火山账户没有 Agent Plan / Coding Plan 读数（或 AK/SK 无用量查询权限）",
      "unavailable",
      "no_plan",
    );
  },
};
