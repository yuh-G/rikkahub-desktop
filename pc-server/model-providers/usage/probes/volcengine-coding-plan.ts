// model-providers/usage/probes/volcengine-coding-plan.ts — 火山方舟 Agent Plan / Coding Plan
// 用量探针(控制面 OpenAPI + 火山签名 V4)。
//
// 与数据面 Bearer 家族(智谱/MiniMax/Kimi)不同,火山用量在**控制面统一网关**:
//   POST https://open.volcengineapi.com/?Action=...&Version=2024-01-01&Region=cn-beijing
// 强制火山签名 V4(AK/SK)——推理 Bearer Key 会被网关 400 InvalidAuthorization 拒绝,故
// 凭据走 credentialFields(usageOption.credentials 的 AK/SK,执行器必填总闸把关),与
// 推理 Key 两套体系。Region 从 baseUrl 提取(ark.cn-beijing.volces.com → cn-beijing,
// 识别不了回落 cn-beijing);host *.volces.com 命中(预置与自建同规)。
//
// 签名是 AWS SigV4 的火山变体(两处致命差异,照标准 SigV4 抄必失败):
//   ① canonical headers 用**固定顺序** host;x-date;x-content-sha256;content-type(不按字母序);
//   ② algorithm 串 HMAC-SHA256(无 AWS4 前缀)、credential scope 结尾 request(非 aws4_request)、
//      kDate=HMAC(SK, date)(SK 不加前缀)。canonical query 仍按 key 字母序,service=ark,POST 空 body。
//
// 双 Plan 自动探测(与官方控制台口径一致):先 GetAFPUsage(Agent Plan,Result 回绝对额度
// {AFPFiveHour/AFPWeekly/AFPMonthly: {Quota, Used, ResetTime}},Quota<=0 视为未订阅/未启用
// → 空结果回落);再 GetCodingPlanUsage(Coding Plan,Result.QuotaUsage[] 回
// {Level: session|weekly|monthly, Percent(已用), ResetTime(秒)},官方未给逐字段规格,
// 字段名防御式多匹配)。AFPDaily 被官方控制台隐藏(Quota 常高于周上限,历史默认值),
// 跳过。OpenAPI 信封 ResponseMetadata.Error 的鉴权类错误码硬停引导换 AK/SK。

import { createHmac, createHash } from "node:crypto";
import { USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
} from "../types";
import type { Provider } from "../../../foundation/types";

const VOLCENGINE_OPENAPI_HOST = "open.volcengineapi.com";
const VOLCENGINE_API_VERSION = "2024-01-01";
const VOLCENGINE_DEFAULT_REGION = "cn-beijing";
const VOLCENGINE_SERVICE = "ark";
const VOLCENGINE_CONTENT_TYPE = "application/json; charset=utf-8";
const VOLCENGINE_SIGNED_HEADERS = "host;x-date;x-content-sha256;content-type";
const VOLCENGINE_AKSK_HINT = "请检查 AccessKey ID / Secret 是否正确,且账号有方舟用量查询(OpenAPI)权限";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
};

/** 数据面 baseUrl → 控制面 Region(ark.cn-beijing.volces.com → cn-beijing)。 */
export function volcengineRegionOf(baseUrl: string): string {
  const host = hostOfBaseUrl(baseUrl) ?? "";
  return host.split(".").find((part) => part.startsWith("cn-") || part.startsWith("ap-")) ?? VOLCENGINE_DEFAULT_REGION;
}

/** RFC3986 非保留字符之外全部 %XX(大写十六进制),canonical query 用。 */
function volcUriEncode(input: string): string {
  let out = "";
  for (const byte of Buffer.from(input, "utf8")) {
    if ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x5f || byte === 0x2e || byte === 0x7e) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** canonical query 按 key 字母序;同一份字符串既用于签名也用于实际 URL(逐字一致)。 */
export function volcengineCanonicalQuery(action: string, region: string): string {
  return [["Action", action], ["Region", region], ["Version", VOLCENGINE_API_VERSION]]
    .sort((left, right) => (left[0] < right[0] ? -1 : 1))
    .map(([key, value]) => `${volcUriEncode(key)}=${volcUriEncode(value)}`)
    .join("&");
}

const hmacSha256 = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();
const sha256Hex = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");

/** 火山签名 V4(变体差异见头注);date 作参数注入,测试可锁定向量。返回三头。 */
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
  // 固定顺序 canonical headers(火山特有,不按字母序)。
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
  return ["auth", "signature", "accessdenied", "denied", "unauthorized", "forbidden", "credential", "token"].some((needle) => lowered.includes(needle));
}

function volcWindow(kind: UsageWindowKind, windowMinutes: number, usedPercent: number, resetsAt: unknown): UsageWindow {
  const reset = parseUsageResetTimestamp(resetsAt);
  return { kind, usedPercent, windowMinutes, ...(reset !== null ? { resetsAt: reset } : {}) };
}

/** GetAFPUsage 的 Result:绝对额度折百分比;Quota<=0 的窗口跳过(= 未订阅/未启用)。 */
function parseAfpWindows(result: Record<string, unknown>): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const [key, kind, minutes] of [
    ["AFPFiveHour", "session", 300],
    ["AFPWeekly", "weekly", 10080],
    ["AFPMonthly", "monthly", 43200],
  ] as const) {
    const entry = isRecord(result[key]) ? result[key] : null;
    if (!entry) continue;
    const quota = asNumber(entry.Quota) ?? 0;
    if (quota <= 0) continue;
    const used = asNumber(entry.Used) ?? 0;
    const usedPercent = usagePercent((used / quota) * 100);
    if (usedPercent === null) continue;
    windows.push(volcWindow(kind, minutes, usedPercent, entry.ResetTime));
  }
  return windows;
}

/** GetCodingPlanUsage 的 Result:只给已用百分比;Level 归一,字段名防御式多匹配。 */
function parseCodingPlanWindows(result: Record<string, unknown>): UsageWindow[] {
  const raw = Array.isArray(result.QuotaUsage) ? result.QuotaUsage
    : Array.isArray(result.Usages) ? result.Usages
    : Array.isArray(result.Details) ? result.Details
    : [];
  const windows: UsageWindow[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const label = String(item.Level ?? item.Type ?? item.Period ?? item.Label ?? item.Window ?? "").toLowerCase();
    let kind: UsageWindowKind | null = null;
    let minutes = 0;
    if (["session", "5h", "fivehour", "five_hour", "rolling_5h"].includes(label)) {
      kind = "session";
      minutes = 300;
    } else if (["weekly", "week", "7d"].includes(label)) {
      kind = "weekly";
      minutes = 10080;
    } else if (["monthly", "month"].includes(label)) {
      kind = "monthly";
      minutes = 43200;
    }
    if (kind === null) continue;
    const percent = usagePercent(asNumber(item.Percent) ?? asNumber(item.UsedPercent) ?? asNumber(item.UsagePercent) ?? Number.NaN);
    if (percent === null) continue;
    windows.push(volcWindow(kind, minutes, percent, item.ResetTime ?? item.ResetTimestamp));
  }
  return windows;
}

/** 一次 OpenAPI 调用:签名 → POST → 信封/鉴权错误分类(0/200 形态照走,由调用方解析)。 */
async function volcCall(
  ctx: UsageProbeContext,
  provider: Provider,
  region: string,
  action: string,
): Promise<{ result: Record<string, unknown> | null; envelopeError: string | null }> {
  const credentials = provider.usageOption?.credentials ?? {};
  const accessKeyId = String(credentials.volcengine_access_key_id ?? "").trim();
  const secretAccessKey = String(credentials.volcengine_secret_access_key ?? "").trim();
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
  if (!isRecord(response.json)) throw new UsageProbeError("火山用量响应不是 JSON 对象", "unavailable");
  const envelope = response.json;
  const error = isRecord(envelope.ResponseMetadata) && isRecord(envelope.ResponseMetadata.Error)
    ? envelope.ResponseMetadata.Error
    : null;
  if (error) {
    const code = String(error.Code ?? "");
    const message = String(error.Message ?? "");
    if (isVolcAuthErrorCode(code)) {
      throw new UsageProbeError(`鉴权失败（${code}）：${message}。${VOLCENGINE_AKSK_HINT}`, "unavailable");
    }
    return { result: null, envelopeError: `${code}: ${message}` };
  }
  return { result: isRecord(envelope.Result) ? envelope.Result : null, envelopeError: null };
}

export const volcengineCodingPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.volcengineCodingPlan,
  matches(provider) {
    const host = hostOfBaseUrl(provider.baseUrl);
    return host !== null && (host === "volces.com" || host.endsWith(".volces.com"));
  },
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const region = volcengineRegionOf(provider.baseUrl);
    // 双 Plan 自动探测:Agent Plan(绝对额度)先行,空结果回落 Coding Plan(百分比)。
    const afp = await volcCall(ctx, provider, region, "GetAFPUsage");
    const afpWindows = afp.result ? parseAfpWindows(afp.result) : [];
    if (afpWindows.length > 0) {
      return { windows: afpWindows, planType: "Agent Plan" };
    }
    const coding = await volcCall(ctx, provider, region, "GetCodingPlanUsage");
    const codingWindows = coding.result ? parseCodingPlanWindows(coding.result) : [];
    if (codingWindows.length > 0) {
      return { windows: codingWindows, planType: "Coding Plan" };
    }
    const detail = afp.envelopeError ?? coding.envelopeError;
    throw new UsageProbeError(
      detail ? `火山未返回可用额度：${detail}` : "火山账户没有 Agent Plan / Coding Plan 读数（或 AK/SK 无用量查询权限）",
      "unavailable",
    );
  },
};
