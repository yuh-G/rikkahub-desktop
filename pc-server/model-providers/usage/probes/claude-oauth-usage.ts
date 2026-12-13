// model-providers/usage/probes/claude-oauth-usage.ts — Claude Pro/Max 订阅用量探针。
//
// 端点（Claude Code 官方客户端同款，OAuth 令牌直查）：
//   GET https://api.anthropic.com/api/oauth/usage
//   Authorization: Bearer <access> + anthropic-beta: oauth-2025-04-20
//
// 响应形态：
//   { five_hour, seven_day, seven_day_opus?, seven_day_sonnet?, seven_day_fable?,
//     limits: [{ kind: "weekly_scoped", percent, resets_at, scope: { model: { display_name } } }],
//     spend: { enabled?, used/limit/cap/balance: { amount_minor, currency, exponent }, percent, resets_at? },
//     extra_usage: { is_enabled?, monthly_limit, used_credits, utilization, currency, decimal_places } }
// 单位换算：spend.amount_minor 按 exponent（缺省 2）折主单位；legacy extra_usage 的
// monthly_limit / used_credits 同样按 decimal_places（缺省 2，即美分→美元）折主单位。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, nonEmptyString } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  parseUsageResetTimestamp,
  rollingWindowResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageAmount,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/** Claude 小额单位金额：{ amount_minor, currency, exponent } → 主单位数值；缺省 exponent=2。 */
function claudeMoneyToMajor(money: unknown): { amount: number; currency?: string } | null {
  if (typeof money === "number") return Number.isFinite(money) ? { amount: money } : null;
  if (!isRecord(money)) return null;
  const minor = asFiniteNumber(money.amount_minor);
  if (minor === null) return null;
  const exponent = asFiniteNumber(money.exponent) ?? 2;
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) return null;
  const currency = nonEmptyString(money.currency);
  return {
    amount: minor / 10 ** exponent,
    ...(currency ? { currency } : {}),
  };
}

/** 顶层窗口：utilization/used_percentage 二选一（0-100 已用），已用 0 省略 resetsAt（占位时间）。 */
function claudeTopWindow(
  raw: unknown,
  kind: UsageWindow["kind"],
  windowMinutes: number,
  label?: string,
): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercent = usagePercent(asFiniteNumber(raw.utilization) ?? asFiniteNumber(raw.used_percentage) ?? Number.NaN);
  if (usedPercent === null) return null;
  const resetsAt = rollingWindowResetTimestamp(usedPercent, raw.resets_at);
  return {
    kind,
    usedPercent,
    windowMinutes,
    ...(label ? { label } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

/** spend（新）与 extra_usage（旧）双形态 → 至多一行 amounts（spend 优先，旧形态兜底）；
 *  明确 disabled（enabled/is_enabled === false）的超额池跳过，不把历史停用限额当生效额度。
 *  无 5h/7d 窗时（企业席位），消费上限百分比折成 monthly 窗。 */
function claudeAmounts(payload: Record<string, unknown>): { amounts: UsageAmount[]; monthlyFromSpend: UsageWindow | null } {
  let primary: UsageAmount | null = null;
  const spend = isRecord(payload.spend) ? payload.spend : null;
  if (spend && spend.enabled !== false) {
    const spent = claudeMoneyToMajor(spend.used);
    const limit =
      claudeMoneyToMajor(spend.limit) ??
      claudeMoneyToMajor(isRecord(spend.cap) ? spend.cap.money : undefined);
    const balance = claudeMoneyToMajor(spend.balance);
    if (spent !== null || limit !== null || balance !== null) {
      const percent =
        usagePercent(asFiniteNumber(spend.percent) ?? Number.NaN) ??
        (limit !== null && limit.amount > 0 && spent !== null ? usagePercent((spent.amount / limit.amount) * 100) : null);
      const currency = limit?.currency ?? spent?.currency ?? balance?.currency;
      const resetsAt = parseUsageResetTimestamp(spend.resets_at);
      primary = {
        kind: "currency",
        labelKey: "overage",
        ...(balance !== null ? { balance: balance.amount } : {}),
        ...(spent !== null ? { spent: spent.amount } : {}),
        ...(limit !== null ? { spendLimit: limit.amount } : {}),
        ...(percent !== null ? { usedPercent: percent } : {}),
        ...(currency ? { currencyCode: currency } : {}),
        ...(resetsAt !== null ? { resetsAt } : {}),
      };
    }
  }
  if (primary === null) {
    const extra = isRecord(payload.extra_usage) ? payload.extra_usage : null;
    if (extra && extra.is_enabled !== false) {
      const decimalPlaces = asFiniteNumber(extra.decimal_places) ?? 2;
      const scale = Number.isInteger(decimalPlaces) && decimalPlaces >= 0 && decimalPlaces <= 6 ? 10 ** decimalPlaces : 100;
      const rawLimit = asFiniteNumber(extra.monthly_limit);
      const rawUsed = asFiniteNumber(extra.used_credits);
      const spendLimit = rawLimit !== null ? rawLimit / scale : null;
      const spent = rawUsed !== null ? rawUsed / scale : null;
      if (spendLimit !== null && spendLimit > 0) {
        const usedPercent =
          spent !== null
            ? usagePercent((spent / spendLimit) * 100)
            : usagePercent(asFiniteNumber(extra.utilization) ?? Number.NaN);
        const currency = nonEmptyString(extra.currency);
        const resetsAt = parseUsageResetTimestamp(extra.resets_at);
        primary = {
          kind: "currency",
          labelKey: "overage",
          ...(spent !== null ? { spent } : {}),
          spendLimit,
          ...(usedPercent !== null ? { usedPercent } : {}),
          ...(currency ? { currencyCode: currency } : {}),
          ...(resetsAt !== null ? { resetsAt } : {}),
        };
      }
    }
  }
  const amounts = primary ? [primary] : [];
  const monthlyFromSpend =
    primary && primary.usedPercent !== undefined && primary.spendLimit !== undefined && primary.spendLimit > 0
      ? {
          kind: "monthly" as const,
          usedPercent: primary.usedPercent,
          windowMinutes: USAGE_MONTHLY_MINUTES,
          ...(primary.resetsAt !== undefined ? { resetsAt: primary.resetsAt } : {}),
        }
      : null;
  return { amounts, monthlyFromSpend };
}

export const claudeOauthUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.claudeOauth,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.claudeOauth.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) {
      throw new UsageProbeError("请先完成 Claude 订阅登录后再查询用量", "unavailable", "not_signed_in");
    }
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
    if (!isRecord(response.json)) {
      throw new UsageProbeError("Claude 用量响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const payload = response.json;

    const windows: UsageWindow[] = [];
    const session = claudeTopWindow(payload.five_hour, "session", USAGE_SESSION_MINUTES);
    const weekly = claudeTopWindow(payload.seven_day, "weekly", USAGE_WEEKLY_MINUTES);
    if (session) windows.push(session);
    if (weekly) windows.push(weekly);

    // 模型专属周窗：limits[]（新形态）优先，缺失时兼容顶层 seven_day_opus / seven_day_sonnet / seven_day_fable。
    const seenScopedLabels = new Set<string>();
    if (Array.isArray(payload.limits)) {
      for (const limit of payload.limits) {
        if (!isRecord(limit) || limit.kind !== "weekly_scoped") continue;
        const usedPercent = usagePercent(asFiniteNumber(limit.percent) ?? Number.NaN);
        if (usedPercent === null) continue;
        const scopeModel =
          isRecord(limit.scope) && isRecord(limit.scope.model) ? nonEmptyString(limit.scope.model.display_name) : null;
        if (scopeModel) seenScopedLabels.add(scopeModel.toLowerCase());
        const resetsAt = rollingWindowResetTimestamp(usedPercent, limit.resets_at);
        windows.push({
          kind: "scoped",
          usedPercent,
          windowMinutes: USAGE_WEEKLY_MINUTES,
          ...(scopeModel ? { label: scopeModel } : {}),
          ...(resetsAt !== null ? { resetsAt } : {}),
        });
      }
    }
    for (const [field, label] of [
      ["seven_day_opus", "Opus"],
      ["seven_day_sonnet", "Sonnet"],
      ["seven_day_fable", "Fable"],
      ["fable_seven_day", "Fable"],
    ] as const) {
      if (seenScopedLabels.has(label.toLowerCase())) continue;
      const scoped = claudeTopWindow(payload[field], "scoped", USAGE_WEEKLY_MINUTES, label);
      if (scoped) {
        seenScopedLabels.add(label.toLowerCase());
        windows.push(scoped);
      }
    }

    const { amounts, monthlyFromSpend } = claudeAmounts(payload);
    if (windows.length === 0 && monthlyFromSpend) windows.push(monthlyFromSpend);
    if (windows.length === 0 && amounts.length === 0) {
      throw new UsageProbeError("Claude 订阅响应没有可用的用量窗口", "unavailable", "parse_error");
    }
    return { windows, ...(amounts.length > 0 ? { amounts } : {}), preview: response.text };
  },
};
