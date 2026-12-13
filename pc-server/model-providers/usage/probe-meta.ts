// model-providers/usage/probe-meta.ts — 探针元数据、严格基于实际 baseUrl 的跨协议路由与
// 能力预解析（纯数据 + 纯函数，零 Node/Bun 依赖，前后端共享单一事实源，conventions-guard 锁）。
//
// 核心铁律：
// 1. OAuth 订阅行（authMode === "oauth"）严格按 oauthFlow 路由；
// 2. 所有 API Key 供应商（含预置卡）一律按当前实际 baseUrl（host + pathname）路由，
//    严禁按 presetId 跨域名硬套——用户借 OpenAI/DeepSeek/智谱预置卡改填第三方中转 URL 时，
//    绝不把中转 Key 发往官方域，并自动落入同源中转嗅探；
// 3. 解除 provider.type === "openai" 伪限制，OpenAI / Claude / Gemini 全协议通吃。

import {
  catalogEntryById,
  NA_API_PROVIDER_ID,
  presetIdOfProvider,
} from "../catalog";
import {
  isPublicHttpsUrl,
  oauthFlowIdOf,
  parseHttpBaseUrl,
  type FirstPartyBalanceProbeId,
  type UsageAdvancedProfile,
  type UsageCapability,
  type UsageMode,
  type UsageProbeMeta,
  type UsageProviderLike,
  type UsageRouteKind,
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
  mimoTokenPlan: { id: "mimo-token-plan" },
  opencodeGo: { id: "opencode-go-usage" },
  claudeOauth: { id: "claude-oauth-usage" },
  openaiCodex: { id: "openai-codex-usage" },
  kimiCoding: { id: "kimi-coding-usage" },
  githubCopilot: { id: "github-copilot-usage" },
  xaiGrok: { id: "xai-grok-usage" },
} as const satisfies Record<string, UsageProbeMeta>;

export type UsageProbeId = (typeof USAGE_PROBE_META)[keyof typeof USAGE_PROBE_META]["id"];

/** 全量窗口探针清单（表序即自动探测优先级；registry 按此表序绑定实现，永不漂移）。 */
export const USAGE_PROBE_META_LIST: readonly (UsageProbeMeta & { readonly id: UsageProbeId })[] = [
  USAGE_PROBE_META.zhipuCodingPlanTeam,
  USAGE_PROBE_META.zhipuCodingPlan,
  USAGE_PROBE_META.minimaxCodingPlan,
  USAGE_PROBE_META.volcengineCodingPlan,
  USAGE_PROBE_META.mimoTokenPlan,
  USAGE_PROBE_META.opencodeGo,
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

const UPSTREAM_UNEXPOSED_API_HOSTS: ReadonlySet<string> = new Set([
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "api.x.ai",
  "tokenhub.tencentmaas.com",
  "api.hunyuan.cloud.tencent.com",
]);

function isOAuthLike(provider: UsageProviderLike): boolean {
  return provider.authMode === "oauth" || oauthFlowIdOf(provider) !== null;
}

function presetIdOf(provider: UsageProviderLike): string | null {
  return presetIdOfProvider({
    id: provider.id,
    presetId: provider.presetId,
    oauthFlow: (provider.oauthFlow ?? provider.oauthStatus?.flow) as never,
    oauth: provider.oauth as never,
  });
}

function hasAnyZhipuTeamCredential(provider: UsageProviderLike): boolean {
  const creds = provider.usageOption?.credentials;
  if (!creds) return false;
  return Boolean(String(creds.zhipu_organization_id ?? "").trim() || String(creds.zhipu_project_id ?? "").trim());
}

export function hasVolcengineCredentials(provider: UsageProviderLike): boolean {
  const creds = provider.usageOption?.credentials;
  if (!creds) return false;
  return Boolean(
    String(creds.volcengine_access_key_id ?? "").trim() && String(creds.volcengine_secret_access_key ?? "").trim(),
  );
}

function isVolcengineHost(hostname: string): boolean {
  return hostname === "volces.com" || hostname.endsWith(".volces.com");
}

function isAliyunHost(hostname: string): boolean {
  return hostname === "aliyuncs.com" || hostname.endsWith(".aliyuncs.com");
}

function isStepFunHost(hostname: string): boolean {
  return hostname === "api.stepfun.com" || hostname === "api.stepfun.ai";
}

function isStepFunStepPlanPath(pathname: string): boolean {
  return pathname === "/step_plan" || pathname.startsWith("/step_plan/");
}

function isKimiCodingEndpoint(hostname: string, pathname: string): boolean {
  return (hostname === "api.kimi.com" || hostname === "api.kimi.ai") && (pathname === "/coding" || pathname.startsWith("/coding/"));
}

function isOpenCodeGoEndpoint(hostname: string, pathname: string): boolean {
  return (
    hostname === "opencode.ai" &&
    (pathname === "/zen/go" ||
      pathname.startsWith("/zen/go/") ||
      pathname === "/inference/go" ||
      pathname.startsWith("/inference/go/"))
  );
}

function cleanApiKey(raw: string | undefined): string {
  return String(raw ?? "").trim().replace(/^Bearer\s+/i, "").trim();
}

function isMimoTokenPlanKey(provider: UsageProviderLike): boolean {
  return cleanApiKey(provider.apiKey).startsWith("tp-");
}

export function isKimiCodingApiKey(provider: UsageProviderLike): boolean {
  return cleanApiKey(provider.apiKey).startsWith("sk-kimi-");
}

function isKimiOrMoonshotHost(hostname: string): boolean {
  return (
    hostname === "api.kimi.com" ||
    hostname === "api.kimi.ai" ||
    hostname === "api.moonshot.cn" ||
    hostname === "api.moonshot.ai"
  );
}

/** 窗口探针自动探测谓词表（穷尽绑定全部 UsageProbeId，严格按实际 baseUrl / oauthFlow 路由）。 */
const WINDOW_PROBE_MATCHERS: Readonly<Record<UsageProbeId, (provider: UsageProviderLike) => boolean>> = {
  "zhipu-coding-plan-team": (provider) => {
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    if (!parsed || !ZHIPU_QUOTA_HOSTS.has(parsed.hostname)) return false;
    return hasAnyZhipuTeamCredential(provider) || provider.usageOption?.adapter === "zhipu-coding-plan-team";
  },
  "zhipu-coding-plan": (provider) => {
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    if (!parsed || !ZHIPU_QUOTA_HOSTS.has(parsed.hostname)) return false;
    return !hasAnyZhipuTeamCredential(provider) && provider.usageOption?.adapter !== "zhipu-coding-plan-team";
  },
  "minimax-coding-plan": (provider) => {
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    return parsed !== null && parsed.hostname in MINIMAX_QUOTA_HOST_MAP;
  },
  "volcengine-coding-plan": (provider) => {
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    return parsed !== null && isVolcengineHost(parsed.hostname);
  },
  "mimo-token-plan": (provider) => {
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    if (!parsed) return false;
    if (parsed.hostname === "token-plan-cn.xiaomimimo.com") return true;
    return parsed.hostname === "api.xiaomimimo.com" && isMimoTokenPlanKey(provider);
  },
  "opencode-go-usage": (provider) => {
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    return parsed !== null && isOpenCodeGoEndpoint(parsed.hostname, parsed.pathname);
  },
  "claude-oauth-usage": (provider) => oauthFlowIdOf(provider) === "anthropic",
  // 严格仅匹配旧版 Codex 通道（openai-codex）；新版 Sign in with ChatGPT（openai-chatgpt）
  // 令牌 aud=api.openai.com/v1，不打 wham/usage，防止误报 401。
  "openai-codex-usage": (provider) => oauthFlowIdOf(provider) === "openai-codex",
  "kimi-coding-usage": (provider) => {
    if (oauthFlowIdOf(provider) === "kimi-coding") return true;
    if (isOAuthLike(provider)) return false;
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    if (!parsed) return false;
    return (
      isKimiCodingEndpoint(parsed.hostname, parsed.pathname) ||
      (isKimiOrMoonshotHost(parsed.hostname) && isKimiCodingApiKey(provider))
    );
  },
  "github-copilot-usage": (provider) => oauthFlowIdOf(provider) === "github-copilot",
  "xai-grok-usage": (provider) => oauthFlowIdOf(provider) === "xai",
};

export function matchesWindowProbe(probeId: UsageProbeId, provider: UsageProviderLike): boolean {
  return WINDOW_PROBE_MATCHERS[probeId](provider);
}

export function usageProbeMetaById(probeId: string): (UsageProbeMeta & { readonly id: UsageProbeId }) | null {
  return USAGE_PROBE_META_LIST.find((meta) => meta.id === probeId) ?? null;
}

/** 已知第一方 / 云平台余额探针路由（严格按当前实际 baseUrl 的 host + pathname 匹配，全协议通吃）。 */
export function resolveFirstPartyBalanceProbeId(provider: UsageProviderLike): FirstPartyBalanceProbeId | null {
  if (isOAuthLike(provider)) return null;
  const parsed = parseHttpBaseUrl(provider.baseUrl);
  if (!parsed) return null;
  const { hostname, pathname } = parsed;

  if (hostname === "api.deepseek.com" || hostname.endsWith(".api.deepseek.com")) return "deepseek-balance";
  if (ZHIPU_QUOTA_HOSTS.has(hostname)) return "zhipu-balance";
  if (hostname === "api.moonshot.cn" || hostname === "api.moonshot.ai") {
    return isKimiCodingApiKey(provider) ? null : "moonshot-balance";
  }
  if (isStepFunHost(hostname) && !isStepFunStepPlanPath(pathname)) return "stepfun-balance";
  if (hostname === "api.xiaomimimo.com" && !isMimoTokenPlanKey(provider)) return "mimo-balance";
  if (hostname === "openrouter.ai") return "openrouter-balance";
  if (hostname === "ai-gateway.vercel.sh") return "vercel-balance";
  if (hostname === "api.siliconflow.cn" || hostname === "api.siliconflow.com") return "siliconflow-balance";
  if (hostname === "api.novita.ai") return "novita-balance";
  if (hostname === "ollama.com") return "ollama-cloud-balance";
  return null;
}

/** 已知官方未开放查账接口的通道/域名（0 网络请求静默短路）。 */
export function isUpstreamUnexposedFor(provider: UsageProviderLike): boolean {
  const flow = oauthFlowIdOf(provider);
  if (flow !== null) {
    return flow === "openai-chatgpt";
  }
  const parsed = parseHttpBaseUrl(provider.baseUrl);
  if (!parsed) return false;
  if (UPSTREAM_UNEXPOSED_API_HOSTS.has(parsed.hostname)) return true;
  if (isAliyunHost(parsed.hostname)) return true;
  if (isStepFunHost(parsed.hostname) && isStepFunStepPlanPath(parsed.pathname)) return true;
  return false;
}

/** 判定 balanceOption 是否为用户手工配置的自定义表达式（排除系统自动播种的预置模板与历史已收回坏模板）。 */
export function hasCustomUserBalanceOption(provider: UsageProviderLike): boolean {
  if (isOAuthLike(provider)) return false;
  const option = provider.balanceOption;
  if (option?.enabled !== true) return false;
  const apiPath = String(option.apiPath ?? "").trim();
  const resultPath = String(option.resultPath ?? "").trim();
  if (!apiPath) return false;

  const presetId = presetIdOf(provider);
  // 钠API 历史坏模板收回态若尚未迁移，也不应被误判为自定义表达式。
  if (presetId === NA_API_PROVIDER_ID && apiPath === "/credits" && resultPath === "data.total_credits") {
    return false;
  }
  const entry = presetId ? catalogEntryById(presetId) : undefined;
  if (entry?.balanceOption && resultPath === entry.balanceOption.resultPath.trim()) {
    const presetPath = entry.balanceOption.apiPath.trim();
    const normalizePresetPath = (path: string) =>
      path.replace(/^\{\{baseUrl\}\}/i, "").replace(/^\/v1(?=\/)/i, "");
    if (apiPath === presetPath || normalizePresetPath(apiPath) === normalizePresetPath(presetPath)) {
      return false;
    }
  }
  return true;
}

/** 归一化额度查询模式：显式 mode 优先；历史 API-key 的 enabled:false 仅关闭窗口轴，不关闭第一方余额。 */
export function usageModeOf(provider: UsageProviderLike): UsageMode {
  const explicit = provider.usageOption?.mode;
  if (explicit === "auto" || explicit === "custom" || explicit === "off") return explicit;
  if (isOAuthLike(provider)) {
    return provider.usageOption?.enabled === false ? "off" : "auto";
  }
  if (hasCustomUserBalanceOption(provider)) return "custom";
  return "auto";
}

/** 窗口轴是否启用：缺省启用，仅显式关闭（mode === "off" 或旧版 enabled === false）为 false。 */
export function usageEnabledFor(provider: UsageProviderLike): boolean {
  if (provider.usageOption?.mode === "off") return false;
  if (provider.usageOption?.enabled === false) return false;
  return true;
}

/** 金额轴/自定义余额是否支持：所有非 OAuth 供应商（OpenAI / Claude / Gemini 全协议）均支持。 */
export function balanceAxisSupportedFor(provider: UsageProviderLike): boolean {
  return !isOAuthLike(provider);
}

/** 金额轴当前是否可执行（自定义表达式启用，或自动模式下命中已知第一方余额探针）。 */
export function balanceAxisEnabledFor(provider: UsageProviderLike): boolean {
  if (!balanceAxisSupportedFor(provider)) return false;
  const mode = usageModeOf(provider);
  if (mode === "off") return false;
  if (mode === "custom") {
    const option = provider.balanceOption;
    return option?.enabled === true && String(option.apiPath ?? "").trim() !== "";
  }
  return resolveFirstPartyBalanceProbeId(provider) !== null;
}

/** 金额轴默认币种（优先按当前实际域名判定，避免改填中转 URL 时误套原预置币种）。 */
export function defaultBalanceCurrencyFor(provider: UsageProviderLike): string | undefined {
  const parsed = parseHttpBaseUrl(provider.baseUrl);
  if (parsed) {
    const { hostname } = parsed;
    if (hostname === "api.deepseek.com" || hostname.endsWith(".api.deepseek.com")) return "CNY";
    if (hostname === "open.bigmodel.cn" || hostname === "dev.bigmodel.cn") return "CNY";
    if (hostname === "api.z.ai") return "USD";
    if (hostname === "api.moonshot.cn" || hostname === "api.stepfun.com" || hostname === "api.stepfun.ai") return "CNY";
    if (hostname === "api.moonshot.ai") return "USD";
    if (hostname === "api.xiaomimimo.com") return "CNY";
    if (hostname === "openrouter.ai" || hostname === "ai-gateway.vercel.sh" || hostname === "api.novita.ai") return "USD";
    if (hostname === "api.siliconflow.cn") return "CNY";
    if (hostname === "api.siliconflow.com") return "USD";
    return undefined;
  }
  // 缺少合法 baseUrl 时才回落目录元数据（兼容未填 baseUrl 的精简测试对象）。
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

function resolveAdvancedProfile(provider: UsageProviderLike, usageMode: UsageMode): UsageAdvancedProfile {
  if (isOAuthLike(provider)) return "none";
  if (usageMode === "auto") {
    if (isUpstreamUnexposedFor(provider)) return "none";
    const parsed = parseHttpBaseUrl(provider.baseUrl);
    if (parsed) {
      if (isVolcengineHost(parsed.hostname)) return "volcengine";
      if (ZHIPU_QUOTA_HOSTS.has(parsed.hostname)) return "zhipu";
      if (parsed.hostname === "openrouter.ai") return "openrouter";
    }
  }
  return "configurable";
}

function resolveRouteKind(
  provider: UsageProviderLike,
  usageMode: UsageMode,
  windowAxisEnabled: boolean,
  activeWindowProbe: (UsageProbeMeta & { readonly id: UsageProbeId }) | null,
  firstPartyBalanceProbeId: FirstPartyBalanceProbeId | null,
): UsageRouteKind {
  if (usageMode === "off") return "off";
  if (usageMode === "custom") return "custom";
  if (isOAuthLike(provider)) {
    return activeWindowProbe ? "oauth-window" : "upstream-unexposed";
  }
  if (isUpstreamUnexposedFor(provider)) return "upstream-unexposed";
  if ((windowAxisEnabled && activeWindowProbe !== null) || firstPartyBalanceProbeId !== null) return "first-party";
  // 已知第一方窗口域（如 MiniMax / 火山）若旧配置单独关了窗口轴且无余额轴，直接视作 off，不误落中转嗅探。
  if (!windowAxisEnabled && activeWindowProbe !== null) return "off";
  if (isPublicHttpsUrl(provider.baseUrl)) return "relay-auto";
  return "local-unexposed";
}

/** 前后端共享的能力预解析：一次返回模式、路由大类、高级设置形态、探针与默认币种。 */
export function resolveUsageCapability(provider: UsageProviderLike): UsageCapability {
  const usageMode = usageModeOf(provider);
  const windowAxisEnabled = usageEnabledFor(provider);
  const autoWindowProbe = resolveAutoWindowProbeMeta(provider);
  const activeWindowProbe = resolveActiveWindowProbeMeta(provider);
  const firstPartyBalanceProbeId = resolveFirstPartyBalanceProbeId(provider);
  const routeKind = resolveRouteKind(
    provider,
    usageMode,
    windowAxisEnabled,
    activeWindowProbe,
    firstPartyBalanceProbeId,
  );
  const advancedProfile = resolveAdvancedProfile(provider, usageMode);
  const defaultCurrencyCode = defaultBalanceCurrencyFor(provider);
  const balanceAxisSupported = balanceAxisSupportedFor(provider);
  const balanceAxisEnabled = balanceAxisEnabledFor(provider);

  let autoQueryable = false;
  if (routeKind === "oauth-window") {
    autoQueryable = true;
  } else if (routeKind === "first-party") {
    // 火山引擎未填齐 IAM AK/SK 前静默免查，避免空打或弹缺凭据报错。
    if (windowAxisEnabled && activeWindowProbe?.id === "volcengine-coding-plan" && firstPartyBalanceProbeId === null) {
      autoQueryable = hasVolcengineCredentials(provider);
    } else {
      autoQueryable = true;
    }
  } else if (routeKind === "relay-auto") {
    autoQueryable = true;
  } else if (routeKind === "custom") {
    autoQueryable = String(provider.balanceOption?.apiPath ?? "").trim() !== "";
  }

  return {
    usageMode,
    routeKind,
    advancedProfile,
    firstPartyBalanceProbeId,
    autoQueryable,
    autoWindowProbe,
    activeWindowProbe,
    windowAxisEnabled,
    balanceAxisSupported,
    balanceAxisEnabled,
    ...(defaultCurrencyCode ? { defaultCurrencyCode } : {}),
  };
}
