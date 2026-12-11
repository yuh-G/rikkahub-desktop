// model-providers/usage/probes/zhipu-coding-plan.ts — 智谱 GLM Coding Plan 套餐窗口探针。
//
// 端点(无公开文档,官方 CLI 同款;个人版与团队版共用,响应 shape 一致):
//   GET {origin}/api/monitor/usage/quota/limit        origin = api.z.ai | open.bigmodel.cn | dev.bigmodel.cn
//   团队版:{origin}/api/monitor/usage/quota/limit?type=2 + bigmodel-organization/bigmodel-project 头
// 鉴权:Authorization 头放**裸 API Key**(不带 Bearer 前缀,智谱惯例)。
//
// 响应形态(口径 2026-12-11 核实,详见记忆 subscription-usage-query-landscape):
//   { success, code, msg, data: { level: 套餐档, limits: [{
//       type: "TOKENS_LIMIT" | "CREDIT_LIMIT" | "TIME_LIMIT",
//       unit, number,          // 窗口时长编码:1=天 3=小时 5=分 6=周
//       usage, currentValue,   // usage=总额度, currentValue=已用(命名反直觉,按线上口径)
//       remaining, percentage, // percentage=已用百分比直读;否则 currentValue/usage 换算
//       nextResetTime          // unix ms
//   }] } }
// 窗口分类:分钟数折算后 300=session(5h)、10080=weekly、43200=monthly;TIME_LIMIT +
// unit:5 + number:1 是 MCP 每月限额伪装成「一分钟」→ monthly + label "MCP";其余未知
// 时长 → scoped 保留(不丢读数)。按量账户(无套餐)回 HTTP 200 + 业务错误
// {code:500, msg:"当前用户不存在coding plan", success:false} → unavailable 引导走金额轴。
// 老套餐(2026-02-12 前订阅)只回 1 条 limit,自然只有 5h 窗——读数里没有的就是没有。

import { presetIdOfProvider, ZHIPU_PROVIDER_ID } from "../../index";
import { USAGE_PROBE_META } from "../probe-meta";
import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

/** 智谱套餐接口的合法 origin(推理域名白名单;团队版固定国内站)。 */
const ZHIPU_QUOTA_HOSTS = new Set(["api.z.ai", "open.bigmodel.cn", "dev.bigmodel.cn"]);
export const ZHIPU_QUOTA_PATH = "/api/monitor/usage/quota/limit";

/** 从 baseUrl 解析套餐查询 origin;不在智谱域返回 null。 */
export function zhipuQuotaOriginOf(baseUrl: string): string | null {
  const host = hostOfBaseUrl(baseUrl);
  return host && ZHIPU_QUOTA_HOSTS.has(host) ? `https://${host}` : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** unit/number 编码 → 窗口分钟数。实测口径:unit 是语义锚,number 不参与乘法——
 *  unit:6 周窗的 number 实测出现过 7 和 1 两种(7 不是「7 周」),unit:3 的 5h 窗
 *  number=5 也不是「5 小时×5」;仅 unit:1(天)的 number 是真实天数。TIME_LIMIT +
 *  unit:5 + number:1 是 MCP 月度伪装成「一分钟」(见头注)。 */
function zhipuWindowMinutes(limit: Record<string, unknown>): number | null {
  const unit = asNumber(limit.unit);
  const number = asNumber(limit.number);
  if (unit === null || number === null || !Number.isInteger(number) || number <= 0) return null;
  if (limit.type === "TIME_LIMIT" && unit === 5 && number === 1) return USAGE_MONTHLY_MINUTES;
  if (unit === 3) return USAGE_SESSION_MINUTES;
  if (unit === 6) return USAGE_WEEKLY_MINUTES;
  if (unit === 1) return number * 1440;
  if (unit === 5) return number;
  return null;
}

function zhipuUsedPercent(limit: Record<string, unknown>): number | null {
  const reported = asNumber(limit.percentage);
  if (reported !== null) return usagePercent(reported);
  const total = asNumber(limit.usage);
  if (total !== null && total > 0) {
    const used = asNumber(limit.currentValue) ?? (asNumber(limit.remaining) !== null ? total - asNumber(limit.remaining)! : null);
    if (used !== null) return usagePercent((used / total) * 100);
  }
  return null;
}

/** 一条 limit → UsageWindow;取不到百分比/时长返回 null(不合成)。 */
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
  return {
    kind,
    usedPercent,
    windowMinutes,
    ...(label ? { label } : {}),
    ...(parseUsageResetTimestamp(limit.nextResetTime) !== null ? { resetsAt: parseUsageResetTimestamp(limit.nextResetTime)! } : {}),
  };
}

/** 响应体 → 读数;无套餐/业务错误抛 UsageProbeError。个人版与团队版共用。 */
export function parseZhipuQuotaPayload(payload: unknown): UsageProbeResult {
  if (!isRecord(payload)) throw new UsageProbeError("智谱套餐响应不是 JSON 对象", "unavailable");
  if (payload.success !== true) {
    const msg = typeof payload.msg === "string" ? payload.msg : "未知错误";
    const compact = msg.replace(/[\s_-]/g, "").toLowerCase();
    if (compact.includes("codingplan")) {
      throw new UsageProbeError("该账户没有 Coding Plan(按量付费账户请用余额查询)", "unavailable");
    }
    throw new UsageProbeError(`智谱套餐查询失败：${msg}`, "unavailable");
  }
  const data = isRecord(payload.data) ? payload.data : null;
  const limits = data && Array.isArray(data.limits) ? data.limits : [];
  const windows = limits
    .filter((limit) => isRecord(limit) && (limit.type === "TOKENS_LIMIT" || limit.type === "CREDIT_LIMIT" || limit.type === "TIME_LIMIT"))
    .map(zhipuWindowOf)
    .filter((window): window is UsageWindow => window !== null)
    // 时长升序:session → weekly → monthly,展示序即约束紧迫序。
    .sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0));
  if (windows.length === 0) {
    throw new UsageProbeError("智谱套餐响应没有可用的限额窗口", "unavailable");
  }
  return {
    windows,
    ...(data && typeof data.level === "string" && data.level.trim() ? { planType: data.level.trim() } : {}),
  };
}

/** 无套餐业务错误判定(团队版探测等调用方复用;见 parseZhipuQuotaPayload 的引导文案)。 */
export function isZhipuNoPlanPayload(payload: unknown): boolean {
  if (!isRecord(payload) || payload.success !== false) return false;
  const msg = typeof payload.msg === "string" ? payload.msg : "";
  return msg.replace(/[\s_-]/g, "").toLowerCase().includes("codingplan");
}

/** 智谱请求头:裸 Key 鉴权(不带 Bearer),团队版另加组织/项目头。 */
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
  matches(provider) {
    if (presetIdOfProvider(provider) === ZHIPU_PROVIDER_ID) return true;
    return zhipuQuotaOriginOf(provider.baseUrl) !== null;
  },
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const origin = zhipuQuotaOriginOf(provider.baseUrl) ?? "https://open.bigmodel.cn";
    const response = await ctx.http(`${origin}${ZHIPU_QUOTA_PATH}`, {
      headers: zhipuQuotaHeaders(provider.apiKey),
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    return parseZhipuQuotaPayload(response.json);
  },
};
