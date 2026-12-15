// model-providers/model-spec/wire-dialects.ts — 封闭协议方言表与跨引擎正交编码器（零 SKU 死名单）。
//
// 设计原则：
// 1. 将「模型固有能力 (ResolvedReasoningSpec)」与「线上协议序列化 (ReasoningWireDialect)」正交解耦；
// 2. 对话引擎（message-builder / interactions / auxiliary）与工作区引擎（pi model-bridge）共享同一份
//    selectReasoningWireDialect + encodeReasoningPayload + applySamplingToBody，从根源消灭三处分叉；
// 3. 通用组合律：
//    - 凡思维开关型端点（openai-thinking-type / siliconflow-thinking）：是否并发附带 reasoning_effort
//      完全由模型解析出的 effortLevels 是否非空决定，零云厂商 SKU 名单维护；
//    - 凡非 Claude 原厂模型的 /anthropic 兼容端点：未明确支持 anthropic-effort 时一律落安全基线
//      anthropic-budget（绝不盲发 Claude 4.6+ 专属 adaptive 引发国内/中转端点 400）；
//    - 凡非 OpenAI 官方 Responses 端点（如 api.x.ai、火山方舟、第三方中转）：省略 reasoning.summary
//      与 include:["reasoning.encrypted_content"]，彻底根治第三方 /responses 400。

import type {
  JsonValue,
  Provider,
  ReasoningEffortLevel,
  ReasoningSelectionLevel,
} from "../../foundation/types";
import { isRecord } from "../../foundation/utils";
import {
  THINKING_BUDGET_BY_LEVEL,
  gemini3ThinkingLevelFor,
  isDashScopeEffortQwenModel,
  isKimiK26Model,
  isKimiK27Model,
  isKimiK3Model,
  isMiMoOfficialHost,
  isOfficialOpenAiHost,
  isThinkingLevelGeminiModel,
  isZhipuOfficialHost,
  reasoningLevelNormalized,
} from "../request-dialect";
import type { CatalogModelEntry } from "./catalog-index";
import { ORDERED_REASONING_EFFORT_LEVELS, canonicalizeModelIdForMatch } from "./normalize";

export type ReasoningWireDialect =
  | "none"
  | "openai-chat-effort"
  | "openai-responses-effort"
  | "openai-thinking-type"
  | "kimi-thinking"
  | "dashscope-thinking"
  | "siliconflow-thinking"
  | "openrouter-reasoning"
  | "openai-gemini-extra"
  | "nvidia-chat-effort"
  | "intern-thinking-mode"
  | "anthropic-adaptive"
  | "anthropic-effort"
  | "anthropic-budget"
  | "gemini-level"
  | "gemini-budget"
  | "gemini-interactions-level";

export type ReasoningTransportKind =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generate-content"
  | "google-interactions";

export type SamplingPolicy = "always" | "only-when-reasoning-off" | "never";

export type ModelSpecSource = "user" | "live" | "catalog" | "bundled" | "fallback" | "fallback-unknown";

export type FineGrainedModality = "TEXT" | "IMAGE" | "PDF" | "AUDIO" | "VIDEO";

export interface ReasoningReplayPolicy {
  /** 多轮工具调用历史回放字段（如 Kimi K3 / GLM / DeepSeek / MiMo 的 "reasoning_content"）。 */
  interleavedField: "reasoning_content" | "reasoning_details" | null;
  /** 当轮思考未关闭时，OpenAI Chat 历史带 tool_calls 的 assistant 消息是否必须保底回传空串 reasoning_content: ""。 */
  requireEmptyReasoningOnToolCall: boolean;
}

export interface ResolvedReasoningSpec {
  supported: boolean;
  dialect: ReasoningWireDialect;
  /** 模型支持的显式强度挡位（有序子集，不含 "off" / "auto"）。 */
  effortLevels: ReasoningEffortLevel[];
  /** 模型是否原生支持枚举型 effort 参数（区别于由预算方言派生的 5 挡预算阶梯）。 */
  hasNativeEffort?: boolean;
  /** 是否允许关闭思考（"off"）。为 false 时 UI 隐藏「关闭」，出站遇历史 "off" 自动钳至最低合法思考态。 */
  canDisable: boolean;
  /** 是否属于 Token 预算驱动形态（前端可展示预算提示，出站按比例插值或标准阶梯计算预算）。 */
  isBudgetStyle: boolean;
  budgetRange?: { min: number; max: number };
  /** 前端思考选择器应展示的完整可选列表（含按规则计算出的 "off"、"auto" 及有效挡位）。 */
  selectableLevels: ReasoningSelectionLevel[];
  /** 未知 Day-0 推理模型在显式收到高阶枚举（如 "max" / "xhigh"）时允许线上原样透传并交由 400 fallback 兜底。 */
  passthroughUnlistedEffort?: boolean;
  source: ModelSpecSource;
  /** 忽略用户覆盖时的自动识别人类可读摘要（供模型编辑页「自动识别：…」展示）。 */
  autoSummary: string;
}

export interface ResolvedModelSpec {
  modelId: string;
  host: string;
  transport: ReasoningTransportKind;
  limits: {
    contextWindow: number | null;
    contextSource: "user" | "catalog" | "bundled" | "none";
    autoContextWindow: number | null;
    autoContextSource: "catalog" | "bundled" | "none";
    maxOutput: number | null;
  };
  displayName: string | null;
  abilities: {
    toolCall: boolean;
    reasoning: boolean;
    structuredOutput: boolean;
  };
  modalities: {
    input: FineGrainedModality[];
    output: FineGrainedModality[];
  };
  reasoning: ResolvedReasoningSpec;
  sampling: SamplingPolicy;
  replay: ReasoningReplayPolicy;
  pricing?: CatalogModelEntry["cost"];
  experimentalModes?: Record<string, unknown>;
}

const BUDGET_WIRE_DIALECTS = new Set<ReasoningWireDialect>([
  "anthropic-budget",
  "gemini-budget",
  "dashscope-thinking",
  "siliconflow-thinking",
]);

export function isBudgetWireDialect(dialect: ReasoningWireDialect): boolean {
  return BUDGET_WIRE_DIALECTS.has(dialect);
}

export function inferTransportForProvider(provider: Pick<Provider, "type" | "useResponseApi" | "useInteractionsApi">): ReasoningTransportKind {
  if (provider.type === "claude") return "anthropic-messages";
  if (provider.type === "google") {
    return provider.useInteractionsApi ? "google-interactions" : "google-generate-content";
  }
  return provider.useResponseApi ? "openai-responses" : "openai-chat";
}

const NON_OPENAI_RESPONSES_HOST_RE =
  /(?:^|\.)(?:volces\.com|x\.ai|aliyuncs\.com|bigmodel\.cn|z\.ai|deepseek\.com|moonshot\.(?:cn|ai)|kimi\.com|minimax\.io|minimaxi\.com|xiaomimimo\.com|hunyuan\.cloud\.tencent\.com|tencentmaas\.com|stepfun\.com|mistral\.ai)$/i;

const NON_OPENAI_MODEL_FAMILY_RE =
  /(?:^|[/:_-])(?:glm|kimi|deepseek|qwen|qwq|qvq|doubao|minimax|mimo|grok|claude|gemini|hunyuan|hy\d|step|ernie|yi|baichuan|intern)(?:$|[-._0-9a-z])/i;

/** 判定 Responses 端点是否支持 OpenAI `reasoning.summary:"auto"` 与 `reasoning.encrypted_content`：
 *  - 官方 OpenAI / Azure / ChatGPT / Copilot 恒支持；
 *  - 火山方舟、xAI、百炼等自研非 OpenAI Responses 端点恒不支持（发即 400）；
 *  - 第三方中转站：转发 OpenAI 原厂模型（GPT-5/6、o3/o4 等）时必须发 `summary:"auto"` 才能拿到思维摘要流；
 *    转发国产/非 OpenAI 模型（如 GLM-5.3、Kimi K3、DeepSeek 等）时省略该 OpenAI 私有字段防适配器 400。 */
export function supportsOpenAiResponsesReasoningSummary(host: string, modelId = ""): boolean {
  const lowerHost = host.trim().toLowerCase();
  if (
    isOfficialOpenAiHost(lowerHost) ||
    lowerHost === "chatgpt.com" ||
    lowerHost === "api.githubcopilot.com" ||
    lowerHost.endsWith(".githubcopilot.com")
  ) {
    return true;
  }
  if (NON_OPENAI_RESPONSES_HOST_RE.test(lowerHost)) {
    return false;
  }
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId.trim();
  if (canonical && NON_OPENAI_MODEL_FAMILY_RE.test(canonical)) {
    return false;
  }
  return true;
}

/** Claude ≥ 4.6 判定（4.6 / 4.7 / 4.8 / 5.x / fable / mythos 支持 adaptive + output_config.effort；≤ 4.5 走 budget_tokens）。 */
export function isClaudeAdaptiveModel(modelId: string): boolean {
  const lower = canonicalizeModelIdForMatch(modelId) || modelId.toLowerCase();
  if (!lower.includes("claude")) return false;
  if (/claude-(?:fable|mythos)/i.test(lower)) return true;
  const modernMatch = /claude-(?:opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?(?![0-9])/i.exec(lower);
  if (modernMatch) {
    const major = Number(modernMatch[1]);
    const minor = Number(modernMatch[2] ?? 0);
    // 注意防误吃 8 位日期如 claude-sonnet-4-20250514：minor >= 2000 视为日期后缀（即 minor=0，属 4.0）
    const effectiveMinor = minor >= 2000 ? 0 : minor;
    return major > 4 || (major === 4 && effectiveMinor >= 6);
  }
  const legacyOrderMatch = /claude-(\d+)(?:[.-](\d+))?-(?:opus|sonnet|haiku)/i.exec(lower);
  if (legacyOrderMatch) {
    const major = Number(legacyOrderMatch[1]);
    const minor = Number(legacyOrderMatch[2] ?? 0);
    const effectiveMinor = minor >= 2000 ? 0 : minor;
    return major > 4 || (major === 4 && effectiveMinor >= 6);
  }
  const bareMajor = /claude-(\d+)(?:[.-](\d+))?(?![0-9])/i.exec(lower);
  if (bareMajor) {
    const major = Number(bareMajor[1]);
    const minor = Number(bareMajor[2] ?? 0);
    const effectiveMinor = minor >= 2000 ? 0 : minor;
    return major > 4 || (major === 4 && effectiveMinor >= 6);
  }
  return false;
}

export function isClaudeModelFamily(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return /(^|[/:_.-])claude[-._0-9a-z]/i.test(canonical);
}

/** 判定 `/anthropic` 兼容端点上的非 Claude 模型是否明确采用 `thinking:{type:"enabled"} + output_config:{effort}`。 */
function usesNonClaudeAnthropicEffort(host: string, modelId: string, hasExplicitEffortValues: boolean): boolean {
  const lower = canonicalizeModelIdForMatch(modelId) || modelId.toLowerCase();
  if (/deepseek[-._/]?v[-._]?4|deepseek-flash/i.test(lower)) return true;
  if (isKimiK3Model(lower)) return true;
  if ((host.includes("minimax") || /minimax/i.test(lower)) && hasExplicitEffortValues) return true;
  return false;
}

/** 根据 `(transport, host, modelId)` 选择线上思考协议方言。 */
export function selectReasoningWireDialect(params: {
  transport: ReasoningTransportKind;
  host: string;
  modelId: string;
  supportsReasoning: boolean;
  hasExplicitEffortValues: boolean;
}): ReasoningWireDialect {
  const { transport, host, modelId, supportsReasoning, hasExplicitEffortValues } = params;
  if (!supportsReasoning) return "none";
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;

  if (transport === "google-interactions") return "gemini-interactions-level";
  if (transport === "google-generate-content") {
    return isThinkingLevelGeminiModel(canonical) ? "gemini-level" : "gemini-budget";
  }

  if (transport === "anthropic-messages") {
    if (isClaudeModelFamily(canonical)) {
      return isClaudeAdaptiveModel(canonical) ? "anthropic-adaptive" : "anthropic-budget";
    }
    if (usesNonClaudeAnthropicEffort(host, canonical, hasExplicitEffortValues)) {
      return "anthropic-effort";
    }
    return "anthropic-budget";
  }

  if (transport === "openai-responses") {
    if ((host === "api.x.ai" || host.endsWith(".x.ai")) && /grok-4/i.test(canonical) && !hasExplicitEffortValues) {
      return "none";
    }
    return "openai-responses-effort";
  }

  // openai-chat
  if (host === "api.mistral.ai") return "none";
  if (host === "openrouter.ai") return "openrouter-reasoning";
  if (host === "dashscope.aliyuncs.com") {
    if (isDashScopeEffortQwenModel(canonical)) return "openai-chat-effort";
    return "dashscope-thinking";
  }
  if (host === "api.siliconflow.cn") return "siliconflow-thinking";
  if (host === "api.moonshot.cn" || host === "api.moonshot.ai") {
    if (isKimiK3Model(canonical)) return "openai-chat-effort";
    if (isKimiK27Model(canonical)) return "none";
    if (/kimi-for-coding/i.test(canonical)) return "kimi-thinking";
    return "openai-thinking-type";
  }
  if (host === "api.kimi.com") {
    if (isKimiK3Model(canonical)) return "openai-chat-effort";
    if (/kimi-for-coding-highspeed/i.test(canonical)) return "openai-thinking-type";
    return hasExplicitEffortValues ? "openai-chat-effort" : "kimi-thinking";
  }
  if (host === "ark.cn-beijing.volces.com" || isZhipuOfficialHost(host) || host === "api.deepseek.com") {
    return "openai-thinking-type";
  }
  if (isMiMoOfficialHost(host)) return "openai-thinking-type";
  if (host === "integrate.api.nvidia.com") return "nvidia-chat-effort";
  if (host === "chat.intern-ai.org.cn") return "intern-thinking-mode";
  if ((host === "api.x.ai" || host.endsWith(".x.ai")) && /grok-4/i.test(canonical) && !hasExplicitEffortValues) {
    return "none";
  }
  if (/\bgemini[-._]?\d/i.test(canonical)) return "openai-gemini-extra";
  return "openai-chat-effort";
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

/**
 * 单调上取整边界钳制：将任意请求的思考挡位投影到模型真实支持的有序 `allowedLevels` 上。
 * - 若精确在 `allowedLevels` 中：直接返回；
 * - 低于最低支持挡位（如 `minimal` → `["low", "high", "max"]`）：取最低挡 `low`；
 * - 高于最高支持挡位（如 `max` → `["low", "medium", "xhigh"]`）：取最高挡 `xhigh`；
 * - 落在跳挡区间内（如 `medium` 落在 `low` 与 `high` 之间，或 `xhigh` 落在 `high` 与 `max` 之间）：
 *   默认取区间上界（`medium -> high`、`xhigh -> max`）；DeepSeek 官方端点遵循其文档特例 `xhigh -> high`。
 */
export function projectEffortLevel(
  requested: string,
  allowedLevels: readonly ReasoningEffortLevel[],
  host = "",
): ReasoningEffortLevel {
  if (allowedLevels.length === 0) return "high";
  if (host === "api.deepseek.com" && requested === "xhigh" && allowedLevels.includes("high")) {
    return "high";
  }
  const reqRank = EFFORT_RANK[requested] ?? EFFORT_RANK.high!;
  for (const level of allowedLevels) {
    if ((EFFORT_RANK[level] ?? 0) >= reqRank) return level;
  }
  return allowedLevels[allowedLevels.length - 1]!;
}

/** 计算指定挡位的 Token 预算（支持按 `budgetRange` 自适应钳制，兼容既有标准预算阶梯）。 */
export function budgetTokensForSpec(
  level: string,
  budgetRange?: { min: number; max: number },
  minFloor = 0,
): number {
  const base = THINKING_BUDGET_BY_LEVEL[level] ?? 8_000;
  const floor = Math.max(minFloor, budgetRange?.min ?? 0);
  const ceil = budgetRange?.max && budgetRange.max >= floor ? budgetRange.max : Number.POSITIVE_INFINITY;
  return Math.min(Math.max(base, floor), ceil);
}

/** Anthropic `budget_tokens` 安全钳制：必须满足 `1024 <= budget_tokens < max_tokens`。返回 `null` 表示 `max_tokens` 不足，应省略思考预算防 400。 */
function clampAnthropicBudgetTokens(
  rawBudget: number,
  maxTokens: number | null | undefined,
  range?: { min: number; max: number },
): number | null {
  const minAllowed = Math.max(1_024, range?.min ?? 1_024);
  const maxCap = typeof maxTokens === "number" && maxTokens > 0 ? maxTokens - 1 : 63_999;
  if (maxCap < minAllowed) return null;
  const upper = range?.max && range.max >= minAllowed ? Math.min(range.max, maxCap) : maxCap;
  return Math.min(Math.max(rawBudget, minAllowed), upper);
}

export interface ReasoningEncodingResult {
  /** 需要合并到请求体（或 Google `generationConfig` / Interactions `generation_config`）的字段补丁。 */
  payload: Record<string, JsonValue>;
  /** Responses API 顶层附加 `include` 数组（仅官方 Responses 端点启用思考时返回）。 */
  responsesInclude?: string[];
  /** 经 `canDisable` 修正后本轮实际是否处于「思考关闭」态（供采样策略与历史回放门控消费）。 */
  effectiveReasoningOff: boolean;
}

/**
 * 跨引擎唯一思考强度编码器：根据 `ResolvedModelSpec` 与用户所选 `reasoningLevel` 生成精确线上载荷。
 */
export function encodeReasoningPayload(
  spec: ResolvedModelSpec,
  rawLevel: string | null | undefined,
  options?: { maxTokens?: number | null },
): ReasoningEncodingResult {
  if (!spec.reasoning.supported || spec.reasoning.dialect === "none") {
    return { payload: {}, effectiveReasoningOff: true };
  }

  const normalized = reasoningLevelNormalized(rawLevel || "auto");
  const { dialect, effortLevels, canDisable, budgetRange, passthroughUnlistedEffort } = spec.reasoning;
  const host = spec.host;
  const wantsOff = normalized === "off";
  const effectiveOff = wantsOff && canDisable;

  const resolveEffort = (lvl: string): string => {
    if (
      passthroughUnlistedEffort &&
      (ORDERED_REASONING_EFFORT_LEVELS as readonly string[]).includes(lvl)
    ) {
      return lvl;
    }
    return projectEffortLevel(lvl, effortLevels, host);
  };

  switch (dialect) {
    case "openai-chat-effort": {
      if (normalized === "auto") return { payload: {}, effectiveReasoningOff: false };
      if (wantsOff) {
        if (canDisable) return { payload: { reasoning_effort: "none" }, effectiveReasoningOff: true };
        if (effortLevels.length > 0) {
          return { payload: { reasoning_effort: effortLevels[0]! }, effectiveReasoningOff: false };
        }
        return { payload: {}, effectiveReasoningOff: false };
      }
      if (effortLevels.length === 0 && !passthroughUnlistedEffort) {
        return { payload: {}, effectiveReasoningOff: false };
      }
      return { payload: { reasoning_effort: resolveEffort(normalized) }, effectiveReasoningOff: false };
    }

    case "openai-responses-effort": {
      const withSummary = supportsOpenAiResponsesReasoningSummary(host, spec.modelId);
      const responsesInclude = withSummary ? ["reasoning.encrypted_content"] : undefined;
      const reasoningObj: Record<string, JsonValue> = {};
      if (withSummary) reasoningObj.summary = "auto";
      if (normalized === "auto") {
        return {
          payload: Object.keys(reasoningObj).length > 0 ? { reasoning: reasoningObj } : {},
          responsesInclude,
          effectiveReasoningOff: false,
        };
      }
      if (wantsOff) {
        if (canDisable) {
          reasoningObj.effort = "none";
          return { payload: { reasoning: reasoningObj }, responsesInclude, effectiveReasoningOff: true };
        }
        if (effortLevels.length > 0) {
          reasoningObj.effort = effortLevels[0]!;
        }
        return {
          payload: Object.keys(reasoningObj).length > 0 ? { reasoning: reasoningObj } : {},
          responsesInclude,
          effectiveReasoningOff: false,
        };
      }
      if (effortLevels.length > 0 || passthroughUnlistedEffort) {
        reasoningObj.effort = resolveEffort(normalized);
      }
      return {
        payload: Object.keys(reasoningObj).length > 0 ? { reasoning: reasoningObj } : {},
        responsesInclude,
        effectiveReasoningOff: false,
      };
    }

    case "openai-thinking-type": {
      if (wantsOff) {
        if (!canDisable) return { payload: {}, effectiveReasoningOff: false };
        return { payload: { thinking: { type: "disabled" } }, effectiveReasoningOff: true };
      }
      const thinkingObj: Record<string, JsonValue> = { type: "enabled" };
      if ((host === "api.moonshot.cn" || host === "api.moonshot.ai") && isKimiK26Model(spec.modelId)) {
        thinkingObj.keep = "all";
      }
      if (normalized !== "auto" && effortLevels.length > 0) {
        return {
          payload: {
            thinking: thinkingObj,
            reasoning_effort: resolveEffort(normalized),
          },
          effectiveReasoningOff: false,
        };
      }
      return { payload: { thinking: thinkingObj }, effectiveReasoningOff: false };
    }

    case "kimi-thinking": {
      if (wantsOff) {
        if (canDisable) return { payload: { thinking: { type: "disabled" } }, effectiveReasoningOff: true };
        const minEffort = effortLevels[0];
        return {
          payload: { thinking: { type: "enabled", ...(minEffort ? { effort: minEffort } : {}) } },
          effectiveReasoningOff: false,
        };
      }
      if (normalized === "auto" || effortLevels.length === 0) {
        return { payload: { thinking: { type: "enabled" } }, effectiveReasoningOff: false };
      }
      return {
        payload: { thinking: { type: "enabled", effort: resolveEffort(normalized) } },
        effectiveReasoningOff: false,
      };
    }

    case "dashscope-thinking": {
      // 百炼直供 Kimi K3：支持 enable_thinking:false 关闭，开启时并发 reasoning_effort（不支持 thinking_budget）。
      if (isKimiK3Model(spec.modelId)) {
        if (wantsOff) return { payload: { enable_thinking: false }, effectiveReasoningOff: true };
        if (normalized === "auto") return { payload: {}, effectiveReasoningOff: false };
        return {
          payload: { enable_thinking: true, reasoning_effort: resolveEffort(normalized) },
          effectiveReasoningOff: false,
        };
      }
      if (wantsOff) {
        if (canDisable) return { payload: { enable_thinking: false }, effectiveReasoningOff: true };
        return {
          payload: { enable_thinking: true, thinking_budget: budgetTokensForSpec("low", budgetRange, 128) },
          effectiveReasoningOff: false,
        };
      }
      if (normalized === "auto") {
        return { payload: { enable_thinking: true }, effectiveReasoningOff: false };
      }
      return {
        payload: {
          enable_thinking: true,
          thinking_budget: budgetTokensForSpec(normalized, budgetRange),
        },
        effectiveReasoningOff: false,
      };
    }

    case "siliconflow-thinking": {
      if (wantsOff) {
        if (canDisable) return { payload: { enable_thinking: false }, effectiveReasoningOff: true };
        if (spec.reasoning.isBudgetStyle) {
          return {
            payload: { thinking_budget: budgetTokensForSpec("low", budgetRange, 128) },
            effectiveReasoningOff: false,
          };
        }
        return { payload: {}, effectiveReasoningOff: false };
      }
      const out: Record<string, JsonValue> = {};
      if (canDisable) out.enable_thinking = true;
      if (normalized !== "auto") {
        if (spec.reasoning.hasNativeEffort && !spec.reasoning.isBudgetStyle) {
          out.reasoning_effort = resolveEffort(normalized);
        } else if (spec.reasoning.isBudgetStyle) {
          out.thinking_budget = budgetTokensForSpec(normalized, budgetRange, 128);
          if (spec.reasoning.hasNativeEffort) {
            out.reasoning_effort = resolveEffort(normalized);
          }
        }
      }
      return { payload: out, effectiveReasoningOff: false };
    }

    case "openrouter-reasoning": {
      if (wantsOff) {
        if (canDisable) return { payload: { reasoning: { effort: "none" } }, effectiveReasoningOff: true };
        return {
          payload: { reasoning: { effort: effortLevels[0] ?? "low" } },
          effectiveReasoningOff: false,
        };
      }
      if (normalized === "auto") {
        return { payload: { reasoning: { enabled: true } }, effectiveReasoningOff: false };
      }
      const orEffort = effortLevels.length > 0 ? resolveEffort(normalized) : normalized;
      return { payload: { reasoning: { effort: orEffort } }, effectiveReasoningOff: false };
    }

    case "nvidia-chat-effort": {
      if (normalized === "auto") return { payload: {}, effectiveReasoningOff: false };
      if (spec.modelId.toLowerCase().includes("deepseek-v4")) {
        if (normalized === "xhigh" || normalized === "max") {
          return { payload: { reasoning_effort: "max" }, effectiveReasoningOff: false };
        }
        if (wantsOff) return { payload: { reasoning_effort: "none" }, effectiveReasoningOff: true };
        return { payload: { reasoning_effort: "high" }, effectiveReasoningOff: false };
      }
      if (wantsOff) return { payload: { reasoning_effort: "low" }, effectiveReasoningOff: false };
      return { payload: { reasoning_effort: normalized }, effectiveReasoningOff: false };
    }

    case "intern-thinking-mode": {
      return {
        payload: { thinking_mode: !effectiveOff },
        effectiveReasoningOff: effectiveOff,
      };
    }

    case "openai-gemini-extra": {
      const useLevel = isThinkingLevelGeminiModel(spec.modelId);
      const allowXhigh = effortLevels.includes("xhigh");
      const thinkingConfig: Record<string, JsonValue> = { include_thoughts: true };
      if (wantsOff) {
        if (useLevel) {
          thinkingConfig.thinking_level = gemini3ThinkingLevelFor(spec.modelId, "minimal", allowXhigh);
        } else if (canDisable) {
          thinkingConfig.thinking_budget = 0;
          thinkingConfig.include_thoughts = false;
          return {
            payload: { extra_body: { google: { thinking_config: thinkingConfig } } },
            effectiveReasoningOff: true,
          };
        }
      } else if (normalized !== "auto") {
        if (useLevel) {
          thinkingConfig.thinking_level = gemini3ThinkingLevelFor(spec.modelId, normalized, allowXhigh);
        } else {
          thinkingConfig.thinking_budget = budgetTokensForSpec(normalized, budgetRange);
        }
      }
      return {
        payload: { extra_body: { google: { thinking_config: thinkingConfig } } },
        effectiveReasoningOff: false,
      };
    }

    case "anthropic-adaptive": {
      const canonicalId = canonicalizeModelIdForMatch(spec.modelId) || spec.modelId;
      const display = /deepseek/i.test(canonicalId) ? "raw" : "summarized";
      if (wantsOff) {
        if (/claude-sonnet-5[.-]5/i.test(canonicalId)) {
          return { payload: { thinking: { type: "between_tools" } }, effectiveReasoningOff: true };
        }
        if (canDisable) {
          return { payload: { thinking: { type: "disabled" } }, effectiveReasoningOff: true };
        }
        return {
          payload: {
            thinking: { type: "adaptive", display },
            output_config: { effort: effortLevels[0] ?? "low" },
          },
          effectiveReasoningOff: false,
        };
      }
      if (normalized === "auto") {
        return { payload: { thinking: { type: "adaptive", display } }, effectiveReasoningOff: false };
      }
      return {
        payload: {
          thinking: { type: "adaptive", display },
          output_config: { effort: resolveEffort(normalized) },
        },
        effectiveReasoningOff: false,
      };
    }

    case "anthropic-effort": {
      if (wantsOff) {
        if (canDisable) {
          return { payload: { thinking: { type: "disabled" } }, effectiveReasoningOff: true };
        }
        return {
          payload: {
            thinking: { type: "enabled" },
            output_config: { effort: effortLevels[0] ?? "low" },
          },
          effectiveReasoningOff: false,
        };
      }
      if (normalized === "auto") {
        return { payload: { thinking: { type: "enabled" } }, effectiveReasoningOff: false };
      }
      return {
        payload: {
          thinking: { type: "enabled" },
          output_config: { effort: resolveEffort(normalized) },
        },
        effectiveReasoningOff: false,
      };
    }

    case "anthropic-budget": {
      if (wantsOff && canDisable) {
        return { payload: { thinking: { type: "disabled" } }, effectiveReasoningOff: true };
      }
      const targetLevel = wantsOff ? "low" : normalized === "auto" ? "high" : normalized;
      const rawBudget = budgetTokensForSpec(targetLevel, budgetRange, 1_024);
      const clamped = clampAnthropicBudgetTokens(rawBudget, options?.maxTokens, budgetRange);
      if (clamped == null) {
        return { payload: {}, effectiveReasoningOff: true };
      }
      return {
        payload: { thinking: { type: "enabled", budget_tokens: clamped } },
        effectiveReasoningOff: false,
      };
    }

    case "gemini-level": {
      const allowXhigh = effortLevels.includes("xhigh");
      const thinkingConfig: Record<string, JsonValue> = { includeThoughts: true };
      if (wantsOff) {
        thinkingConfig.thinkingLevel = gemini3ThinkingLevelFor(spec.modelId, "minimal", allowXhigh);
      } else if (normalized !== "auto") {
        thinkingConfig.thinkingLevel = gemini3ThinkingLevelFor(spec.modelId, normalized, allowXhigh);
      }
      return { payload: { thinkingConfig }, effectiveReasoningOff: false };
    }

    case "gemini-budget": {
      const thinkingConfig: Record<string, JsonValue> = { includeThoughts: true };
      if (wantsOff) {
        if (canDisable) {
          thinkingConfig.thinkingBudget = 0;
          thinkingConfig.includeThoughts = false;
          return { payload: { thinkingConfig }, effectiveReasoningOff: true };
        }
      } else if (normalized !== "auto") {
        thinkingConfig.thinkingBudget = budgetTokensForSpec(normalized, budgetRange);
      }
      return { payload: { thinkingConfig }, effectiveReasoningOff: false };
    }

    case "gemini-interactions-level": {
      const allowXhigh = effortLevels.includes("xhigh");
      const patch: Record<string, JsonValue> = { thinking_summaries: "auto" };
      if (wantsOff) {
        patch.thinking_level = isThinkingLevelGeminiModel(spec.modelId) ? "minimal" : "low";
      } else if (normalized !== "auto") {
        if (normalized === "minimal" || normalized === "low" || normalized === "medium") {
          patch.thinking_level = normalized;
        } else if (allowXhigh && (normalized === "xhigh" || normalized === "max")) {
          patch.thinking_level = "xhigh";
        } else {
          patch.thinking_level = "high";
        }
      }
      return { payload: patch, effectiveReasoningOff: false };
    }

    default:
      return { payload: {}, effectiveReasoningOff: true };
  }
}

/** 将思考控制载荷合并入请求体（Responses API 自动处理 `include`，Google 自动写入 `generationConfig` / `generation_config`）。 */
export function applyReasoningToBody(
  body: Record<string, unknown>,
  spec: ResolvedModelSpec,
  rawLevel: string | null | undefined,
  options?: { maxTokens?: number | null },
): ReasoningEncodingResult {
  const maxTokens =
    options?.maxTokens ??
    (typeof body.max_tokens === "number" ? body.max_tokens : undefined);
  const encoded = encodeReasoningPayload(spec, rawLevel, { maxTokens });

  if (spec.transport === "google-generate-content") {
    if (Object.keys(encoded.payload).length > 0) {
      const genCfg = isRecord(body.generationConfig) ? { ...body.generationConfig } : {};
      Object.assign(genCfg, encoded.payload);
      body.generationConfig = genCfg;
    }
    return encoded;
  }

  if (spec.transport === "google-interactions") {
    if (Object.keys(encoded.payload).length > 0) {
      const genCfg = isRecord(body.generation_config) ? { ...body.generation_config } : {};
      Object.assign(genCfg, encoded.payload);
      body.generation_config = genCfg;
    }
    return encoded;
  }

  Object.assign(body, encoded.payload);
  if (encoded.responsesInclude?.length && spec.transport === "openai-responses") {
    const existing = Array.isArray(body.include) ? (body.include as string[]) : [];
    const merged = [...existing];
    for (const item of encoded.responsesInclude) {
      if (!merged.includes(item)) merged.push(item);
    }
    body.include = merged;
  }
  return encoded;
}

/** 按模型采样策略（`always` / `only-when-reasoning-off` / `never`）在出站请求体上剥除被上游禁止的采样参数。 */
export function applySamplingToBody(
  body: Record<string, unknown>,
  spec: Pick<ResolvedModelSpec, "sampling" | "transport">,
  effectiveReasoningOff: boolean,
): void {
  const allowSampling =
    spec.sampling === "always" ||
    (spec.sampling === "only-when-reasoning-off" && effectiveReasoningOff);
  if (allowSampling) return;

  if (spec.transport === "google-generate-content") {
    if (isRecord(body.generationConfig)) {
      const next = { ...body.generationConfig };
      delete next.temperature;
      delete next.topP;
      delete next.topK;
      body.generationConfig = next;
    }
    return;
  }

  if (spec.transport === "google-interactions") {
    if (isRecord(body.generation_config)) {
      const next = { ...body.generation_config };
      delete next.temperature;
      delete next.top_p;
      delete next.top_k;
      body.generation_config = next;
    }
    return;
  }

  delete body.temperature;
  delete body.top_p;
  delete body.top_k;
}

/** 判定给定模型在指定思考挡位下是否允许发送 temperature / top_p。 */
export function isSamplingAllowedForSpec(
  spec: ResolvedModelSpec,
  rawReasoningLevel?: string | null,
): boolean {
  if (spec.sampling === "never") return false;
  if (spec.sampling === "always") return true;
  if (!spec.reasoning.supported) return true;
  const normalized = reasoningLevelNormalized(rawReasoningLevel ?? "auto");
  return normalized === "off" && spec.reasoning.canDisable;
}
