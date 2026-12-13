// model-providers/usage/passive-headers.ts — 新版 ChatGPT（openai-chatgpt）响应头被动捕获。
//
// 新版 Sign in with ChatGPT 通道令牌受众锁定在 api.openai.com/v1，官方未开放独立 REST 查账接口；
// 若上游在正常推理或连接测试响应中附带 x-codex-* 限流头，则顺手零开销提取并写穿 UsageStore。

import type { Provider } from "../../foundation/types";
import { asFiniteNumber, nonEmptyString } from "./parse-utils";
import { recordPassiveUsage } from "./executor";
import {
  oauthFlowIdOf,
  parseUsageResetTimestamp,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "./types";

function windowKindFromMinutes(minutes: number | null): { kind: UsageWindowKind; windowMinutes?: number } {
  if (minutes === null || minutes <= 0) return { kind: "scoped" };
  if (minutes === USAGE_SESSION_MINUTES) return { kind: "session", windowMinutes: USAGE_SESSION_MINUTES };
  if (minutes === USAGE_WEEKLY_MINUTES) return { kind: "weekly", windowMinutes: USAGE_WEEKLY_MINUTES };
  if (minutes === USAGE_MONTHLY_MINUTES) return { kind: "monthly", windowMinutes: USAGE_MONTHLY_MINUTES };
  return { kind: "scoped", windowMinutes: Math.round(minutes) };
}

function parseSlot(headers: Headers, slot: "primary" | "secondary", now: number): UsageWindow | null {
  const usedRaw = asFiniteNumber(headers.get(`x-codex-${slot}-used-percent`));
  if (usedRaw === null) return null;
  const usedPercent = usagePercent(usedRaw);
  if (usedPercent === null) return null;

  const minutes = asFiniteNumber(headers.get(`x-codex-${slot}-window-minutes`));
  const { kind, windowMinutes } = windowKindFromMinutes(minutes);
  // 0% 且窗口分钟数为 0 是上游未激活占位项，直接跳过。
  if (usedPercent === 0 && (minutes === null || minutes <= 0)) return null;

  let resetsAt: number | null = null;
  if (usedPercent > 0) {
    resetsAt = parseUsageResetTimestamp(headers.get(`x-codex-${slot}-reset-at`));
    if (resetsAt === null) {
      const afterSec = asFiniteNumber(headers.get(`x-codex-${slot}-reset-after-seconds`));
      if (afterSec !== null && afterSec > 0) resetsAt = now + afterSec * 1000;
    }
  }
  return {
    kind,
    usedPercent,
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

/** 从响应头解析 OpenAI x-codex-* 限流窗口；无有效窗口返回 null。 */
export function parseOpenAiCodexRateLimitHeaders(headers: Headers, now = Date.now()): UsageProbeResult | null {
  const windows: UsageWindow[] = [];
  const primary = parseSlot(headers, "primary", now);
  const secondary = parseSlot(headers, "secondary", now);
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);
  if (windows.length === 0) return null;
  const planType = nonEmptyString(headers.get("x-codex-plan-type"));
  return {
    windows,
    ...(planType ? { planType } : {}),
  };
}

/** 仅对 openai-chatgpt 订阅通道执行被动响应头捕获，无匹配头时 O(1) 静默返回。 */
export function capturePassiveProviderUsageHeaders(provider: Provider, headers: Headers, now = Date.now()): void {
  if (oauthFlowIdOf(provider) !== "openai-chatgpt") return;
  const parsed = parseOpenAiCodexRateLimitHeaders(headers, now);
  if (!parsed) return;
  recordPassiveUsage(provider, parsed, "openai-chatgpt-passive");
}
