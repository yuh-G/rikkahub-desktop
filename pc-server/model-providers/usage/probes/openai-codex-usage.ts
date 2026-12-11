// model-providers/usage/probes/openai-codex-usage.ts — ChatGPT 订阅(Codex 通道)用量探针。
//
// 端点(ChatGPT 后端私有 API,官方 codex-cli 同款):
//   GET https://chatgpt.com/backend-api/wham/usage
//   Authorization: Bearer <access> + User-Agent: codex-cli + ChatGPT-Account-Id(凭证里的
//   accountId,pi 登录时从 access JWT 的 chatgpt_account_id 声明提取写入)
// 命中两个 flow:openai-chatgpt(Sign in with ChatGPT,现行)与 openai-codex(旧版通道),
// 端点与形态一致。令牌走 freshSubscriptionCredential(锁内刷新)。
//
// 响应形态(口径 2026-12-11 核实,详见记忆 subscription-usage-query-landscape):
//   { plan_type,
//     rate_limit: { primary_window, secondary_window: {used_percent, limit_window_seconds, reset_at} },
//     spend_control: { individual_limit: {remaining_percent, reset_at} },
//     credits: { has_credits, unlimited, balance } }
// 窗口按 limit_window_seconds 分类:18000=5h session、604800=周、2592000=30 天月窗
// (免费方案的次要窗是 30 天,不是 7 天),其余未知时长落 scoped 保留。已用 0 时上游的
// reset_at 是「now+窗口时长」占位值 → 省略。无 5h/周窗时(上限型席位),spend_control
// 的 remaining_percent 折成 monthly 窗。credits → amounts(credits 点数,无限标志保留)。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { USAGE_PROBE_META } from "../probe-meta";
import {
  oauthFlowIdOf,
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  UsageProbeError,
  usagePercent,
  type UsageAmount,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
  USAGE_MONTHLY_MINUTES,
} from "../types";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function codexWindowKind(seconds: number): { kind: UsageWindowKind; minutes: number } {
  if (seconds === 18_000) return { kind: "session", minutes: 300 };
  if (seconds === 604_800) return { kind: "weekly", minutes: 10080 };
  if (seconds === 2_592_000) return { kind: "monthly", minutes: USAGE_MONTHLY_MINUTES };
  return { kind: "scoped", minutes: Math.max(1, Math.round(seconds / 60)) };
}

function codexRateLimitWindow(raw: unknown): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercent = usagePercent(asNumber(raw.used_percent) ?? Number.NaN);
  if (usedPercent === null) return null;
  const seconds = asNumber(raw.limit_window_seconds);
  const { kind, minutes } = seconds !== null && seconds > 0 ? codexWindowKind(seconds) : { kind: "scoped" as UsageWindowKind, minutes: 0 };
  // 已用 0:上游 reset_at 是占位值,省略(不展示虚假倒计时)。
  const resetsAt = usedPercent > 0 ? parseUsageResetTimestamp(raw.reset_at) : null;
  return {
    kind,
    usedPercent,
    ...(minutes > 0 ? { windowMinutes: minutes } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

export const openaiCodexUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.openaiCodex,
  matches(provider) {
    const flow = oauthFlowIdOf(provider);
    return flow === "openai-chatgpt" || flow === "openai-codex";
  },
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) throw new UsageProbeError("请先完成 ChatGPT 订阅登录后再查询用量", "unavailable");
    const credential = await ctx.oauthCredential(provider);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credential.access}`,
      Accept: "application/json",
      "User-Agent": "codex-cli",
    };
    if (credential.accountId) headers["ChatGPT-Account-Id"] = credential.accountId;
    const response = await ctx.http(CODEX_USAGE_URL, { headers });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) throw new UsageProbeError("ChatGPT 用量响应不是 JSON 对象", "unavailable");
    const payload = response.json;

    const rateLimit = isRecord(payload.rate_limit) ? payload.rate_limit : null;
    const windows: UsageWindow[] = [];
    for (const key of ["primary_window", "secondary_window"] as const) {
      const window = codexRateLimitWindow(rateLimit?.[key]);
      if (window) windows.push(window);
    }
    const amounts: UsageAmount[] = [];
    const credits = isRecord(payload.credits) ? payload.credits : null;
    if (credits && (credits.has_credits === true || credits.unlimited === true)) {
      const balanceRaw = credits.balance;
      const balance =
        typeof balanceRaw === "string" && balanceRaw.trim() !== ""
          ? Number(balanceRaw)
          : typeof balanceRaw === "number"
            ? balanceRaw
            : null;
      amounts.push({
        kind: "credits",
        ...(balance !== null && Number.isFinite(balance) ? { balance: Math.max(0, balance) } : {}),
        ...(credits.unlimited === true ? { unlimited: true } : {}),
      });
    }
    // 上限型席位(无 5h/周窗):spend_control.individual_limit 的剩余百分比折 monthly。
    if (windows.length === 0) {
      const individual = isRecord(payload.spend_control) && isRecord(payload.spend_control.individual_limit)
        ? payload.spend_control.individual_limit
        : null;
      const remaining = individual ? asNumber(individual.remaining_percent) : null;
      const usedPercent = remaining !== null ? remainingToUsedPercent(remaining) : null;
      if (usedPercent !== null) {
        const resetsAt = parseUsageResetTimestamp(individual!.reset_at);
        windows.push({ kind: "monthly", usedPercent, windowMinutes: USAGE_MONTHLY_MINUTES, ...(resetsAt !== null ? { resetsAt } : {}) });
      }
    }
    if (windows.length === 0 && amounts.length === 0) {
      throw new UsageProbeError("ChatGPT 订阅响应没有可用的用量窗口", "unavailable");
    }
    return {
      windows,
      ...(amounts.length > 0 ? { amounts } : {}),
      ...(typeof payload.plan_type === "string" && payload.plan_type.trim() ? { planType: payload.plan_type.trim() } : {}),
    };
  },
};
