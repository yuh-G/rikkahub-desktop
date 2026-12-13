// model-providers/usage/probes/kimi-coding-usage.ts — Kimi For Coding 订阅/套餐用量探针。
//
// 端点（Kimi 官方 CLI 同款，OAuth 令牌与 API Key 同端点）：
//   GET https://api.kimi.com/coding/v1/usages      （国内）
//   GET https://api.kimi.ai/coding/v1/usages       （海外）
// 支持双凭据轨：订阅行（authMode === "oauth"）走 OAuth 令牌；API Key 行（手动指定探针）走 apiKey。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, requireProviderApiKey } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  rollingWindowResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const KIMI_USAGE_HOSTS: Readonly<Record<string, string>> = {
  "api.kimi.com": "https://api.kimi.com",
  "api.kimi.ai": "https://api.kimi.ai",
  "api.moonshot.cn": "https://api.kimi.com",
  "api.moonshot.ai": "https://api.kimi.ai",
};

/** limit/remaining 旧计数 → 已用百分比。 */
function counterWindow(raw: unknown, kind: UsageWindow["kind"], windowMinutes: number): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const limit = asFiniteNumber(raw.limit);
  if (limit === null || limit <= 0) return null;
  const remaining = asFiniteNumber(raw.remaining);
  const used = asFiniteNumber(raw.used) ?? (remaining !== null ? limit - remaining : null);
  if (used === null) return null;
  const usedPercent = usagePercent((used / limit) * 100);
  if (usedPercent === null) return null;
  const resetsAt = rollingWindowResetTimestamp(usedPercent, raw.resetTime ?? raw.resetAt);
  return { kind, usedPercent, windowMinutes, ...(resetsAt !== null ? { resetsAt } : {}) };
}

/** limits[].window { duration, timeUnit } → 分钟数；识别不了返回 null。 */
function kimiWindowMinutes(window: unknown): number | null {
  if (!isRecord(window)) return null;
  const duration = asFiniteNumber(window.duration);
  if (duration === null || duration <= 0) return null;
  const unit = String(window.timeUnit ?? "").toUpperCase();
  if (unit.includes("MINUTE")) return duration;
  if (unit.includes("HOUR")) return duration * 60;
  if (unit.includes("DAY")) return duration * 60 * 24;
  if (unit.includes("SECOND")) return Math.round(duration / 60);
  return null;
}

/** usages 比例字段（used_ratio 0..1）→ 窗口；只用于补缺失档位。 */
function ratioWindow(
  raw: unknown,
  kind: UsageWindow["kind"],
  windowMinutes: number,
  labelKey?: string,
): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const ratio = asFiniteNumber(raw.used_ratio);
  if (ratio === null) return null;
  const usedPercent = usagePercent(ratio * 100);
  if (usedPercent === null) return null;
  const resetsAt = rollingWindowResetTimestamp(usedPercent, raw.reset_time);
  return {
    kind,
    usedPercent,
    windowMinutes,
    ...(labelKey ? { labelKey } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

export const kimiCodingUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.kimiCoding,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.kimiCoding.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    let bearerToken: string;
    if (provider.authMode === "oauth" || provider.oauth || provider.oauthFlow) {
      if (!provider.oauth) {
        throw new UsageProbeError("请先完成 Kimi 订阅登录后再查询用量", "unavailable", "not_signed_in");
      }
      bearerToken = (await ctx.oauthCredential(provider)).access;
    } else {
      bearerToken = requireProviderApiKey(provider, "Kimi");
    }

    const host = KIMI_USAGE_HOSTS[hostOfBaseUrl(provider.baseUrl) ?? ""];
    if (!host) {
      throw new UsageProbeError(
        "Kimi 用量查询仅支持官方域名（api.kimi.com / api.kimi.ai）",
        "unavailable",
        "not_configured",
      );
    }
    const response = await ctx.http(`${host}/coding/v1/usages`, {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("Kimi 用量响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const payload = response.json;

    // 旧计数：limits[] 取窗口时长最接近 5h 的一条做 session（无 window 字段时保底首条有效项）。
    let session: UsageWindow | null = null;
    let sessionDistance = Number.POSITIVE_INFINITY;
    if (Array.isArray(payload.limits)) {
      for (const limit of payload.limits) {
        if (!isRecord(limit) || !isRecord(limit.detail)) continue;
        const mapped = counterWindow(limit.detail, "session", USAGE_SESSION_MINUTES);
        if (!mapped) continue;
        const minutes = kimiWindowMinutes(limit.window);
        const distance = minutes !== null ? Math.abs(minutes - USAGE_SESSION_MINUTES) : Number.POSITIVE_INFINITY;
        if (session === null || distance < sessionDistance) {
          session = mapped;
          sessionDistance = distance;
        }
      }
    }
    const weekly = counterWindow(payload.usage, "weekly", USAGE_WEEKLY_MINUTES);

    const usages = isRecord(payload.usages) ? payload.usages : null;
    const sessionFallback = ratioWindow(usages?.limit_5h, "session", USAGE_SESSION_MINUTES);
    const weeklyFallback = ratioWindow(usages?.limit_7d, "weekly", USAGE_WEEKLY_MINUTES);
    const monthTotal = ratioWindow(usages?.limit_month_total, "monthly", USAGE_MONTHLY_MINUTES);
    const monthCode = ratioWindow(usages?.limit_month_code, "scoped", USAGE_MONTHLY_MINUTES, "monthly_code");

    const windows: UsageWindow[] = [];
    if (session ?? sessionFallback) windows.push((session ?? sessionFallback)!);
    if (weekly ?? weeklyFallback) windows.push((weekly ?? weeklyFallback)!);
    if (monthTotal) windows.push(monthTotal);
    if (monthCode) windows.push(monthCode);
    if (windows.length === 0) {
      throw new UsageProbeError("Kimi 订阅响应没有可用的用量窗口", "unavailable", "parse_error");
    }
    return { windows, preview: response.text };
  },
};
