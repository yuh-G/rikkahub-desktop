// model-providers/auth/live-models.ts — 6 大 OAuth 订阅供应商上游动态模型发现、协议路由与权威目录合并(Issue #71)。
//
// 设计原则:
//   1. 全订阅覆盖:6 家 OAuth flow(openai-codex / openai-chatgpt / github-copilot / xai / kimi-coding / anthropic)
//      均优先探测上游账号实时可用模型集;未登录态维持零网络请求,直返随包静态目录。
//   2. 安全边界:严格 https: + 受信任官方域名白名单 + redirect:"error",严防 OAuth Bearer 令牌跨站重定向泄露。
//   3. 权威合并与资产零丢失:上游实时发现成功(liveModels 非空)时以上游实时列表为权威模型集(不再把无权访问或已下线的
//      随包静态条目硬拼进尾部),仅借随包目录补齐精修 displayName 与基线能力标签;同时 100% 继承既有 Model.id(UUID)、
//      contextLength、reasoningOverride、customHeaders、customBodies、tools 及用户手动添加(manuallyAdded)的模型。
//   4. 401 单次刷新自愈 + 零阻断降级:本地未达 5 分钟刷新线但服务端已提前吊销时单次强制刷新重试;
//      网络异常、上游 403/5xx(如受限 scope 无列举权限)或空列表时静默回退随包目录,绝不阻断主链路。

import type { OAuthCredential } from "../../../pi/packages/ai/src/auth/types.ts";
import { addLog } from "../../api/logs";
import { fetchWithTimeout } from "../../foundation/net";
import type { Model, OAuthFlowId, Provider, ReasoningEffortLevel } from "../../foundation/types";
import { isRecord, uniqueStrings } from "../../foundation/utils";
import { state } from "../../persistence/json-store";
import {
  enrichModel,
  model,
  normalizeDisabledAbilities,
  normalizeDisabledModalities,
  normalizeFetchedModels,
  providerCustomHeaderRecords,
  textBody,
} from "../index";
import {
  ORDERED_REASONING_EFFORT_LEVELS,
  getActiveModelsCatalog,
  lookupBundledModelEntry,
  lookupCatalogEntry,
  registerRuntimeModelMetadata,
  type LiveRuntimeModelMetadata,
} from "../model-spec";
import {
  bundledModelsFor,
  copilotProviderOverwriteFor,
  normalizeEnterpriseDomain,
  resolveGitHubCopilotBaseUrl,
  type CopilotProtocolKind,
} from "./catalog";
import { oauthFlowFor } from "./flows";
import { forceRefreshSubscriptionCredential, freshSubscriptionCredential } from "./resolve";
import { OAUTH_PROVIDER_SHAPING } from "./shaping";

export const CODEX_DISCOVERY_ORIGINATOR = "codex_cli_rs";
export const CODEX_DISCOVERY_CLIENT_VERSION = "0.177.4";
export const CODEX_OAUTH_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_DISCOVERY_CLIENT_VERSION}`;
export const OPENAI_CHATGPT_MODELS_URL = "https://api.openai.com/v1/models";
export const KIMI_CODING_MODELS_URL = "https://api.kimi.com/coding/v1/models";
export const GROK_CLI_MODELS_URL = "https://cli-chat-proxy.grok.com/v1/models-v2";
export const XAI_OFFICIAL_MODELS_URL = "https://api.x.ai/v1/models";
export const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models";
export const OAUTH_PREVIEW_LIMIT = 16_384;

const OAUTH_MODELS_TIMEOUT_MS = 15_000;
const ANTHROPIC_MAX_MODEL_PAGES = 5;

const OPENAI_NON_CHAT_MODEL_RE =
  /^(text-embedding-|embedding-|tts-|whisper-|omni-moderation|text-moderation|dall-e-|gpt-image-|chatgpt-image-|sora-|babbage-|davinci-|canary-|ft:)|-(embedding|tts|transcribe|moderation|realtime|audio-preview|search-api)\b/i;

const OPENAI_RETIRED_OR_SPECIAL_MODEL_RE =
  /^(gpt-3\.5|gpt-4-0314|gpt-4-0613|gpt-4-32k|gpt-4-1106|gpt-4-0125|gpt-4-turbo-2024|gpt-4-turbo-preview|gpt-4-vision-preview|chatgpt-4o-latest|chat-latest$|computer-use|codex-mini-latest)\b/i;

const GROK_NON_CHAT_MODEL_RE =
  /^(text-embedding-|embedding-|grok-2-image|grok-imagine)|-(image|video|imagine|embedding|tts|whisper)\b/i;

export function isOpenAiChatCapableModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  if (OPENAI_NON_CHAT_MODEL_RE.test(trimmed)) return false;
  if (OPENAI_RETIRED_OR_SPECIAL_MODEL_RE.test(trimmed)) return false;
  return true;
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function positiveFiniteInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  return undefined;
}

function knownCatalogContextWindow(
  flowId: OAuthFlowId,
  host: string,
  modelId: string,
): number | undefined {
  const active = getActiveModelsCatalog();
  if (active) {
    const hit = lookupCatalogEntry(active, host, modelId);
    const catalogCtx = hit?.entry ? positiveFiniteInt((hit.entry as Record<string, unknown>).contextWindow) : undefined;
    const rawLimit = hit?.entry && isRecord((hit.entry as Record<string, unknown>).limit)
      ? positiveFiniteInt(((hit.entry as Record<string, unknown>).limit as Record<string, unknown>).context)
      : undefined;
    if (rawLimit) return rawLimit;
    if (catalogCtx) return catalogCtx;
  }
  return lookupBundledModelEntry({ oauthFlow: flowId }, modelId)?.contextWindow;
}

function parseEffortLevelsList(rawList: unknown): {
  effortLevels: ReasoningEffortLevel[];
  canDisable?: boolean;
} | null {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  const valid = new Set<ReasoningEffortLevel>();
  let hasNone = false;
  for (const item of rawList) {
    const val = String(isRecord(item) ? (item.effort ?? item.level ?? item.value ?? "") : item)
      .trim()
      .toLowerCase();
    if (val === "none" || val === "off") hasNone = true;
    else if (val === "minimal") valid.add("low");
    else if ((ORDERED_REASONING_EFFORT_LEVELS as readonly string[]).includes(val)) {
      valid.add(val as ReasoningEffortLevel);
    }
  }
  const effortLevels = ORDERED_REASONING_EFFORT_LEVELS.filter((lvl) => valid.has(lvl));
  if (effortLevels.length === 0) return null;
  return { effortLevels, ...(hasNone ? { canDisable: true } : {}) };
}

/** 解析 ChatGPT Codex 通道 `backend-api/codex/models` 响应。
 *  兼容数组形态(models / data / items / 顶层数组)与对象映射形态({ models: { [slug]: entry } });
 *  遵守 visibility 过滤规则(存在显式 "list" 条目时剔除非 "list" 隐藏项,始终剔除 hide/hidden/none),
 *  并将 supported_reasoning_levels / 合理 context_window 注册进进程内动态模型事实表。 */
export function parseCodexLiveModels(raw: unknown, providerId?: string): Model[] {
  const candidates: Array<{ fallbackId?: string; priority: number; value: unknown }> = [];
  let seq = 0;
  const push = (value: unknown, fallbackId?: string) => {
    const rawPriority =
      isRecord(value) && typeof value.priority === "number" && Number.isFinite(value.priority)
        ? value.priority
        : Number.MAX_SAFE_INTEGER;
    candidates.push({ fallbackId, priority: rawPriority, value });
    seq += 1;
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) push(entry);
  } else if (isRecord(raw)) {
    const arrayField = Array.isArray(raw.data)
      ? raw.data
      : Array.isArray(raw.models)
        ? raw.models
        : Array.isArray(raw.items)
          ? raw.items
          : null;
    if (arrayField) {
      for (const entry of arrayField) push(entry);
    } else if (isRecord(raw.models)) {
      for (const [key, entry] of Object.entries(raw.models)) push(entry, key);
    }
  }

  if (seq === 0) return [];

  const hasExplicitListVisibility = candidates.some(
    ({ value }) => isRecord(value) && value.visibility === "list",
  );

  const ordered = candidates
    .map((item, idx) => ({ ...item, idx }))
    .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.idx - b.idx));

  const byId = new Map<string, Model>();
  for (const { value, fallbackId } of ordered) {
    if (typeof value === "string") {
      const modelId = value.trim().replace(/^models\//, "");
      if (modelId && !byId.has(modelId)) {
        byId.set(modelId, enrichModel(model(modelId, modelId), undefined, { host: "chatgpt.com" }));
      }
      continue;
    }
    if (!isRecord(value)) {
      const modelId = (fallbackId ?? "").trim().replace(/^models\//, "");
      if (modelId && !byId.has(modelId)) {
        byId.set(modelId, enrichModel(model(modelId, modelId), undefined, { host: "chatgpt.com" }));
      }
      continue;
    }

    const visibility = typeof value.visibility === "string" ? value.visibility.trim().toLowerCase() : "";
    if (visibility === "hide" || visibility === "hidden" || visibility === "none") continue;
    if (hasExplicitListVisibility && visibility.length > 0 && visibility !== "list") continue;

    const rawId = firstNonEmptyString([value.slug, value.id, value.model, value.name, fallbackId]);
    const modelId = (rawId ?? "").replace(/^models\//, "");
    if (!modelId || byId.has(modelId)) continue;

    const rawDisplay =
      firstNonEmptyString([value.display_name, value.displayName, value.title]) ??
      (typeof value.name === "string" && value.name.trim()
        ? value.name.trim().replace(/^models\//, "")
        : modelId);

    const parsedEfforts = parseEffortLevelsList(value.supported_reasoning_levels);
    const explicitReasoning =
      value.supports_reasoning_summaries === true ||
      value.reasoning === true ||
      parsedEfforts != null ||
      (typeof value.default_reasoning_level === "string" && value.default_reasoning_level.trim().length > 0);
    const explicitTools = value.supports_parallel_tool_calls === true || value.supports_tools === true;

    if (providerId) {
      const meta: LiveRuntimeModelMetadata = {};
      let hasMeta = false;
      const reportedCtx = positiveFiniteInt(value.context_window ?? value.context_length ?? value.max_context_tokens);
      const knownCtx = knownCatalogContextWindow("openai-codex", "chatgpt.com", modelId);
      if (reportedCtx && (!knownCtx || reportedCtx >= knownCtx)) {
        meta.contextLength = reportedCtx;
        hasMeta = true;
      }
      const reportedMaxOut = positiveFiniteInt(value.max_output_tokens);
      if (reportedMaxOut) {
        meta.maxOutput = reportedMaxOut;
        hasMeta = true;
      }
      if (parsedEfforts) {
        meta.supportsReasoning = true;
        meta.effortLevels = parsedEfforts.effortLevels;
        if (parsedEfforts.canDisable !== undefined) meta.canDisable = parsedEfforts.canDisable;
        hasMeta = true;
      } else if (explicitReasoning) {
        meta.supportsReasoning = true;
        hasMeta = true;
      }
      if (hasMeta) registerRuntimeModelMetadata(providerId, modelId, meta);
    }

    const base = model(modelId, rawDisplay || modelId);
    const seedAbilities = uniqueStrings([
      ...base.abilities,
      ...(explicitReasoning ? ["REASONING"] : []),
      ...(explicitTools ? ["TOOL"] : []),
    ]);
    byId.set(modelId, enrichModel({ ...base, abilities: seedAbilities }, value, { host: "chatgpt.com" }));
  }

  return [...byId.values()];
}

/** 判定 GitHub Copilot 单个模型的上游协议(三协议分流):
 *  1. 上游 supported_endpoints 明确声明仅 /v1/messages 或仅 /responses 时优先采信;
 *  2. 命中随包 pi github-copilot 目录时沿用上游已验证的 api;
 *  3. 目录外新型号按厂商/家族规则路由:Claude → anthropic-messages;
 *     GPT-5 Codex / GPT-5.4+ / GPT-6+ / Grok / MAI → openai-responses;其余 → openai-completions。 */
export function classifyCopilotModelProtocol(
  modelId: string,
  rawEntry?: Record<string, unknown>,
): CopilotProtocolKind {
  const endpointsRaw = Array.isArray(rawEntry?.supported_endpoints)
    ? (rawEntry.supported_endpoints as unknown[])
        .filter((e): e is string => typeof e === "string")
        .map((e) => e.trim().toLowerCase())
    : [];
  const vendor = typeof rawEntry?.vendor === "string" ? rawEntry.vendor.trim().toLowerCase() : "";
  const isClaude = vendor === "anthropic" || /^claude[-_.]/i.test(modelId);

  if (endpointsRaw.length > 0) {
    const hasMessages = endpointsRaw.some((e) => e === "/v1/messages" || e.endsWith("/messages"));
    const hasResponses = endpointsRaw.some((e) => e === "/responses" || e.endsWith("/responses"));
    const hasChat = endpointsRaw.some((e) => e === "/chat/completions" || e.endsWith("/chat/completions"));
    if (hasMessages && (!hasChat || isClaude)) return "anthropic-messages";
    if (hasResponses && !hasChat) return "openai-responses";
  }

  const bundled = lookupBundledModelEntry({ oauthFlow: "github-copilot" }, modelId);
  if (
    bundled?.api === "anthropic-messages" ||
    bundled?.api === "openai-responses" ||
    bundled?.api === "openai-completions"
  ) {
    return bundled.api;
  }

  if (isClaude) return "anthropic-messages";
  if (/^(gpt-5(?:\.\d+)?-codex|gpt-5\.(?:[4-9]|\d{2,})\b|gpt-[6-9](?:\.\d+)?\b|grok-|mai-)/i.test(modelId)) {
    return "openai-responses";
  }
  return "openai-completions";
}

/** 解析 GitHub Copilot `GET {proxyHost}/models` 响应,过滤非对话与策略禁用项并注入三协议 providerOverwrite。 */
export function parseCopilotLiveModels(
  raw: unknown,
  providerItem: Provider,
  copilotBaseUrl: string,
): Model[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.data)
      ? raw.data
      : isRecord(raw) && Array.isArray(raw.models)
        ? raw.models
        : [];
  if (list.length === 0) return [];

  const byId = new Map<string, Model>();
  let host = "api.individual.githubcopilot.com";
  try {
    host = new URL(copilotBaseUrl).hostname;
  } catch {
    // keep default
  }

  for (const rawEntry of list) {
    if (!isRecord(rawEntry)) continue;
    const modelId = firstNonEmptyString([rawEntry.id, rawEntry.model, rawEntry.slug, rawEntry.name])?.replace(
      /^models\//,
      "",
    );
    if (!modelId || byId.has(modelId)) continue;

    // 过滤企业/组织显式禁用的模型(Individual 账号无 policy 字段或 state !== "disabled" 均保留)。
    const policy = isRecord(rawEntry.policy) ? rawEntry.policy : undefined;
    if (typeof policy?.state === "string" && policy.state.trim().toLowerCase() === "disabled") {
      continue;
    }

    const capabilities = isRecord(rawEntry.capabilities) ? rawEntry.capabilities : undefined;
    const capType = typeof capabilities?.type === "string" ? capabilities.type.trim().toLowerCase() : "";
    if (capType && capType !== "chat") continue;
    if (/^(text-embedding-|embedding-)|-embedding\b/i.test(modelId)) continue;

    const supports = isRecord(capabilities?.supports) ? capabilities.supports : undefined;
    const limits = isRecord(capabilities?.limits) ? capabilities.limits : undefined;

    const displayName =
      firstNonEmptyString([rawEntry.name, rawEntry.display_name, rawEntry.displayName]) ?? modelId;

    const explicitVision = supports?.vision === true;
    const explicitTools = supports?.tool_calls === true;
    const explicitReasoning =
      supports?.thinking === true ||
      (typeof supports?.max_thinking_budget === "number" && supports.max_thinking_budget > 0) ||
      (typeof supports?.min_thinking_budget === "number" && supports.min_thinking_budget > 0);

    if (providerItem.id) {
      const meta: LiveRuntimeModelMetadata = {};
      let hasMeta = false;
      const reportedCtx = positiveFiniteInt(
        limits?.max_context_window_tokens ?? limits?.max_prompt_tokens ?? rawEntry.context_window,
      );
      const knownCtx = knownCatalogContextWindow("github-copilot", host, modelId);
      if (reportedCtx && (!knownCtx || reportedCtx >= knownCtx)) {
        meta.contextLength = reportedCtx;
        hasMeta = true;
      }
      const reportedMaxOut = positiveFiniteInt(limits?.max_output_tokens);
      if (reportedMaxOut) {
        meta.maxOutput = reportedMaxOut;
        hasMeta = true;
      }
      if (explicitReasoning) {
        meta.supportsReasoning = true;
        hasMeta = true;
      }
      if (hasMeta) registerRuntimeModelMetadata(providerItem.id, modelId, meta);
    }

    const protocol = classifyCopilotModelProtocol(modelId, rawEntry);
    const overwrite = copilotProviderOverwriteFor(protocol, copilotBaseUrl);
    const base = model(modelId, displayName);
    const enriched = enrichModel(
      {
        ...base,
        abilities: uniqueStrings([
          ...base.abilities,
          ...(explicitReasoning ? ["REASONING"] : []),
          ...(explicitTools ? ["TOOL"] : []),
        ]),
        inputModalities: uniqueStrings([
          ...base.inputModalities,
          ...(explicitVision ? ["IMAGE"] : []),
        ]),
      },
      rawEntry,
      { host },
    );
    byId.set(modelId, overwrite ? { ...enriched, providerOverwrite: overwrite } : enriched);
  }

  return [...byId.values()];
}

function isGrokChatCapableEntry(modelId: string, rawEntry?: Record<string, unknown>): boolean {
  if (!modelId || GROK_NON_CHAT_MODEL_RE.test(modelId)) return false;
  if (rawEntry) {
    const outMods = Array.isArray(rawEntry.output_modalities)
      ? rawEntry.output_modalities
      : Array.isArray(rawEntry.outputModalities)
        ? rawEntry.outputModalities
        : null;
    if (outMods && outMods.length > 0) {
      const hasText = outMods.some((m) => String(m).trim().toLowerCase() === "text");
      if (!hasText) return false;
    }
  }
  return true;
}

/** 解析 Grok / xAI(`models-v2` 与 `/v1/models`)响应,过滤生图/生视频模型并登记上下文窗口元数据。 */
export function parseGrokLiveModels(raw: unknown, providerItem: Provider): Model[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.models)
      ? raw.models
      : isRecord(raw) && Array.isArray(raw.data)
        ? raw.data
        : isRecord(raw) && Array.isArray(raw.language_models)
          ? raw.language_models
          : [];
  if (list.length === 0) return [];

  const byId = new Map<string, Model>();
  for (const rawEntry of list) {
    if (typeof rawEntry === "string") {
      const modelId = rawEntry.trim().replace(/^models\//, "");
      if (isGrokChatCapableEntry(modelId) && !byId.has(modelId)) {
        byId.set(modelId, enrichModel(model(modelId, modelId), undefined, { host: "api.x.ai" }));
      }
      continue;
    }
    if (!isRecord(rawEntry)) continue;
    const modelId = firstNonEmptyString([rawEntry.id, rawEntry.model_id, rawEntry.model, rawEntry.name])?.replace(
      /^models\//,
      "",
    );
    if (!modelId || !isGrokChatCapableEntry(modelId, rawEntry) || byId.has(modelId)) continue;

    const displayName =
      firstNonEmptyString([rawEntry.display_name, rawEntry.displayName, rawEntry.title, rawEntry.name]) ??
      modelId;
    const reportedCtx = positiveFiniteInt(
      rawEntry.max_prompt_length ?? rawEntry.context_length ?? rawEntry.context_window,
    );
    if (providerItem.id && reportedCtx) {
      const knownCtx = knownCatalogContextWindow("xai", "api.x.ai", modelId);
      if (!knownCtx || reportedCtx >= knownCtx) {
        registerRuntimeModelMetadata(providerItem.id, modelId, { contextLength: reportedCtx });
      }
    }
    const inMods = Array.isArray(rawEntry.input_modalities) ? rawEntry.input_modalities : [];
    const explicitVision = inMods.some((m) => String(m).trim().toLowerCase() === "image");
    const base = model(modelId, displayName.replace(/^models\//, ""));
    byId.set(
      modelId,
      enrichModel(
        {
          ...base,
          inputModalities: uniqueStrings([...base.inputModalities, ...(explicitVision ? ["IMAGE"] : [])]),
        },
        rawEntry,
        { host: "api.x.ai" },
      ),
    );
  }
  return [...byId.values()];
}

/** 解析 Kimi Code `/coding/v1/models` 响应,保留上游排序顺序并写入动态挡位/窗口元数据。 */
export function parseKimiCodingLiveModels(raw: unknown, providerItem: Provider): Model[] {
  const items = isRecord(raw) ? (Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : []) : Array.isArray(raw) ? raw : [];
  const normalized = normalizeFetchedModels(
    { ...providerItem, baseUrl: "https://api.kimi.com/coding" },
    { data: items },
  );
  if (!Array.isArray(items) || items.length === 0) return normalized;
  const byId = new Map(normalized.map((item) => [item.modelId, item]));
  const ordered: Model[] = [];
  for (const item of items) {
    const rawId = isRecord(item) ? String(item.id ?? item.model ?? item.name ?? "").trim().replace(/^models\//, "") : "";
    const hit = rawId ? byId.get(rawId) : undefined;
    if (hit) {
      ordered.push(hit);
      byId.delete(rawId);
    }
  }
  for (const rest of byId.values()) ordered.push(rest);
  return ordered;
}

/** 合并上游动态发现模型与随包静态目录:
 *  - 当 liveModels 非空时:以上游实时列表为权威模型集(不再把无权访问或已下线的随包静态模型硬拼到尾部),
 *    仅用 bundled 补齐精修 displayName 与保底能力标签;
 *  - 100% 继承用户在 existingModels 中的自定义资产:Model.id(UUID 永不改变)、contextLength、
 *    reasoningOverride、customHeaders、customBodies、tools,以及用户手动添加(manuallyAdded:true)的模型;
 *  - 当 liveModels 为空时:回退 bundledModels(同样继承 existing UUID 与自定义配置)。 */
export function mergeOAuthDiscoveredModels(
  liveModels: readonly Model[],
  bundledModels: readonly Model[],
  existingModels: readonly Model[] = [],
): Model[] {
  const existingById = new Map(existingModels.map((item) => [item.modelId, item]));
  const bundledById = new Map(bundledModels.map((item) => [item.modelId, item]));
  const merged = new Map<string, Model>();

  const inheritExistingCustomizations = (target: Model, existing?: Model, bundled?: Model): Model => {
    const providerOverwrite =
      target.providerOverwrite ?? bundled?.providerOverwrite ?? existing?.providerOverwrite;
    const disabledAbilities = normalizeDisabledAbilities(existing?.disabledAbilities);
    const disabledSet = new Set(disabledAbilities ?? []);
    const filteredAbilities = (target.abilities ?? []).filter(
      (ability) => !disabledSet.has(ability.toUpperCase()),
    );
    const disabledInputModalities = normalizeDisabledModalities(existing?.disabledInputModalities);
    const disabledInSet = new Set(disabledInputModalities ?? []);
    const filteredInputModalities = (target.inputModalities ?? ["TEXT"]).filter(
      (m) => !disabledInSet.has(m.toUpperCase()),
    );
    const disabledOutputModalities = normalizeDisabledModalities(existing?.disabledOutputModalities);
    const disabledOutSet = new Set(disabledOutputModalities ?? []);
    const filteredOutputModalities = (target.outputModalities ?? ["TEXT"]).filter(
      (m) => !disabledOutSet.has(m.toUpperCase()),
    );
    return {
      ...target,
      abilities: filteredAbilities,
      inputModalities: filteredInputModalities.length > 0 ? filteredInputModalities : ["TEXT"],
      outputModalities: filteredOutputModalities.length > 0 ? filteredOutputModalities : ["TEXT"],
      id: existing?.id ?? bundled?.id ?? target.id,
      ...(existing?.contextLength !== undefined ? { contextLength: existing.contextLength } : {}),
      ...(existing?.reasoningOverride ? { reasoningOverride: existing.reasoningOverride } : {}),
      ...(disabledAbilities ? { disabledAbilities } : {}),
      ...(disabledInputModalities ? { disabledInputModalities } : {}),
      ...(disabledOutputModalities ? { disabledOutputModalities } : {}),
      ...(existing?.customHeaders?.length ? { customHeaders: existing.customHeaders } : {}),
      ...(existing?.customBodies?.length ? { customBodies: existing.customBodies } : {}),
      tools: existing?.tools?.length
        ? existing.tools
        : bundled?.tools?.length
          ? bundled.tools
          : target.tools,
      ...(providerOverwrite ? { providerOverwrite } : {}),
      ...(existing?.manuallyAdded ? { manuallyAdded: true } : {}),
    };
  };

  if (liveModels.length === 0) {
    for (const bundled of bundledModels) {
      const existing = existingById.get(bundled.modelId);
      merged.set(bundled.modelId, inheritExistingCustomizations(bundled, existing, bundled));
    }
    for (const existing of existingModels) {
      if (existing.manuallyAdded && !merged.has(existing.modelId)) {
        merged.set(existing.modelId, existing);
      }
    }
    return [...merged.values()];
  }

  for (const live of liveModels) {
    const existing = existingById.get(live.modelId);
    const bundled = bundledById.get(live.modelId);
    const displayName =
      live.displayName && live.displayName !== live.modelId
        ? live.displayName
        : bundled && bundled.displayName !== bundled.modelId
          ? bundled.displayName
          : existing?.displayName && existing.displayName !== live.modelId
            ? existing.displayName
            : live.displayName || live.modelId;
    const combined: Model = {
      ...live,
      displayName,
      abilities: uniqueStrings([...(bundled?.abilities ?? []), ...live.abilities]),
      inputModalities: uniqueStrings([...(bundled?.inputModalities ?? []), ...live.inputModalities]),
      outputModalities: uniqueStrings([...(bundled?.outputModalities ?? []), ...live.outputModalities]),
    };
    merged.set(live.modelId, inheritExistingCustomizations(combined, existing, bundled));
  }

  for (const existing of existingModels) {
    if (existing.manuallyAdded && !merged.has(existing.modelId)) {
      merged.set(existing.modelId, existing);
    }
  }

  return [...merged.values()];
}

async function resolveDiscoveryCredential(providerItem: Provider): Promise<OAuthCredential | null> {
  const raw = providerItem.oauth?.credential;
  if (!isRecord(raw)) return null;
  const rawAccess = typeof raw.access === "string" ? raw.access.trim() : "";
  const rawRefresh = typeof raw.refresh === "string" ? raw.refresh.trim() : "";
  if (!rawAccess && !rawRefresh) return null;

  const storedRow = state?.settings?.providers?.find((item) => item.id === providerItem.id);
  if (storedRow?.oauth?.credential) {
    return await freshSubscriptionCredential(providerItem);
  }
  if (!rawAccess) return null;
  return raw as unknown as OAuthCredential;
}

function isTrustedHttpsUrl(urlStr: string, hostAllowed: (host: string) => boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return hostAllowed(parsed.hostname.toLowerCase());
}

interface DiscoveryCredentialBox {
  current: OAuthCredential;
  refreshedOnce: boolean;
}

interface SingleEndpointResponse {
  ok: boolean;
  status: number;
  text: string;
  json: unknown;
}

async function fetchDiscoveryEndpoint(
  providerItem: Provider,
  credBox: DiscoveryCredentialBox,
  endpoint: string,
  hostAllowed: (host: string) => boolean,
  buildHeaders: (cred: OAuthCredential) => Record<string, string>,
): Promise<SingleEndpointResponse | null> {
  if (!isTrustedHttpsUrl(endpoint, hostAllowed)) return null;

  const makeHeaders = (cred: OAuthCredential): Record<string, string> => {
    const headers = buildHeaders(cred);
    for (const header of providerCustomHeaderRecords(providerItem)) {
      const name = String(header.name ?? header.key ?? "").trim();
      if (name) headers[name] ??= String(header.value ?? "");
    }
    return headers;
  };

  const executeOnce = async (headers: Record<string, string>): Promise<Response | null> => {
    const started = Date.now();
    try {
      return await fetchWithTimeout(endpoint, {
        method: "GET",
        headers,
        redirect: "error",
        timeoutMs: OAUTH_MODELS_TIMEOUT_MS,
      });
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: false,
        status: 0,
        kind: "provider:models",
        durationMs: Date.now() - started,
        method: "GET",
        requestHeaders: headers,
        error: textBody(detail, OAUTH_PREVIEW_LIMIT),
      });
      return null;
    }
  };

  const started = Date.now();
  const failedToken = credBox.current.access;
  let headers = makeHeaders(credBox.current);
  let response = await executeOnce(headers);
  if (!response) return null;

  // 本地 expires 未进 5 分钟窗口但上游已提前吊销/轮换令牌时:强制单次刷新并重试一次。
  const hasStoredRow = Boolean(state?.settings?.providers?.some((item) => item.id === providerItem.id && item.oauth));
  if (response.status === 401 && !credBox.refreshedOnce && hasStoredRow) {
    response.body?.cancel().catch(() => {});
    credBox.refreshedOnce = true;
    try {
      const refreshed = await forceRefreshSubscriptionCredential(providerItem, {
        failedAccessToken: failedToken,
      });
      if (refreshed?.access) {
        credBox.current = refreshed;
        headers = makeHeaders(refreshed);
        const retryResponse = await executeOnce(headers);
        if (!retryResponse) return null;
        response = retryResponse;
      }
    } catch {
      // 刷新失败保持回退随包目录,绝不抛错阻断模型拉取/连通性测试。
      return null;
    }
  }

  let text = "";
  try {
    text = await response.text();
  } catch {
    return null;
  }

  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url: endpoint,
    ok: response.ok,
    status: response.status,
    kind: "provider:models",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: textBody(text, OAUTH_PREVIEW_LIMIT),
    error: response.ok ? undefined : textBody(text, OAUTH_PREVIEW_LIMIT),
  });

  if (!response.ok || !text.trim()) {
    return { ok: false, status: response.status, text, json: null };
  }
  try {
    return { ok: true, status: response.status, text, json: JSON.parse(text) };
  } catch {
    return { ok: false, status: response.status, text, json: null };
  }
}

async function discoverAnthropicPaginatedModels(
  providerItem: Provider,
  credBox: DiscoveryCredentialBox,
): Promise<{ endpoint: string; models: Model[]; preview: string } | null> {
  const allItems: unknown[] = [];
  let afterId: string | undefined;
  let firstPreview = "";

  for (let page = 0; page < ANTHROPIC_MAX_MODEL_PAGES; page += 1) {
    const query = afterId
      ? `?limit=1000&after_id=${encodeURIComponent(afterId)}`
      : "?limit=1000";
    const url = `${ANTHROPIC_MODELS_URL}${query}`;
    const res = await fetchDiscoveryEndpoint(
      providerItem,
      credBox,
      url,
      (host) => host === "api.anthropic.com",
      (cred) => ({
        Authorization: `Bearer ${cred.access}`,
        Accept: "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
      }),
    );
    if (!res?.ok || !isRecord(res.json)) {
      return page === 0 ? null : {
        endpoint: ANTHROPIC_MODELS_URL,
        models: normalizeFetchedModels({ ...providerItem, baseUrl: "https://api.anthropic.com/v1" }, { data: allItems }),
        preview: textBody(firstPreview, OAUTH_PREVIEW_LIMIT),
      };
    }
    if (page === 0) firstPreview = res.text;
    const pageData = Array.isArray(res.json.data) ? res.json.data : [];
    allItems.push(...pageData);
    const hasMore = res.json.has_more === true;
    const lastId = typeof res.json.last_id === "string" ? res.json.last_id.trim() : "";
    if (!hasMore || !lastId || pageData.length === 0) break;
    afterId = lastId;
  }

  const models = normalizeFetchedModels(
    { ...providerItem, baseUrl: "https://api.anthropic.com/v1" },
    { data: allItems },
  );
  if (models.length === 0) return null;
  return {
    endpoint: ANTHROPIC_MODELS_URL,
    models,
    preview: textBody(firstPreview, OAUTH_PREVIEW_LIMIT),
  };
}

export async function discoverOAuthProviderModels(providerItem: Provider): Promise<{
  endpoint: string;
  models: Model[];
  preview: string;
}> {
  const flow = oauthFlowFor(providerItem);
  const bundled = flow
    ? bundledModelsFor(flow.id, providerItem.models, providerItem.oauth?.credential)
    : [];
  const bundledResult = () => ({
    endpoint: `bundled-catalog://${flow?.piProviderId ?? "unknown"}`,
    models: mergeOAuthDiscoveredModels([], bundled, providerItem.models),
    preview: `订阅供应商的模型目录随应用内置(${bundled.length} 个模型),作为离线或未开放列表接口时的基线目录。`,
  });

  if (!flow || !providerItem.oauth?.credential) {
    return bundledResult();
  }

  let credential: OAuthCredential | null;
  try {
    credential = await resolveDiscoveryCredential(providerItem);
  } catch {
    return bundledResult();
  }
  if (!credential?.access) return bundledResult();

  const credBox: DiscoveryCredentialBox = { current: credential, refreshedOnce: false };

  switch (flow.id) {
    case "openai-codex": {
      const res = await fetchDiscoveryEndpoint(
        providerItem,
        credBox,
        CODEX_OAUTH_MODELS_URL,
        (host) => host === "chatgpt.com",
        (cred) => {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${cred.access}`,
            Accept: "application/json",
            originator: CODEX_DISCOVERY_ORIGINATOR,
            version: CODEX_DISCOVERY_CLIENT_VERSION,
          };
          if (typeof cred.accountId === "string" && cred.accountId.trim()) {
            headers["chatgpt-account-id"] = cred.accountId.trim();
          }
          return headers;
        },
      );
      if (!res?.ok) return bundledResult();
      const liveModels = parseCodexLiveModels(res.json, providerItem.id);
      if (liveModels.length === 0) return bundledResult();
      return {
        endpoint: CODEX_OAUTH_MODELS_URL,
        models: mergeOAuthDiscoveredModels(liveModels, bundled, providerItem.models),
        preview: textBody(res.text, OAUTH_PREVIEW_LIMIT),
      };
    }

    case "openai-chatgpt": {
      const res = await fetchDiscoveryEndpoint(
        providerItem,
        credBox,
        OPENAI_CHATGPT_MODELS_URL,
        (host) => host === "api.openai.com",
        (cred) => ({
          Authorization: `Bearer ${cred.access}`,
          Accept: "application/json",
        }),
      );
      if (!res?.ok) return bundledResult();
      const liveModels = normalizeFetchedModels(providerItem, res.json).filter((item) =>
        isOpenAiChatCapableModelId(item.modelId),
      );
      if (liveModels.length === 0) return bundledResult();
      return {
        endpoint: OPENAI_CHATGPT_MODELS_URL,
        models: mergeOAuthDiscoveredModels(liveModels, bundled, providerItem.models),
        preview: textBody(res.text, OAUTH_PREVIEW_LIMIT),
      };
    }

    case "github-copilot": {
      const resolveCopilotTarget = (cred: OAuthCredential) => {
        const credRecord = cred as unknown as Record<string, unknown>;
        const baseUrl = resolveGitHubCopilotBaseUrl(credRecord);
        const enterpriseRaw =
          (typeof credRecord.enterpriseUrl === "string" ? credRecord.enterpriseUrl : "") ||
          (typeof credRecord.enterpriseDomain === "string" ? credRecord.enterpriseDomain : "");
        const enterpriseDomain = normalizeEnterpriseDomain(enterpriseRaw);
        const hostAllowed = (host: string) =>
          (host.endsWith(".githubcopilot.com") && host !== "githubcopilot.com") ||
          (enterpriseDomain != null && host === `copilot-api.${enterpriseDomain}`);
        return { baseUrl, endpoint: `${baseUrl}/models`, hostAllowed };
      };
      const initialTarget = resolveCopilotTarget(credBox.current);
      const res = await fetchDiscoveryEndpoint(
        providerItem,
        credBox,
        initialTarget.endpoint,
        initialTarget.hostAllowed,
        (cred) => ({
          ...(OAUTH_PROVIDER_SHAPING["github-copilot"]?.ensureHeaders ?? {}),
          Authorization: `Bearer ${cred.access}`,
          Accept: "application/json",
        }),
      );
      if (!res?.ok) return bundledResult();
      const finalBaseUrl = resolveGitHubCopilotBaseUrl(
        credBox.current as unknown as Record<string, unknown>,
      );
      const liveModels = parseCopilotLiveModels(res.json, providerItem, finalBaseUrl);
      if (liveModels.length === 0) return bundledResult();
      const refreshedBundled = bundledModelsFor(
        "github-copilot",
        providerItem.models,
        credBox.current as unknown as Record<string, unknown>,
      );
      return {
        endpoint: initialTarget.endpoint,
        models: mergeOAuthDiscoveredModels(liveModels, refreshedBundled, providerItem.models),
        preview: textBody(res.text, OAUTH_PREVIEW_LIMIT),
      };
    }

    case "xai": {
      const [cliRes, xaiRes] = await Promise.all([
        fetchDiscoveryEndpoint(
          providerItem,
          credBox,
          GROK_CLI_MODELS_URL,
          (host) => host === "cli-chat-proxy.grok.com",
          (cred) => ({
            Authorization: `Bearer ${cred.access}`,
            Accept: "application/json",
            "X-XAI-Token-Auth": "xai-grok-cli",
          }),
        ),
        fetchDiscoveryEndpoint(
          providerItem,
          credBox,
          XAI_OFFICIAL_MODELS_URL,
          (host) => host === "api.x.ai",
          (cred) => ({
            Authorization: `Bearer ${cred.access}`,
            Accept: "application/json",
          }),
        ),
      ]);
      const mergedLive = new Map<string, Model>();
      for (const item of cliRes?.ok ? parseGrokLiveModels(cliRes.json, providerItem) : []) {
        mergedLive.set(item.modelId, item);
      }
      for (const item of xaiRes?.ok ? parseGrokLiveModels(xaiRes.json, providerItem) : []) {
        if (!mergedLive.has(item.modelId)) mergedLive.set(item.modelId, item);
      }
      const liveModels = [...mergedLive.values()];
      if (liveModels.length === 0) return bundledResult();
      const usedEndpoints = [
        ...(cliRes?.ok ? [GROK_CLI_MODELS_URL] : []),
        ...(xaiRes?.ok ? [XAI_OFFICIAL_MODELS_URL] : []),
      ];
      const previewSource = cliRes?.ok ? cliRes.text : xaiRes?.text ?? "";
      return {
        endpoint: usedEndpoints.join(" + ") || GROK_CLI_MODELS_URL,
        models: mergeOAuthDiscoveredModels(liveModels, bundled, providerItem.models),
        preview: textBody(previewSource, OAUTH_PREVIEW_LIMIT),
      };
    }

    case "kimi-coding": {
      const res = await fetchDiscoveryEndpoint(
        providerItem,
        credBox,
        KIMI_CODING_MODELS_URL,
        (host) => host === "api.kimi.com",
        (cred) => ({
          Authorization: `Bearer ${cred.access}`,
          Accept: "application/json",
          "User-Agent": "KimiCLI/1.0",
          "X-Msh-Platform": "rikkahub_pc",
        }),
      );
      if (!res?.ok) return bundledResult();
      const liveModels = parseKimiCodingLiveModels(res.json, providerItem);
      if (liveModels.length === 0) return bundledResult();
      return {
        endpoint: KIMI_CODING_MODELS_URL,
        models: mergeOAuthDiscoveredModels(liveModels, bundled, providerItem.models),
        preview: textBody(res.text, OAUTH_PREVIEW_LIMIT),
      };
    }

    case "anthropic": {
      const discovered = await discoverAnthropicPaginatedModels(providerItem, credBox);
      if (!discovered || discovered.models.length === 0) return bundledResult();
      return {
        endpoint: discovered.endpoint,
        models: mergeOAuthDiscoveredModels(discovered.models, bundled, providerItem.models),
        preview: discovered.preview,
      };
    }

    default:
      return bundledResult();
  }
}
