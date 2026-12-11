// model-providers/usage/probe-meta.ts — 探针元数据、匹配谓词与能力预解析（纯数据 + 纯函数，
// 零 Node/Bun 依赖，前后端共享单一事实源，conventions-guard 锁）。
//
// 为什么匹配规则与元数据住在这里而不是各探针实现文件？
// 1. 前端设置页需要知道「自动识别」下命中了哪个探针（否则火山引擎在自动模式下渲染不出 AK/SK
//    输入框），也需要知道某供应商是否支持金额轴、默认币种是什么；
// 2. 后端 registry 通过 `Record<UsageProbeId, UsageProbeFetch>` 绑定实现，编译期强制穷尽，
//    元数据清单与探针注册表永远不可能漏项或乱序漂移。

import {
  catalogEntryById,
  MINIMAX_PROVIDER_ID,
  presetIdOfProvider,
  VOLCENGINE_PROVIDER_ID,
  ZHIPU_PROVIDER_ID,
} from "../catalog";
import {
  hostOfBaseUrl,
  oauthFlowIdOf,
  type UsageCapability,
  type UsageProbeMeta,
  type UsageProviderLike,
} from "./types";

export const USAGE_PROBE_META = {
  zhipuCodingPlan: { id: "zhipu-coding-plan" },
  zhipuCodingPlanTeam: {
    id: "zhipu-coding-plan-team",
    credentialFields: [{ key: "zhipu_organization_id" }, { key: "zhipu_project_id" }],
  },
  minimaxCodingPlan: { id: "minimax-coding-plan" },
  volcengineCodingPlan: {
    id: "volcengine-coding-plan",
    credentialFields: [
      { key: "volcengine_access_key_id" },
      { key: "volcengine_secret_access_key", secret: true },
    ],
  },
  claudeOauth: { id: "claude-oauth-usage" },
  openaiCodex: { id: "openai-codex-usage" },
  kimiCoding: { id: "kimi-coding-usage" },
  // 占位登记位：自动命中后给出明确的暂未接入文案；实证后在实现文件补 fetch 即插即用。
  githubCopilot: { id: "github-copilot-usage", placeholder: true },
  xaiGrok: { id: "xai-grok-usage", placeholder: true },
} as const satisfies Record<string, UsageProbeMeta>;

export type UsageProbeId = (typeof USAGE_PROBE_META)[keyof typeof USAGE_PROBE_META]["id"];

/** 全量窗口探针清单（表序即自动探测优先级；registry 按此表序绑定实现，永不漂移）。 */
export const USAGE_PROBE_META_LIST: readonly (UsageProbeMeta & { readonly id: UsageProbeId })[] = [
  USAGE_PROBE_META.zhipuCodingPlan,
  USAGE_PROBE_META.minimaxCodingPlan,
  USAGE_PROBE_META.volcengineCodingPlan,
  USAGE_PROBE_META.zhipuCodingPlanTeam,
  USAGE_PROBE_META.claudeOauth,
  USAGE_PROBE_META.openaiCodex,
  USAGE_PROBE_META.kimiCoding,
  USAGE_PROBE_META.githubCopilot,
  USAGE_PROBE_META.xaiGrok,
];

export const ZHIPU_QUOTA_HOSTS: ReadonlySet<string> = new Set([
  "api.z.ai",
  "open.bigmodel.cn",
  "dev.bigmodel.cn",
]);

/** MiniMax 推理域名 → 额度查询域名映射（海外查海外，其余含 api.minimax.cn 走国内旧域）。 */
export const MINIMAX_QUOTA_HOST_MAP: Readonly<Record<string, string>> = {
  "api.minimax.io": "api.minimax.io",
  "api.minimaxi.com": "api.minimaxi.com",
  "api.minimax.cn": "api.minimaxi.com",
};

function presetIdOf(provider: UsageProviderLike): string | null {
  return presetIdOfProvider({
    id: provider.id,
    presetId: provider.presetId,
    oauthFlow: (provider.oauthFlow ?? provider.oauthStatus?.flow) as never,
    oauth: provider.oauth as never,
  });
}

/** 窗口探针自动探测谓词表（穷尽绑定全部 UsageProbeId，零运行时外部依赖）。 */
const WINDOW_PROBE_MATCHERS: Readonly<Record<UsageProbeId, (provider: UsageProviderLike) => boolean>> = {
  "zhipu-coding-plan": (provider) => {
    if (presetIdOf(provider) === ZHIPU_PROVIDER_ID) return true;
    const host = hostOfBaseUrl(provider.baseUrl);
    return host !== null && ZHIPU_QUOTA_HOSTS.has(host);
  },
  // 团队版与个人版 baseUrl 相同，仅允许手动指定，不参与自动探测。
  "zhipu-coding-plan-team": () => false,
  "minimax-coding-plan": (provider) => {
    if (presetIdOf(provider) === MINIMAX_PROVIDER_ID) return true;
    const host = hostOfBaseUrl(provider.baseUrl);
    return host !== null && host in MINIMAX_QUOTA_HOST_MAP;
  },
  "volcengine-coding-plan": (provider) => {
    if (presetIdOf(provider) === VOLCENGINE_PROVIDER_ID) return true;
    const host = hostOfBaseUrl(provider.baseUrl);
    return host !== null && (host === "volces.com" || host.endsWith(".volces.com"));
  },
  "claude-oauth-usage": (provider) => oauthFlowIdOf(provider) === "anthropic",
  "openai-codex-usage": (provider) => {
    const flow = oauthFlowIdOf(provider);
    return flow === "openai-chatgpt" || flow === "openai-codex";
  },
  "kimi-coding-usage": (provider) => oauthFlowIdOf(provider) === "kimi-coding",
  "github-copilot-usage": (provider) => oauthFlowIdOf(provider) === "github-copilot",
  "xai-grok-usage": (provider) => oauthFlowIdOf(provider) === "xai",
};

export function matchesWindowProbe(probeId: UsageProbeId, provider: UsageProviderLike): boolean {
  return WINDOW_PROBE_MATCHERS[probeId](provider);
}

export function usageProbeMetaById(probeId: string): (UsageProbeMeta & { readonly id: UsageProbeId }) | null {
  return USAGE_PROBE_META_LIST.find((meta) => meta.id === probeId) ?? null;
}

/** 窗口轴是否启用：缺省启用，仅显式 enabled:false 关闭。 */
export function usageEnabledFor(provider: UsageProviderLike): boolean {
  return provider.usageOption?.enabled !== false;
}

/** 金额轴是否支持：仅非 OAuth 的 OpenAI-compatible 供应商走表达式余额。 */
export function balanceAxisSupportedFor(provider: UsageProviderLike): boolean {
  if (provider.authMode === "oauth") return false;
  return (provider.type || "openai") === "openai";
}

/** 金额轴是否已配置且可执行。 */
export function balanceAxisEnabledFor(provider: UsageProviderLike): boolean {
  if (!balanceAxisSupportedFor(provider)) return false;
  const option = provider.balanceOption;
  return option?.enabled === true && String(option.apiPath ?? "").trim() !== "";
}

/** 金额轴目录币种（已知预置返回 ISO 4217 码，自定义/未知返回 undefined）。 */
export function defaultBalanceCurrencyFor(provider: UsageProviderLike): string | undefined {
  const presetId = presetIdOf(provider);
  return presetId ? catalogEntryById(presetId)?.balanceCurrency : undefined;
}

/** 自动探测窗口探针元数据（按 USAGE_PROBE_META_LIST 优先级首个命中）。 */
export function resolveAutoWindowProbeMeta(provider: UsageProviderLike): (UsageProbeMeta & { readonly id: UsageProbeId }) | null {
  return USAGE_PROBE_META_LIST.find((meta) => matchesWindowProbe(meta.id, provider)) ?? null;
}

/** 解析当前生效窗口探针元数据：手动 usageOption.adapter 优先，否则回落自动探测。 */
export function resolveActiveWindowProbeMeta(provider: UsageProviderLike): (UsageProbeMeta & { readonly id: UsageProbeId }) | null {
  const manual = String(provider.usageOption?.adapter ?? "").trim();
  if (manual) return usageProbeMetaById(manual);
  return resolveAutoWindowProbeMeta(provider);
}

/** 前后端共享的能力预解析：一次返回两轴支持态、生效探针与默认币种。 */
export function resolveUsageCapability(provider: UsageProviderLike): UsageCapability {
  const autoWindowProbe = resolveAutoWindowProbeMeta(provider);
  const activeWindowProbe = resolveActiveWindowProbeMeta(provider);
  const defaultCurrencyCode = defaultBalanceCurrencyFor(provider);
  return {
    autoWindowProbe,
    activeWindowProbe,
    windowAxisEnabled: usageEnabledFor(provider),
    balanceAxisSupported: balanceAxisSupportedFor(provider),
    balanceAxisEnabled: balanceAxisEnabledFor(provider),
    ...(defaultCurrencyCode ? { defaultCurrencyCode } : {}),
  };
}
