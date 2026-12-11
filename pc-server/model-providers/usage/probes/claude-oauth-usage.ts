// model-providers/usage/probes/claude-oauth-usage.ts — Claude Pro/Max 订阅用量探针。
//
// 端点(Claude Code 官方客户端同款,OAuth 令牌直查,无需被动采集响应头):
//   GET https://api.anthropic.com/api/oauth/usage
//   Authorization: Bearer <access> + anthropic-beta: oauth-2025-04-20
// 令牌取 freshSubscriptionCredential(锁内刷新;Claude 订阅 chatCapable 闸门只护
// 聊天出站路径,探针取令牌是合规通道,见 auth/flows.ts 闸门注释)。
//
// 响应形态(口径 2026-12-11 核实,详见记忆 subscription-usage-query-landscape):
//   { five_hour: {utilization|used_percentage, resets_at},   // 0-100 已用
//     seven_day: {...},
//     limits: [{kind: "weekly_scoped", percent, resets_at, scope: {model: {display_name}}}],
//     spend: {used/limit/cap/balance: {amount_minor, currency, exponent}, percent},
//     extra_usage: {monthly_limit, used_credits, utilization, currency, decimal_places} }
// 映射:five_hour→session、seven_day→weekly、weekly_scoped→scoped(label=模型名,
// 如 Fable/Opus/Sonnet 的模型专属周窗)、spend/extra_usage→amounts(currency,小额单位
// 金额按 exponent 折主单位)。企业席位没有 5h/7d 窗时,月度消费上限是唯一约束 →
// 折成 monthly 窗(43200 分)。已用 0 的窗口省略 resetsAt(上游此时给占位时间)。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { USAGE_PROBE_META } from "../probe-meta";
import {
  oauthFlowIdOf,
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageAmount,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
} from "../types";

const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** Claude 小额单位金额:{amount_minor, currency, exponent} → 主单位数值;缺省 exponent=2。 */
function claudeMoneyToMajor(money: unknown): { amount: number; currency?: string } | null {
  if (typeof money === "number") return Number.isFinite(money) ? { amount: money } : null;
  if (!isRecord(money)) return null;
  const minor = asNumber(money.amount_minor);
  if (minor === null) return null;
  const exponent = asNumber(money.exponent) ?? 2;
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) return null;
  return {
    amount: minor / 10 ** exponent,
    ...(typeof money.currency === "string" ? { currency: money.currency } : {}),
  };
}

/** 顶层窗口:utilization/used_percentage 二选一(0-100 已用),已用 0 省略 resetsAt。 */
function claudeTopWindow(raw: unknown, kind: UsageWindow["kind"], windowMinutes: number): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercent = usagePercent(asNumber(raw.utilization) ?? asNumber(raw.used_percentage) ?? Number.NaN);
  if (usedPercent === null) return null;
  const resetsAt = usedPercent > 0 ? parseUsageResetTimestamp(raw.resets_at) : null;
  return { kind, usedPercent, windowMinutes, ...(resetsAt !== null ? { resetsAt } : {}) };
}

/** spend(新)与 extra_usage(旧)双形态 → 至多一行 amounts(spend 优先,旧形态仅兜底);
 *  只有消费上限没有 5h/7d 窗时(企业席位),上限百分比折成 monthly 窗。 */
function claudeAmounts(payload: Record<string, unknown>): { amounts: UsageAmount[]; monthlyFromSpend: UsageWindow | null } {
  let primary: UsageAmount | null = null;
  const spend = isRecord(payload.spend) ? payload.spend : null;
  if (spend) {
    const spent = claudeMoneyToMajor(spend.used);
    const limit = claudeMoneyToMajor(spend.limit) ?? claudeMoneyToMajor(isRecord(spend.cap) ? spend.cap.money : undefined);
    const balance = claudeMoneyToMajor(spend.balance);
    if (spent !== null || limit !== null || balance !== null) {
      // percent 直读优先;缺失但有 spent/limit 时换算(上游并非总给 percent)。
      const percent =
        usagePercent(asNumber(spend.percent) ?? Number.NaN) ??
        (limit !== null && limit.amount > 0 && spent !== null ? usagePercent((spent.amount / limit.amount) * 100) : null);
      primary = {
        kind: "currency",
        ...(balance !== null ? { balance: balance.amount } : {}),
        ...(spent !== null ? { spent: spent.amount } : {}),
        ...(limit !== null ? { spendLimit: limit.amount } : {}),
        ...(percent !== null ? { usedPercent: percent } : {}),
        ...((limit?.currency ?? spent?.currency ?? balance?.currency) ? { currencyCode: (limit?.currency ?? spent?.currency ?? balance?.currency)! } : {}),
      };
    }
  }
  if (primary === null) {
    const extra = isRecord(payload.extra_usage) ? payload.extra_usage : null;
    const spendLimit = extra ? asNumber(extra.monthly_limit) : null;
    const spent = extra ? asNumber(extra.used_credits) : null;
    if (spendLimit !== null && spendLimit > 0) {
      const usedPercent =
        spent !== null ? usagePercent((spent / spendLimit) * 100) : usagePercent(asNumber(extra!.utilization) ?? Number.NaN);
      primary = {
        kind: "currency",
        ...(spent !== null ? { spent } : {}),
        spendLimit,
        ...(usedPercent !== null ? { usedPercent } : {}),
        ...(typeof extra!.currency === "string" && extra!.currency.trim() ? { currencyCode: extra!.currency.trim() } : {}),
      };
    }
  }
  const amounts = primary ? [primary] : [];
  const monthlyFromSpend =
    primary && primary.usedPercent !== undefined && primary.spendLimit !== undefined && primary.spendLimit > 0
      ? { kind: "monthly" as const, usedPercent: primary.usedPercent, windowMinutes: USAGE_MONTHLY_MINUTES }
      : null;
  return { amounts, monthlyFromSpend };
}

export const claudeOauthUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.claudeOauth,
  matches(provider) {
    return oauthFlowIdOf(provider) === "anthropic";
  },
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) throw new UsageProbeError("请先完成 Claude 订阅登录后再查询用量", "unavailable");
    const credential = await ctx.oauthCredential(provider);
    const response = await ctx.http(CLAUDE_OAUTH_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${credential.access}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) throw new UsageProbeError("Claude 用量响应不是 JSON 对象", "unavailable");
    const payload = response.json;

    const windows: UsageWindow[] = [];
    const session = claudeTopWindow(payload.five_hour, "session", 300);
    const weekly = claudeTopWindow(payload.seven_day, "weekly", 10080);
    if (session) windows.push(session);
    if (weekly) windows.push(weekly);
    // limits[]:模型专属周窗(Fable/Opus/Sonnet),kind=weekly_scoped。
    if (Array.isArray(payload.limits)) {
      for (const limit of payload.limits) {
        if (!isRecord(limit) || limit.kind !== "weekly_scoped") continue;
        const usedPercent = usagePercent(asNumber(limit.percent) ?? Number.NaN);
        if (usedPercent === null) continue;
        const scopeModel = isRecord(limit.scope) && isRecord(limit.scope.model) && typeof limit.scope.model.display_name === "string"
          ? limit.scope.model.display_name.trim()
          : "";
        windows.push({
          kind: "scoped",
          usedPercent,
          windowMinutes: 10080,
          ...(scopeModel ? { label: scopeModel } : {}),
          ...(parseUsageResetTimestamp(limit.resets_at) !== null ? { resetsAt: parseUsageResetTimestamp(limit.resets_at)! } : {}),
        });
      }
    }
    const { amounts, monthlyFromSpend } = claudeAmounts(payload);
    if (windows.length === 0 && monthlyFromSpend) windows.push(monthlyFromSpend);
    if (windows.length === 0 && amounts.length === 0) {
      throw new UsageProbeError("Claude 订阅响应没有可用的用量窗口", "unavailable");
    }
    return { windows, ...(amounts.length > 0 ? { amounts } : {}) };
  },
};
