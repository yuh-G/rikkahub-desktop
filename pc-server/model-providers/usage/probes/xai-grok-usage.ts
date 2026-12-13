// model-providers/usage/probes/xai-grok-usage.ts — Grok（SuperGrok / X Premium）订阅用量探针。
//
// 端点（Grok CLI 官方同款）：
//   GET https://cli-chat-proxy.grok.com/v1/billing?format=credits   （周度 credits 百分比）
//   GET https://cli-chat-proxy.grok.com/v1/billing                  （统一计费月度限额回落）
//   GET https://cli-chat-proxy.grok.com/v1/settings                 （best-effort 读取套餐显示名）
// 鉴权：Authorization: Bearer <access> + X-XAI-Token-Auth: xai-grok-cli。
//
// 关键防呆：免费 X 账号调用 ?format=credits 时省略 creditUsagePercent，严禁无条件合成 0%；
// 仅当非 free 档、无未报百分比的消费标量、且周周期起止时间确证一致时才允许归 0%。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, nonEmptyString } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const GROK_CLI_PROXY_BASE = "https://cli-chat-proxy.grok.com/v1";
const GROK_BILLING_CREDITS_URL = `${GROK_CLI_PROXY_BASE}/billing?format=credits`;
const GROK_BILLING_DEFAULT_URL = `${GROK_CLI_PROXY_BASE}/billing`;
const GROK_SETTINGS_URL = `${GROK_CLI_PROXY_BASE}/settings`;
const GROK_CLI_AUTH_HEADER = "xai-grok-cli";

function parseMoneyVal(value: unknown): number | null {
  if (!isRecord(value)) return null;
  return asFiniteNumber(value.val);
}

function timestampsMatch(left: unknown, right: unknown): boolean {
  const l = parseUsageResetTimestamp(left);
  const r = parseUsageResetTimestamp(right);
  return l !== null && r !== null && l === r;
}

function isFreeSubscriptionTier(tier: unknown): boolean {
  return typeof tier === "string" && /^(?:subscription_tier_)?free$/i.test(tier.trim());
}

function hasConfirmedWeeklyPeriod(config: Record<string, unknown>): boolean {
  const period = isRecord(config.currentPeriod) ? config.currentPeriod : null;
  return (
    period?.type === "USAGE_PERIOD_TYPE_WEEKLY" &&
    timestampsMatch(period.start, config.billingPeriodStart) &&
    timestampsMatch(period.end, config.billingPeriodEnd)
  );
}

function omittedPercentIsUnreported(config: Record<string, unknown>): boolean {
  const onDemandCap = isRecord(config.onDemandCap) ? config.onDemandCap : null;
  const capNum = parseMoneyVal(onDemandCap);
  const rawCapStrictZero = onDemandCap !== null && Number(onDemandCap.val) === 0;
  if (capNum === 0 && rawCapStrictZero) {
    return (parseMoneyVal(config.onDemandUsed) ?? 0) > 0 || (parseMoneyVal(config.used) ?? 0) > 0;
  }
  const scalars = [
    config.onDemandCap,
    config.onDemandUsed,
    config.prepaidBalance,
    config.monthlyLimit,
    config.used,
  ];
  return scalars.some((value) => parseMoneyVal(value) === 0);
}

function mapMonthlyUsage(config: Record<string, unknown>): UsageWindow | null {
  const limit = parseMoneyVal(config.monthlyLimit);
  const used = parseMoneyVal(config.used);
  if (limit === null || used === null || limit <= 0) return null;
  const usedPercent = usagePercent((used / limit) * 100);
  if (usedPercent === null) return null;
  const period = isRecord(config.currentPeriod) ? config.currentPeriod : null;
  const startMs = parseUsageResetTimestamp(period?.start ?? config.billingPeriodStart);
  const endMs = parseUsageResetTimestamp(period?.end ?? config.billingPeriodEnd);
  const windowMinutes =
    startMs !== null && endMs !== null && endMs > startMs
      ? Math.max(1, Math.round((endMs - startMs) / 60_000))
      : USAGE_MONTHLY_MINUTES;
  return {
    kind: "monthly",
    usedPercent,
    windowMinutes,
    ...(endMs !== null ? { resetsAt: endMs } : {}),
  };
}

function resolveWeeklyPercent(config: Record<string, unknown>): number | null {
  const reported = config.creditUsagePercent;
  if (reported !== undefined) {
    const parsed = asFiniteNumber(reported);
    return parsed !== null ? usagePercent(parsed) : null;
  }
  if (
    isFreeSubscriptionTier(config.subscriptionTier) ||
    omittedPercentIsUnreported(config) ||
    mapMonthlyUsage(config) !== null
  ) {
    return null;
  }
  return hasConfirmedWeeklyPeriod(config) ? 0 : null;
}

function mapWeeklyCredits(config: Record<string, unknown>): UsageWindow | null {
  const usedPercent = resolveWeeklyPercent(config);
  if (usedPercent === null) return null;
  const period = isRecord(config.currentPeriod) ? config.currentPeriod : null;
  const resetsAt = parseUsageResetTimestamp(period?.end ?? config.billingPeriodEnd);
  return {
    kind: "weekly",
    usedPercent,
    windowMinutes: USAGE_WEEKLY_MINUTES,
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

function formatGrokTier(raw: string): string {
  const letters = raw.replace(/[^a-zA-Z]/g, "").toLowerCase();
  if (letters === "supergrokheavy" || letters === "heavy") return "SuperGrok Heavy";
  if (letters === "supergrok") return "SuperGrok";
  return raw
    .toLowerCase()
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
}

function parseGrokPlanName(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const settings = isRecord(payload.settings) ? payload.settings : payload;
  const display =
    nonEmptyString(settings.subscription_tier_display) ?? nonEmptyString(payload.subscription_tier_display);
  if (display) return display;
  const tier = nonEmptyString(settings.subscription_tier) ?? nonEmptyString(payload.subscription_tier);
  return tier ? formatGrokTier(tier) : undefined;
}

export const xaiGrokUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.xaiGrok,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.xaiGrok.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) {
      throw new UsageProbeError("请先完成 Grok 订阅登录后再查询用量", "unavailable", "not_signed_in");
    }
    const credential = await ctx.oauthCredential(provider);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credential.access}`,
      "X-XAI-Token-Auth": GROK_CLI_AUTH_HEADER,
      Accept: "application/json",
    };

    const creditsRes = await ctx.http(GROK_BILLING_CREDITS_URL, { headers });
    if (!creditsRes.ok) {
      throw usageHttpFailure(creditsRes.status, creditsRes.text, creditsRes.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(creditsRes.json)) {
      throw new UsageProbeError("Grok 用量响应不是 JSON 对象", "unavailable", "parse_error");
    }

    const config = isRecord(creditsRes.json.config) ? creditsRes.json.config : creditsRes.json;
    const weekly = mapWeeklyCredits(config);
    let monthly = mapMonthlyUsage(config);
    let previewText = creditsRes.text;

    if ((!weekly && !monthly) || (config.isUnifiedBillingUser === true && !monthly)) {
      const fallbackRes = await ctx.http(GROK_BILLING_DEFAULT_URL, { headers, suppressFailureLog: true });
      if (fallbackRes.ok && isRecord(fallbackRes.json)) {
        const fallbackConfig = isRecord(fallbackRes.json.config) ? fallbackRes.json.config : fallbackRes.json;
        monthly = mapMonthlyUsage(fallbackConfig);
        if (!weekly && monthly) previewText = fallbackRes.text;
      } else if (!weekly && !fallbackRes.ok) {
        throw usageHttpFailure(fallbackRes.status, fallbackRes.text, fallbackRes.headers.get("retry-after"), ctx.now());
      }
    }

    const windows: UsageWindow[] = [];
    if (weekly) windows.push(weekly);
    if (monthly) windows.push(monthly);

    if (windows.length === 0) {
      throw new UsageProbeError("当前 Grok 账号暂无可查询的订阅额度", "unavailable", "no_plan");
    }

    // Best-effort 读取套餐名称（失败静默跳过，绝不影响已拿到的额度窗口）。
    let planType: string | undefined;
    try {
      const settingsRes = await ctx.http(GROK_SETTINGS_URL, { headers, suppressFailureLog: true });
      if (settingsRes.ok) planType = parseGrokPlanName(settingsRes.json);
    } catch {
      // /v1/settings 仅用于展示套餐名，网络波动或接口不可用时安全忽略。
    }

    return {
      windows,
      ...(planType ? { planType } : {}),
      preview: previewText,
    };
  },
};
