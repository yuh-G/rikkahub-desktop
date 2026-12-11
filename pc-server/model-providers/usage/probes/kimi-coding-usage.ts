// model-providers/usage/probes/kimi-coding-usage.ts — Kimi For Coding 订阅用量探针。
//
// 端点(Kimi 官方 CLI 同款,API Key 与 OAuth 令牌同端点;我们持订阅 OAuth 走令牌):
//   GET https://api.kimi.com/coding/v1/usages      (国内)
//   GET https://api.kimi.ai/coding/v1/usages       (海外;两套账号体系互不鉴权,按供应商
//   baseUrl 的域选择,填错域只会 401)
// 归一化必须补 /v1(用户 baseUrl 常是不带 /v1 的 .../coding,直接拼 /usages 会 404)。
//
// 响应形态(口径 2026-12-11 核实,详见记忆 subscription-usage-query-landscape):
//   { limits: [{ window: {duration, timeUnit}, detail: {limit, remaining, used, resetTime} }],  // 5h 窗
//     usage: { limit, remaining, resetTime },                                                    // 周窗
//     usages: { limit_5h/limit_7d/limit_month_total/limit_month_code: { used_ratio(0..1), reset_time } } }
// 旧计数字段优先(limits/usage);usages 比例字段只补缺失档位(部分旧套餐 ratio 曾回 0,
// 不能覆盖)。月总额度(month_total)与月编程额度(month_code)是两个独立桶:前者 monthly,
// 后者 scoped(label=月编程额度),不合并。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { USAGE_PROBE_META } from "../probe-meta";
import {
  hostOfBaseUrl,
  oauthFlowIdOf,
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
} from "../types";

const KIMI_USAGE_HOSTS: Readonly<Record<string, string>> = {
  "api.kimi.com": "https://api.kimi.com",
  "api.kimi.ai": "https://api.kimi.ai",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
};

/** limit/remaining 旧计数 → 已用百分比。 */
function counterWindow(raw: unknown, kind: UsageWindow["kind"], windowMinutes: number): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const limit = asNumber(raw.limit);
  if (limit === null || limit <= 0) return null;
  const used = asNumber(raw.used) ?? (asNumber(raw.remaining) !== null ? limit - asNumber(raw.remaining)! : null);
  if (used === null) return null;
  const usedPercent = usagePercent((used / limit) * 100);
  if (usedPercent === null) return null;
  const resetsAt = parseUsageResetTimestamp(raw.resetTime ?? raw.resetAt);
  return { kind, usedPercent, windowMinutes, ...(resetsAt !== null ? { resetsAt } : {}) };
}

/** limits[].window {duration, timeUnit} → 分钟数;识别不了返回 null。 */
function kimiWindowMinutes(window: unknown): number | null {
  if (!isRecord(window)) return null;
  const duration = asNumber(window.duration);
  if (duration === null || duration <= 0) return null;
  const unit = String(window.timeUnit ?? "").toUpperCase();
  if (unit.includes("MINUTE")) return duration;
  if (unit.includes("HOUR")) return duration * 60;
  if (unit.includes("DAY")) return duration * 60 * 24;
  if (unit.includes("SECOND")) return Math.round(duration / 60);
  return null;
}

/** usages 比例字段(used_ratio 0..1)→ 窗口;只用于补缺失档位。 */
function ratioWindow(raw: unknown, kind: UsageWindow["kind"], windowMinutes: number, label?: string): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const ratio = asNumber(raw.used_ratio);
  if (ratio === null) return null;
  const usedPercent = usagePercent(ratio * 100);
  if (usedPercent === null) return null;
  const resetsAt = parseUsageResetTimestamp(raw.reset_time);
  return { kind, usedPercent, windowMinutes, ...(label ? { label } : {}), ...(resetsAt !== null ? { resetsAt } : {}) };
}

export const kimiCodingUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.kimiCoding,
  matches(provider) {
    return oauthFlowIdOf(provider) === "kimi-coding";
  },
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) throw new UsageProbeError("请先完成 Kimi 订阅登录后再查询用量", "unavailable");
    const host = KIMI_USAGE_HOSTS[hostOfBaseUrl(provider.baseUrl) ?? ""];
    if (!host) throw new UsageProbeError("Kimi 用量查询仅支持官方域名(api.kimi.com / api.kimi.ai)", "unavailable");
    const credential = await ctx.oauthCredential(provider);
    const response = await ctx.http(`${host}/coding/v1/usages`, {
      headers: {
        Authorization: `Bearer ${credential.access}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) throw new UsageProbeError("Kimi 用量响应不是 JSON 对象", "unavailable");
    const payload = response.json;

    // 旧计数:limits[] 取窗口时长最接近 5h 的一条做 session;usage 为周窗。
    let session: UsageWindow | null = null;
    let sessionDistance = Number.POSITIVE_INFINITY;
    if (Array.isArray(payload.limits)) {
      for (const limit of payload.limits) {
        if (!isRecord(limit) || !isRecord(limit.detail)) continue;
        const mapped = counterWindow(limit.detail, "session", 300);
        if (!mapped) continue;
        const minutes = kimiWindowMinutes(limit.window);
        const distance = minutes !== null ? Math.abs(minutes - 300) : Number.POSITIVE_INFINITY;
        if (distance < sessionDistance) {
          session = mapped;
          sessionDistance = distance;
        }
      }
    }
    const weekly = counterWindow(payload.usage, "weekly", 10080);

    const usages = isRecord(payload.usages) ? payload.usages : null;
    const sessionFallback = ratioWindow(usages?.limit_5h, "session", 300);
    const weeklyFallback = ratioWindow(usages?.limit_7d, "weekly", 10080);
    const monthTotal = ratioWindow(usages?.limit_month_total, "monthly", USAGE_MONTHLY_MINUTES);
    const monthCode = ratioWindow(usages?.limit_month_code, "scoped", USAGE_MONTHLY_MINUTES, "月编程额度");

    const windows: UsageWindow[] = [];
    if (session ?? sessionFallback) windows.push((session ?? sessionFallback)!);
    if (weekly ?? weeklyFallback) windows.push((weekly ?? weeklyFallback)!);
    if (monthTotal) windows.push(monthTotal);
    if (monthCode) windows.push(monthCode);
    if (windows.length === 0) {
      throw new UsageProbeError("Kimi 订阅响应没有可用的用量窗口", "unavailable");
    }
    return { windows };
  },
};
