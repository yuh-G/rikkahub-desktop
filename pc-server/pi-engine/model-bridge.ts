// pi-engine/model-bridge.ts — 契约 ModelGrant → pi 模型运行时（方案 §3.5 / §5.8）。
//
// 原则：模型与密钥只有一个家（应用 state）；pi 是无状态引擎，每轮由应用下发的授权注满。
// 注入走 ModelRuntime 官方内存注册面 registerProvider（为 extension 设计的公开 API），
// pi 侧的 models.json / auth.json 永不存在（modelsPath: null 走内存 store）。
//
// 授权里的数值与请求头是应用侧终值(engines/model-grant:上限单源、请求头汇聚函数),本模块
// 只做 pi 选项翻译。订阅凭据不随授权下发:pi 的 CredentialStore 换成「向应用取令牌」的薄层,
// 刷新只在应用侧发生。
import type { CredentialStore, OAuthCredential } from "../../pi/packages/ai/src/auth/types.ts";
import { getBuiltinModels } from "../../pi/packages/ai/src/providers/all.ts";
import type { Api, CacheRetention, KnownApi, Model as PiModel } from "../../pi/packages/ai/src/types.ts";
import { type ClientIdentity, mergeClientIdentity } from "../../pi/packages/ai/src/utils/identity.ts";
import { ModelRuntime } from "../../pi/packages/coding-agent/src/core/model-runtime.ts";
import type { ProviderConfigInput } from "../../pi/packages/coding-agent/src/core/provider-composer.ts";
import type { ModelGrant, PromptCachePolicy, SubscriptionCredential } from "../engines/contract";
import { STRICT_CONTRACT_TRANSPORT } from "../engines/loopback";
import type { Model, Provider } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { OAUTH_FLOWS } from "../model-providers/auth/flows";
import {
  applySamplingToBody,
  encodeReasoningPayload,
  isSamplingAllowedForSpec,
  projectEffortLevel,
  resolveModelSpec,
  selectReasoningWireDialect,
  supportsOpenAiResponsesReasoningSummary,
  withReasoningParamFallback,
  type ModelSpecProviderInput,
  type ReasoningTransportKind,
  type ResolvedModelSpec,
} from "../model-providers/model-spec";
import {
  budgetTokensFor,
  DEFAULT_OUTPUT_TOKENS,
  isKimiK3Model,
  isZhipuGlm53Model,
  isZhipuOfficialHost,
  OPENAI_DEVELOPER_ROLE_ALLOWED,
  openAiMaxTokensField,
  reasoningLevelNormalized,
} from "../model-providers/request-dialect";

/** 授权在 pi 侧的身份——两种形态,两种身份空间,这里是唯一的翻译点:
 *
 *  - registered(API Key 凭据):应用 provider UUID 直接作 pi providerId(与 pi 内建 id 永不
 *    冲突),经 registerProvider 把授权译成 pi 的 ProviderConfigInput,注册面完全由我们权威。
 *  - builtin(订阅凭据):pi 侧身份 = flow.piProviderId(openai-codex / openai / kimi-coding …)。凭证不
 *    是 apiKey 而是 15 分钟级会过期的 OAuth access,pi 的 getAuth 每请求经 CredentialStore
 *    向应用取(应用侧锁内刷新);Codex 还有专用 api(openai-codex-responses,/codex 路径 +
 *    account-id 头 + 加密推理回传)——这些 pi 内建 provider 原生具备,重新 registerProvider
 *    等于把上游已维护的整形再抄一遍。故内建定义(api/baseUrl/compat/档位表/上限)为权威,
 *    应用只叠加自己独有的东西:会话身份头 + 模型级自定义头(headers),以及内建目录滞后
 *    于厂商时按模板克隆新 id(template)。 */
export type PiModelMapping =
  | {
      kind: "registered";
      providerId: string;
      /** 上游模型 id(进请求体的 model 字段)。 */
      modelId: string;
      config: ProviderConfigInput;
      /** 应用身份 UA(授权 userAgent),经 pi 的 identity 请求选项发出(见 createPiModelRuntime)。 */
      userAgent: string;
      /** 预解析模型事实规格(供 createPiModelRuntime onPayload 整形同源消费)。 */
      resolvedSpec?: ResolvedModelSpec;
    }
  | {
      kind: "builtin";
      /** pi 内建 provider id(OAUTH_FLOWS[flow].piProviderId)。 */
      providerId: string;
      modelId: string;
      /** 本轮开始时是否已登录(未登录不向应用要令牌,pi 按「无凭据」报错)。 */
      signedIn: boolean;
      /** 叠加到内建模型 headers 上的应用侧请求头(??= 语义由 pi 的合并顺序保证:model.headers 先、options 后)。 */
      headers: Record<string, string>;
      /** 授权的模型身份:内建目录无此 id 时,克隆同供应商模板并按此改写 id/名称/能力。 */
      template: Pick<ModelGrant, "modelId" | "displayName" | "reasoning" | "imageInput">;
      /** 授权声明的目标协议:同供应商含多协议模板(如 GitHub Copilot 含 completions/responses/anthropic)时优先匹配同协议模板克隆。 */
      preferredApi?: KnownApi;
      /** 用户在模型设置里显式指定的上下文窗口覆盖(缺省 = 沿用 pi 内建目录口径)。 */
      contextWindowOverride?: number;
      /** 预解析模型事实规格(供 createPiModelRuntime onPayload 整形同源消费)。 */
      resolvedSpec?: ResolvedModelSpec;
    };

export type PiMappingResult = { ok: true; mapping: PiModelMapping } | { ok: false; reason: string };

// 我们不做成本核算（pi 用 cost 算展示成本，全 0 = 不产生虚假数字）。例外是要预热的 API Key Claude 行：pi 按价格算重发
// 划不划算，价格取 pi 目录（anthropicCatalogCacheFacts）。
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// 授权的 limits 带单源解析出的上下文窗口（用户 Model.contextLength > models.dev > 随包 pi 目录），
// 决定 pi 自动压缩阈值（contextWindow - reserveTokens）与 clampMaxTokensToContext 剩余输出预算。
// 全部来源均未命中（纯私有/未收录新模型）时以 256k 兜底：避免过时的 128k 误杀当代长上下文模型
// 引发 ~111k 反复自动压缩（Issue #79）；真遇到更小窗口模型时 pi 原生 overflow 压缩重试仍会兜底。
const DEFAULT_CONTEXT_WINDOW = 256_000;
// 输出上限兜底与聊天引擎同源(DEFAULT_OUTPUT_TOKENS,方言单源)。注意 pi 的
// ProviderConfigInput.models[].maxTokens 是**必填 number**,且其 buildBaseOptions 用
// `options?.maxTokens ?? model.maxTokens` 兜底、对 OpenAI 兼容协议也会发上限字段——
// 这是与聊天引擎的已知结构性差异(那边在用户未配置时省略该字段)。既然省不掉,数值就
// 必须来自单源,否则就是 2026-09-09 GLM-5.3 1210 报障的形态。

// 授权里的上限已是最终值(应用侧 requiredOutputCap,与聊天引擎 Claude 分支同一函数,已含
// "目录脏行剔除 + 用户配置优先 + 收进窗口"),本模块只做纯映射,不二次加工:同一配置下
// 两引擎必须发出同一个数,单源之外再加一层就是新的分歧源。null 才落上面两个默认。

/** 协议映射（方案 §3.5 映射表）。返回 null = 无法映射，走诚实过滤面。 */
export function piApiFor(grant: Pick<ModelGrant, "protocol" | "completionsPath">): KnownApi | null {
  // pi 的 OpenAI 客户端（官方 SDK）固定拼 /chat/completions，自定义补全路径无法透传。
  if (grant.protocol === "openai-completions" && grant.completionsPath) return null;
  return grant.protocol;
}

/** 端点主机(方言判定键)。与应用侧 hostOfProvider 同口径:解析失败为空串。 */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "";
  }
}

function piBaseUrlFor(baseUrl: string, api: KnownApi): string {
  const base = baseUrl.replace(/\/+$/, "");
  // claude 归一化(A,两引擎同款):剥尾部 /v1——pi 的 anthropic SDK 自己拼 /v1/messages;
  // 聊天引擎 endpointFor 同规则(剥 /v1 再拼 /v1/messages),用户带不带 /v1 两引擎皆通。
  // openai(SDK 拼 /chat/completions 或 /responses)与 google(两侧 base 均含 /v1beta)
  // 约定一致,逐字透传。
  if (api === "anthropic-messages") return base.replace(/\/v1$/, "");
  return base;
}

/** pi compat 显式覆盖 = 统一请求方言的 pi 侧翻译（T4.6 内测缺陷修复 → T4.7 方言单源化）。
 *
 *  背景：pi 的 detectCompat 以西方厂商白名单自动探测，未知 baseUrl（国内生态：
 *  DashScope/火山方舟/SiliconFlow/各类中转）一律按「官方 OpenAI 能力」假设——推理
 *  模型系统消息发 "developer"（第三方 400 拒收）、上限字段发 max_completion_tokens
 *  （第三方静默忽略 → 上限失效）。方言事实与依据集中在 model-providers/request-dialect
 *  （聊天引擎构建体消费同一模块），此处只做 pi compat 旋钮的逐字段翻译：
 *
 *  - supportsDeveloperRole ← OPENAI_DEVELOPER_ROLE_ALLOWED（completions/responses 同名同义）。
 *  - maxTokensField ← openAiMaxTokensField(host)（仅 completions；responses 原生
 *    max_output_tokens 无此字段。官方主机显式 max_completion_tokens 与 pi 自动探测
 *    同值，显式写死 = 口径由方言决定，不依赖 pi 探测碰巧一致）。
 *  - 思考「开关」（enable_thinking/thinking.type/thinking_mode 等厂商字段）入方言：
 *    协议种类由 openAiThinkingSwitchProtocol 声明（host 级事实＋SiliconFlow 白名单），
 *    本层经 piThinkingOverridesFor 译成 pi 的 thinkingFormat/supportsReasoningEffort
 *    覆盖——按 host 逐厂商覆盖，不会误伤 OpenRouter 等兜底主机（见该函数头注）。
 *  - 思考「档位值域」同方言（Kimi K3 官方移除 thinking、reasoning_effort 仅认
 *    low/high/max，非法值 400；DeepSeek 官方 effort 同值域）：经 pi 原生
 *    thinkingLevelMap 喂入 EFFORT_LOW_HIGH_MAX_BY_LEVEL——与聊天引擎同一张收拢表。
 *  - 思考档位已接通（runner 传 WORKSPACE_THINKING_LEVEL，非思考模型 pi 自动收拢回
 *    off）。采样设置接通那天的既定口径（勿另起判定）：温度/top_p 过方言
 *    isSamplingLockedModel；claude 老模型预算经 pi 的 options.thinkingBudgets 通道
 *    喂聊天引擎 budgetTokensFor 同款表（届时提升方言）；google 同类。历史思考回传无需接线——pi 对称回传（收到什么字段回传什么字段），
 *    K3/DeepSeek 官方硬性要求已天然满足，与聊天引擎 includeHistoryReasoning 默认
 *    行为一致（工作区不支持用户关闭回传：agent 工具循环下思考连续性即正确性）。
 *  - claude/google 协议无以上概念，不设（各自 compat 类型契约不同）。
 *  - promptCacheKeyMode ← 缓存开关(仅 completions):开关开时显式 "enabled"——pi 的 "auto" 只对
 *    api.openai.com 发 prompt_cache_key,聊天引擎则开关开即发(第三方端点同样),两引擎同义。
 *    开关关时由 cacheRetention:"none" 整体关掉(piCacheRetentionFor),这里不设。 */
function piCompatOverridesFor(host: string, api: KnownApi, promptCacheEnabled: boolean) {
  if (api === "openai-responses") return { supportsDeveloperRole: OPENAI_DEVELOPER_ROLE_ALLOWED };
  if (api !== "openai-completions") return undefined;
  return {
    supportsDeveloperRole: OPENAI_DEVELOPER_ROLE_ALLOWED,
    maxTokensField: openAiMaxTokensField(host),
    // 聊天引擎从不发 store 字段(官方 chat completions 默认即 store:false,无隐私退化;
    // 第三方严格端点对未知字段有拒收风险)——压制 pi 默认的 store:false 输出,两引擎对齐。
    supportsStore: false,
    ...(promptCacheEnabled ? { promptCacheKeyMode: "enabled" as const } : {}),
  };
}

/** 契约缓存策略 → pi 请求的 cacheRetention(各协议适配器再译成 cache_control / prompt_cache_key /
 *  保留期字段)。关必须显式 "none":pi 不传时按 "short" 处理,等于无视开关恒开。 */
export function piCacheRetentionFor(policy: PromptCachePolicy): CacheRetention {
  if (!policy.enabled) return "none";
  return policy.retention === "long" ? "long" : "short";
}

/** 预热要用的缓存寿命与价格,取 pi 目录里 anthropic 同 id 的模型(与 pi 自己预热时用的同一份数字,方案 §5.17.3)。
 *  中转站借官方同名模型的价格;查不到同 id(中转站改了模型名)返回 undefined,不给寿命与价格,pi 不预热。 */
function anthropicCatalogCacheFacts(modelId: string): Required<Pick<PiModel<Api>, "cost" | "promptCache">> | undefined {
  const entry = (getBuiltinModels("anthropic") as PiModel<Api>[]).find((item) => item.id === modelId);
  if (!entry?.promptCache) return undefined;
  return { cost: entry.cost, promptCache: testPromptCacheLifetime() ?? entry.promptCache };
}

/** 只测试用:预热时间线测试把寿命换成几秒(pi 在寿命的 90% 与到期前 10 秒里取早的那个重发),不必等 5 分钟。
 *  只在 bun test 下生效(与回环的严格传输同一个判定);引擎宿主进程继承同一份环境变量。 */
function testPromptCacheLifetime(): PiModel<Api>["promptCache"] | undefined {
  if (!STRICT_CONTRACT_TRANSPORT) return undefined;
  const seconds = Number(process.env.RIKKAHUB_TEST_PROMPT_CACHE_TTL_SECONDS);
  return seconds > 0 ? { short: seconds, long: seconds } : undefined;
}

/** pi 受控 settings 的思考预算表——聊天引擎预算表(方言 THINKING_BUDGET_BY_LEVEL,
 *  安卓对齐)的 pi 投影。推导而非抄写:方言表改数值,此处自动跟随。消费面:Google 2.x
 *  预算通道(gemini 2.5 flash 类,此前 pi 默认表 medium=8192 vs 聊天 2000,同档位预算
 *  差 4 倍)。xhigh/max 独立键依赖 vendor 扩键补丁(pi ThinkingBudgets 原生仅四键,
 *  已在 pi/packages/ai 打 [RIKKAHUB PATCH: budget-xhigh-max],全档位与聊天引擎逐值
 *  对齐:xhigh 16000/max 32000);minimal 取聊天兜底值 8000(安卓无 minimal 档,兜底
 *  分支同值)。 */
export const PI_THINKING_BUDGETS: Readonly<Record<"minimal" | "low" | "medium" | "high" | "xhigh" | "max", number>> = {
  minimal: budgetTokensFor("minimal"),
  low: budgetTokensFor("low"),
  medium: budgetTokensFor("medium"),
  high: budgetTokensFor("high"),
  xhigh: budgetTokensFor("xhigh"),
  max: budgetTokensFor("max"),
};

/** Anthropic 格式思考方言(镜像聊天引擎 claudeThinkingPayload——安卓对齐的 adaptive
 *  方言:全部思考模型 thinking:{type:"adaptive"}+output_config.effort,档位原样透传):
 *  pi 默认走老预算方言(thinking:{type:"enabled"}+budget_tokens,xhigh/max 结构性钳
 *  high;用户日志实证同一 K3 端点 chat=effort"max"/pi=budget 8192,形状与值双分歧)。
 *  forceAdaptiveThinking 切 effort 通道;thinkingLevelMap 六档同名登记(pi
 *  mapThinkingLevelToEffort 有映射即原样,缺省会把 xhigh/max 钳 high);off 不标
 *  null——off 时 pi 发 thinking:{type:"disabled"},与聊天引擎 off 分支逐字一致。
 *  已知观感差异:聊天对 DeepSeek 系 display:"raw"(原始思维链),pi 无 thinkingDisplay
 *  透传通道,恒 summarized——仅展示形态,不影响思考行为。 */
export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const PI_THINKING_LEVELS: readonly PiThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const ALL_PI_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function piThinkingLevelFor(reasoningLevel: string | null | undefined): PiThinkingLevel {
  const normalized = reasoningLevelNormalized(reasoningLevel);
  return (PI_THINKING_LEVELS as readonly string[]).includes(normalized) ? (normalized as PiThinkingLevel) : "medium";
}

function transportForProtocol(protocol: ModelGrant["protocol"]): ReasoningTransportKind {
  if (protocol === "anthropic-messages") return "anthropic-messages";
  if (protocol === "google-generative-ai") return "google-generate-content";
  if (protocol === "openai-responses") return "openai-responses";
  return "openai-chat";
}

function transportForPiApi(api: Api): ReasoningTransportKind {
  if (api === "anthropic-messages") return "anthropic-messages";
  if (api === "google-generative-ai" || api === "google-vertex") return "google-generate-content";
  if (api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses") {
    return "openai-responses";
  }
  return "openai-chat";
}

function syntheticProviderFromGrant(grant: ModelGrant): ModelSpecProviderInput {
  const type: Provider["type"] =
    grant.protocol === "anthropic-messages"
      ? "claude"
      : grant.protocol === "google-generative-ai"
        ? "google"
        : "openai";
  return {
    id: grant.providerId,
    name: grant.providerName,
    type,
    baseUrl: grant.baseUrl,
    useResponseApi: grant.protocol === "openai-responses",
    ...(grant.credential.kind === "subscription"
      ? { authMode: "oauth" as const, ...(grant.credential.flow ? { oauthFlow: grant.credential.flow } : {}) }
      : {}),
  };
}

function syntheticModelFromGrant(grant: ModelGrant): Partial<Model> {
  return {
    modelId: grant.modelId,
    displayName: grant.displayName,
    abilities: grant.reasoning ? ["REASONING"] : [],
    inputModalities: grant.imageInput ? ["TEXT", "IMAGE"] : ["TEXT"],
    ...(grant.reasoningOverride ? { reasoningOverride: grant.reasoningOverride } : {}),
  };
}

function resolvedSpecFromGrant(grant: ModelGrant): ResolvedModelSpec {
  const host = hostOf(grant.baseUrl);
  const transport = transportForProtocol(grant.protocol);
  if (grant.resolvedSpec) {
    return {
      modelId: grant.modelId,
      host,
      transport,
      limits: {
        contextWindow: grant.limits.contextWindow,
        contextSource: "none",
        autoContextWindow: grant.limits.contextWindow,
        autoContextSource: "none",
        maxOutput: grant.limits.maxTokens,
      },
      displayName: grant.displayName || null,
      abilities: {
        toolCall: true,
        reasoning: grant.reasoning,
        structuredOutput: false,
      },
      modalities: {
        input: grant.imageInput ? ["TEXT", "IMAGE"] : ["TEXT"],
        output: ["TEXT"],
      },
      reasoning: grant.resolvedSpec.reasoning,
      sampling: grant.resolvedSpec.sampling,
      replay: grant.resolvedSpec.replay,
    };
  }
  return resolveModelSpec(null, syntheticProviderFromGrant(grant), syntheticModelFromGrant(grant));
}

function buildProjectedLevelMap(
  spec: ResolvedModelSpec,
  offEntry: "none" | null | "omit",
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (offEntry !== "omit") out.off = offEntry;
  for (const lvl of ALL_PI_EFFORTS) {
    out[lvl] = projectEffortLevel(lvl, spec.reasoning.effortLevels, spec.host);
  }
  return out;
}

/** 由 `ResolvedModelSpec` 单源派生 pi 的 `compat` 与 `thinkingLevelMap`（零 SKU 死名单，与聊天引擎 100% 同源）。 */
function piThinkingOverridesForSpec(
  spec: ResolvedModelSpec,
  api: KnownApi,
): { compat?: Record<string, unknown>; thinkingLevelMap?: Record<string, string | null> } | undefined {
  const { dialect, effortLevels, canDisable, supported, passthroughUnlistedEffort, hasNativeEffort, isBudgetStyle } =
    spec.reasoning;
  const host = spec.host;
  const isNarrowEffort = !passthroughUnlistedEffort && effortLevels.length > 0 && effortLevels.length < 5;

  if (api === "anthropic-messages") {
    if (dialect === "anthropic-adaptive" || dialect === "anthropic-effort") {
      const levelMap = isNarrowEffort
        ? buildProjectedLevelMap(spec, canDisable ? "omit" : null)
        : {
            ...(canDisable ? {} : { off: null }),
            minimal: "minimal",
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: "xhigh",
            max: "max",
          };
      return {
        compat: { forceAdaptiveThinking: true },
        thinkingLevelMap: levelMap,
      };
    }
    return {
      compat: { forceAdaptiveThinking: false },
      thinkingLevelMap:
        supported && !canDisable
          ? { off: null, xhigh: "xhigh", max: "max" }
          : { xhigh: "xhigh", max: "max" },
    };
  }

  if (api === "google-generative-ai") {
    return {
      thinkingLevelMap:
        dialect === "gemini-level" || !canDisable
          ? { off: null, xhigh: "xhigh", max: "max" }
          : { off: "none", xhigh: "xhigh", max: "max" },
    };
  }

  if (api === "openai-responses") {
    if (host !== "openrouter.ai" && supported && (isNarrowEffort || !canDisable)) {
      return {
        thinkingLevelMap: buildProjectedLevelMap(spec, canDisable ? "none" : null),
      };
    }
    return { thinkingLevelMap: { off: "none", xhigh: "xhigh", max: "max" } };
  }

  // openai-completions
  if (host === "integrate.api.nvidia.com") return undefined;

  if (!supported || dialect === "none" || dialect === "intern-thinking-mode") {
    if (
      dialect === "intern-thinking-mode" ||
      host === "api.siliconflow.cn" ||
      host === "api.moonshot.cn" ||
      host === "api.moonshot.ai" ||
      host === "chat.intern-ai.org.cn" ||
      host === "api.mistral.ai"
    ) {
      return { compat: { supportsReasoningEffort: false } };
    }
    return undefined;
  }

  switch (dialect) {
    case "dashscope-thinking": {
      if (isKimiK3Model(spec.modelId)) {
        return {
          compat: { thinkingFormat: "qwen", supportsReasoningEffort: true },
          thinkingLevelMap: buildProjectedLevelMap(spec, "omit"),
        };
      }
      return {
        compat: {
          thinkingFormat: "qwen",
          supportsReasoningEffort: false,
          thinkingTokenBudgetField: "thinking_budget",
        },
      };
    }

    case "siliconflow-thinking": {
      const budgetField = isBudgetStyle ? { thinkingTokenBudgetField: "thinking_budget" } : {};
      if (hasNativeEffort) {
        return {
          compat: { thinkingFormat: "qwen", supportsReasoningEffort: true, ...budgetField },
          thinkingLevelMap: isNarrowEffort
            ? buildProjectedLevelMap(spec, canDisable ? "omit" : null)
            : { ...(canDisable ? {} : { off: null }), xhigh: "xhigh", max: "max" },
        };
      }
      return {
        compat: { thinkingFormat: "qwen", supportsReasoningEffort: false, thinkingTokenBudgetField: "thinking_budget" },
      };
    }

    case "openai-thinking-type": {
      const thinkingFormat = isZhipuOfficialHost(host) ? "zai" : "deepseek";
      if (effortLevels.length > 0) {
        const useProjected = isNarrowEffort || host === "api.deepseek.com";
        const thinkingLevelMap = useProjected
          ? buildProjectedLevelMap(spec, canDisable ? "omit" : null)
          : { ...(canDisable ? {} : { off: null }), xhigh: "xhigh", max: "max" };
        return {
          compat:
            host === "api.deepseek.com"
              ? { thinkingFormat: "deepseek" }
              : { thinkingFormat, supportsReasoningEffort: true },
          thinkingLevelMap,
        };
      }
      if (isZhipuOfficialHost(host)) {
        return {
          compat: { thinkingFormat: "zai" },
          ...(!canDisable ? { thinkingLevelMap: { off: null } } : {}),
        };
      }
      return {
        compat: { thinkingFormat: "deepseek", supportsReasoningEffort: false },
        ...(!canDisable ? { thinkingLevelMap: { off: null } } : {}),
      };
    }

    case "kimi-thinking": {
      return {
        compat: { thinkingFormat: "deepseek", supportsReasoningEffort: false },
        ...(!canDisable ? { thinkingLevelMap: { off: null } } : {}),
      };
    }

    case "openai-gemini-extra": {
      return {
        compat: { supportsReasoningEffort: false },
        ...(!canDisable ? { thinkingLevelMap: { off: null } } : {}),
      };
    }

    case "openrouter-reasoning": {
      return {
        thinkingLevelMap: { off: canDisable ? "none" : null, xhigh: "xhigh", max: "max" },
      };
    }

    default: {
      // openai-chat-effort
      const needsExplicitEffortCompat =
        host === "dashscope.aliyuncs.com" ||
        host === "api.moonshot.cn" ||
        host === "api.moonshot.ai" ||
        host === "api.kimi.com" ||
        isKimiK3Model(spec.modelId) ||
        isZhipuGlm53Model(spec.modelId);
      const thinkingLevelMap =
        isNarrowEffort || !canDisable
          ? buildProjectedLevelMap(spec, canDisable ? "none" : null)
          : { off: "none", xhigh: "xhigh", max: "max" };
      return {
        ...(needsExplicitEffortCompat ? { compat: { supportsReasoningEffort: true } } : {}),
        thinkingLevelMap,
      };
    }
  }
}

/** 授权 → pi 映射。映射不到时给出原因（错误提示用，方案"诚实披露，不硬塞"）。
 *  授权请求头已含会话身份头(§7.4;X-Session-ID + opencode 特例),经注册头/内建模型头
 *  带进 pi 的每轮请求。 */
export function mapGrantToPi(grant: ModelGrant): PiMappingResult {
  if (!grant.modelId) return { ok: false, reason: "模型缺少 modelId，无法映射到 pi 引擎" };
  const resolvedSpec = resolvedSpecFromGrant(grant);

  // 订阅凭据:身份译成 pi 内建 provider id,其余交给内建定义(见 PiModelMapping 头注)。
  // 授权的 baseUrl / 协议在这条轨上不参与判定——它们只是聊天引擎那侧的形态描述,pi 侧
  // 由内建 provider 自带;未登录不在这里拦,pi 发请求取鉴权时以「无凭据」报错。
  if (grant.credential.kind === "subscription") {
    const flow = grant.credential.flow ? OAUTH_FLOWS[grant.credential.flow] : undefined;
    if (!flow) return { ok: false, reason: `订阅供应商 ${grant.providerName} 未登记 OAuth flow，无法映射到 pi 引擎` };
    const preferredApi = piApiFor(grant) ?? undefined;
    return {
      ok: true,
      mapping: {
        kind: "builtin",
        providerId: flow.piProviderId,
        modelId: grant.modelId,
        signedIn: grant.credential.signedIn,
        headers: { ...grant.headers },
        template: {
          modelId: grant.modelId,
          displayName: grant.displayName,
          reasoning: grant.reasoning,
          imageInput: grant.imageInput,
        },
        ...(preferredApi ? { preferredApi } : {}),
        ...(typeof grant.limits.contextWindowOverride === "number" && grant.limits.contextWindowOverride > 0
          ? { contextWindowOverride: grant.limits.contextWindowOverride }
          : {}),
        resolvedSpec,
      },
    };
  }

  const api = piApiFor(grant);
  if (!api) {
    return {
      ok: false,
      reason: `自定义补全路径 ${grant.completionsPath} 无法映射到 pi 引擎（其 OpenAI 客户端固定使用 /chat/completions）`,
    };
  }

  const host = hostOf(grant.baseUrl);
  const headers = { ...grant.headers };
  const compatOverrides = piCompatOverridesFor(host, api, grant.promptCache.enabled);
  const thinkingOverrides = piThinkingOverridesForSpec(resolvedSpec, api);

  const cacheFacts = grant.promptCache.warming && api === "anthropic-messages" ? anthropicCatalogCacheFacts(grant.modelId) : undefined;

  const { contextWindow: grantWindow, maxTokens: grantMaxTokens } = grant.limits;
  const contextWindow = typeof grantWindow === "number" && grantWindow > 0 ? grantWindow : DEFAULT_CONTEXT_WINDOW;
  const maxTokens = typeof grantMaxTokens === "number" && grantMaxTokens > 0 ? grantMaxTokens : DEFAULT_OUTPUT_TOKENS;

  const config: ProviderConfigInput = {
    name: grant.providerName,
    baseUrl: piBaseUrlFor(grant.baseUrl, api),
    // pi 组合器要求必须有鉴权方式（composeModelProvider 无 key 即抛）；无密钥的本地端点
    // （如 ollama）用占位符——等价我们聊天引擎发 `Bearer ` 空串，服务端同样忽略。
    apiKey: grant.credential.apiKey || "unused",
    api,
    ...(Object.keys(headers).length ? { headers } : {}),
    models: [
      {
        id: grant.modelId,
        name: grant.displayName || grant.modelId,
        reasoning: grant.reasoning,
        input: grant.imageInput ? ["text", "image"] : ["text"],
        cost: cacheFacts?.cost ?? ZERO_COST,
        contextWindow,
        maxTokens,
        // 缓存寿命:pi 按它排预热的重发时间,没有就不预热(只在授权要预热时给)。
        ...(cacheFacts ? { promptCache: cacheFacts.promptCache } : {}),
        // 厂商思考开关+档位收拢(model-spec 单源,与聊天引擎 100% 同源)。
        ...(thinkingOverrides?.thinkingLevelMap ? { thinkingLevelMap: thinkingOverrides.thinkingLevelMap } : {}),
        // 请求口径对齐聊天引擎。
        ...(compatOverrides || thinkingOverrides?.compat
          ? { compat: { ...compatOverrides, ...thinkingOverrides?.compat } }
          : {}),
      },
    ],
  };
  return {
    ok: true,
    mapping: {
      kind: "registered",
      providerId: grant.providerId,
      modelId: grant.modelId,
      config,
      userAgent: grant.userAgent,
      resolvedSpec,
    },
  };
}

/** 订阅供应商:从 pi 内建目录取模型并叠加宿主侧请求头。目录无此 id(厂商新模型、pi 快照
 *  滞后)时按同供应商任一内建模型为模板克隆——api/baseUrl/compat 是供应商级的,同供应商
 *  新模型走同一条通道;宿主行提供 id/名称/推理与图像能力。pi 不要求模型在注册表内:
 *  会话直接持有 model 对象,鉴权按 model.provider 查内建 provider,刷新经我们的 store。 */
function resolveBuiltinPiModel(
  runtime: ModelRuntime,
  mapping: Extract<PiModelMapping, { kind: "builtin" }>,
): PiModel<Api> {
  const exact = runtime.getModel(mapping.providerId, mapping.modelId);
  const providerModels = exact ? [] : runtime.getModels(mapping.providerId);
  const template =
    exact ??
    (mapping.preferredApi
      ? providerModels.find((item) => item.api === mapping.preferredApi)
      : undefined) ??
    providerModels[0];
  if (!template) {
    throw new Error(`pi 内建目录没有订阅供应商 ${mapping.providerId}（vendor 快照缺该 provider，请检查 pi 基线）`);
  }
  const resolvedInput: PiModel<Api>["input"] = mapping.template.imageInput ? ["text", "image"] : ["text"];
  const base: PiModel<Api> = exact
    ? {
        ...template,
        input: resolvedInput,
      }
    : {
        ...template,
        id: mapping.template.modelId,
        name: mapping.template.displayName || mapping.template.modelId,
        reasoning: mapping.template.reasoning,
        input: resolvedInput,
      };
  // 上下文归宿主 ⇒ 关闭中途 system 消息(D1,pi 1.0 行为修正):pi 1.0 起系统提示词是会话
  // 记录里的 system 消息,提示词/工具变更时在变更处追加差异 section 消息;支持中途
  // system 的模型会把它留在对话末尾(人设/AGENTS.md/技能清单漂到尾部,Codex instructions
  // 落成兜底句)。我们的引擎上下文每轮由宿主从 SQLite 重建(context-encoder),灌注历史里
  // 没有 system 消息——每轮差异 = 整份提示词。强制声明 false:pi 把差异消息挪回开头
  // (collapseSystemMessages 合成一条放最前),与 0.85.1 行为逐字一致。不是关掉 pi 的
  // 机制,只是声明「历史 system 消息由宿主重建,不提供」;将来 §7.4 引擎状态存储把
  // pi 每轮的 system 消息记进 SQLite 原位灌回后,再放开吃「差异补丁保缓存」的红利。
  // Anthropic 另关 supportsMidConvoToolChanges:它是 toolAdditions 的闸门之一
  // (anthropic-messages 的 nativeToolChanges 分支),systemMessages=false 已挡住其
  // 主前提,这里显式压制防上游把闸门重构成复合条件。
  // Anthropic 还关 supportsMessageThreads(pi 1.5.1 新增,provider=anthropic 且端点在
  // api.anthropic.com 时默认开,即 Claude 订阅轨):开启后带 sessionId 的请求只发新增消息,由
  // 服务端续接。会话 id 已取应用会话 id(P3.3),但 runner 每轮结束即 dispose,pi 在 dispose 时按
  // 会话 id 清掉线程状态,线程只能在一轮的工具循环内续接,收益有限,却多一个 beta 头和一份服务端
  // 状态;保持与 1.0.3 一致的全量请求。
  const baseWithWindow: PiModel<Api> =
    typeof mapping.contextWindowOverride === "number" && mapping.contextWindowOverride > 0
      ? { ...base, contextWindow: mapping.contextWindowOverride }
      : base;
  const compat = { ...(baseWithWindow.compat as Record<string, unknown>) };
  compat.supportsMidConvoSystemMessages = false;
  if (baseWithWindow.api === "anthropic-messages") {
    compat.supportsMidConvoToolChanges = false;
    compat.supportsMessageThreads = false;
  }
  const withCompat = { ...baseWithWindow, compat: compat as PiModel<Api>["compat"] };
  if (Object.keys(mapping.headers).length === 0) return withCompat;
  return { ...withCompat, headers: { ...withCompat.headers, ...mapping.headers } };
}

/** 订阅凭据的取用口:向应用要一份剩余有效期足够的令牌(生产 = host.models.credential)。 */
export type SubscriptionCredentialSource = () => Promise<SubscriptionCredential>;

// pi resolveStoredOAuth 的默认刷新窗口(剩余不足 5 分钟即刷新)。应用侧用同一窗口,
// 所以从应用拿到的令牌在 pi 眼里恒为「无需刷新」,正常不会走到 modify。
const PI_OAUTH_MIN_VALIDITY_MS = 5 * 60 * 1000;

/** pi CredentialStore 的「向应用取令牌」实现,只认本轮授权的那一个内建 provider id:
 *  - read:缓存仍在有效窗口内直接返回,否则向应用取(并发读共享一次在途请求)。pi 在运行时
 *    创建与每次请求取鉴权时都会 read,缓存免得每次都回到应用。
 *  - modify:pi 只在令牌临近过期时进来,传入的 fn 会在引擎内刷新。刷新权只在应用,所以不执行
 *    fn,改为向应用重取并作为写后结果返回。
 *  - delete:登出归应用,引擎侧无事可做。
 *  未登录(signedIn:false)时整个 store 为空,pi 按「无凭据」报错(与登出后的既有行为一致)。 */
function createGrantCredentialStore(
  mapping: PiModelMapping,
  source: SubscriptionCredentialSource | undefined,
): CredentialStore {
  const ownProviderId = mapping.kind === "builtin" && mapping.signedIn ? mapping.providerId : null;
  let cached: OAuthCredential | undefined;
  let inflight: Promise<OAuthCredential> | null = null;
  const fetchFresh = (): Promise<OAuthCredential> => {
    if (!source) return Promise.reject(new Error(`订阅凭据通道未接线,无法为 ${ownProviderId} 取令牌`));
    inflight ??= source()
      .then((credential) => {
        cached = { ...(credential as unknown as OAuthCredential), type: "oauth" };
        return cached;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
  return {
    read: async (providerId) => {
      if (providerId !== ownProviderId) return undefined;
      if (cached && Date.now() + PI_OAUTH_MIN_VALIDITY_MS < cached.expires) return cached;
      return fetchFresh();
    },
    list: async () => (ownProviderId ? [{ providerId: ownProviderId, type: "oauth" as const }] : []),
    modify: async (providerId) => (providerId === ownProviderId ? fetchFresh() : undefined),
    delete: async () => {},
  };
}

export interface PiRuntimeShapeOptions {
  grant?: ModelGrant;
  reasoningLevel?: string | null;
}

function adaptSpecToPiModel(baseSpec: ResolvedModelSpec | undefined, payloadModel: PiModel<Api>): ResolvedModelSpec {
  const actualHost = hostOf(payloadModel.baseUrl);
  const actualTransport = transportForPiApi(payloadModel.api);
  if (
    baseSpec &&
    baseSpec.host === actualHost &&
    baseSpec.transport === actualTransport &&
    baseSpec.modelId === payloadModel.id
  ) {
    return baseSpec;
  }
  const syntheticProvider: ModelSpecProviderInput = {
    id: payloadModel.provider,
    name: payloadModel.provider,
    type:
      actualTransport === "anthropic-messages"
        ? "claude"
        : actualTransport === "google-generate-content"
          ? "google"
          : "openai",
    baseUrl: payloadModel.baseUrl,
    useResponseApi: actualTransport === "openai-responses",
  };
  const fresh = resolveModelSpec(null, syntheticProvider, {
    modelId: payloadModel.id,
    abilities: payloadModel.reasoning ? ["REASONING"] : [],
  });
  if (!baseSpec) return fresh;
  // 若宿主侧已带用户覆盖或实时目录解析的努力挡位/可关闭性/采样策略,保留其模型能力事实,仅按 pi 实际协议重选线上方言。
  if (baseSpec.reasoning.source === "user" && baseSpec.reasoning.dialect === "none" && !baseSpec.reasoning.supported) {
    return { ...fresh, reasoning: baseSpec.reasoning, sampling: baseSpec.sampling, replay: baseSpec.replay };
  }
  const effectiveDialect = selectReasoningWireDialect({
    transport: actualTransport,
    host: actualHost,
    modelId: payloadModel.id,
    supportsReasoning: baseSpec.reasoning.supported,
    hasExplicitEffortValues: Boolean(baseSpec.reasoning.hasNativeEffort || baseSpec.reasoning.effortLevels.length > 0),
  });
  return {
    ...fresh,
    sampling: baseSpec.sampling,
    replay: baseSpec.replay,
    reasoning: {
      ...baseSpec.reasoning,
      dialect: effectiveDialect,
    },
  };
}

/** 统一 shaping 出口：把工作区 pi 各协议适配器构建出的出站 payload 对齐到与聊天模式 100% 同源的思考与采样字节。 */
export function shapePiOutboundPayload(
  rawPayload: unknown,
  payloadModel: PiModel<Api>,
  baseSpec: ResolvedModelSpec | undefined,
  rawReasoningLevel: string | null | undefined,
  hasExplicitSessionLevel: boolean,
): unknown {
  if (!isRecord(rawPayload)) return rawPayload;
  const spec = adaptSpecToPiModel(baseSpec, payloadModel);
  const next: Record<string, unknown> = { ...rawPayload };

  // 未显式注入会话级 reasoningLevel（如独立单测直接调 runtime.streamSimple）时：仅做第三方 Responses 私有字段与采样禁令净化。
  if (!hasExplicitSessionLevel) {
    if (
      (payloadModel.api === "openai-responses" || payloadModel.api === "azure-openai-responses") &&
      !supportsOpenAiResponsesReasoningSummary(spec.host, payloadModel.id)
    ) {
      if (isRecord(next.reasoning) && "summary" in next.reasoning) {
        const cleaned = { ...next.reasoning };
        delete cleaned.summary;
        if (Object.keys(cleaned).length > 0) next.reasoning = cleaned;
        else delete next.reasoning;
      }
      if (Array.isArray(next.include)) {
        const filtered = next.include.filter((item) => item !== "reasoning.encrypted_content");
        if (filtered.length > 0) next.include = filtered;
        else delete next.include;
      }
    }
    if (spec.sampling === "never") {
      if (payloadModel.api === "google-generative-ai" || payloadModel.api === "google-vertex") {
        if (isRecord(next.config)) {
          const cfg = { ...next.config };
          delete cfg.temperature;
          delete cfg.topP;
          delete cfg.topK;
          next.config = cfg;
        }
      } else {
        delete next.temperature;
        delete next.top_p;
        delete next.top_k;
      }
    }
    return next;
  }

  const effectiveLevel = rawReasoningLevel || "auto";
  const normalized = reasoningLevelNormalized(effectiveLevel);

  if (payloadModel.api === "openai-codex-responses") {
    if (normalized === "auto" && isRecord(next.reasoning) && "effort" in next.reasoning) {
      const cleaned = { ...next.reasoning };
      delete cleaned.effort;
      if (Object.keys(cleaned).length > 0) next.reasoning = cleaned;
      else delete next.reasoning;
    }
    if (!isSamplingAllowedForSpec(spec, effectiveLevel)) {
      delete next.temperature;
      delete next.top_p;
    }
    return next;
  }

  if (payloadModel.api === "google-generative-ai" || payloadModel.api === "google-vertex") {
    const encoded = encodeReasoningPayload(spec, effectiveLevel);
    const cfg: Record<string, unknown> = isRecord(next.config) ? { ...next.config } : {};
    if (!spec.reasoning.supported || spec.reasoning.dialect === "none") {
      delete cfg.thinkingConfig;
    } else if (isRecord(encoded.payload.thinkingConfig)) {
      const tc = { ...encoded.payload.thinkingConfig } as Record<string, unknown>;
      if (typeof tc.thinkingLevel === "string") {
        tc.thinkingLevel = tc.thinkingLevel.toUpperCase();
      }
      cfg.thinkingConfig = tc;
    }
    if (!isSamplingAllowedForSpec(spec, effectiveLevel)) {
      delete cfg.temperature;
      delete cfg.topP;
      delete cfg.topK;
    }
    next.config = cfg;
    return next;
  }

  if (payloadModel.api === "anthropic-messages") {
    const maxTokens = typeof next.max_tokens === "number" ? next.max_tokens : undefined;
    const encoded = encodeReasoningPayload(spec, effectiveLevel, { maxTokens });
    delete next.thinking;
    if (isRecord(next.output_config)) {
      const cleanedOutCfg = { ...next.output_config };
      delete cleanedOutCfg.effort;
      if (Object.keys(cleanedOutCfg).length > 0) next.output_config = cleanedOutCfg;
      else delete next.output_config;
    }
    if (encoded.payload.thinking !== undefined) {
      next.thinking = encoded.payload.thinking;
    }
    if (isRecord(encoded.payload.output_config)) {
      next.output_config = {
        ...(isRecord(next.output_config) ? next.output_config : {}),
        ...encoded.payload.output_config,
      };
    }
    applySamplingToBody(next, spec, encoded.effectiveReasoningOff);
    return next;
  }

  if (payloadModel.api === "openai-responses" || payloadModel.api === "azure-openai-responses") {
    const encoded = encodeReasoningPayload(spec, effectiveLevel);
    delete next.reasoning;
    if (Array.isArray(next.include)) {
      const withoutEnc = next.include.filter((item) => item !== "reasoning.encrypted_content");
      if (withoutEnc.length > 0) next.include = withoutEnc;
      else delete next.include;
    }
    if (encoded.payload.reasoning !== undefined) {
      next.reasoning = encoded.payload.reasoning;
    }
    if (encoded.responsesInclude?.length) {
      const existing = Array.isArray(next.include) ? [...(next.include as string[])] : [];
      for (const inc of encoded.responsesInclude) {
        if (!existing.includes(inc)) existing.push(inc);
      }
      next.include = existing;
    }
    applySamplingToBody(next, spec, encoded.effectiveReasoningOff);
    return next;
  }

  // openai-completions
  const encoded = encodeReasoningPayload(spec, effectiveLevel);
  for (const key of [
    "reasoning_effort",
    "reasoning",
    "thinking",
    "enable_thinking",
    "thinking_budget",
    "thinking_mode",
  ]) {
    delete next[key];
  }
  if (isRecord(next.extra_body) && isRecord(next.extra_body.google) && "thinking_config" in next.extra_body.google) {
    const nextGoogle = { ...next.extra_body.google };
    delete nextGoogle.thinking_config;
    const nextExtra = { ...next.extra_body };
    if (Object.keys(nextGoogle).length > 0) nextExtra.google = nextGoogle;
    else delete nextExtra.google;
    if (Object.keys(nextExtra).length > 0) next.extra_body = nextExtra;
    else delete next.extra_body;
  }
  Object.assign(next, encoded.payload);
  applySamplingToBody(next, spec, encoded.effectiveReasoningOff);
  return next;
}

function applyPiPayloadShaper(
  runtime: Pick<ModelRuntime, "streamSimple">,
  baseSpec: ResolvedModelSpec | undefined,
  rawReasoningLevel: string | null | undefined,
  hasExplicitSessionLevel: boolean,
  installFallbackFetch: boolean,
): void {
  const fallbackFetch = installFallbackFetch ? withReasoningParamFallback() : undefined;
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    const callerOnPayload = options?.onPayload;
    const onPayload = async (payload: unknown, payloadModel: PiModel<Api>) => {
      const afterCaller = (await callerOnPayload?.(payload, payloadModel)) ?? payload;
      return shapePiOutboundPayload(afterCaller, payloadModel, baseSpec, rawReasoningLevel, hasExplicitSessionLevel);
    };
    const shouldAttachFetch = Boolean(fallbackFetch && !options?.fetch && !piApiRejectsCustomFetch(model.api));
    return streamSimple(model, context, {
      ...options,
      onPayload,
      ...(shouldAttachFetch ? { fetch: fallbackFetch } : {}),
    });
  };
}

/** 为一次工作区会话构造 pi 模型运行时:零落盘。
 *  - registered:内存注册单 provider 单模型(registerProvider,应用 UUID 作 providerId),
 *    密钥在注册配置里,凭据存储为空。请求以应用身份 UA 发出(withAppUserAgent)。
 *  - builtin:不注册,直接用 pi 内建 provider(见 PiModelMapping 头注);令牌经
 *    createGrantCredentialStore 向应用取,凭据不落 pi 的 auth.json。客户端身份保留内建定义:
 *    部分订阅通道只对特定客户端开放(Kimi Coding 按 UA 白名单放行),身份由上游随通道维护。
 *  outlets = 应用的模型出口(两种映射都注入,日志不分授权方式);不传 = 走全局 fetch(测试/冒烟)。 */
export async function createPiModelRuntime(
  mapping: PiModelMapping,
  credentialSource?: SubscriptionCredentialSource,
  outlets?: PiModelOutlets,
  runtimeOptions?: PiRuntimeShapeOptions,
): Promise<{ runtime: ModelRuntime; model: PiModel<Api> }> {
  const runtime = await ModelRuntime.create({
    // 不传 credentials 时 pi 的文件后端会急切创建 auth.json(空 {}),破"零落盘";
    // modelsPath: null 同理走内存 store。
    credentials: createGrantCredentialStore(mapping, credentialSource),
    modelsPath: null,
  });
  const baseSpec = runtimeOptions?.grant
    ? resolvedSpecFromGrant(runtimeOptions.grant)
    : mapping.resolvedSpec;
  const hasExplicitSessionLevel = runtimeOptions !== undefined && "reasoningLevel" in runtimeOptions;

  if (outlets) applyModelOutlet(runtime, outlets);
  if (mapping.kind === "builtin") {
    const model = resolveBuiltinPiModel(runtime, mapping);
    if (runtimeOptions !== undefined) {
      applyPiPayloadShaper(runtime, baseSpec, runtimeOptions.reasoningLevel, hasExplicitSessionLevel, !outlets);
    }
    return { runtime, model };
  }
  runtime.registerProvider(mapping.providerId, mapping.config);
  const model = runtime.getModel(mapping.providerId, mapping.modelId);
  if (!model) {
    throw new Error(`pi 运行时未返回已注册模型 ${mapping.providerId}/${mapping.modelId}`);
  }
  withAppUserAgent(runtime, mapping.userAgent);
  applyPiPayloadShaper(runtime, baseSpec, runtimeOptions?.reasoningLevel, hasExplicitSessionLevel, !outlets);
  return { runtime, model };
}

/** pi 默认以 `pi/<版本> (…)` 作 UA,宿主 fetch 壳对已带 UA 的请求不覆盖。官方口子是请求选项
 *  identity,但 sdk 的流函数每次请求都把 identity 重置为 pi 自己的身份,所以只能在它之后、
 *  运行时这一层合入:会话请求、压缩摘要、缓存预热重放都经 runtime.streamSimple。只换 UA,
 *  归属头沿用受控设置的结果(enableInstallTelemetry:false → 无);供应商/模型自定义头里的
 *  User-Agent 仍优先(pi 把 model.headers 叠在 identity 之上)。 */
function withAppUserAgent(runtime: ModelRuntime, userAgent: string): void {
  const appIdentity: ClientIdentity = { userAgent: { custom: userAgent } };
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) =>
    streamSimple(model, context, { ...options, identity: mergeClientIdentity(options?.identity, appIdentity) });
}

/** 上游 google 两条适配器拒收自定义 fetch(options.fetch !== globalThis.fetch 即抛)。 */
export function piApiRejectsCustomFetch(api: Api): boolean {
  return api === "google-generative-ai" || api === "google-vertex";
}

/** 应用的模型出口:会话请求(含压缩摘要)一个,缓存预热的重发一个(记录带 purpose:"cache_warm")。 */
export interface PiModelOutlets {
  session: typeof fetch;
  cacheWarm: typeof fetch;
}

/** 把应用的模型出口(engines/model-outlet)作为流选项 fetch 注入。与 withAppUserAgent 同一层:
 *  会话请求、压缩摘要、缓存预热重放都经 runtime.streamSimple。google 轨不注入(上游拒收),由
 *  pi-engine/llm-request-log 的全局壳补记(google 轨不预热)。
 *  预热按 disableContinuation 认:pi 里只有预热的重放选项(getCacheWarmingRequestOptions)设它,
 *  源码扫描锁在 cache-warming.test.ts。 */
export function applyModelOutlet(runtime: Pick<ModelRuntime, "streamSimple">, outlets: PiModelOutlets): void {
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    if (piApiRejectsCustomFetch(model.api)) return streamSimple(model, context, options);
    const fetch = options?.disableContinuation === true ? outlets.cacheWarm : outlets.session;
    return streamSimple(model, context, { ...options, fetch });
  };
}
