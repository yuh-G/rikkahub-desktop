// model-providers/model-limits.ts — 模型极限(上下文窗口 / 输出上限)的目录解析单源
//
// 底层 models.dev 与 PI_BUILTIN_MODELS 的双梯队惰性索引及 ID 归一化已统一收口至 ./model-spec/；
// 本模块专注于极限数值的三条业务不变量：
//   一、按端点身份优先取值；仅当端点目录未收录该模型时，才回退一线原厂集（绝不回退聚合网关）。
//   二、输出上限必须自洽：output < context，占位行一律丢弃；端点明确给了占位行时 output 不跨级猜。
//   三、同层命中多个目录 provider 时取最小（输出偏小只是截短，偏大是硬 400）。
//   四、上下文窗口统一单源 resolveContextWindow：用户显式配置(model.contextLength) >
//       models.dev 目录(端点优先 → 一线原厂回退 + ID 归一化) > 随包 pi 内建目录(离线保底) > null。

import type { Model, Provider } from "../foundation/types";
import { reportError } from "../observability/app-errors";
import {
  type CatalogModelEntry,
  type ModelCatalog,
  hostOfProvider,
  lookupBundledModelEntry,
  lookupCatalogHitsByTier,
  normalizeModelLookupCandidates,
  resolveCatalogKeys,
  resolveCatalogSearchChain,
} from "./model-spec";
import { DEFAULT_OUTPUT_TOKENS, registeredOutputLimit } from "./request-dialect";

export {
  normalizeModelLookupCandidates,
  resolveCatalogKeys,
  type CatalogModelEntry,
  type ModelCatalog,
};

export type LimitField = "context" | "output";

export type ContextWindowSource = "user" | "catalog" | "bundled" | "none";

export interface ResolvedContextWindow {
  /** 最终生效的上下文窗口(token);null = 全部来源均未命中。 */
  value: number | null;
  /** 最终生效值的来源。 */
  source: ContextWindowSource;
  /** 忽略用户覆盖时的自动识别值(供设置页展示「自动识别：1M」)。 */
  autoValue: number | null;
  /** 自动识别值的来源。 */
  autoSource: Exclude<ContextWindowSource, "user">;
}

/** 取一行的目标字段，顺带把不可信的 output >= context 占位值挡掉。 */
function usableLimit(limit: CatalogModelEntry["limit"], field: LimitField): number | null {
  if (!limit) return null;
  const value = limit[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (field === "output") {
    const context = limit.context;
    if (typeof context === "number" && context > 0 && value >= context) return null;
  }
  return value;
}

/** 在指定 provider 集合内分层查极限（同层多值取 min，并报告是否命中了带 limit 的行）。 */
function lookupInProviderKeys(
  catalog: ModelCatalog,
  keys: readonly string[],
  modelId: string,
  field: LimitField,
): { value: number | null; matchedAnyRow: boolean } {
  const tierResults = lookupCatalogHitsByTier(catalog, keys, modelId, true);
  let matchedAnyRow = false;
  for (const { hits } of tierResults) {
    const withLimit = hits.filter((h) => h.entry.limit != null);
    if (withLimit.length === 0) continue;
    matchedAnyRow = true;
    let best: number | null = null;
    for (const hit of withLimit) {
      const value = usableLimit(hit.entry.limit, field);
      if (value != null && (best == null || value < best)) best = value;
    }
    if (best != null) return { value: best, matchedAnyRow: true };
  }
  return { value: null, matchedAnyRow };
}

/** 按端点身份查模型极限。端点主梯队优先；未收录该模型时依次回退自训模型原厂集与官方云平台集。 */
export function lookupModelLimit(
  catalog: ModelCatalog | null,
  host: string,
  modelId: string,
  field: LimitField,
): number | null {
  if (!catalog || !modelId) return null;
  const { hostKeys, fallbackTiers } = resolveCatalogSearchChain(catalog, host);
  if (hostKeys.length > 0) {
    const first = lookupInProviderKeys(catalog, hostKeys, modelId, field);
    if (first.value != null) return first.value;
    // output 纪律：主梯队端点明确收录了该模型但给出脏占位行(output>=context)，不跨级借用别家值(防 400)。
    if (field === "output" && first.matchedAnyRow) return null;
  }

  for (const tierKeys of fallbackTiers) {
    if (tierKeys.length === 0) continue;
    const res = lookupInProviderKeys(catalog, tierKeys, modelId, field);
    if (res.value != null) return res.value;
  }
  return null;
}

/** 随包 pi 内建目录离线保底查询（仅用于 contextWindow，models.dev 离线或未收录时生效）。 */
export function bundledContextWindowFor(provider: Provider | null | undefined, modelId: string): number | null {
  const entry = lookupBundledModelEntry(provider, modelId);
  return entry?.contextWindow ?? null;
}

/** 校验用户配置的 contextLength：合法正整数返回取整值，否则返回 null。 */
export function normalizeUserContextLength(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
}

/** 上下文窗口的唯一事实解析入口（用户设置 > models.dev 目录 > 随包 pi 目录 > null）。 */
export function resolveContextWindow(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelOrId: string | Pick<Model, "modelId" | "contextLength">,
): ResolvedContextWindow {
  const modelId = typeof modelOrId === "string" ? modelOrId : modelOrId.modelId;
  const userValue = typeof modelOrId === "string" ? null : normalizeUserContextLength(modelOrId.contextLength);

  const catalogValue = lookupModelLimit(catalog, hostOfProvider(provider), modelId, "context");
  let autoValue: number | null = null;
  let autoSource: Exclude<ContextWindowSource, "user"> = "none";
  if (catalogValue != null) {
    autoValue = catalogValue;
    autoSource = "catalog";
  } else {
    const bundled = bundledContextWindowFor(provider, modelId);
    if (bundled != null) {
      autoValue = bundled;
      autoSource = "bundled";
    }
  }

  if (userValue != null) {
    return { value: userValue, source: "user", autoValue, autoSource };
  }
  return { value: autoValue, source: autoSource, autoValue, autoSource };
}

/** 上下文窗口（统计行分母 + pi 自动压缩阈值）。查不到返回 null。 */
export function contextWindowFor(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelOrId: string | Pick<Model, "modelId" | "contextLength">,
): number | null {
  return resolveContextWindow(catalog, provider, modelOrId).value;
}

/** 模型真实输出上限（一手文档方言登记优先于目录，均未命中返回 null）。 */
export function outputLimitFor(catalog: ModelCatalog | null, provider: Provider, modelId: string): number | null {
  const registered = registeredOutputLimit(modelId);
  if (registered != null) return registered;
  return lookupModelLimit(catalog, hostOfProvider(provider), modelId, "output");
}

/** 协议必填上限口的唯一取值（Anthropic max_tokens 必填；pi 模型配置必填）。 */
export function requiredOutputCap(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelId: string,
  assistantMaxTokens: number | null | undefined,
): number {
  if (typeof assistantMaxTokens === "number" && assistantMaxTokens > 0) return assistantMaxTokens;
  const known = outputLimitFor(catalog, provider, modelId);
  if (known == null) {
    if (catalog) {
      reportError(
        "provider",
        "info",
        `模型 ${modelId} 的最大输出上限未知(方言登记表与 models.dev 目录均无可信值),已按兜底 ${DEFAULT_OUTPUT_TOKENS} 发送`,
        undefined,
        "output_limit_unknown",
        { model: modelId, fallback: DEFAULT_OUTPUT_TOKENS },
      );
    }
    return DEFAULT_OUTPUT_TOKENS;
  }
  const window = lookupModelLimit(catalog, hostOfProvider(provider), modelId, "context");
  return window != null && window > 0 ? Math.min(known, window) : known;
}

/** 内部任务上限（OCR / 提示词优化 / 连通性测试）：收进模型真实输出上限内防止超限 400。 */
export function internalOutputCap(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelId: string,
  desired: number,
): number {
  const cap = outputLimitFor(catalog, provider, modelId);
  return cap != null && cap < desired ? cap : desired;
}
