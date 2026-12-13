// model-providers/model-limits.ts — 模型极限(上下文窗口 / 输出上限)的目录解析单源
//
// 背景(2026-09-09 报障:智谱 GLM-5.3 对话与工作区两模式同炸
// `[1210][max_tokens参数非法：限制数值范围[1,131072]]`):models.dev 目录原本只喂
// "统计行分母"一个消费者——查错了只是分母略偏,前端还能降级只显示分子。P5 起它成了
// **出站请求字段**的来源(Anthropic 协议 max_tokens 必填、pi 引擎恒发上限),同一份
// "尽力猜"的查表逻辑从此决定请求成败:猜大一档就是硬 400。
//
// 背景二(Issue #79 报障:AgentRouter / Workbuddy2Api 等 OpenAI 兼容中转站上下文被判 128K
// 并在 ~111K 反复自动压缩):
//   ① 假命中截断:agentrouter.org 在 models.dev 里只录了 5 个模型,旧 resolveCatalogKeys
//      命中 host 后直接返回、不再回退一线原厂,导致同站上其他模型(gpt-6-astra /
//      deepseek-v4.1-flash / deepseek-v4-flash-0731)全返回 null;
//   ② 查表大小写敏感、不剥 vendor 前缀与 `:free`/`:thinking` 后缀、日期匹配单向;
//   ③ models.dev 离线/首启未就绪时无零成本离线保底;
//   ④ 模型无用户覆盖字段(APP 端 Model.contextLength 已存在)。
//
// 三条核心纪律(不变) + 上下文渐进回退:
//   一、按**端点身份**优先取值;仅当端点目录未收录该模型时,才回退一线原厂集(绝不回退聚合网关)。
//   二、输出上限必须自洽:output < context,占位行一律丢弃;端点明确给了占位行时 output 不跨级猜。
//   三、同层命中多个目录 provider 时取**最小**(输出偏小只是截短,偏大是硬 400)。
//   四、上下文窗口统一单源 resolveContextWindow:用户显式配置(model.contextLength) >
//       models.dev 目录(端点优先 → 一线原厂回退 + ID 归一化) > 随包 pi 内建目录(离线保底) > null。

import { MODELS as PI_BUILTIN_MODELS } from "../../pi/packages/ai/src/models.generated.ts";
import type { Model, Provider } from "../foundation/types";
// hostOfProvider 是 baseUrl → hostname 的纯函数,与 model-providers/index.ts 同向借用
// (不复制一份:"端点身份从哪来"必须全仓库一个答案,含 providerOverwrite 展开后的 baseUrl)。
import { hostOfProvider } from "../inference-engine/message-builder";
import { reportError } from "../observability/app-errors";
import { OAUTH_FLOWS } from "./auth/flows";
import { DEFAULT_OUTPUT_TOKENS, isOfficialOpenAiHost, registeredOutputLimit } from "./request-dialect";

/** models.dev api.json 的最小结构视图(只取我们用到的两层)。model 行的
 *  `name` 是官方显示名(display-names.ts 消费),`limit` 是上下文/输出上限
 *  (本模块消费),`canonical_model_id` 供归一化别名命中。 */
export type CatalogModelEntry = {
  name?: string;
  limit?: { context?: number; output?: number };
  canonical_model_id?: string;
};

export type ModelCatalog = Record<
  string,
  {
    api?: string;
    models?: Record<string, CatalogModelEntry | undefined>;
  } | undefined
>;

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

/** 一线厂商的目录键——**自训模型的权威上限出处**。中转站(type=openai + 陌生 baseUrl,
 *  或只在 models.dev 录了少数几个模型的半收录中转站)转发的就是这些厂商的模型,拿原厂上限
 *  比拿某个不知名转售商的占位值近真。
 *  收录门槛:该键在 models.dev 里代表"模型的生产者或其官方云",不含聚合网关
 *  (openrouter/llmgateway/302ai…)——网关自填的上限精度最低,正是要躲开的东西。 */
const FIRST_PARTY_CATALOG_KEYS: readonly string[] = [
  "openai",
  "azure",
  "anthropic",
  "google",
  "google-vertex",
  "amazon-bedrock",
  "xai",
  "mistral",
  "cohere",
  "perplexity",
  "meta",
  "llama",
  "deepseek",
  "zhipuai",
  "zhipuai-coding-plan",
  "zai",
  "zai-coding-plan",
  "moonshotai",
  "moonshotai-cn",
  "alibaba",
  "alibaba-cn",
  "volcengine",
  "siliconflow",
  "siliconflow-cn",
  "stepfun",
  "stepfun-ai",
  "minimax",
  "minimax-cn",
  "tencent-coding-plan",
  // 腾讯 MaaS 聚合平台 TokenHub(混元 API 2026-10 迁入,出厂 baseUrl 所指):其目录行
  // 是混元官方口径(hy3/hy4 系),老 hunyuan 域名无目录键。
  "tencent-tokenhub",
  "nvidia",
  "modelscope",
  "sensenova",
  "upstage",
  "inception",
  "lmstudio",
];

/** 官方主机 → 目录键。这几家在 models.dev 里**没有 api 字段**(端点由 SDK 内建),
 *  host 索引接不住,只能显式登记。判定与请求方言的 isOfficialOpenAiHost 共用,
 *  避免两处各写一份"什么算官方口"。 */
function officialCatalogKeys(host: string): string[] {
  if (host === "api.anthropic.com") return ["anthropic"];
  if (isOfficialOpenAiHost(host) || host === "chatgpt.com") {
    return host === "api.openai.com" || host === "chatgpt.com" ? ["openai"] : ["azure"];
  }
  if (host === "generativelanguage.googleapis.com") return ["google"];
  return [];
}

// host → 目录键的索引。目录对象同一进程内是同一引用(modelsDevCache 整体替换),
// 用 WeakMap 按引用缓存:目录换了自然失效,不需要手工清。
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
      host = new URL(api).hostname;
    } catch {
      continue; // 目录里的畸形 api 字段:跳过即可,不影响其余键。
    }
    const bucket = index.get(host);
    if (bucket) bucket.push(key);
    else index.set(host, [key]);
  }
  hostIndexCache.set(catalog as object, index);
  return index;
}

/** 端点身份 → 候选目录键(单梯队视图,供 display-names 等调用方继续沿用)。 */
export function resolveCatalogKeys(catalog: ModelCatalog, host: string): string[] {
  const byHost = host ? hostIndexOf(catalog).get(host) : undefined;
  if (byHost?.length) return byHost;
  const official = officialCatalogKeys(host).filter((key) => catalog[key]);
  if (official.length) return official;
  return FIRST_PARTY_CATALOG_KEYS.filter((key) => catalog[key]);
}

/** 端点身份 → 两级目录键:[主梯队(端点精确命中), 回退梯队(一线原厂集,去重)]。
 *  解决 Issue #79 假命中截断:agentrouter.org 命中主梯队但只收录了 5 个模型,
 *  主梯队查不到目标模型时回退一线原厂集,而不是直接返回 null。 */
function resolveCatalogKeyTiers(catalog: ModelCatalog, host: string): [string[], string[]] {
  const byHost = host ? hostIndexOf(catalog).get(host) : undefined;
  const primary = byHost?.length
    ? byHost
    : officialCatalogKeys(host).filter((key) => catalog[key]);
  if (primary.length === 0) {
    return [FIRST_PARTY_CATALOG_KEYS.filter((key) => catalog[key]), []];
  }
  const seen = new Set(primary);
  const fallback = FIRST_PARTY_CATALOG_KEYS.filter((key) => !seen.has(key) && Boolean(catalog[key]));
  return [primary, fallback];
}

// ── 极简模型 ID 归一化 ──────────────────────────────────────────────────────

/** 剥掉路径前缀(`openai/gpt-6-astra` / `Pro/deepseek-ai/DeepSeek-V4-Flash` → 末段)。 */
function stripPathPrefix(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

/** 剥掉 `:free`/`:thinking`/`:extended` 等冒号变体后缀及 Vertex `@20250514` 后缀。 */
function stripVariantSuffix(id: string): string {
  return id.replace(/:[^:/]+$/, "").replace(/@[0-9a-z._-]+$/i, "");
}

/** 剥掉末尾常见日期/快照段(`-2025-09-29` / `-20250929` / `-260731` / `-0731` / `-ga-260731`)。 */
function stripTrailingDate(id: string): string {
  return id
    .replace(/-ga-(?:20)?\d{6}$/, "")
    .replace(/-(?:20\d{2})[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])$/, "")
    .replace(/-(?:2[3-9]|3\d)(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "")
    .replace(/-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "");
}

/** 版本号分隔符折叠(`4.5` → `4-5`,仅数字夹点,不伤参数规模 `7b` vs `72b`)。 */
function foldVersionDots(id: string): string {
  return id.replace(/(\d)\.(\d)/g, "$1-$2");
}

function pushUnique(target: string[], value: string): void {
  if (value && !target.includes(value)) target.push(value);
}

/** 生成有序的精确查询键与去日期基名键(越靠前越精确)。 */
export function normalizeModelLookupCandidates(modelId: string | null | undefined): {
  exact: string[];
  stripped: string[];
  dateTrimmed: string[];
  versionFolded: string[];
} {
  if (typeof modelId !== "string") return { exact: [], stripped: [], dateTrimmed: [], versionFolded: [] };
  const lower = modelId.trim().toLowerCase();
  if (!lower) return { exact: [], stripped: [], dateTrimmed: [], versionFolded: [] };

  const exact: string[] = [lower];
  const noVariant = stripVariantSuffix(lower);
  pushUnique(exact, noVariant);

  const stripped: string[] = [];
  const basePath = stripPathPrefix(lower);
  const basePathNoVariant = stripVariantSuffix(basePath);
  pushUnique(stripped, basePath);
  pushUnique(stripped, basePathNoVariant);

  const dateTrimmed: string[] = [];
  for (const cand of [...exact, ...stripped]) {
    const trimmed = stripTrailingDate(cand);
    if (trimmed !== cand) pushUnique(dateTrimmed, trimmed);
  }

  const versionFolded: string[] = [];
  for (const cand of [...stripped, ...dateTrimmed]) {
    const folded = foldVersionDots(cand);
    if (folded !== cand) pushUnique(versionFolded, folded);
  }

  return { exact, stripped, dateTrimmed, versionFolded };
}

// ── 目录内每 provider 惰性索引(WeakMap 按 catalog 引用缓存,随目录换代自动 GC) ──

type LimitRecord = { context?: number; output?: number };

interface ProviderModelsIndex {
  byExact: Map<string, LimitRecord[]>;
  byStripped: Map<string, LimitRecord[]>;
  byFolded: Map<string, LimitRecord[]>;
  allLowerKeys: Array<{ key: string; stripped: string; limit: LimitRecord }>;
}

const providerModelsIndexCache = new WeakMap<object, Map<string, ProviderModelsIndex>>();

function addToBucket(map: Map<string, LimitRecord[]>, key: string, limit: LimitRecord): void {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(limit);
  else map.set(key, [limit]);
}

function indexForProviderModels(
  catalog: ModelCatalog,
  providerKey: string,
): ProviderModelsIndex | null {
  const models = catalog[providerKey]?.models;
  if (!models) return null;
  let perCatalog = providerModelsIndexCache.get(catalog as object);
  if (!perCatalog) {
    perCatalog = new Map();
    providerModelsIndexCache.set(catalog as object, perCatalog);
  }
  const existing = perCatalog.get(providerKey);
  if (existing) return existing;

  const byExact = new Map<string, LimitRecord[]>();
  const byStripped = new Map<string, LimitRecord[]>();
  const byFolded = new Map<string, LimitRecord[]>();
  const allLowerKeys: Array<{ key: string; stripped: string; limit: LimitRecord }> = [];

  for (const [rawKey, entry] of Object.entries(models)) {
    const limit = entry?.limit;
    if (!limit) continue;
    const lower = rawKey.toLowerCase();
    const stripped = stripVariantSuffix(stripPathPrefix(lower));
    addToBucket(byExact, lower, limit);
    addToBucket(byStripped, stripped, limit);
    addToBucket(byFolded, foldVersionDots(stripped), limit);
    allLowerKeys.push({ key: lower, stripped, limit });

    const canonical = entry?.canonical_model_id?.trim().toLowerCase();
    if (canonical) {
      addToBucket(byExact, canonical, limit);
      const canonicalStripped = stripVariantSuffix(stripPathPrefix(canonical));
      addToBucket(byStripped, canonicalStripped, limit);
      addToBucket(byFolded, foldVersionDots(canonicalStripped), limit);
    }
  }

  const built: ProviderModelsIndex = { byExact, byStripped, byFolded, allLowerKeys };
  perCatalog.set(providerKey, built);
  return built;
}

/** 取一行的目标字段,顺带把不可信的值挡掉。返回 null = 这行对该字段不可用。
 *
 *  output 的自洽性检查(`output < context`)是本模块的核心防线:目录里 15.6% 的行
 *  output == context,它们表达的是"未知/未填",当真会直接把窗口尺寸当输出上限发出去。
 *  context 字段不做此检查——它就是窗口本身,没有可比的上界。 */
function usableLimit(limit: LimitRecord, field: LimitField): number | null {
  const value = limit[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (field === "output") {
    const context = limit.context;
    if (typeof context === "number" && context > 0 && value >= context) return null;
  }
  return value;
}

/** 在指定 provider 集合内分层查极限。返回:
 *  - value: 命中的最小合法值(未命中为 null)
 *  - matchedAnyRow: 是否有模型行命中(即使该行的 output 因占位被丢弃——用于防 output 跨级猜) */
function lookupInProviderKeys(
  catalog: ModelCatalog,
  keys: readonly string[],
  modelId: string,
  field: LimitField,
): { value: number | null; matchedAnyRow: boolean } {
  const candidates = normalizeModelLookupCandidates(modelId);
  if (candidates.exact.length === 0) return { value: null, matchedAnyRow: false };

  // 分层匹配(由严到宽,先命中先用,同层多值取 min):
  // 0. 精确 ID(含大小写折叠与 :free 变体剥离、canonical_model_id)
  // 1. 剥路径前缀后精确匹配(openai/gpt-6-astra ↔ gpt-6-astra、siliconflow 的 vendor/id)
  // 2. 剥尾部日期段精确匹配(deepseek-v4-flash-0731 → deepseek-v4-flash)
  // 3. 版本点号/连字符折叠匹配(claude-sonnet-4.5 ↔ claude-sonnet-4-5)
  // 4. 目录带版本/日期后缀的前缀匹配(claude-3-5-sonnet → claude-3-5-sonnet-20241022)
  //    `-` 与 `.` 双锚点防 `gpt-4` 误吞 `gpt-4o`。
  const collectTier = (tier: 0 | 1 | 2 | 3 | 4): LimitRecord[] => {
    const rows: LimitRecord[] = [];
    for (const key of keys) {
      const idx = indexForProviderModels(catalog, key);
      if (!idx) continue;
      if (tier === 0) {
        for (const c of candidates.exact) {
          const hit = idx.byExact.get(c);
          if (hit) rows.push(...hit);
        }
      } else if (tier === 1) {
        for (const c of candidates.stripped) {
          const hit = idx.byStripped.get(c);
          if (hit) rows.push(...hit);
        }
      } else if (tier === 2) {
        for (const c of candidates.dateTrimmed) {
          const hitExact = idx.byExact.get(c);
          if (hitExact) rows.push(...hitExact);
          const hitStripped = idx.byStripped.get(c);
          if (hitStripped) rows.push(...hitStripped);
        }
      } else if (tier === 3) {
        for (const c of candidates.versionFolded) {
          const hit = idx.byFolded.get(c);
          if (hit) rows.push(...hit);
        }
      } else {
        const prefixBases = candidates.stripped.length ? candidates.stripped : candidates.exact;
        for (const entry of idx.allLowerKeys) {
          for (const base of prefixBases) {
            if (
              entry.stripped !== base
              && (entry.stripped.startsWith(`${base}-`) || entry.stripped.startsWith(`${base}.`))
            ) {
              rows.push(entry.limit);
              break;
            }
          }
        }
      }
    }
    return rows;
  };

  let matchedAnyRow = false;
  for (const tier of [0, 1, 2, 3, 4] as const) {
    const rows = collectTier(tier);
    if (rows.length === 0) continue;
    matchedAnyRow = true;
    let best: number | null = null;
    for (const limit of rows) {
      const value = usableLimit(limit, field);
      if (value != null && (best == null || value < best)) best = value;
    }
    if (best != null) return { value: best, matchedAnyRow: true };
  }
  return { value: null, matchedAnyRow };
}

/** 按端点身份查模型极限。查不到返回 null(调用方决定兜底/降级)。
 *  主梯队(端点精确命中)优先;主梯队未收录该模型时回退一线原厂集。 */
export function lookupModelLimit(
  catalog: ModelCatalog | null,
  host: string,
  modelId: string,
  field: LimitField,
): number | null {
  if (!catalog || !modelId) return null;
  const [primary, fallback] = resolveCatalogKeyTiers(catalog, host);
  if (primary.length === 0 && fallback.length === 0) return null;

  const first = lookupInProviderKeys(catalog, primary, modelId, field);
  if (first.value != null) return first.value;

  // output 纪律:主梯队已收录该模型但给出的是脏占位行(output>=context),说明该端点
  // 输出上限未知,不跨级借用别家值(防 400)。context 字段或模型未收录则回退一线原厂集。
  if (field === "output" && first.matchedAnyRow) return null;
  if (fallback.length === 0) return null;

  return lookupInProviderKeys(catalog, fallback, modelId, field).value;
}

// ── 随包 pi 内建目录离线保底(仅用于 contextWindow,零额外体积/零磁盘 I/O) ───

// 官方一线厂商顺序:优先直连厂商目录,最后才看云托管/聚合(避免聚合商覆盖原厂口径)。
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
  "minimax",
  "minimax-cn",
  "xai",
  "mistral",
  "xiaomi",
  "meta",
  "nvidia",
  "azure",
  "google-vertex",
  "amazon-bedrock",
  "openai-codex",
  "github-copilot",
];

interface BundledContextIndex {
  byProvider: Map<string, Map<string, number>>;
  globalByExact: Map<string, number>;
  globalByStripped: Map<string, number>;
  globalByFolded: Map<string, number>;
}

let cachedBundledContextIndex: BundledContextIndex | null = null;

function bundledContextIndex(): BundledContextIndex {
  if (cachedBundledContextIndex) return cachedBundledContextIndex;
  const byProvider = new Map<string, Map<string, number>>();
  const globalByExact = new Map<string, number>();
  const globalByStripped = new Map<string, number>();
  const globalByFolded = new Map<string, number>();

  const modelsByProvider = PI_BUILTIN_MODELS as Record<string, Record<string, { contextWindow?: number }> | undefined>;
  const providerOrder = [
    ...PI_BUNDLED_PROVIDER_PRIORITY.filter((key) => modelsByProvider[key]),
    ...Object.keys(modelsByProvider).filter((key) => !PI_BUNDLED_PROVIDER_PRIORITY.includes(key) && key !== "openrouter"),
  ];

  for (const providerKey of providerOrder) {
    const entries = modelsByProvider[providerKey];
    if (!entries) continue;
    const provMap = new Map<string, number>();
    for (const [rawId, entry] of Object.entries(entries)) {
      const ctx = entry?.contextWindow;
      if (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0) continue;
      const lower = rawId.toLowerCase();
      const stripped = stripVariantSuffix(stripPathPrefix(lower));
      const folded = foldVersionDots(stripped);
      if (!provMap.has(lower)) provMap.set(lower, ctx);
      if (!provMap.has(stripped)) provMap.set(stripped, ctx);
      if (!provMap.has(folded)) provMap.set(folded, ctx);
      if (!globalByExact.has(lower)) globalByExact.set(lower, ctx);
      if (!globalByStripped.has(stripped)) globalByStripped.set(stripped, ctx);
      if (!globalByFolded.has(folded)) globalByFolded.set(folded, ctx);
    }
    byProvider.set(providerKey, provMap);
  }

  cachedBundledContextIndex = { byProvider, globalByExact, globalByStripped, globalByFolded };
  return cachedBundledContextIndex;
}

/** 随包 pi 内建目录离线保底查询(仅用于 contextWindow,models.dev 离线或未收录时生效)。 */
export function bundledContextWindowFor(provider: Provider | null | undefined, modelId: string): number | null {
  const candidates = normalizeModelLookupCandidates(modelId);
  if (candidates.exact.length === 0) return null;
  const idx = bundledContextIndex();

  // 订阅供应商优先查其对应的 pi 内建 provider 目录,与运行期 resolveBuiltinPiModel 口径一致。
  const flowId = provider?.oauth?.flow ?? provider?.oauthFlow;
  const oauthPiProvider = flowId ? OAUTH_FLOWS[flowId]?.piProviderId : undefined;
  if (oauthPiProvider) {
    const provMap = idx.byProvider.get(oauthPiProvider);
    if (provMap) {
      for (const c of [...candidates.exact, ...candidates.stripped, ...candidates.dateTrimmed, ...candidates.versionFolded]) {
        const hit = provMap.get(c);
        if (hit != null) return hit;
      }
    }
  }

  for (const c of candidates.exact) {
    const hit = idx.globalByExact.get(c);
    if (hit != null) return hit;
  }
  for (const c of [...candidates.stripped, ...candidates.dateTrimmed]) {
    const hit = idx.globalByStripped.get(c);
    if (hit != null) return hit;
  }
  for (const c of candidates.versionFolded) {
    const hit = idx.globalByFolded.get(c);
    if (hit != null) return hit;
  }
  return null;
}

/** 校验用户配置的 contextLength:合法正整数返回取整值,否则返回 null。 */
export function normalizeUserContextLength(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
}

/** 上下文窗口的唯一事实解析入口(用户设置 > models.dev 目录 > 随包 pi 目录 > null)。
 *  同时返回 autoValue/autoSource,供模型编辑弹窗展示「自动识别：1M」。 */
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

/** 上下文窗口(统计行分母 + pi 自动压缩阈值)。查不到返回 null。 */
export function contextWindowFor(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelOrId: string | Pick<Model, "modelId" | "contextLength">,
): number | null {
  return resolveContextWindow(catalog, provider, modelOrId).value;
}

/** 模型真实输出上限。**方言登记优先于目录**——登记表是一手文档实证,目录是社区聚合
 *  (对输出上限既滞后又常错,见 request-dialect 的 OUTPUT_LIMIT_FACTS 头注)。
 *  两者都没有时返回 null(**不要**在这里兜底——兜底是 requiredOutputCap 的事,
 *  区分"我们知道"与"我们猜的"对调用方是有意义的信息)。 */
export function outputLimitFor(catalog: ModelCatalog | null, provider: Provider, modelId: string): number | null {
  const registered = registeredOutputLimit(modelId);
  if (registered != null) return registered;
  return lookupModelLimit(catalog, hostOfProvider(provider), modelId, "output");
}

/** 协议必填上限口的唯一取值(Anthropic 的 max_tokens 必填;pi 模型配置也要求给数)。
 *  三级:助手显式配置 > 目录真实上限 > 方言兜底 DEFAULT_OUTPUT_TOKENS,再收进窗口内。
 *
 *  两条刻意的不作为:
 *  ① **不钳用户显式配置**。用户把上限填过大导致 400,正确的产品行为是给可行动报错
 *     (provider-errors 的 classifyOutputCapError),不是静默改小他的设置——目录可能
 *     偏低,静默截短答案是更难察觉的伤害。同哲学:代理死就报错,不擅自降级。
 *  ② 上限**可选**的协议(OpenAI completions/responses、Google)在用户未配置时**根本不发
 *     这个字段**,不在这里凭目录补一个:不发 = 用服务端默认 = 恒合法,而发一个猜来的数
 *     就是本次报障的形态。安卓同语义(`if (params.maxTokens != null) put(...)`)。
 *     故本函数只服务"协议逼我必须给一个数"的场合。 */
export function requiredOutputCap(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelId: string,
  assistantMaxTokens: number | null | undefined,
): number {
  if (typeof assistantMaxTokens === "number" && assistantMaxTokens > 0) return assistantMaxTokens;
  const known = outputLimitFor(catalog, provider, modelId);
  if (known == null) {
    // 未知上限:用兜底值(恒小于任何现役模型的窗口,发出去是安全的),但**留痕**——
    // info 级只进错误中心、不打扰用户,却是"该去查这个模型的官方文档并登记进
    // OUTPUT_LIMIT_FACTS 了"的机械化信号。不依赖任何人记得住。
    // 未加载目录时不报(启动窗口期的临时空缓存不是"未知模型")。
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

/** 我们自己为内部任务定的上限(OCR 2048、提示词优化 4096、服务商连通性测试 4096…)。
 *  与 requiredOutputCap 的关键区别:这些数字**不是用户的选择**,只是"这个任务大概需要
 *  这么多",所以必须收进模型真实上限内 —— 目录里存在输出上限低于我们常数的现役对话
 *  模型(如 cohere command-r 系 4000 < 4096),硬发我们的常数就是自找 400,而用户完全
 *  没做错什么。目录查不到时原样用我们的数(保持既有行为)。 */
export function internalOutputCap(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelId: string,
  desired: number,
): number {
  const cap = outputLimitFor(catalog, provider, modelId);
  return cap != null && cap < desired ? cap : desired;
}
