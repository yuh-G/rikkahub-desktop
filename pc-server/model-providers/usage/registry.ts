// model-providers/usage/registry.ts — 窗口轴探针注册表与解析（由 probe-meta.ts 编译期穷尽驱动）。
//
// 两轴纪律：本表只收「窗口探针」（厂商套餐/订阅适配器，产百分比多窗口读数）；金额轴
// （第一方原生余额探针 / 自定义表达式探针）与同源中转嗅探由执行器统一编排并合并入同一 UsageReading。
//
// 编译期单源防漂移：WINDOW_PROBE_BY_ID 以 Record<UsageProbeId, UsageProbe> 强制穷尽，
// USAGE_WINDOW_PROBES 直接按 USAGE_PROBE_META_LIST 表序派生，前后端清单与顺序永不分歧。

import type { Provider } from "../../foundation/types";
import type { UsageHttp } from "./http";
import { USAGE_PROBE_META_LIST, usageEnabledFor, type UsageProbeId } from "./probe-meta";
import type { UsageOAuthCredentialView, UsageProbeMeta, UsageProbeResult } from "./types";
import { zhipuCodingPlanProbe } from "./probes/zhipu-coding-plan";
import { zhipuCodingPlanTeamProbe } from "./probes/zhipu-coding-plan-team";
import { minimaxCodingPlanProbe } from "./probes/minimax-coding-plan";
import { volcengineCodingPlanProbe } from "./probes/volcengine-coding-plan";
import { mimoTokenPlanProbe } from "./probes/mimo-token-plan";
import { opencodeGoUsageProbe } from "./probes/opencode-go-usage";
import { claudeOauthUsageProbe } from "./probes/claude-oauth-usage";
import { openaiCodexUsageProbe } from "./probes/openai-codex-usage";
import { kimiCodingUsageProbe } from "./probes/kimi-coding-usage";
import { githubCopilotUsageProbe } from "./probes/github-copilot-usage";
import { xaiGrokUsageProbe } from "./probes/xai-grok-usage";

export interface UsageProbeContext {
  /** 出站 HTTP（执行器默认绑全局 fetch 壳；测试注入假件）。 */
  readonly http: UsageHttp;
  /** 当前时间（ms）；测试注入固定值。 */
  readonly now: () => number;
  /** OAuth 订阅令牌（执行器绑 freshSubscriptionCredential 锁内刷新；测试注入假令牌）。 */
  readonly oauthCredential: (provider: Provider) => Promise<UsageOAuthCredentialView>;
  /** 是否为用户手动强制刷新（允许中转站嗅探穿透 "none" 缓存重探）。 */
  readonly force?: boolean;
}

export interface UsageProbe {
  readonly meta: UsageProbeMeta;
  /** 自动探测命中口径；手动 adapter 路径不经过它。 */
  matches(provider: Provider): boolean;
  fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult>;
}

/** 穷尽映射表：新增 UsageProbeId 若漏登记实现，TypeScript 编译期直接报错。 */
const WINDOW_PROBE_BY_ID: Readonly<Record<UsageProbeId, UsageProbe>> = {
  "zhipu-coding-plan": zhipuCodingPlanProbe,
  "zhipu-coding-plan-team": zhipuCodingPlanTeamProbe,
  "minimax-coding-plan": minimaxCodingPlanProbe,
  "volcengine-coding-plan": volcengineCodingPlanProbe,
  "mimo-token-plan": mimoTokenPlanProbe,
  "opencode-go-usage": opencodeGoUsageProbe,
  "claude-oauth-usage": claudeOauthUsageProbe,
  "openai-codex-usage": openaiCodexUsageProbe,
  "kimi-coding-usage": kimiCodingUsageProbe,
  "github-copilot-usage": githubCopilotUsageProbe,
  "xai-grok-usage": xaiGrokUsageProbe,
};

/** 窗口探针登记表（直接由 USAGE_PROBE_META_LIST 表序派生，前后端优先级恒一致）。 */
export const USAGE_WINDOW_PROBES: readonly UsageProbe[] = USAGE_PROBE_META_LIST.map(
  (meta) => WINDOW_PROBE_BY_ID[meta.id],
);

/** 手动指定 → 自动探测（参数化注入探针表，测试不碰模块级注册表）。 */
export function resolveWindowProbeIn(provider: Provider, probes: readonly UsageProbe[]): UsageProbe | null {
  const manual = String(provider.usageOption?.adapter ?? "").trim();
  if (manual) return probes.find((probe) => probe.meta.id === manual) ?? null;
  return probes.find((probe) => probe.matches(provider)) ?? null;
}

export function resolveWindowProbe(provider: Provider): UsageProbe | null {
  return resolveWindowProbeIn(provider, USAGE_WINDOW_PROBES);
}

export { usageEnabledFor };
export { oauthFlowIdOf } from "./types";
