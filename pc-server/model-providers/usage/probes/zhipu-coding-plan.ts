// model-providers/usage/probes/zhipu-coding-plan.ts — 智谱 GLM Coding Plan 套餐窗口探针。
//
// 端点（个人版与团队版共用，响应 shape 一致）：
//   GET {origin}/api/monitor/usage/quota/limit        origin = api.z.ai | open.bigmodel.cn | dev.bigmodel.cn
//   团队版：{origin}/api/monitor/usage/quota/limit?type=2 + bigmodel-organization/bigmodel-project 头
// 鉴权：Authorization 头放裸 API Key（不带 Bearer 前缀，智谱惯例）。

import { matchesWindowProbe, USAGE_PROBE_META, ZHIPU_QUOTA_HOSTS } from "../probe-meta";
import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, nonEmptyString, requireProviderApiKey } from "../parse-utils";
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

export const ZHIPU_QUOTA_PATH = "/api/monitor/usage/quota/limit";

/** 从 baseUrl 解析套餐查询 origin；不在智谱域返回 null。 */
export function zhipuQuotaOriginOf(baseUrl: string): string | null {
  const host = hostOfBaseUrl(baseUrl);
  return host && ZHIPU_QUOTA_HOSTS.has(host) ? `https://${host}` : null;
}

/** unit/number 编码 → 窗口分钟数。实测口径：unit 是语义锚，number 不参与乘法——
 *  unit:6 周窗的 number 实测出现过 7 和 1 两种，unit:3 的 5h 窗 number=5 也不是「5×5」；
 *  仅 unit:1（天）的 number 是真实天数。TIME_LIMIT + unit:5 + number:1 是 MCP 月度。 */
function zhipuWindowMinutes(limit: Record<string, unknown>): number | null {
  const unit = asFiniteNumber(limit.unit);
  const number = asFiniteNumber(limit.number);
  if (unit === null || number === null || !Number.isInteger(number) || number <= 0) return null;
  if (limit.type === "TIME_LIMIT" && unit === 5 && number === 1) return USAGE_MONTHLY_MINUTES;
  if (unit === 3) return USAGE_SESSION_MINUTES;
  if (unit === 6) return USAGE_WEEKLY_MINUTES;
  if (unit === 1) return number * 1440;
  if (unit === 5) return number;
  return null;
}

function zhipuUsedPercent(limit: Record<string, unknown>): number | null {
  const reported = asFiniteNumber(limit.percentage);
  if (reported !== null) return usagePercent(reported);
  const total = asFiniteNumber(limit.usage);
  if (total !== null && total > 0) {
    const remaining = asFiniteNumber(limit.remaining);
    const used = asFiniteNumber(limit.currentValue) ?? (remaining !== null ? total - remaining : null);
    if (used !== null) return usagePercent((used / total) * 100);
  }
  return null;
}

function zhipuWindowOf(limit: unknown): UsageWindow | null {
  if (!isRecord(limit)) return null;
  const usedPercent = zhipuUsedPercent(limit);
  const windowMinutes = zhipuWindowMinutes(limit);
  if (usedPercent === null || windowMinutes === null) return null;
  let kind: UsageWindowKind;
  let label: string | undefined;
  if (windowMinutes === USAGE_SESSION_MINUTES) kind = "session";
  else if (windowMinutes === USAGE_WEEKLY_MINUTES) kind = "weekly";
  else if (windowMinutes === USAGE_MONTHLY_MINUTES && limit.type === "TIME_LIMIT") {
    kind = "monthly";
    label = "MCP";
  } else if (windowMinutes === USAGE_MONTHLY_MINUTES) kind = "monthly";
  else kind = "scoped";
  const resetsAt = rollingWindowResetTimestamp(usedPercent, limit.nextResetTime);
  return {
    kind,
    usedPercent,
    windowMinutes,
    ...(label ? { label } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

/** 响应体 → 读数；无套餐/业务错误抛 UsageProbeError。个人版与团队版共用。 */
export function parseZhipuQuotaPayload(payload: unknown, rawText = ""): UsageProbeResult {
  if (!isRecord(payload)) {
    throw new UsageProbeError("智谱套餐响应不是 JSON 对象", "unavailable", "parse_error");
  }
  if (payload.success !== true) {
    const msg = typeof payload.msg === "string" ? payload.msg : "未知错误";
    const compact = msg.replace(/[\s_-]/g, "").toLowerCase();
    if (compact.includes("codingplan")) {
      throw new UsageProbeError("该账户没有 Coding Plan（按量付费账户请用余额查询）", "unavailable", "no_plan");
    }
    throw new UsageProbeError(`智谱套餐查询失败：${msg}`, "unavailable", "upstream_error");
  }
  const data = isRecord(payload.data) ? payload.data : null;
  const limits = data && Array.isArray(data.limits) ? data.limits : [];
  const windows = limits
    .filter((limit) => isRecord(limit) && (limit.type === "TOKENS_LIMIT" || limit.type === "CREDIT_LIMIT" || limit.type === "TIME_LIMIT"))
    .map(zhipuWindowOf)
    .filter((window): window is UsageWindow => window !== null)
    .sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0));
  if (windows.length === 0) {
    throw new UsageProbeError("智谱套餐响应没有可用的限额窗口", "unavailable", "parse_error");
  }
  const planType = nonEmptyString(data?.level);
  return {
    windows,
    ...(planType ? { planType } : {}),
    ...(rawText ? { preview: rawText } : {}),
  };
}

/** 智谱请求头：裸 Key 鉴权（不带 Bearer），团队版另加组织/项目头。 */
export function zhipuQuotaHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: apiKey.trim(),
    "Content-Type": "application/json",
    "Accept-Language": "en-US,en",
    ...(extra ?? {}),
  };
}

export const zhipuCodingPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.zhipuCodingPlan,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.zhipuCodingPlan.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "智谱");
    const origin = zhipuQuotaOriginOf(provider.baseUrl) ?? "https://open.bigmodel.cn";
    const response = await ctx.http(`${origin}${ZHIPU_QUOTA_PATH}`, {
      headers: zhipuQuotaHeaders(apiKey),
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    return parseZhipuQuotaPayload(response.json, response.text);
  },
};
