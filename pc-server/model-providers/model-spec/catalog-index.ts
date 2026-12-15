// model-providers/model-spec/catalog-index.ts — models.dev 与随包 PI_BUILTIN_MODELS 统一双梯队惰性指针索引。
//
// 核心指标：
// - 磁盘 +0 B、网络 +0 请求（直接索引进程内 modelsDevCache 原对象引用 + 随包 PI_BUILTIN_MODELS）；
// - WeakMap<object, Map<string, ProviderCatalogIndex>>：首次按需为命中的 provider 建指针表（零对象克隆），
//   modelsDevCache 刷新替换引用后旧索引自动 GC；
// - 双梯队查询：主梯队（当前 Provider host 精确命中目录键）→ 回退梯队（一线原厂集，绝不回退聚合网关防脏数据污染）
//   → 随包 PI_BUILTIN_MODELS 离线/下架型号保底。

import { MODELS as PI_BUILTIN_MODELS } from "../../../pi/packages/ai/src/models.generated.ts";
import type { Provider, ReasoningEffortLevel } from "../../foundation/types";
import { OAUTH_FLOWS } from "../auth/flows";
import { isOfficialOpenAiHost } from "../request-dialect";
import {
  ORDERED_REASONING_EFFORT_LEVELS,
  canonicalizeModelIdForMatch,
  foldVersionDots,
  normalizeModelLookupCandidates,
  stripBedrockWrapper,
  stripPathPrefix,
  stripVariantSuffix,
} from "./normalize";

export type CatalogReasoningOption =
  | { type: "effort"; values?: readonly string[] }
  | { type: "toggle" }
  | { type: "budget_tokens"; min?: number; max?: number };

export interface CatalogModelEntry {
  id?: string;
  name?: string;
  family?: string;
  reasoning?: boolean;
  reasoning_options?: readonly CatalogReasoningOption[];
  tool_call?: boolean;
  structured_output?: boolean;
  temperature?: boolean;
  interleaved?: boolean | { field?: "reasoning_content" | "reasoning_details" | string };
  modalities?: {
    input?: readonly string[];
    output?: readonly string[];
  };
  limit?: {
    context?: number;
    input?: number;
    output?: number;
  };
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    [key: string]: unknown;
  };
  experimental?: {
    modes?: Record<string, unknown>;
    [key: string]: unknown;
  };
  canonical_model_id?: string;
}

export type ModelCatalog = Record<
  string,
  | {
      api?: string;
      models?: Record<string, CatalogModelEntry | undefined>;
    }
  | undefined
>;

export interface BundledModelEntry {
  id: string;
  name?: string;
  provider: string;
  api?: string;
  reasoning?: boolean;
  input?: readonly string[];
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: Readonly<Record<string, string | null>>;
  compat?: Readonly<Record<string, unknown>>;
}

export interface LiveRuntimeModelMetadata {
  contextLength?: number;
  maxOutput?: number;
  supportsReasoning?: boolean;
  effortLevels?: ReasoningEffortLevel[];
  canDisable?: boolean;
  budgetRange?: { min: number; max: number };
  supportsTemperature?: boolean;
}

/** 自训模型原厂权威目录键（Tier 1A）：未知中转站查表时跨全部归一化阶段优先检索此集合，
 *  彻底杜绝多厂商云市场（如 siliconflow / nvidia / azure 以 `deepseek-ai/...` 或 `fw-...` 托管的残缺副本）
 *  在 exact 层抢先遮蔽自训原厂（如 `deepseek` / `anthropic` / `moonshotai-cn`）的完整思考挡位定义。 */
export const NATIVE_MAKER_CATALOG_KEYS: readonly string[] = [
  "openai",
  "anthropic",
  "google",
  "xai",
  "deepseek",
  "zhipuai",
  "zhipuai-coding-plan",
  "zai",
  "zai-coding-plan",
  "moonshotai-cn",
  "moonshotai",
  "kimi-code-plan-cn",
  "kimi-code-plan-global",
  "alibaba-cn",
  "alibaba",
  "alibaba-coding-plan-cn",
  "alibaba-coding-plan",
  "minimax-cn",
  "minimax",
  "minimax-cn-coding-plan",
  "minimax-coding-plan",
  "xiaomi",
  "xiaomi-token-plan-cn",
  "stepfun",
  "stepfun-ai",
  "stepfun-step-plan",
  "stepfun-ai-step-plan",
  "longcat",
  "tencent-coding-plan",
  "mistral",
  "cohere",
  "perplexity",
  "meta",
  "llama",
  "upstage",
  "inception",
];

/** 自有模型与第三方托管并存的官方云平台（Tier 1B）：仅在自训原厂集未命中时兜底云原生独占型号（如 `doubao-*` / `hy3` / `nemotron-*`）。
 *  当用户真实直连 Azure / Vertex / 火山 / SiliconFlow / TokenHub 时，由 `hostIndexOf` + `officialCatalogKeys(host)` 在主梯队直接命中。 */
export const CLOUD_HOST_CATALOG_KEYS: readonly string[] = [
  "volcengine",
  "azure",
  "google-vertex",
  "amazon-bedrock",
  "siliconflow-cn",
  "siliconflow",
  "tencent-tokenhub",
  "nvidia",
  "modelscope",
];

export const NATIVE_MAKER_KEY_SET: ReadonlySet<string> = new Set(NATIVE_MAKER_CATALOG_KEYS);

/** 一线原厂及官方云目录合并视图（兼容既有调用方）。 */
export const FIRST_PARTY_CATALOG_KEYS: readonly string[] = [
  ...NATIVE_MAKER_CATALOG_KEYS,
  ...CLOUD_HOST_CATALOG_KEYS,
];

// ── 进程内活跃 models.dev 目录引用与实时 /v1/models 动态元数据表 ──────────────

let activeModelsCatalog: ModelCatalog | null = null;
let liveMetadataVersion = 0;
const MAX_RUNTIME_METADATA_ENTRIES = 4_096;
const runtimeModelMetadata = new Map<string, LiveRuntimeModelMetadata>();

export function setActiveModelsCatalog(catalog: ModelCatalog | null): void {
  activeModelsCatalog = catalog;
}

export function getActiveModelsCatalog(): ModelCatalog | null {
  return activeModelsCatalog;
}

function runtimeMetaKey(providerId: string, modelId: string): string {
  return `${providerId}\0${modelId.trim().toLowerCase()}`;
}

export function registerRuntimeModelMetadata(
  providerId: string,
  modelId: string,
  meta: LiveRuntimeModelMetadata,
): void {
  if (!providerId || !modelId.trim()) return;
  if (runtimeModelMetadata.size >= MAX_RUNTIME_METADATA_ENTRIES) {
    const oldestKey = runtimeModelMetadata.keys().next().value;
    if (oldestKey !== undefined) runtimeModelMetadata.delete(oldestKey);
  }
  runtimeModelMetadata.set(runtimeMetaKey(providerId, modelId), meta);
  liveMetadataVersion += 1;
}

export function getRuntimeModelMetadata(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
): LiveRuntimeModelMetadata | undefined {
  if (!providerId || !modelId) return undefined;
  return runtimeModelMetadata.get(runtimeMetaKey(providerId, modelId));
}

export function getRuntimeModelMetadataVersion(): number {
  return liveMetadataVersion;
}

export function clearRuntimeModelMetadata(): void {
  runtimeModelMetadata.clear();
  liveMetadataVersion += 1;
}

// ── Host → 目录键映射与两级梯队 ────────────────────────────────────────────

function officialCatalogKeys(host: string): string[] {
  if (!host) return [];
  if (host === "api.anthropic.com") return ["anthropic"];
  if (isOfficialOpenAiHost(host) || host === "chatgpt.com") {
    return host === "api.openai.com" || host === "chatgpt.com" ? ["openai"] : ["azure"];
  }
  if (host === "generativelanguage.googleapis.com") return ["google"];
  if (host === "api.kimi.com") return ["kimi-code-plan-cn", "kimi-code-plan-global", "moonshotai-cn", "moonshotai"];
  if (host === "api.minimax.cn" || host === "api.minimaxi.com") return ["minimax-cn", "minimax-cn-coding-plan"];
  if (host === "api.minimax.io") return ["minimax", "minimax-coding-plan"];
  if (host === "api.xiaomimimo.com" || host.endsWith(".xiaomimimo.com")) return ["xiaomi", "xiaomi-token-plan-cn"];
  if (host === "open.bigmodel.cn") return ["zhipuai", "zhipuai-coding-plan"];
  if (host === "api.z.ai") return ["zai", "zai-coding-plan"];
  if (host === "api.moonshot.cn") return ["moonshotai-cn", "moonshotai"];
  if (host === "api.moonshot.ai") return ["moonshotai", "moonshotai-cn"];
  if (host === "api.deepseek.com") return ["deepseek"];
  if (host === "dashscope.aliyuncs.com") return ["alibaba-cn", "alibaba"];
  if (host === "ark.cn-beijing.volces.com") return ["volcengine"];
  if (host === "api.siliconflow.cn") return ["siliconflow-cn", "siliconflow"];
  if (host === "api.x.ai" || host === "cli-chat-proxy.grok.com") return ["xai"];
  return [];
}

const hostIndexCache = new WeakMap<object, Map<string, string[]>>();

function hostIndexOf(catalog: ModelCatalog): Map<string, string[]> {
  const cached = hostIndexCache.get(catalog as object);
  if (cached) return cached;
  const index = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(catalog)) {
    const api = entry?.api;
    if (!api) continue;
    let host: string;
    try {
      host = new URL(api).hostname.toLowerCase();
    } catch {
      continue;
    }
    const bucket = index.get(host);
    if (bucket) bucket.push(key);
    else index.set(host, [key]);
  }
  hostIndexCache.set(catalog as object, index);
  return index;
}

/** 端点身份 → 候选目录键（单梯队视图，兼容既有调用方）。 */
export function resolveCatalogKeys(catalog: ModelCatalog, host: string): string[] {
  const normalizedHost = host.toLowerCase();
  const byHost = normalizedHost ? hostIndexOf(catalog).get(normalizedHost) : undefined;
  const official = officialCatalogKeys(normalizedHost).filter((key) => Boolean(catalog[key]));
  if (byHost?.length || official.length) {
    const merged: string[] = [];
    for (const k of [...(byHost ?? []), ...official]) {
      if (!merged.includes(k)) merged.push(k);
    }
    return merged;
  }
  return FIRST_PARTY_CATALOG_KEYS.filter((key) => Boolean(catalog[key]));
}

/** 端点身份 → 分级检索链：
 *  - `hostKeys`: 当前端点域名精确命中的目录键（未知中转站为空数组）；
 *  - `fallbackTiers`: 先自训模型原厂集（`NATIVE_MAKER_CATALOG_KEYS`），再官方云平台集（`CLOUD_HOST_CATALOG_KEYS`）。 */
export function resolveCatalogSearchChain(
  catalog: ModelCatalog,
  host: string,
): { hostKeys: string[]; fallbackTiers: string[][] } {
  const normalizedHost = host.toLowerCase();
  const byHost = normalizedHost ? hostIndexOf(catalog).get(normalizedHost) : undefined;
  const official = officialCatalogKeys(normalizedHost).filter((key) => Boolean(catalog[key]));
  const hostKeys: string[] = [];
  for (const k of [...(byHost ?? []), ...official]) {
    if (!hostKeys.includes(k)) hostKeys.push(k);
  }
  const seen = new Set(hostKeys);
  const nativeTier = NATIVE_MAKER_CATALOG_KEYS.filter((key) => !seen.has(key) && Boolean(catalog[key]));
  for (const k of nativeTier) seen.add(k);
  const cloudTier = CLOUD_HOST_CATALOG_KEYS.filter((key) => !seen.has(key) && Boolean(catalog[key]));
  const fallbackTiers: string[][] = [];
  if (nativeTier.length > 0) fallbackTiers.push(nativeTier);
  if (cloudTier.length > 0) fallbackTiers.push(cloudTier);
  return { hostKeys, fallbackTiers };
}

/** 端点身份 → 两级目录键：[主梯队, 回退梯队]（兼容既有调用方；未知中转站拆为 [自训原厂集, 官方云平台集]）。 */
export function resolveCatalogKeyTiers(catalog: ModelCatalog, host: string): [string[], string[]] {
  const { hostKeys, fallbackTiers } = resolveCatalogSearchChain(catalog, host);
  if (hostKeys.length === 0) {
    return [fallbackTiers[0] ?? [], fallbackTiers[1] ?? []];
  }
  return [hostKeys, fallbackTiers.flat()];
}

// ── 每 Provider 惰性指针索引（直接保存 CatalogModelEntry 原对象引用，零拷贝） ──

export interface IndexedCatalogHit {
  providerKey: string;
  rawId: string;
  entry: CatalogModelEntry;
}

interface ProviderCatalogIndex {
  byExact: Map<string, IndexedCatalogHit[]>;
  byStripped: Map<string, IndexedCatalogHit[]>;
  byFolded: Map<string, IndexedCatalogHit[]>;
  allEntries: Array<{ key: string; stripped: string; hit: IndexedCatalogHit }>;
}

const providerCatalogIndexCache = new WeakMap<object, Map<string, ProviderCatalogIndex>>();

function addHit(map: Map<string, IndexedCatalogHit[]>, key: string, hit: IndexedCatalogHit): void {
  if (!key) return;
  const bucket = map.get(key);
  if (bucket) {
    if (!bucket.includes(hit)) bucket.push(hit);
  } else {
    map.set(key, [hit]);
  }
}

function indexForCatalogProvider(catalog: ModelCatalog, providerKey: string): ProviderCatalogIndex | null {
  const models = catalog[providerKey]?.models;
  if (!models) return null;
  let perCatalog = providerCatalogIndexCache.get(catalog as object);
  if (!perCatalog) {
    perCatalog = new Map();
    providerCatalogIndexCache.set(catalog as object, perCatalog);
  }
  const existing = perCatalog.get(providerKey);
  if (existing) return existing;

  const byExact = new Map<string, IndexedCatalogHit[]>();
  const byStripped = new Map<string, IndexedCatalogHit[]>();
  const byFolded = new Map<string, IndexedCatalogHit[]>();
  const allEntries: Array<{ key: string; stripped: string; hit: IndexedCatalogHit }> = [];

  for (const [rawId, entry] of Object.entries(models)) {
    if (!entry) continue;
    const hit: IndexedCatalogHit = { providerKey, rawId, entry };
    const lower = rawId.toLowerCase();
    const stripped = stripVariantSuffix(stripBedrockWrapper(stripPathPrefix(lower)));
    addHit(byExact, lower, hit);
    addHit(byStripped, stripped, hit);
    addHit(byFolded, foldVersionDots(stripped), hit);
    allEntries.push({ key: lower, stripped, hit });

    const canonical = entry.canonical_model_id?.trim().toLowerCase();
    if (canonical) {
      addHit(byExact, canonical, hit);
      const canonicalStripped = stripVariantSuffix(stripBedrockWrapper(stripPathPrefix(canonical)));
      addHit(byStripped, canonicalStripped, hit);
      addHit(byFolded, foldVersionDots(canonicalStripped), hit);
    }
  }

  // 次级展示名索引：在全部真实 ID 与 canonical_model_id 入表后，补充无冲突的官方展示名归一化键，
  // 零维护覆盖直接将官方展示名（如 "Claude Sonnet 5" / "Daybreak Blue" / "Kimi K2.7 Code"）作为 modelId 返回的中转网关。
  for (const { hit } of allEntries) {
    const rawName = hit.entry.name?.trim();
    if (!rawName) continue;
    const nameSlug = stripPathPrefix(canonicalizeModelIdForMatch(rawName));
    if (!nameSlug || byExact.has(nameSlug)) continue;
    if (!byStripped.has(nameSlug)) {
      addHit(byStripped, nameSlug, hit);
    }
    const foldedName = foldVersionDots(nameSlug);
    if (foldedName && !byExact.has(foldedName) && !byFolded.has(foldedName)) {
      addHit(byFolded, foldedName, hit);
    }
  }

  const built: ProviderCatalogIndex = { byExact, byStripped, byFolded, allEntries };
  perCatalog.set(providerKey, built);
  return built;
}

/**
 * 在指定目录键集合内按 5 层由严到宽检索模型行：
 * - tier 0: exact（含 `:variant` 剥离与 `canonical_model_id`）
 * - tier 1: sizedStripped（保留 `:20b` → `-20b` 参数量）
 * - tier 2: stripped（剥路径前缀、Bedrock 包装、量化尾缀）
 * - tier 3: dateTrimmed（剥尾部合法日期快照）
 * - tier 4: versionFolded（`4.5` ↔ `4-5`）
 * - tier 5: prefix（目录仅收录带日期快照行时的双锚点 `-`/`.` 前缀命中，可选开关 `allowPrefix`）
 */
export function lookupCatalogHitsByTier(
  catalog: ModelCatalog,
  keys: readonly string[],
  modelId: string,
  allowPrefix = true,
): Array<{ tier: number; hits: IndexedCatalogHit[] }> {
  const candidates = normalizeModelLookupCandidates(modelId);
  if (candidates.exact.length === 0) return [];

  const collectTier = (tier: 0 | 1 | 2 | 3 | 4 | 5): IndexedCatalogHit[] => {
    const hits: IndexedCatalogHit[] = [];
    const pushHits = (list: IndexedCatalogHit[] | undefined) => {
      if (!list) return;
      for (const h of list) {
        if (!hits.includes(h)) hits.push(h);
      }
    };
    for (const key of keys) {
      const idx = indexForCatalogProvider(catalog, key);
      if (!idx) continue;
      if (tier === 0) {
        for (const c of candidates.exact) pushHits(idx.byExact.get(c));
      } else if (tier === 1) {
        for (const c of candidates.sizedStripped) {
          pushHits(idx.byExact.get(c));
          pushHits(idx.byStripped.get(c));
        }
      } else if (tier === 2) {
        for (const c of candidates.stripped) pushHits(idx.byStripped.get(c));
      } else if (tier === 3) {
        for (const c of candidates.dateTrimmed) {
          pushHits(idx.byExact.get(c));
          pushHits(idx.byStripped.get(c));
        }
      } else if (tier === 4) {
        for (const c of candidates.versionFolded) {
          pushHits(idx.byExact.get(c));
          pushHits(idx.byStripped.get(c));
          pushHits(idx.byFolded.get(c));
        }
      } else if (allowPrefix) {
        const prefixBases = candidates.sizedStripped.length
          ? candidates.sizedStripped
          : candidates.stripped.length
            ? candidates.stripped
            : candidates.exact;
        for (const item of idx.allEntries) {
          for (const base of prefixBases) {
            if (
              item.stripped !== base &&
              (item.stripped.startsWith(`${base}-`) || item.stripped.startsWith(`${base}.`))
            ) {
              if (!hits.includes(item.hit)) hits.push(item.hit);
              break;
            }
          }
        }
      }
    }
    return hits;
  };

  const results: Array<{ tier: number; hits: IndexedCatalogHit[] }> = [];
  const tiers = allowPrefix ? ([0, 1, 2, 3, 4, 5] as const) : ([0, 1, 2, 3, 4] as const);
  for (const tier of tiers) {
    const hits = collectTier(tier);
    if (hits.length > 0) results.push({ tier, hits });
  }
  return results;
}

/** 按端点身份查询最精确匹配的单个 CatalogModelEntry（端点主梯队 → 自训模型原厂集 → 官方云平台集）。 */
export function lookupCatalogEntry(
  catalog: ModelCatalog | null | undefined,
  host: string,
  modelId: string,
  options?: { allowPrefix?: boolean },
): (IndexedCatalogHit & { tierSource: "primary" | "fallback" }) | null {
  if (!catalog || !modelId) return null;
  const allowPrefix = options?.allowPrefix ?? false;
  const { hostKeys, fallbackTiers } = resolveCatalogSearchChain(catalog, host);
  if (hostKeys.length > 0) {
    const primaryTiers = lookupCatalogHitsByTier(catalog, hostKeys, modelId, allowPrefix);
    if (primaryTiers.length > 0 && primaryTiers[0]!.hits.length > 0) {
      return { ...primaryTiers[0]!.hits[0]!, tierSource: "primary" };
    }
  }
  for (const tierKeys of fallbackTiers) {
    if (tierKeys.length === 0) continue;
    const tiers = lookupCatalogHitsByTier(catalog, tierKeys, modelId, allowPrefix);
    if (tiers.length > 0 && tiers[0]!.hits.length > 0) {
      return {
        ...tiers[0]!.hits[0]!,
        tierSource: hostKeys.length === 0 ? "primary" : "fallback",
      };
    }
  }
  return null;
}

/** 仅在自训模型原厂集（`NATIVE_MAKER_CATALOG_KEYS`）中查询模型权威定义（供半收录中转站/聚合商补齐缺失的 `reasoning_options`）。 */
export function lookupNativeMakerCatalogEntry(
  catalog: ModelCatalog | null | undefined,
  modelId: string,
): IndexedCatalogHit | null {
  if (!catalog || !modelId) return null;
  const nativeKeys = NATIVE_MAKER_CATALOG_KEYS.filter((key) => Boolean(catalog[key]));
  if (nativeKeys.length === 0) return null;
  const tiers = lookupCatalogHitsByTier(catalog, nativeKeys, modelId, false);
  return tiers.length > 0 && tiers[0]!.hits.length > 0 ? tiers[0]!.hits[0]! : null;
}

// ── 随包 PI_BUILTIN_MODELS 统一索引（零额外体积，覆盖离线与 models.dev 已下架旧型号） ──

const PI_BUNDLED_PROVIDER_PRIORITY: readonly string[] = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "zai",
  "zai-coding-cn",
  "moonshotai",
  "moonshotai-cn",
  "kimi-coding",
  "qwen-token-plan-cn",
  "qwen-token-plan",
  "minimax",
  "minimax-cn",
  "xai",
  "mistral",
  "xiaomi",
  "xiaomi-token-plan-cn",
  "meta",
  "nvidia",
  "azure",
  "google-vertex",
  "amazon-bedrock",
  "openai-codex",
  "github-copilot",
];

interface BundledModelsIndex {
  byProvider: Map<string, Map<string, BundledModelEntry>>;
  globalByExact: Map<string, BundledModelEntry>;
  globalByStripped: Map<string, BundledModelEntry>;
  globalByFolded: Map<string, BundledModelEntry>;
}

let cachedBundledIndex: BundledModelsIndex | null = null;

function bundledModelsIndex(): BundledModelsIndex {
  if (cachedBundledIndex) return cachedBundledIndex;
  const byProvider = new Map<string, Map<string, BundledModelEntry>>();
  const globalByExact = new Map<string, BundledModelEntry>();
  const globalByStripped = new Map<string, BundledModelEntry>();
  const globalByFolded = new Map<string, BundledModelEntry>();

  const modelsByProvider = PI_BUILTIN_MODELS as unknown as Record<
    string,
    Record<string, Record<string, unknown>> | undefined
  >;
  const firstPartySet = new Set(PI_BUNDLED_PROVIDER_PRIORITY);
  const providerOrder = [
    ...PI_BUNDLED_PROVIDER_PRIORITY.filter((key) => modelsByProvider[key]),
    ...Object.keys(modelsByProvider).filter((key) => !firstPartySet.has(key) && key !== "openrouter"),
  ];

  for (const providerKey of providerOrder) {
    const entries = modelsByProvider[providerKey];
    if (!entries) continue;
    const allowGlobal = firstPartySet.has(providerKey);
    const provMap = new Map<string, BundledModelEntry>();
    const deferredDisplayEntries: BundledModelEntry[] = [];
    for (const [rawId, rawEntry] of Object.entries(entries)) {
      if (!rawEntry) continue;
      const entry: BundledModelEntry = {
        id: rawId,
        name: typeof rawEntry.name === "string" ? rawEntry.name : undefined,
        provider: providerKey,
        api: typeof rawEntry.api === "string" ? rawEntry.api : undefined,
        reasoning: typeof rawEntry.reasoning === "boolean" ? rawEntry.reasoning : undefined,
        input: Array.isArray(rawEntry.input) ? (rawEntry.input as string[]) : undefined,
        contextWindow:
          typeof rawEntry.contextWindow === "number" && Number.isFinite(rawEntry.contextWindow) && rawEntry.contextWindow > 0
            ? rawEntry.contextWindow
            : undefined,
        maxTokens:
          typeof rawEntry.maxTokens === "number" && Number.isFinite(rawEntry.maxTokens) && rawEntry.maxTokens > 0
            ? rawEntry.maxTokens
            : undefined,
        thinkingLevelMap:
          rawEntry.thinkingLevelMap && typeof rawEntry.thinkingLevelMap === "object"
            ? (rawEntry.thinkingLevelMap as Record<string, string | null>)
            : undefined,
        compat:
          rawEntry.compat && typeof rawEntry.compat === "object"
            ? (rawEntry.compat as Record<string, unknown>)
            : undefined,
      };
      const lower = rawId.toLowerCase();
      const stripped = stripVariantSuffix(stripBedrockWrapper(stripPathPrefix(lower)));
      const folded = foldVersionDots(stripped);
      if (!provMap.has(lower)) provMap.set(lower, entry);
      if (!provMap.has(stripped)) provMap.set(stripped, entry);
      if (!provMap.has(folded)) provMap.set(folded, entry);
      deferredDisplayEntries.push(entry);
      if (allowGlobal) {
        const isQwenTokenPlan = providerKey === "qwen-token-plan-cn" || providerKey === "qwen-token-plan";
        // qwen-token-plan* 仅代表阿里云订阅计划专属配额通道(其内还混托管了第三方 glm-5 等且带计划私有 off:null 限制):
        // 全局索引仅借用其 qwen 原厂型号的模态与窗口基线,不跨厂污染非 qwen 型号、不导出计划私有 off:null。
        if (!isQwenTokenPlan || /^qwen/i.test(rawId)) {
          const globalEntry = isQwenTokenPlan && entry.thinkingLevelMap
            ? {
                ...entry,
                thinkingLevelMap: Object.fromEntries(
                  Object.entries(entry.thinkingLevelMap).filter(([k]) => k !== "off"),
                ),
              }
            : entry;
          if (!globalByExact.has(lower)) globalByExact.set(lower, globalEntry);
          if (!globalByStripped.has(stripped)) globalByStripped.set(stripped, globalEntry);
          if (!globalByFolded.has(folded)) globalByFolded.set(folded, globalEntry);
        }
      }
    }
    for (const entry of deferredDisplayEntries) {
      if (!entry.name) continue;
      const nameSlug = stripPathPrefix(canonicalizeModelIdForMatch(entry.name));
      if (!nameSlug) continue;
      const foldedName = foldVersionDots(nameSlug);
      if (!provMap.has(nameSlug)) provMap.set(nameSlug, entry);
      if (foldedName && !provMap.has(foldedName)) provMap.set(foldedName, entry);
      if (allowGlobal) {
        const isQwenTokenPlan = providerKey === "qwen-token-plan-cn" || providerKey === "qwen-token-plan";
        if (!isQwenTokenPlan || /^qwen/i.test(entry.id)) {
          const globalEntry = isQwenTokenPlan && entry.thinkingLevelMap
            ? {
                ...entry,
                thinkingLevelMap: Object.fromEntries(
                  Object.entries(entry.thinkingLevelMap).filter(([k]) => k !== "off"),
                ),
              }
            : entry;
          if (!globalByExact.has(nameSlug) && !globalByStripped.has(nameSlug)) {
            globalByStripped.set(nameSlug, globalEntry);
          }
          if (foldedName && !globalByExact.has(foldedName) && !globalByFolded.has(foldedName)) {
            globalByFolded.set(foldedName, globalEntry);
          }
        }
      }
    }
    byProvider.set(providerKey, provMap);
  }

  cachedBundledIndex = { byProvider, globalByExact, globalByStripped, globalByFolded };
  return cachedBundledIndex;
}

/** 从随包 PI_BUILTIN_MODELS 中查询模型事实（OAuth 订阅优先按 flow.piProviderId 查，再全局一线原厂序回退）。 */
export function lookupBundledModelEntry(
  provider: Pick<Provider, "oauth" | "oauthFlow"> | null | undefined,
  modelId: string,
): BundledModelEntry | null {
  const candidates = normalizeModelLookupCandidates(modelId);
  if (candidates.exact.length === 0) return null;
  const idx = bundledModelsIndex();

  const flowId = provider?.oauth?.flow ?? provider?.oauthFlow;
  const oauthPiProvider = flowId ? OAUTH_FLOWS[flowId]?.piProviderId : undefined;
  if (oauthPiProvider) {
    const provMap = idx.byProvider.get(oauthPiProvider);
    if (provMap) {
      for (const c of [
        ...candidates.exact,
        ...candidates.sizedStripped,
        ...candidates.stripped,
        ...candidates.dateTrimmed,
        ...candidates.versionFolded,
      ]) {
        const hit = provMap.get(c);
        if (hit) return hit;
      }
    }
  }

  for (const c of candidates.exact) {
    const hit = idx.globalByExact.get(c);
    if (hit) return hit;
  }
  for (const c of [...candidates.sizedStripped, ...candidates.stripped, ...candidates.dateTrimmed]) {
    const hit = idx.globalByStripped.get(c);
    if (hit) return hit;
  }
  for (const c of candidates.versionFolded) {
    const hit = idx.globalByFolded.get(c);
    if (hit) return hit;
  }
  return null;
}

/** 从随包 PI_BUILTIN_MODELS 的 thinkingLevelMap 提取合法显式挡位与可关闭标记。
 *  注意对齐 pi getSupportedThinkingLevels 约定：在 thinkingLevelMap 中，常规三挡 (low/medium/high)
 *  未出现键等价于默认支持同名挡位，仅显式设为 `null` 才表示不支持；而高阶挡位 (xhigh/max) 与 minimal
 *  需显式映射为非空字符串才视为支持。 */
export function extractBundledReasoningOptions(entry: BundledModelEntry): {
  effortLevels: ReasoningEffortLevel[];
  canDisable: boolean | undefined;
} | null {
  const map = entry.thinkingLevelMap;
  if (!map) return null;
  const implicitDefaults = new Set<ReasoningEffortLevel>(["low", "medium", "high"]);
  const validSet = new Set<ReasoningEffortLevel>();
  for (const level of ORDERED_REASONING_EFFORT_LEVELS) {
    if (!(level in map)) {
      if (implicitDefaults.has(level)) validSet.add(level);
      continue;
    }
    const mapped = map[level];
    if (typeof mapped === "string" && mapped.trim() !== "" && mapped !== "none") {
      if ((ORDERED_REASONING_EFFORT_LEVELS as readonly string[]).includes(mapped)) {
        validSet.add(mapped as ReasoningEffortLevel);
      } else {
        validSet.add(level);
      }
    }
  }
  const canDisable = "off" in map ? map.off !== null : undefined;
  return {
    effortLevels: ORDERED_REASONING_EFFORT_LEVELS.filter((lvl) => validSet.has(lvl)),
    canDisable,
  };
}
