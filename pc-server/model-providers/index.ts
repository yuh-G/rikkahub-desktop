// pc-server/model-providers/index.ts — Provider/Model 配置与元数据
// 纪律：负责 Provider 和 Model 的默认值、能力推断、排序与迁移常量；不直接写 state.json。

import type { Assistant, JsonValue, Model, Provider, ReasoningEffortLevel } from "../foundation/types";
import { id, isRecord, mergeObjects, uniqueStrings } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { OAUTH_FLOWS } from "./auth/flows";
import {
  CORE_PROVIDER_IDS,
  PROVIDER_CATALOG,
  catalogEntryById,
  type ProviderCatalogEntry,
} from "./catalog";
import {
  NATIVE_MAKER_KEY_SET,
  ORDERED_REASONING_EFFORT_LEVELS,
  canonicalizeModelIdForMatch,
  getActiveModelsCatalog,
  hostOfProvider,
  lookupBundledModelEntry,
  lookupCatalogEntry,
  lookupNativeMakerCatalogEntry,
  normalizeModelReasoningOverride,
  registerRuntimeModelMetadata,
  type LiveRuntimeModelMetadata,
  type ModelCatalog,
} from "./model-spec";
import { isKimiK3Model, isKimiReasoningModel } from "./request-dialect";
import { IMAGE_GENERATION_MODEL_ID_RE } from "../media/image-capabilities";
import { resolveModelsEndpoint } from "./models-endpoint";
export {
  resolveModelsEndpoint,
  resolveModelsEndpointCandidates,
  type ResolvedModelsEndpoint,
} from "./models-endpoint";
export {
  BUILTIN_BASE_URLS,
  DEFAULT_BASE_URLS,
  LEGACY_BASE_URLS,
  PROVIDER_FORMAT_BASES,
  baseUrlForKindSwitch,
  isMachineBaseUrl,
  type ProviderKind,
} from "./base-urls";

export {
  ANDROID_EXTRA_PRESET_PROVIDER_IDS,
  ANTHROPIC_PROVIDER_ID,
  CORE_PROVIDER_IDS,
  CORE_PROVIDER_ID_SET,
  MINIMAX_PROVIDER_ID,
  MOONSHOT_PROVIDER_ID,
  NA_API_PRESET_MODELS,
  NA_API_PROVIDER_ID,
  OPENAI_PROVIDER_ID,
  PROVIDER_CATALOG,
  TENCENT_PROVIDER_ID,
  VOLCENGINE_PROVIDER_ID,
  XAI_PROVIDER_ID,
  ZHIPU_PROVIDER_ID,
  catalogEntryById,
  companionParentIdOfProvider,
  isCoreProviderId,
  isPresetProviderConfigured,
  presetIdOfProvider,
  type ProviderCatalogEntry,
  type ProviderCatalogTier,
} from "./catalog";

export const DEFAULT_AUTO_MODEL_ID = "b7055fb4-39f9-4042-a88a-0d80ed76cf08";

export interface ModelFactLookupOptions {
  catalog?: ModelCatalog | null;
  host?: string;
  useBundled?: boolean;
}

const KNOWN_DISABLED_ABILITIES = new Set(["TOOL", "REASONING"]);
const KNOWN_DISABLED_MODALITIES = new Set(["TEXT", "IMAGE", "AUDIO", "VIDEO", "DOCUMENT"]);

export function normalizeDisabledAbilities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = uniqueStrings(
    raw
      .map((item) => String(item ?? "").trim().toUpperCase())
      .filter((item) => KNOWN_DISABLED_ABILITIES.has(item)),
  );
  return cleaned.length > 0 ? cleaned : undefined;
}

export function normalizeDisabledModalities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = uniqueStrings(
    raw
      .map((item) => String(item ?? "").trim().toUpperCase())
      .filter((item) => KNOWN_DISABLED_MODALITIES.has(item)),
  );
  return cleaned.length > 0 ? cleaned : undefined;
}

export function inferModelAbilities(modelId: string, options?: ModelFactLookupOptions): string[] {
  const catalog = options?.catalog === undefined ? getActiveModelsCatalog() : options.catalog;
  const host = options?.host ?? "";
  const useBundled = options?.useBundled ?? (options?.catalog !== null);
  const catalogHit = catalog ? lookupCatalogEntry(catalog, host, modelId, { allowPrefix: false }) : null;
  const catalogEntry = catalogHit?.entry ?? null;
  const nativeMakerEntry =
    catalog && (!catalogHit || !NATIVE_MAKER_KEY_SET.has(catalogHit.providerKey))
      ? lookupNativeMakerCatalogEntry(catalog, modelId)?.entry ?? null
      : null;
  const bundledEntry = useBundled ? lookupBundledModelEntry(null, modelId) : null;

  const canonical = canonicalizeModelIdForMatch(modelId) || modelId.toLowerCase();
  const abilities: string[] = [];

  const catalogToolCall =
    typeof catalogEntry?.tool_call === "boolean"
      ? catalogEntry.tool_call
      : typeof nativeMakerEntry?.tool_call === "boolean"
        ? nativeMakerEntry.tool_call
        : undefined;

  if (typeof catalogToolCall === "boolean") {
    if (catalogToolCall) abilities.push("TOOL");
  } else if (
    !IMAGE_GENERATION_MODEL_ID_RE.test(canonical) &&
    (/(^|[/:_-])(gpt-[4-6]|o[134]|claude|gemini|deepseek|qwen|qwq|qvq|glm|kimi|moonshot|doubao|hunyuan|hy[3-9]|grok|llama|mistral|mixtral|command|sonar|perplexity|mimo|minimax|longcat|step|muse|ernie|mai-(?:code|\d))/i.test(
      canonical,
    ) ||
      isKimiK3Model(canonical))
  ) {
    abilities.push("TOOL");
  }

  let isReasoning: boolean | undefined;
  if (typeof catalogEntry?.reasoning === "boolean") {
    isReasoning = catalogEntry.reasoning;
  } else if (typeof nativeMakerEntry?.reasoning === "boolean") {
    isReasoning = nativeMakerEntry.reasoning;
  } else if (typeof bundledEntry?.reasoning === "boolean") {
    isReasoning = bundledEntry.reasoning;
  }

  if (isReasoning === undefined) {
    const isExplicitNonReasoning =
      /gpt-5(?:\.\d+)?-chat|qwen3-coder|(?<!thinking-)instruct$/i.test(canonical) && !/thinking/i.test(canonical);
    isReasoning =
      !isExplicitNonReasoning &&
      (/(gpt-[56]|^o[134]|[/:_-]o[134]|reason|reasoning|thinking|deepseek-r1|deepseek-reasoner|deepseek-v4|deepseek.*v4|deepseek-v3[.-][12]|deepseek-flash|qwq|qvq|qwen3|glm-[45]|glm-z1|hunyuan-a13b|[/:_-]hy[3-9]|^hy[3-9]|mimo-v2|mimo-v3|minimax[-/_]?m[-._]?[234]|doubao-seed|longcat|step[-._]?3|muse|ernie-(?:5(?![0-9])|x1|light-dt)|claude-3[.-]7|claude-[45]|claude-(?:fable|mythos)|claude-(opus|sonnet|haiku)-(3[.-]7|[4-9]|\d{2,})|gemini-2[.-]5|gemini-[34]|grok-3-mini|grok-4)/i.test(
        canonical,
      ) ||
        isKimiReasoningModel(canonical));
  }

  if (isReasoning) {
    abilities.push("REASONING");
  }
  return uniqueStrings(abilities);
}

export function inferModelTools(_modelId: string): JsonValue[] {
  return [];
}

export function inferInputModalities(modelId: string, raw?: any, options?: ModelFactLookupOptions): string[] {
  const declared = [
    ...(Array.isArray(raw?.input_modalities) ? raw.input_modalities : []),
    ...(Array.isArray(raw?.inputModalities) ? raw.inputModalities : []),
    ...(Array.isArray(raw?.architecture?.input_modalities) ? raw.architecture.input_modalities : []),
  ]
    .map((item) => String(item).toUpperCase())
    .filter((m) => m === "TEXT" || m === "IMAGE");
  if (declared.length) return uniqueStrings(["TEXT", ...declared]);

  const catalog = options?.catalog === undefined ? getActiveModelsCatalog() : options.catalog;
  const host = options?.host ?? "";
  const useBundled = options?.useBundled ?? (options?.catalog !== null);
  const catalogHit = catalog ? lookupCatalogEntry(catalog, host, modelId, { allowPrefix: false }) : null;
  const catalogEntry = catalogHit?.entry ?? null;
  const nativeMakerEntry =
    catalog && (!catalogHit || !NATIVE_MAKER_KEY_SET.has(catalogHit.providerKey))
      ? lookupNativeMakerCatalogEntry(catalog, modelId)?.entry ?? null
      : null;
  const catalogInputMods = catalogEntry?.modalities?.input ?? nativeMakerEntry?.modalities?.input;
  if (Array.isArray(catalogInputMods) && catalogInputMods.some((m) => String(m).toLowerCase() === "image")) {
    return ["TEXT", "IMAGE"];
  }
  const bundledEntry = useBundled ? lookupBundledModelEntry(null, modelId) : null;
  if (Array.isArray(bundledEntry?.input) && bundledEntry.input.some((m) => String(m).toLowerCase() === "image")) {
    return ["TEXT", "IMAGE"];
  }

  const canonical = canonicalizeModelIdForMatch(modelId) || modelId.toLowerCase();
  return /(vision|visual|vl|omni|gpt-4o|gpt-4\.1|gpt-5|gpt-6|gemini|claude-[345]|claude-(?:fable|mythos)|claude-(opus|sonnet|haiku)-\d|qwen.*vl|qwen3[.-]?[78](?!.*max)|glm-4v|glm-5[.-]3[.-]?flash|deepseek.*(flash|v[-._]?4)|step[-._]?3|minimax[-._/]?m[-._]?3|longcat|mimo[-_./:]?v?2[-_./:]?5|mimo[-_./:]?v?2[-_./:]?omni|mimo[-_./:]?v?3|muse|ernie-5|grok-vision|llava|pixtral)/i.test(
    canonical,
  ) || isKimiK3Model(canonical)
    ? ["TEXT", "IMAGE"]
    : ["TEXT"];
}

export function inferOutputModalities(modelId: string, raw?: any, options?: ModelFactLookupOptions): string[] {
  const declared = [
    ...(Array.isArray(raw?.output_modalities) ? raw.output_modalities : []),
    ...(Array.isArray(raw?.outputModalities) ? raw.outputModalities : []),
    ...(Array.isArray(raw?.architecture?.output_modalities) ? raw.architecture.output_modalities : []),
  ]
    .map((item) => String(item).toUpperCase())
    .filter((m) => m === "TEXT" || m === "IMAGE");
  if (declared.length) return uniqueStrings(declared);

  const catalog = options?.catalog === undefined ? getActiveModelsCatalog() : options.catalog;
  const host = options?.host ?? "";
  const catalogHit = catalog ? lookupCatalogEntry(catalog, host, modelId, { allowPrefix: false }) : null;
  const catalogEntry = catalogHit?.entry ?? null;
  const nativeMakerEntry =
    catalog && (!catalogHit || !NATIVE_MAKER_KEY_SET.has(catalogHit.providerKey))
      ? lookupNativeMakerCatalogEntry(catalog, modelId)?.entry ?? null
      : null;
  const catalogOutputMods = catalogEntry?.modalities?.output ?? nativeMakerEntry?.modalities?.output;
  if (Array.isArray(catalogOutputMods) && catalogOutputMods.length > 0) {
    const hasImage = catalogOutputMods.some((m) => String(m).toLowerCase() === "image");
    return hasImage ? ["TEXT", "IMAGE"] : ["TEXT"];
  }

  const canonical = canonicalizeModelIdForMatch(modelId) || modelId.toLowerCase();
  return IMAGE_GENERATION_MODEL_ID_RE.test(canonical) ? ["TEXT", "IMAGE"] : ["TEXT"];
}

export function enrichModel(input: Model, raw?: any, options?: ModelFactLookupOptions): Model {
  const rawParams = Array.isArray(raw?.supported_parameters) ? raw.supported_parameters.map((p: unknown) => String(p).toLowerCase()) : [];
  const liveAbilities: string[] = [];
  if (rawParams.includes("tools") || rawParams.includes("tool_choice")) liveAbilities.push("TOOL");
  if (rawParams.includes("reasoning") || rawParams.includes("include_reasoning")) liveAbilities.push("REASONING");

  const disabledAbilities = normalizeDisabledAbilities(input.disabledAbilities);
  const disabledSet = new Set(disabledAbilities ?? []);
  const disabledInputModalities = normalizeDisabledModalities(input.disabledInputModalities);
  const disabledInSet = new Set(disabledInputModalities ?? []);
  const disabledOutputModalities = normalizeDisabledModalities(input.disabledOutputModalities);
  const disabledOutSet = new Set(disabledOutputModalities ?? []);
  const abilities = uniqueStrings([
    ...(input.abilities ?? []),
    ...liveAbilities,
    ...inferModelAbilities(input.modelId, options),
  ]).filter((ability) => !disabledSet.has(ability.toUpperCase()));
  const inputModalities = uniqueStrings([
    ...(input.inputModalities ?? []),
    ...inferInputModalities(input.modelId, raw, options),
  ]).filter((m) => !disabledInSet.has(m.toUpperCase()));
  const outputModalities = uniqueStrings([
    ...(input.outputModalities ?? []),
    ...inferOutputModalities(input.modelId, raw, options),
  ]).filter((m) => !disabledOutSet.has(m.toUpperCase()));
  const tools = (input.tools?.length ? input.tools : inferModelTools(input.modelId)) as JsonValue[];
  const sanitizedOverride =
    "reasoningOverride" in input ? normalizeModelReasoningOverride(input.reasoningOverride) : undefined;
  const {
    reasoningOverride: _prevOverride,
    disabledAbilities: _prevDisabled,
    disabledInputModalities: _prevDisabledIn,
    disabledOutputModalities: _prevDisabledOut,
    ...restInput
  } = input;
  return {
    ...restInput,
    ...(sanitizedOverride ? { reasoningOverride: sanitizedOverride } : {}),
    ...(disabledAbilities ? { disabledAbilities } : {}),
    ...(disabledInputModalities ? { disabledInputModalities } : {}),
    ...(disabledOutputModalities ? { disabledOutputModalities } : {}),
    abilities,
    inputModalities: inputModalities.length ? inputModalities : ["TEXT"],
    outputModalities: outputModalities.length ? outputModalities : ["TEXT"],
    tools,
  };
}

export function model(modelId: string, displayName = modelId): Model {
  return enrichModel({
    id: id(),
    modelId,
    displayName,
    type: "CHAT",
    inputModalities: ["TEXT"],
    outputModalities: ["TEXT"],
    abilities: [],
    tools: [],
  });
}

export function provider(input: Partial<Provider> & Pick<Provider, "id" | "name" | "baseUrl">): Provider {
  return {
    type: "openai",
    enabled: false,
    builtIn: true,
    shortDescription: "",
    description: "",
    apiKey: "",
    chatCompletionsPath: "/chat/completions",
    useResponseApi: false,
    // 对齐安卓 ProviderSetting.OpenAI.includeHistoryReasoning 默认值 (commit e63d017)
    includeHistoryReasoning: true,
    // promptCaching 不填:按端点取默认(prompt-cache-defaults.ts),预置的 Anthropic 行因此默认开。
    promptCacheTtl: "5m",
    promptCacheKey: false,
    // 出厂即视为连通、免手动测试的,只有 RikkaHub 内置供应商一条;它已下架(SUNSET),
    // 但条件保留——老用户 state 里若仍存着该内置供应商(配过 key 的),沿用出厂 testPassed。
    testPassed: input.id === "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce",
    models: [],
    balanceOption: { enabled: false, apiPath: "/credits", resultPath: "data.total_usage" },
    ...input,
  };
}

// 一次性下架的预置供应商(合作终止或清单精简)。它们已从 defaultProviders/defaultTtsProviders
// 移除,但老用户 state 里可能还存着 —— normalize 时做一次清理:只删用户从未真正使用(未填
// apiKey)的;已配 key 的保留,避免静默删掉用户的接入凭据。
export const SUNSET_PROVIDER_IDS = new Set<string>([
  "1b1395ed-b702-4aeb-8bc1-b681c4456953", // AiHubMix
  "da020a90-f7b3-4c29-b90e-c511a0630630", // 小马算力
  "da93779f-3956-48cc-82ef-67bb482eaaf7", // 302.AI
  "53027b08-1b58-43d5-90ed-29173203e3d8", // AckAI
  "4da09554-8844-4cc8-a4a9-fe1b2515e91b", // UnifyLLM
  "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce", // RikkaHub(内置模型,服务停维护下架;配过 key 的保留)
  "56a94d29-c88b-41c5-8e09-38a7612d6cf8", // 硅基流动(2026-09-26 精简预置清单下架;配过 key 的保留)
]);

// ── 订阅制供应商预置(OAuth,方案 §6)────────────────────────────────────────
// 固定 UUID 一经发布不可改(老用户 state/备份引用它)。真值只在 auth/flows.ts 的
// OAUTH_FLOWS[*].presetProviderId 一处(登录起流 / pi 引擎内建身份 / restore 判定同源),
// 这里只是按 flow id 索引的投影,供迁移与测试引用。
export const OAUTH_PROVIDER_IDS: Record<string, string> = Object.fromEntries(
  Object.values(OAUTH_FLOWS).map((flow) => [flow.id, flow.presetProviderId]),
);

// 历史重排迁移（provider-reorder-1.1.1 / v2）使用的内置顺序表：核心 9 家在前，其余预置按旧次序。
const BUILTIN_PROVIDER_ORDER: readonly string[] = [
  ...CORE_PROVIDER_IDS,
  ...PROVIDER_CATALOG.filter((entry) => !entry.core && entry.authMode !== "oauth").map((entry) => entry.id),
];

export function builtinProviderRank(providerItem: Provider): number {
  const idx = BUILTIN_PROVIDER_ORDER.indexOf(providerItem.id);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

/** 从预置目录项构造完整的 Provider 对象（单一事实源，供出厂默认与目录按需添加共用）。 */
export function providerFromCatalogEntry(
  entry: ProviderCatalogEntry,
  overrides?: Partial<Provider>,
): Provider {
  return provider({
    id: entry.id,
    presetId: entry.id,
    type: entry.type,
    name: entry.name,
    baseUrl: entry.baseUrl,
    enabled: entry.enabledByDefault === true,
    builtIn: true,
    shortDescription: entry.shortDescription,
    description: entry.description ?? "",
    ...(entry.authMode ? { authMode: entry.authMode } : {}),
    ...(entry.oauthFlow ? { oauthFlow: entry.oauthFlow } : {}),
    ...(entry.useResponseApi ? { useResponseApi: true } : {}),
    ...(entry.balanceOption ? { balanceOption: { ...entry.balanceOption } } : {}),
    models: (entry.presetModelIds ?? []).map((mid) => model(mid)),
    ...overrides,
  });
}

/** 出厂左栏常驻核心 9 家供应商（其余预置与订阅收进「添加供应商 / 订阅」目录按需添加）。 */
export function defaultProviders(): Provider[] {
  return CORE_PROVIDER_IDS.map((pid) => providerFromCatalogEntry(catalogEntryById(pid)!));
}

/** 展开单模型级 providerOverwrite,同时显式保留宿主供应商的 id 与 OAuth 订阅凭据状态(Copilot 多协议分流依赖)。 */
export function effectiveProviderForModel(provider: Provider, modelItem?: Model | null): Provider {
  const overwrite = modelItem?.providerOverwrite;
  if (overwrite && typeof overwrite === "object" && overwrite.type) {
    return {
      ...provider,
      ...overwrite,
      id: provider.id,
      models: [],
      ...(provider.authMode ? { authMode: provider.authMode } : {}),
      ...(provider.oauthFlow ? { oauthFlow: provider.oauthFlow } : {}),
      ...(provider.oauth ? { oauth: provider.oauth } : {}),
    } as Provider;
  }
  return provider;
}

export function findModel(modelId: string | null | undefined) {
  const wanted = modelId || state.settings.chatModelId;
  for (const provider of state.settings.providers) {
    const modelItem = provider.models.find((item) => item.id === wanted || item.modelId === wanted);
    if (modelItem) {
      return { provider: effectiveProviderForModel(provider, modelItem), model: modelItem };
    }
  }
  return { provider: state.settings.providers.find((item) => item.enabled) ?? state.settings.providers[0], model: model("auto", "Auto") };
}

// 对齐移动端:日志存完整请求/响应体(供前端 JsonTree 展开),默认不再字符级截断。
// 可选 limit 仅保留给少数需要硬截断的场景(如错误摘要)。
export function jsonBody(value: unknown, limit?: number): string {
  const text = JSON.stringify(value, null, 2);
  if (limit !== undefined && text.length > limit) return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
  return text;
}

export function textBody(value: string, limit?: number): string {
  if (limit !== undefined && value.length > limit) return `${value.slice(0, limit)}\n\n... [truncated ${value.length - limit} chars]`;
  return value;
}

export function modelsEndpointFor(providerItem: Provider) {
  return resolveModelsEndpoint(providerItem.type, providerItem.baseUrl).endpoint;
}

export function providerHeaders(providerItem: Provider) {
  const headers: Record<string, string> = {};
  const rawKey = String(providerItem.apiKey ?? "");
  const key = rawKey.trim() ? rawKey.trim().replace(/^Bearer\s+/i, "").trim() : rawKey;
  if (providerItem.type === "openai") headers.Authorization = `Bearer ${key}`;
  // issue10: Gemini 鉴权统一走 x-goog-api-key 头（与安卓非 Vertex 路径、Cherry Studio 一致）。
  // 之前用 ?key= query，官方 API 两者都收，但主流中转网关只解析 header，query 会被判 invalid key。
  if (providerItem.type === "google") headers["x-goog-api-key"] = key;
  if (providerItem.type === "claude") {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

export function customHeaderRecords(assistant: Assistant, modelItem?: Model) {
  return [
    ...(Array.isArray(assistant.customHeaders) ? assistant.customHeaders : []),
    ...(Array.isArray(modelItem?.customHeaders) ? modelItem.customHeaders : []),
  ].filter(isRecord);
}

// 会话身份头(台账 §7.4,对齐安卓 configureSessionHeaders):给每条 LLM 请求带当前会话 ID,
// 让能识别的上游(网关/聚合商)做会话亲和——前缀缓存更可能命中(更省钱更快)、请求关联与
// 限流分桶;不识别的上游静默忽略,无害。安卓对全 provider 发 X-Session-ID、opencode 另发
// x-opencode-session。
//
// 注入纪律(三条,缺一不可):
//  ① 每条请求都注入:conversationId 缺省时兜底随机 UUID(单次调用内稳定),不再是"辅助
//     调用整条不发"——OpenCode Zen 对缺头请求直接 400 MissingSessionID(安卓 #1902,
//     标题/翻译/压缩/OCR/连通性测试全中招;它只要求非空且稳定,不校验内容)。有会话
//     上下文的辅助调用(标题/压缩)应传真实 conversationId,由调用方负责。
//  ② ??= 而非 =:用户在 助手/模型自定义头 里显式配的同名头优先(与下方 X-Title/HTTP-Referer
//     同纪律)——我们不静默覆盖用户意图。
//  ③ 这是唯一注入点:applyRequestHeaders(会话流)与 applyModelRequestHeaders(pi 引擎注册头 +
//     辅助/测试)都过它;新引擎只要复用这两个汇聚函数之一就自动继承,无需各自记得加。
function applySessionHeaders(
  headers: Record<string, string>,
  baseUrl: string,
  conversationId: string | null | undefined,
) {
  const sessionId = conversationId || crypto.randomUUID();
  headers["X-Session-ID"] ??= sessionId;
  if (hostOfProvider({ baseUrl } as Provider) === "opencode.ai") {
    headers["x-opencode-session"] ??= sessionId;
  }
}

export function providerCustomHeaderRecords(providerItem: Provider) {
  return (Array.isArray((providerItem as { customHeaders?: unknown }).customHeaders)
    ? (providerItem as { customHeaders: JsonValue[] }).customHeaders
    : []
  ).filter(isRecord);
}

export function modelCustomHeaderRecords(modelItem?: Model) {
  return (Array.isArray(modelItem?.customHeaders) ? modelItem.customHeaders : []).filter(isRecord);
}

// 主机特例(对齐安卓 configureReferHeaders):applyModelRequestHeaders/applyRequestHeaders
// 共用这一份,不再两处各写一遍。
function applyHostSpecialHeaders(headers: Record<string, string>, providerItem: Provider) {
  const host = hostOfProvider(providerItem);
  if (host === "aihubmix.com") headers["APP-Code"] ??= "DKHA9468";
  if (host === "openrouter.ai") {
    headers["X-Title"] ??= "RikkaHub";
    headers["HTTP-Referer"] ??= "https://rikka-ai.com";
  }
}

export function applyModelRequestHeaders(
  headers: Record<string, string>,
  providerItem: Provider,
  modelItem?: Model,
  sessionId?: string | null,
) {
  // 三层链 provider < model(本函数无助手层;pi 引擎/图像生成等模型级路径)。供应商头
  // 先铺(同名被上层覆盖),对齐安卓 ProviderSetting.mergeCustomHeaders 的优先级语义。
  for (const header of [...providerCustomHeaderRecords(providerItem), ...modelCustomHeaderRecords(modelItem)]) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  applyHostSpecialHeaders(headers, providerItem);
  applySessionHeaders(headers, providerItem.baseUrl, sessionId);
  return headers;
}

export function applyRequestHeaders(
  headers: Record<string, string>,
  assistant: Assistant,
  providerItem: Provider,
  modelItem?: Model,
  sessionId?: string | null,
) {
  // 三层链 provider < assistant < model(对齐安卓 #1952):供应商头是全供应商请求的
  // 默认底座,助手/模型层的同名头覆盖它。主机特例与会话身份头仍 ??= 兜底,不覆盖任何
  // 用户显式配置。
  for (const header of [...providerCustomHeaderRecords(providerItem), ...customHeaderRecords(assistant, modelItem)]) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  applyHostSpecialHeaders(headers, providerItem);
  applySessionHeaders(headers, providerItem.baseUrl, sessionId);
  return headers;
}

export function decodeCustomBodyValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function applyCustomBody<T extends Record<string, any>>(body: T, assistant: Assistant, modelItem?: Model): T {
  const entries = [
    ...(Array.isArray(assistant.customBodies) ? assistant.customBodies : []),
    ...(Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : []),
  ].filter(isRecord);
  if (entries.length === 0) return body;
  let next: Record<string, any> = { ...body };
  for (const entry of entries) {
    const key = String(entry.key ?? entry.name ?? "").trim();
    if (!key) continue;
    const value = decodeCustomBodyValue(entry.value);
    const existing = next[key];
    next[key] = isRecord(existing) && isRecord(value)
      ? mergeObjects(existing as Record<string, any>, value as Record<string, any>)
      : value;
  }
  return next as T;
}

export function applyModelCustomBody<T extends Record<string, any>>(body: T, modelItem?: Model): T {
  const entries = (Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : []).filter(isRecord);
  if (entries.length === 0) return body;
  let next: Record<string, any> = { ...body };
  for (const entry of entries) {
    const key = String(entry.key ?? entry.name ?? "").trim();
    if (!key) continue;
    const value = decodeCustomBodyValue(entry.value);
    const existing = next[key];
    next[key] = isRecord(existing) && isRecord(value)
      ? mergeObjects(existing as Record<string, any>, value as Record<string, any>)
      : value;
  }
  return next as T;
}

export function customBodyEntriesForForm(modelItem?: Model) {
  return (Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : [])
    .filter(isRecord)
    .map((entry: Record<string, JsonValue>) => ({
      key: String(entry.key ?? entry.name ?? "").trim(),
      value: decodeCustomBodyValue(entry.value),
    }))
    .filter((entry) => entry.key.length > 0);
}

export function customFormValue(value: unknown) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function extractLiveModelMetadata(item: any): LiveRuntimeModelMetadata | null {
  if (!isRecord(item)) return null;
  const meta: LiveRuntimeModelMetadata = {};
  let hasAny = false;
  const ctx = item.context_length ?? item.context_window ?? item.max_prompt_length;
  if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
    meta.contextLength = Math.round(ctx);
    hasAny = true;
  }
  const topProvider = isRecord(item.top_provider) ? item.top_provider : null;
  const maxOut = item.max_output_tokens ?? item.max_completion_tokens ?? topProvider?.max_completion_tokens;
  if (typeof maxOut === "number" && Number.isFinite(maxOut) && maxOut > 0) {
    meta.maxOutput = Math.round(maxOut);
    hasAny = true;
  }
  if (Array.isArray(item.supported_parameters)) {
    const params = item.supported_parameters.map((p: unknown) => String(p).toLowerCase());
    meta.supportsReasoning = params.includes("reasoning") || params.includes("include_reasoning");
    if (!params.includes("temperature")) {
      // OpenRouter supported_parameters 完整列出该模型支持的参数；若含 reasoning 但不含 temperature，代表采样锁定
      if (meta.supportsReasoning) meta.supportsTemperature = false;
    }
    hasAny = true;
  }
  const rawEfforts =
    (isRecord(item.reasoning) && isRecord(item.reasoning.effort) && Array.isArray(item.reasoning.effort.valid)
      ? item.reasoning.effort.valid
      : null) ??
    (Array.isArray(item.think_efforts) ? item.think_efforts : null) ??
    (Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : null);
  if (rawEfforts) {
    const valid = new Set<ReasoningEffortLevel>();
    let hasNone = false;
    for (const entry of rawEfforts) {
      const val = String(isRecord(entry) ? (entry.effort ?? entry.value ?? "") : entry).trim().toLowerCase();
      if (val === "none" || val === "off") hasNone = true;
      else if ((ORDERED_REASONING_EFFORT_LEVELS as readonly string[]).includes(val)) {
        valid.add(val as ReasoningEffortLevel);
      }
    }
    const ordered = ORDERED_REASONING_EFFORT_LEVELS.filter((l) => valid.has(l));
    if (ordered.length > 0) {
      meta.effortLevels = ordered;
      meta.supportsReasoning = true;
      if (hasNone) meta.canDisable = true;
      hasAny = true;
    }
  }
  return hasAny ? meta : null;
}

export function normalizeFetchedModels(providerItem: Provider, raw: any): Model[] {
  const host = hostOfProvider(providerItem);
  const items = providerItem.type === "google" ? raw.models ?? [] : raw.data ?? raw.models ?? [];
  const models = (Array.isArray(items) ? items : [])
    .map((item: any) => {
      const rawId = String(item.id ?? item.name ?? item.model ?? "").trim();
      const modelId = rawId.replace(/^models\//, "");
      if (!modelId) return null;
      const liveMeta = extractLiveModelMetadata(item);
      if (liveMeta && providerItem.id) {
        registerRuntimeModelMetadata(providerItem.id, modelId, liveMeta);
      }
      const displayName = String(item.display_name ?? item.displayName ?? item.name ?? modelId).replace(/^models\//, "");
      const base = model(modelId, displayName || modelId);
      return enrichModel(base, item, { host });
    })
    .filter(Boolean) as Model[];
  const byId = new Map<string, Model>();
  for (const item of models) byId.set(item.modelId, item);
  return [...byId.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
}

export function firstProviderModel(providerItem: Provider, preferredModelId?: string, fetchedModels: Model[] = []) {
  const preferred = preferredModelId?.trim();
  if (preferred && preferred !== "auto") return preferred;
  const configured = providerItem.models.find((item) => item.modelId && item.modelId !== "auto")?.modelId;
  if (configured) return configured;
  const fetched = fetchedModels.find((item) => item.modelId && item.modelId !== "auto")?.modelId;
  if (fetched) return fetched;
  const fallback = providerItem.models.find((item) => item.modelId)?.modelId;
  if (fallback && fallback !== "auto") return fallback;
  throw new Error("No test model is available. Fetch the provider model list or select a model first.");
}

export function providerTestModel(providerItem: Provider, selectedModel: string, fetchedModels: Model[] = []) {
  return (
    providerItem.models.find((item) => item.modelId === selectedModel || item.id === selectedModel)
    ?? fetchedModels.find((item) => item.modelId === selectedModel || item.id === selectedModel)
    ?? model(selectedModel, selectedModel)
  );
}

export function providerTestCorePassed(checks: Array<{ mode: string; ok: boolean }>) {
  const nonStream = checks.find((item) => item.mode === "non_stream");
  const stream = checks.find((item) => item.mode === "stream");
  return nonStream?.ok === true || stream?.ok === true;
}
