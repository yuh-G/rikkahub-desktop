// model-providers/model-spec/resolver.ts — 五级通用模型事实合成器 resolveModelSpec。
//
// 优先级：
//   1. 用户显式覆盖（Model.contextLength / Model.reasoningOverride）
//   2. 上游 /v1/models 实时动态元数据（LiveRuntimeModelMetadata）
//   3. models.dev 开源模型目录（主梯队端点精确命中 → 回退梯队一线原厂集）
//   4. 随包 PI_BUILTIN_MODELS 离线目录（覆盖离线首启与 models.dev 已下架历史型号）
//   5. 精简家族代数兜底（仅兜底全新未入库型号与纯单测无目录环境）

import type {
  Model,
  Provider,
  ReasoningEffortLevel,
  ReasoningSelectionLevel,
} from "../../foundation/types";
import { outputLimitFor, resolveContextWindow } from "../model-limits";
import {
  isArkSeed2Model,
  isDashScopeEffortQwenModel,
  isGemini3ProModel,
  isKimiK27Model,
  isKimiK3Model,
  isKimiReasoningModel,
  isKimiSamplingLockedModel,
  isSamplingLockedModel,
  isThinkingLevelGeminiModel,
  isZhipuEffortModel,
  isZhipuForcedThinkingModel,
  isZhipuGlm53Model,
  isZhipuOfficialHost,
} from "../request-dialect";
import {
  type CatalogReasoningOption,
  type ModelCatalog,
  NATIVE_MAKER_KEY_SET,
  extractBundledReasoningOptions,
  getActiveModelsCatalog,
  getRuntimeModelMetadata,
  getRuntimeModelMetadataVersion,
  lookupBundledModelEntry,
  lookupCatalogEntry,
  lookupNativeMakerCatalogEntry,
} from "./catalog-index";
import {
  ORDERED_REASONING_EFFORT_LEVELS,
  canonicalizeModelIdForMatch,
  hostOfProvider,
  normalizeModelReasoningOverride,
} from "./normalize";
import {
  type FineGrainedModality,
  type ModelSpecSource,
  type ReasoningReplayPolicy,
  type ResolvedModelSpec,
  type ResolvedReasoningSpec,
  type SamplingPolicy,
  inferTransportForProvider,
  isBudgetWireDialect,
  isClaudeAdaptiveModel,
  isClaudeModelFamily,
  selectReasoningWireDialect,
} from "./wire-dialects";

const NULL_CATALOG_KEY = Object.freeze({ __nullCatalog: true });
const MAX_SPEC_MEMO_SIZE = 1_024;
const specMemoByCatalog = new WeakMap<object, Map<string, ResolvedModelSpec>>();

const EFFORT_SET = new Set<string>(ORDERED_REASONING_EFFORT_LEVELS);

function parseCatalogReasoningOptions(options: readonly CatalogReasoningOption[] | undefined): {
  hasOptions: boolean;
  effortLevels: ReasoningEffortLevel[];
  hasToggle: boolean;
  hasNoneEffort: boolean;
  budgetRange?: { min: number; max: number };
} {
  if (!Array.isArray(options) || options.length === 0) {
    return { hasOptions: false, effortLevels: [], hasToggle: false, hasNoneEffort: false };
  }
  const effortSet = new Set<ReasoningEffortLevel>();
  let hasToggle = false;
  let hasNoneEffort = false;
  let budgetRange: { min: number; max: number } | undefined;

  for (const opt of options) {
    if (!opt || typeof opt !== "object") continue;
    if (opt.type === "toggle") {
      hasToggle = true;
    } else if (opt.type === "effort" && Array.isArray(opt.values)) {
      for (const raw of opt.values) {
        const lower = String(raw ?? "").trim().toLowerCase();
        if (lower === "none" || lower === "off") {
          hasNoneEffort = true;
        } else if (EFFORT_SET.has(lower)) {
          effortSet.add(lower as ReasoningEffortLevel);
        }
      }
    } else if (opt.type === "budget_tokens") {
      const min = typeof opt.min === "number" && Number.isFinite(opt.min) && opt.min >= 0 ? opt.min : 0;
      const max = typeof opt.max === "number" && Number.isFinite(opt.max) && opt.max > 0 ? opt.max : 32_000;
      budgetRange = { min, max: Math.max(min, max) };
    }
  }

  return {
    hasOptions: true,
    effortLevels: ORDERED_REASONING_EFFORT_LEVELS.filter((lvl) => effortSet.has(lvl)),
    hasToggle,
    hasNoneEffort,
    budgetRange,
  };
}

interface AlgebraicFallbackFacts {
  knownFamily: boolean;
  supportsReasoning: boolean;
  effortLevels: ReasoningEffortLevel[];
  canDisable: boolean;
  budgetRange?: { min: number; max: number };
  sampling: SamplingPolicy;
  interleavedField: "reasoning_content" | "reasoning_details" | null;
}

/** 极简家族代数保底（仅在 models.dev 与 PI_BUILTIN_MODELS 均未命中或单测离线时使用）。 */
function deriveAlgebraicFallback(modelId: string, host: string): AlgebraicFallbackFacts {
  const lower = canonicalizeModelIdForMatch(modelId) || modelId.trim().toLowerCase();

  // OpenAI GPT-5-chat 等明确非推理变体
  if (/gpt-5(?:\.\d+)?-chat/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: false,
      effortLevels: [],
      canDisable: true,
      sampling: "always",
      interleavedField: null,
    };
  }

  // Claude 家族
  if (isClaudeModelFamily(lower)) {
    const isReasoning =
      /claude-3[.-]7|claude-4|claude-5|claude-(?:fable|mythos)|claude-(?:opus|sonnet|haiku)-(?:3[.-]7|[4-9]|\d{2,})/i.test(
        lower,
      );
    if (!isReasoning) {
      return {
        knownFamily: true,
        supportsReasoning: false,
        effortLevels: [],
        canDisable: true,
        sampling: "always",
        interleavedField: null,
      };
    }
    if (!isClaudeAdaptiveModel(lower)) {
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: [],
        canDisable: true,
        budgetRange: { min: 1_024, max: 32_000 },
        sampling: "only-when-reasoning-off",
        interleavedField: null,
      };
    }
    const is46 = /claude-(?:opus|sonnet|haiku)-4[.-]6(?![0-9])|claude-4[.-]6(?![0-9])/i.test(lower);
    const is5x = /claude-(?:opus|sonnet|haiku|fable)-5|claude-5/i.test(lower);
    const isSonnet55 = /claude-sonnet-5[.-]5/i.test(lower);
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: is46 ? ["low", "medium", "high", "max"] : ["low", "medium", "high", "xhigh", "max"],
      canDisable: is5x ? isSonnet55 : true,
      sampling: is46 ? "only-when-reasoning-off" : "never",
      interleavedField: null,
    };
  }

  // Google Gemini 家族
  if (/\bgemini[-._]?\d/i.test(lower)) {
    if (/gemini-2[.-]5/i.test(lower)) {
      const isPro = /2[.-]5.*pro/i.test(lower);
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: [],
        canDisable: !isPro,
        budgetRange: isPro ? { min: 128, max: 32_768 } : { min: 0, max: 24_576 },
        sampling: "always",
        interleavedField: null,
      };
    }
    if (isThinkingLevelGeminiModel(lower)) {
      const is30Pro = isGemini3ProModel(lower) && !/3[.-][1-9]/i.test(lower);
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: is30Pro ? ["low", "high"] : ["low", "medium", "high"],
        canDisable: false,
        sampling: "never",
        interleavedField: null,
      };
    }
    return {
      knownFamily: true,
      supportsReasoning: false,
      effortLevels: [],
      canDisable: true,
      sampling: "always",
      interleavedField: null,
    };
  }

  // OpenAI o1/o3/o4 & GPT-5 / GPT-6 代际
  if (/(^|[/:_-])o[134](?=$|[-._])/i.test(lower)) {
    const isPro = /-pro(?=$|[-._])/i.test(lower);
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: isPro ? ["high"] : ["low", "medium", "high"],
      canDisable: false,
      sampling: "never",
      interleavedField: null,
    };
  }
  if (/(^|[/:_-])gpt[-._]?[56]/i.test(lower)) {
    if (/gpt[-._]?5(?:-202\d[-0-9]*)?$|gpt[-._]?5-(?:mini|nano)/i.test(lower)) {
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: ["low", "medium", "high"],
        canDisable: false,
        sampling: "never",
        interleavedField: null,
      };
    }
    if (/gpt[-._]?5-pro/i.test(lower)) {
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: ["high"],
        canDisable: false,
        sampling: "never",
        interleavedField: null,
      };
    }
    if (/gpt[-._]?5[.-][2-9]-pro/i.test(lower)) {
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: ["medium", "high", "xhigh"],
        canDisable: false,
        sampling: "never",
        interleavedField: null,
      };
    }
    if (/gpt[-._]?5[.-]1/i.test(lower)) {
      const isCodexMax = /codex-max/i.test(lower);
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: isCodexMax ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"],
        canDisable: !/codex/i.test(lower) && !host.endsWith(".openai.azure.com"),
        sampling: "always",
        interleavedField: null,
      };
    }
    if (/gpt[-._]?5[.-][2-5]/i.test(lower)) {
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: ["low", "medium", "high", "xhigh"],
        canDisable: !/5[.-]3[-._]?codex/i.test(lower) && !host.endsWith(".openai.azure.com"),
        sampling: "only-when-reasoning-off",
        interleavedField: null,
      };
    }
    // GPT-5.6+ & GPT-6+
    const isLocked = /astra|pro/i.test(lower);
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      canDisable: !/astra|6[.-]1[-._]?sol/i.test(lower) && !host.endsWith(".openai.azure.com"),
      sampling: isLocked ? "never" : "only-when-reasoning-off",
      interleavedField: null,
    };
  }

  // Kimi 家族
  if (isKimiK3Model(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "high", "max"],
      canDisable: host === "dashscope.aliyuncs.com" || host === "api.kimi.com" || host === "openrouter.ai",
      sampling: "never",
      interleavedField: "reasoning_content",
    };
  }
  if (isKimiK27Model(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: false,
      sampling: "never",
      interleavedField: "reasoning_content",
    };
  }
  if (isKimiReasoningModel(lower) || /kimi-for-coding/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: /kimi-for-coding/i.test(lower) && !/highspeed/i.test(lower) ? ["low", "high", "max"] : [],
      canDisable: !/kimi-for-coding-highspeed/i.test(lower),
      sampling: "never",
      interleavedField: "reasoning_content",
    };
  }

  // 智谱 GLM 家族
  if (isZhipuGlm53Model(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "high", "max"],
      canDisable: false,
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }
  if (isZhipuEffortModel(lower)) {
    const is52 = /glm[-._]?5\.2(?![0-9])/i.test(lower);
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: is52 ? ["high", "max"] : ["low", "medium", "high", "xhigh", "max"],
      canDisable: true,
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }
  if (/glm[-._]?[45]|glm-z1/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: !isZhipuForcedThinkingModel(lower),
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }

  // DeepSeek 家族
  if (/deepseek[-._/]?v[-._]?4|deepseek-flash/i.test(lower) || (host === "api.deepseek.com" && /deepseek-reasoner/i.test(lower))) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "high", "max"],
      canDisable: true,
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }
  if (/deepseek-r1|deepseek-reasoner|deepseek[-._/]?v3[.-][12]/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: !/deepseek-r1/i.test(lower),
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }

  // Qwen / Doubao / MiniMax / MiMo / Grok / Step / Hunyuan / LongCat
  if (isDashScopeEffortQwenModel(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "medium", "xhigh"],
      canDisable: true,
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }
  if (/qwen3|qwq|qvq/i.test(lower) && !/instruct|coder/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: !/qwq|qvq/i.test(lower),
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }
  if (isArkSeed2Model(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "medium", "high"],
      canDisable: true,
      sampling: "always",
      interleavedField: null,
    };
  }
  if (/doubao.*thinking|doubao-seed/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: true,
      sampling: "always",
      interleavedField: null,
    };
  }
  if (/minimax[-._/]?m[-._]?[234]/i.test(lower)) {
    const hasModernEffort = /m[-._]?(?:3[.-]1|4)/i.test(lower);
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: hasModernEffort ? ["low", "medium", "high", "xhigh", "max"] : [],
      canDisable: !hasModernEffort,
      sampling: /m[-._]?4/i.test(lower) ? "never" : "always",
      interleavedField: null,
    };
  }
  if (/mimo[-._/]?v?[23]/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: true,
      sampling: "always",
      interleavedField: "reasoning_content",
    };
  }
  if (/grok-3-mini/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: ["low", "high"],
      canDisable: false,
      sampling: "always",
      interleavedField: null,
    };
  }
  if (/grok-4/i.test(lower)) {
    return {
      knownFamily: true,
      supportsReasoning: true,
      effortLevels: [],
      canDisable: false,
      sampling: "always",
      interleavedField: null,
    };
  }

  // 百度文心 ERNIE 家族（ERNIE-5.x / ERNIE-X1 / ERNIE-Light-DT / ERNIE-4.5-*-Thinking）
  if (/(^|[/:_-])ernie\b/i.test(lower)) {
    const isLightDt = /ernie-light-dt/i.test(lower);
    const isErnie5 = /ernie-5(?![0-9])/i.test(lower);
    const isErnieX1 = /ernie-x1/i.test(lower);
    const isThinking = /thinking/i.test(lower);
    if (isLightDt || isErnie5 || isErnieX1 || isThinking) {
      return {
        knownFamily: true,
        supportsReasoning: true,
        effortLevels: isLightDt ? ["low", "high", "max"] : isErnie5 ? ["low", "medium", "high"] : [],
        canDisable: !isErnieX1,
        sampling: "always",
        interleavedField: "reasoning_content",
      };
    }
    return {
      knownFamily: true,
      supportsReasoning: false,
      effortLevels: [],
      canDisable: true,
      sampling: "always",
      interleavedField: null,
    };
  }

  return {
    knownFamily: false,
    supportsReasoning: false,
    effortLevels: [],
    canDisable: true,
    sampling: isSamplingLockedModel(lower) ? "never" : "always",
    interleavedField: null,
  };
}

function summarizeAutoReasoning(spec: Pick<ResolvedReasoningSpec, "supported" | "dialect" | "effortLevels" | "canDisable" | "isBudgetStyle">): string {
  if (!spec.supported || spec.dialect === "none") return "无思考控制";
  if (spec.isBudgetStyle) {
    return spec.canDisable ? "Token 预算 (可关闭)" : "Token 预算 (常驻思考)";
  }
  if (spec.effortLevels.length > 0) {
    return `挡位枚举 (${spec.effortLevels.join(" / ")})`;
  }
  return spec.canDisable ? "仅开关 (On / Off)" : "常驻思考";
}

function clipEffortLevelsForDialect(
  levels: readonly ReasoningEffortLevel[],
  dialect: ResolvedReasoningSpec["dialect"],
  host: string,
  modelId: string,
): ReasoningEffortLevel[] {
  if (levels.length === 0) return [];
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId.toLowerCase();
  if (
    dialect === "gemini-level" ||
    dialect === "gemini-interactions-level" ||
    (dialect === "openai-gemini-extra" && isThinkingLevelGeminiModel(canonical))
  ) {
    const is30Pro = isGemini3ProModel(canonical) && !/3[.-][1-9]/i.test(canonical);
    const isGemini4Plus = /\bgemini[-._]?[4-9]\b/i.test(canonical);
    const allowed = is30Pro
      ? new Set(["low", "high"])
      : isGemini4Plus
        ? new Set(["low", "medium", "high", "xhigh"])
        : new Set(["low", "medium", "high"]);
    return levels.filter((lvl) => allowed.has(lvl));
  }
  if (host === "ark.cn-beijing.volces.com" && isArkSeed2Model(canonical)) {
    const allowed = new Set(["low", "medium", "high"]);
    return levels.filter((lvl) => allowed.has(lvl));
  }
  return [...levels];
}

function parseFineModalities(
  rawList: readonly string[] | undefined,
  fallback: FineGrainedModality[],
): FineGrainedModality[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return fallback;
  const out: FineGrainedModality[] = [];
  const push = (m: FineGrainedModality) => {
    if (!out.includes(m)) out.push(m);
  };
  for (const item of rawList) {
    const upper = String(item ?? "").trim().toUpperCase();
    if (upper === "TEXT") push("TEXT");
    else if (upper === "IMAGE") push("IMAGE");
    else if (upper === "PDF" || upper === "DOCUMENT") push("PDF");
    else if (upper === "AUDIO") push("AUDIO");
    else if (upper === "VIDEO") push("VIDEO");
  }
  return out.length > 0 ? out : fallback;
}

function inferModelObjectHasReasoning(modelOrId: string | Partial<Model>): boolean | undefined {
  if (typeof modelOrId === "string") return undefined;
  if (!Array.isArray(modelOrId.abilities)) return undefined;
  return modelOrId.abilities.some((a) => String(a).toUpperCase() === "REASONING");
}

function inferModelObjectHasTool(modelOrId: string | Partial<Model>): boolean | undefined {
  if (typeof modelOrId === "string") return undefined;
  if (!Array.isArray(modelOrId.abilities)) return undefined;
  return modelOrId.abilities.some((a) => String(a).toUpperCase() === "TOOL");
}

export type ModelSpecProviderInput = Pick<Provider, "type" | "baseUrl"> & Partial<Provider>;

/**
 * 通用模型事实引擎唯一解析入口：
 * 输入 `(catalog, provider, modelOrId)`，O(1) Memo 查表合成上下文窗口、输出上限、能力、细粒度模态、
 * 思考控制方言与精确挡位、采样禁令及多轮历史思考回放策略。
 */
export function resolveModelSpec(
  catalogInput: ModelCatalog | null | undefined,
  providerInput: ModelSpecProviderInput,
  modelOrId: string | Partial<Model>,
): ResolvedModelSpec {
  const provider = providerInput as Provider;
  const catalog = catalogInput === undefined ? getActiveModelsCatalog() : catalogInput;
  const modelId = (typeof modelOrId === "string" ? modelOrId : String(modelOrId.modelId ?? "")).trim();
  const host = hostOfProvider(provider);
  const transport = inferTransportForProvider(provider);
  const userOverride =
    typeof modelOrId === "string" ? undefined : normalizeModelReasoningOverride(modelOrId.reasoningOverride);
  const modelObjReasoning = inferModelObjectHasReasoning(modelOrId);
  const modelObjTool = inferModelObjectHasTool(modelOrId);
  const userContextLen =
    typeof modelOrId !== "string" && typeof modelOrId.contextLength === "number" ? modelOrId.contextLength : "";

  const cacheRootKey = (catalog ?? NULL_CATALOG_KEY) as object;
  let memoMap = specMemoByCatalog.get(cacheRootKey);
  if (!memoMap) {
    memoMap = new Map();
    specMemoByCatalog.set(cacheRootKey, memoMap);
  }
  const memoKey = [
    getRuntimeModelMetadataVersion(),
    provider.id ?? "",
    provider.type,
    host,
    provider.useResponseApi ? "1" : "0",
    provider.useInteractionsApi ? "1" : "0",
    provider.oauth?.flow ?? provider.oauthFlow ?? "",
    modelId,
    modelObjReasoning === undefined ? "_" : modelObjReasoning ? "1" : "0",
    modelObjTool === undefined ? "_" : modelObjTool ? "1" : "0",
    userContextLen,
    userOverride ? JSON.stringify(userOverride) : "",
  ].join("\0");

  const cached = memoMap.get(memoKey);
  if (cached) return cached;

  const liveMeta = getRuntimeModelMetadata(provider.id, modelId);
  const catalogHit = lookupCatalogEntry(catalog, host, modelId, { allowPrefix: false });
  const catalogEntry = catalogHit?.entry ?? null;
  const nativeMakerHit =
    catalog && (!catalogHit || !NATIVE_MAKER_KEY_SET.has(catalogHit.providerKey))
      ? lookupNativeMakerCatalogEntry(catalog, modelId)
      : null;
  const nativeMakerEntry = nativeMakerHit?.entry ?? null;
  const bundledEntry = lookupBundledModelEntry(provider, modelId);
  const algebraic = deriveAlgebraicFallback(modelId, host);
  const canonicalModelId = canonicalizeModelIdForMatch(modelId) || modelId;

  // 1. 上下文窗口与输出上限（严格委托给 model-limits 单源）
  const contextInput =
    typeof modelOrId === "string"
      ? { modelId, contextLength: liveMeta?.contextLength }
      : {
          modelId,
          contextLength: modelOrId.contextLength ?? liveMeta?.contextLength,
        };
  const resolvedCtx = resolveContextWindow(catalog ?? null, provider, contextInput);
  const maxOutput = liveMeta?.maxOutput ?? outputLimitFor(catalog ?? null, provider, modelId);

  // 2. 基础能力与细粒度模态
  const catalogReasoning =
    typeof catalogEntry?.reasoning === "boolean"
      ? catalogEntry.reasoning
      : typeof nativeMakerEntry?.reasoning === "boolean"
        ? nativeMakerEntry.reasoning
        : undefined;
  const bundledReasoning = typeof bundledEntry?.reasoning === "boolean" ? bundledEntry.reasoning : undefined;
  const inferredSupportsReasoning =
    liveMeta?.supportsReasoning ??
    catalogReasoning ??
    bundledReasoning ??
    (algebraic.knownFamily ? algebraic.supportsReasoning : undefined);

  // 若用户在模型对象显式勾选/取消了 abilities 列表：模型对象的 REASONING 开关拥有最高门控权；
  // 若传入的是裸字符串或未初始化 abilities，则采信目录/代数推断值。
  const supportsReasoning =
    modelObjReasoning !== undefined
      ? modelObjReasoning
      : Boolean(inferredSupportsReasoning);

  const supportsToolCall =
    modelObjTool !== undefined
      ? modelObjTool
      : typeof catalogEntry?.tool_call === "boolean"
        ? catalogEntry.tool_call
        : true;

  const supportsStructuredOutput = Boolean(catalogEntry?.structured_output);

  const defaultInputMods: FineGrainedModality[] =
    typeof modelOrId !== "string" && Array.isArray(modelOrId.inputModalities) && modelOrId.inputModalities.length > 0
      ? parseFineModalities(modelOrId.inputModalities, ["TEXT"])
      : bundledEntry?.input?.includes("image")
        ? ["TEXT", "IMAGE"]
        : ["TEXT"];
  const defaultOutputMods: FineGrainedModality[] =
    typeof modelOrId !== "string" && Array.isArray(modelOrId.outputModalities) && modelOrId.outputModalities.length > 0
      ? parseFineModalities(modelOrId.outputModalities, ["TEXT"])
      : ["TEXT"];

  const inputModalities = parseFineModalities(catalogEntry?.modalities?.input, defaultInputMods);
  const outputModalities = parseFineModalities(catalogEntry?.modalities?.output, defaultOutputMods);

  // 3. 思考强度与协议方言自动合成
  let autoSource: ModelSpecSource = "fallback-unknown";
  let rawEffortLevels: ReasoningEffortLevel[] = [];
  let canDisable = true;
  let budgetRange: { min: number; max: number } | undefined;

  const primaryCatalogOpts = parseCatalogReasoningOptions(catalogEntry?.reasoning_options);
  const nativeCatalogOpts =
    !primaryCatalogOpts.hasOptions && nativeMakerEntry
      ? parseCatalogReasoningOptions(nativeMakerEntry.reasoning_options)
      : null;
  const catalogOpts = nativeCatalogOpts?.hasOptions ? nativeCatalogOpts : primaryCatalogOpts;
  const bundledOpts = bundledEntry ? extractBundledReasoningOptions(bundledEntry) : null;

  if (liveMeta && (liveMeta.effortLevels?.length || liveMeta.budgetRange || liveMeta.canDisable !== undefined)) {
    autoSource = "live";
    rawEffortLevels = liveMeta.effortLevels ? [...liveMeta.effortLevels] : [];
    budgetRange = liveMeta.budgetRange;
    canDisable = liveMeta.canDisable ?? true;
  } else if ((catalogEntry || nativeMakerEntry) && (catalogOpts.hasOptions || catalogReasoning !== undefined)) {
    autoSource = "catalog";
    rawEffortLevels = catalogOpts.effortLevels;
    budgetRange = catalogOpts.budgetRange ?? algebraic.budgetRange;
    if (catalogOpts.hasOptions) {
      canDisable = catalogOpts.hasToggle || catalogOpts.hasNoneEffort;
    } else {
      canDisable = algebraic.knownFamily ? algebraic.canDisable : true;
    }
  } else if (bundledEntry && (bundledOpts || bundledEntry.reasoning !== undefined)) {
    autoSource = "bundled";
    rawEffortLevels = bundledOpts?.effortLevels?.length ? bundledOpts.effortLevels : algebraic.effortLevels;
    budgetRange = algebraic.budgetRange;
    canDisable = bundledOpts?.canDisable ?? (algebraic.knownFamily ? algebraic.canDisable : true);
  } else if (algebraic.knownFamily) {
    autoSource = "fallback";
    rawEffortLevels = algebraic.effortLevels;
    budgetRange = algebraic.budgetRange;
    canDisable = algebraic.canDisable;
  }

  // 跨目录已知代际边界硬约束修正（防目录缺失或跨渠道污染）
  if (host.endsWith(".openai.azure.com") && /(^|[/:_-])(?:gpt[-._]?[56]|o[134])/i.test(canonicalModelId)) {
    canDisable = false;
  }
  if (isZhipuOfficialHost(host) && isZhipuForcedThinkingModel(canonicalModelId)) {
    canDisable = false;
  }
  if (
    isKimiK3Model(canonicalModelId) &&
    host !== "dashscope.aliyuncs.com" &&
    host !== "api.kimi.com" &&
    host !== "openrouter.ai"
  ) {
    canDisable = false;
  }
  if (/claude-sonnet-5[.-]5/i.test(canonicalModelId)) {
    canDisable = true;
  }
  if (host === "dashscope.aliyuncs.com" && isDashScopeEffortQwenModel(canonicalModelId)) {
    canDisable = true;
  }
  if (host === "openrouter.ai" || host === "ark.cn-beijing.volces.com") {
    canDisable = true;
  }
  if (isThinkingLevelGeminiModel(canonicalModelId) || /gemini-2[.-]5.*pro/i.test(canonicalModelId)) {
    canDisable = false;
  }
  // OpenAI Chat / Responses 上部分模型（如 kimi-k3、glm-5.3）在 models.dev 其他计划下偶有无 effort 条目，
  // 若目录未给出 effort 而已知家族有明确窄枚举，补回家族窄枚举。
  if (rawEffortLevels.length === 0 && algebraic.knownFamily && algebraic.effortLevels.length > 0) {
    const isExplicitCatalogToggleOnly =
      autoSource === "catalog" &&
      catalogOpts.hasOptions &&
      catalogOpts.hasToggle &&
      !catalogOpts.budgetRange;
    if (!isExplicitCatalogToggleOnly) {
      rawEffortLevels = [...algebraic.effortLevels];
    }
  }

  const autoDialect = selectReasoningWireDialect({
    transport,
    host,
    modelId,
    supportsReasoning,
    hasExplicitEffortValues: rawEffortLevels.length > 0,
  });

  let autoEffortLevels = clipEffortLevelsForDialect(rawEffortLevels, autoDialect, host, modelId);
  const hasNativeEffort = autoEffortLevels.length > 0;
  let autoIsBudgetStyle = false;
  let passthroughUnlistedEffort = false;

  if (supportsReasoning && autoDialect !== "none") {
    const isDashScopeDirectK3 = autoDialect === "dashscope-thinking" && isKimiK3Model(modelId);
    const isSiliconFlowPureToggle =
      autoDialect === "siliconflow-thinking" &&
      autoSource === "catalog" &&
      catalogOpts.hasOptions &&
      catalogOpts.hasToggle &&
      !catalogOpts.budgetRange &&
      autoEffortLevels.length === 0;

    if (isBudgetWireDialect(autoDialect) && !isDashScopeDirectK3 && !isSiliconFlowPureToggle) {
      if (autoEffortLevels.length === 0 || autoDialect === "anthropic-budget" || autoDialect === "gemini-budget" || autoDialect === "dashscope-thinking") {
        autoIsBudgetStyle = true;
        autoEffortLevels = [...ORDERED_REASONING_EFFORT_LEVELS];
      }
    } else if (autoDialect === "openai-gemini-extra" && !isThinkingLevelGeminiModel(modelId)) {
      autoIsBudgetStyle = true;
      autoEffortLevels = [...ORDERED_REASONING_EFFORT_LEVELS];
    } else if (autoDialect === "openrouter-reasoning" && autoEffortLevels.length === 0) {
      autoEffortLevels = [...ORDERED_REASONING_EFFORT_LEVELS];
    } else if (
      budgetRange &&
      autoEffortLevels.length === 0 &&
      (autoDialect === "openai-chat-effort" || autoDialect === "openai-responses-effort")
    ) {
      // 原生采用 budget_tokens 的模型（如 Claude 3.7 / 4.0 / Sonnet 4.5 / Haiku 4.5）经 OpenAI 兼容网关暴露时，
      // 上游官方兼容层及主流中转网关均将标准三挡 reasoning_effort (low/medium/high) 映射为对应预算阶梯。
      autoEffortLevels = ["low", "medium", "high"];
    } else if (
      autoSource === "fallback-unknown" &&
      autoEffortLevels.length === 0 &&
      (autoDialect === "openai-chat-effort" || autoDialect === "openai-responses-effort")
    ) {
      autoEffortLevels = ["low", "medium", "high"];
      canDisable = true;
      passthroughUnlistedEffort = true;
    }
  } else {
    autoEffortLevels = [];
  }

  const buildSelectable = (
    supportedFlag: boolean,
    dialectVal: ResolvedReasoningSpec["dialect"],
    disableFlag: boolean,
    efforts: readonly ReasoningEffortLevel[],
  ): ReasoningSelectionLevel[] => {
    if (!supportedFlag || dialectVal === "none") return [];
    return [
      ...(disableFlag ? (["off"] as const) : []),
      "auto",
      ...efforts,
    ];
  };

  const autoSummary = summarizeAutoReasoning({
    supported: supportsReasoning,
    dialect: autoDialect,
    effortLevels: autoEffortLevels,
    canDisable,
    isBudgetStyle: autoIsBudgetStyle,
  });

  let finalReasoning: ResolvedReasoningSpec = {
    supported: supportsReasoning,
    dialect: autoDialect,
    effortLevels: autoEffortLevels,
    hasNativeEffort,
    canDisable,
    isBudgetStyle: autoIsBudgetStyle,
    ...(budgetRange ? { budgetRange } : {}),
    selectableLevels: buildSelectable(supportsReasoning, autoDialect, canDisable, autoEffortLevels),
    ...(passthroughUnlistedEffort ? { passthroughUnlistedEffort: true } : {}),
    source: autoSource,
    autoSummary,
  };

  // 应用第 1 优先级：用户手动 reasoningOverride 逃生舱
  if (userOverride && supportsReasoning) {
    if (userOverride.mode === "none") {
      finalReasoning = {
        supported: false,
        dialect: "none",
        effortLevels: [],
        canDisable: false,
        isBudgetStyle: false,
        selectableLevels: [],
        source: "user",
        autoSummary,
      };
    } else if (userOverride.mode === "toggle") {
      const toggleDialect =
        autoDialect === "none"
          ? selectReasoningWireDialect({
              transport,
              host,
              modelId,
              supportsReasoning: true,
              hasExplicitEffortValues: false,
            })
          : autoDialect;
      finalReasoning = {
        supported: true,
        dialect: toggleDialect,
        effortLevels: [],
        canDisable: true,
        isBudgetStyle: false,
        selectableLevels: ["off", "auto"],
        source: "user",
        autoSummary,
      };
    } else if (userOverride.mode === "budget") {
      const budgetDialect =
        transport === "anthropic-messages"
          ? "anthropic-budget"
          : transport === "google-generate-content"
            ? "gemini-budget"
            : autoDialect === "none"
              ? selectReasoningWireDialect({
                  transport,
                  host,
                  modelId,
                  supportsReasoning: true,
                  hasExplicitEffortValues: false,
                })
              : autoDialect;
      const userCanDisable = userOverride.canDisable ?? canDisable;
      const levels = [...ORDERED_REASONING_EFFORT_LEVELS];
      finalReasoning = {
        supported: true,
        dialect: budgetDialect,
        effortLevels: levels,
        canDisable: userCanDisable,
        isBudgetStyle: true,
        ...(budgetRange ? { budgetRange } : {}),
        selectableLevels: buildSelectable(true, budgetDialect, userCanDisable, levels),
        source: "user",
        autoSummary,
      };
    } else if (userOverride.mode === "effort" && userOverride.levels?.length) {
      const effortDialect =
        transport === "anthropic-messages" && (autoDialect === "anthropic-budget" || autoDialect === "none")
          ? isClaudeModelFamily(modelId)
            ? "anthropic-adaptive"
            : "anthropic-effort"
          : autoDialect === "none"
            ? selectReasoningWireDialect({
                transport,
                host,
                modelId,
                supportsReasoning: true,
                hasExplicitEffortValues: true,
              })
            : autoDialect;
      const userCanDisable = userOverride.canDisable ?? canDisable;
      const levels = [...userOverride.levels];
      finalReasoning = {
        supported: true,
        dialect: effortDialect,
        effortLevels: levels,
        hasNativeEffort: true,
        canDisable: userCanDisable,
        isBudgetStyle: false,
        selectableLevels: buildSelectable(true, effortDialect, userCanDisable, levels),
        source: "user",
        autoSummary,
      };
    }
  }

  // 4. 采样参数策略（live > models.dev temperature:false > 代数代际禁令）
  let sampling: SamplingPolicy = "always";
  if (
    liveMeta?.supportsTemperature === false ||
    catalogEntry?.temperature === false ||
    isSamplingLockedModel(modelId) ||
    isKimiSamplingLockedModel(modelId) ||
    algebraic.sampling === "never"
  ) {
    sampling = "never";
  } else if (algebraic.sampling === "only-when-reasoning-off") {
    sampling = "only-when-reasoning-off";
  }

  // 5. 多轮工具调用思考历史回放策略（interleaved.field === "reasoning_content"）
  let interleavedField: ReasoningReplayPolicy["interleavedField"] = null;
  if (
    catalogEntry?.interleaved &&
    typeof catalogEntry.interleaved === "object" &&
    (catalogEntry.interleaved.field === "reasoning_content" || catalogEntry.interleaved.field === "reasoning_details")
  ) {
    interleavedField = catalogEntry.interleaved.field;
  } else if (bundledEntry?.compat?.requiresReasoningContentOnAssistantMessages === true) {
    interleavedField = "reasoning_content";
  } else if (algebraic.interleavedField) {
    interleavedField = algebraic.interleavedField;
  }

  const replay: ReasoningReplayPolicy = {
    interleavedField,
    requireEmptyReasoningOnToolCall: interleavedField === "reasoning_content",
  };

  const resolved: ResolvedModelSpec = {
    modelId,
    host,
    transport,
    limits: {
      contextWindow: resolvedCtx.value,
      contextSource: resolvedCtx.source,
      autoContextWindow: resolvedCtx.autoValue,
      autoContextSource: resolvedCtx.autoSource,
      maxOutput,
    },
    displayName: typeof catalogEntry?.name === "string" && catalogEntry.name.trim() ? catalogEntry.name.trim() : (bundledEntry?.name ?? null),
    abilities: {
      toolCall: supportsToolCall,
      reasoning: finalReasoning.supported,
      structuredOutput: supportsStructuredOutput,
    },
    modalities: {
      input: inputModalities,
      output: outputModalities,
    },
    reasoning: finalReasoning,
    sampling,
    replay,
    ...(catalogEntry?.cost ? { pricing: catalogEntry.cost } : {}),
    ...(catalogEntry?.experimental?.modes ? { experimentalModes: catalogEntry.experimental.modes } : {}),
  };

  if (memoMap.size >= MAX_SPEC_MEMO_SIZE) {
    memoMap.clear();
  }
  memoMap.set(memoKey, resolved);
  return resolved;
}
