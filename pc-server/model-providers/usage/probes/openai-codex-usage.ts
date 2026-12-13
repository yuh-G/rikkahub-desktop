// model-providers/usage/probes/openai-codex-usage.ts — ChatGPT 订阅（Codex 通道）用量探针。
//
// 端点（官方 codex-cli 同款）：
//   GET https://chatgpt.com/backend-api/wham/usage
//   Authorization: Bearer <access> + User-Agent: codex-cli + ChatGPT-Account-Id

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, nonEmptyString } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  rollingWindowResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageAmount,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

function codexWindowKind(seconds: number): { kind: UsageWindowKind; minutes: number } {
  if (seconds === 18_000) return { kind: "session", minutes: USAGE_SESSION_MINUTES };
  if (seconds === 604_800) return { kind: "weekly", minutes: USAGE_WEEKLY_MINUTES };
  if (seconds === 2_592_000) return { kind: "monthly", minutes: USAGE_MONTHLY_MINUTES };
  return { kind: "scoped", minutes: Math.max(1, Math.round(seconds / 60)) };
}

function codexRateLimitWindow(raw: unknown): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercent = usagePercent(asFiniteNumber(raw.used_percent) ?? Number.NaN);
  if (usedPercent === null) return null;
  const seconds = asFiniteNumber(raw.limit_window_seconds);
  const { kind, minutes } =
    seconds !== null && seconds > 0 ? codexWindowKind(seconds) : { kind: "scoped" as UsageWindowKind, minutes: 0 };
  // 已用 0：上游 reset_at 是占位值，省略（不展示虚假倒计时）。
  const resetsAt = rollingWindowResetTimestamp(usedPercent, raw.reset_at);
  return {
    kind,
    usedPercent,
    ...(minutes > 0 ? { windowMinutes: minutes } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

export const openaiCodexUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.openaiCodex,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.openaiCodex.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) {
      throw new UsageProbeError("请先完成 ChatGPT 订阅登录后再查询用量", "unavailable", "not_signed_in");
    }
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
    if (!isRecord(response.json)) {
      throw new UsageProbeError("ChatGPT 用量响应不是 JSON 对象", "unavailable", "parse_error");
    }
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
      const balance = asFiniteNumber(credits.balance);
      amounts.push({
        kind: "credits",
        ...(balance !== null ? { balance: Math.max(0, balance) } : {}),
        ...(credits.unlimited === true ? { unlimited: true } : {}),
      });
    }
    // 上限型席位（无 5h/周窗）：spend_control.individual_limit 的剩余百分比折 monthly。
    if (windows.length === 0) {
      const individual =
        isRecord(payload.spend_control) && isRecord(payload.spend_control.individual_limit)
          ? payload.spend_control.individual_limit
          : null;
      const remaining = individual ? asFiniteNumber(individual.remaining_percent) : null;
      const usedPercent = remaining !== null ? remainingToUsedPercent(remaining) : null;
      if (usedPercent !== null) {
        const resetsAt = parseUsageResetTimestamp(individual!.reset_at);
        windows.push({
          kind: "monthly",
          usedPercent,
          windowMinutes: USAGE_MONTHLY_MINUTES,
          ...(resetsAt !== null ? { resetsAt } : {}),
        });
      }
    }
    if (windows.length === 0 && amounts.length === 0) {
      throw new UsageProbeError("ChatGPT 订阅响应没有可用的用量窗口", "unavailable", "parse_error");
    }
    const planType = nonEmptyString(payload.plan_type);
    return {
      windows,
      ...(amounts.length > 0 ? { amounts } : {}),
      ...(planType ? { planType } : {}),
      preview: response.text,
    };
  },
};
