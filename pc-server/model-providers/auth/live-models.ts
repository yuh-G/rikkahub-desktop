// model-providers/auth/live-models.ts — 订阅供应商(OAuth)上游动态模型发现与内置目录合并(Issue #71)。
//
// 设计原则:
//   1. 声明式适配器表(OAUTH_LIVE_MODEL_ADAPTERS):仅对具备真实上游模型端点的 flow 声明探测逻辑;
//      无模型端点的 flow(Kimi Code / Claude / Grok / Copilot)及未登录状态维持零网络请求,直返随包目录。
//   2. 安全边界:固定官方受信任域名校验 + redirect:"error",严禁 OAuth Bearer 令牌跨站重定向泄露。
//   3. 并集合并与 ID 稳定:上游动态模型(账号专属/新发布/Work 模型)与随包静态目录按 modelId 求并集,
//      保留既有 Model.id(UUID),会话/助手对模型的引用在刷新后永不失效。
//   4. 零阻断降级:网络异常、上游非 2xx(如部分受限令牌缺 model.read 权限)或空列表时静默回退随包目录,
//      绝不阻断「获取模型列表」与「测试连接」主链路。

import type { OAuthCredential } from "../../../pi/packages/ai/src/auth/types.ts";
import { addLog } from "../../api/logs";
import { fetchWithTimeout } from "../../foundation/net";
import type { Model, OAuthFlowId, Provider } from "../../foundation/types";
import { isRecord, uniqueStrings } from "../../foundation/utils";
import { state } from "../../persistence/json-store";
import { enrichModel, model, normalizeFetchedModels, providerCustomHeaderRecords, textBody } from "../index";
import { bundledModelsFor } from "./catalog";
import { oauthFlowFor } from "./flows";
import { freshSubscriptionCredential } from "./resolve";

export const CODEX_DISCOVERY_ORIGINATOR = "codex_cli_rs";
export const CODEX_DISCOVERY_CLIENT_VERSION = "0.175.0";
export const CODEX_OAUTH_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_DISCOVERY_CLIENT_VERSION}`;
export const OPENAI_CHATGPT_MODELS_URL = "https://api.openai.com/v1/models";

const OAUTH_MODELS_TIMEOUT_MS = 15_000;

const OPENAI_NON_CHAT_MODEL_RE =
  /^(text-embedding-|embedding-|tts-|whisper-|omni-moderation|text-moderation|dall-e-|gpt-image-|chatgpt-image-|sora-|babbage-|davinci-|canary-|ft:)|-(embedding|tts|transcribe|moderation|realtime|audio-preview)\b/i;

export function isOpenAiChatCapableModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  return !OPENAI_NON_CHAT_MODEL_RE.test(trimmed);
}

interface OAuthLiveModelAdapter {
  readonly endpoint: string;
  readonly trustedHost: string;
  buildHeaders(credential: OAuthCredential): Record<string, string>;
  parseModels(raw: unknown, providerItem: Provider): Model[];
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

/** 解析 ChatGPT Codex 通道 `backend-api/codex/models` 响应。
 *  兼容数组形态(models / data / items / 顶层数组)与对象映射形态({ models: { [slug]: entry } });
 *  遵守 visibility 过滤规则(存在显式 "list" 条目时剔除非 "list" 隐藏项,始终剔除 hide/hidden/none)。 */
export function parseCodexLiveModels(raw: unknown): Model[] {
  const candidates: Array<{ fallbackId?: string; priority: number; value: unknown }> = [];
  let seq = 0;
  const push = (value: unknown, fallbackId?: string) => {
    const rawPriority = isRecord(value) && typeof value.priority === "number" && Number.isFinite(value.priority)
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
        byId.set(modelId, enrichModel(model(modelId, modelId)));
      }
      continue;
    }
    if (!isRecord(value)) {
      const modelId = (fallbackId ?? "").trim().replace(/^models\//, "");
      if (modelId && !byId.has(modelId)) {
        byId.set(modelId, enrichModel(model(modelId, modelId)));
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
      (typeof value.name === "string" && value.name.trim() ? value.name.trim().replace(/^models\//, "") : modelId);

    const explicitReasoning =
      value.supports_reasoning_summaries === true ||
      value.reasoning === true ||
      (Array.isArray(value.supported_reasoning_levels) && value.supported_reasoning_levels.length > 0) ||
      (typeof value.default_reasoning_level === "string" && value.default_reasoning_level.trim().length > 0);
    const explicitTools = value.supports_parallel_tool_calls === true || value.supports_tools === true;

    const base = model(modelId, rawDisplay || modelId);
    const seedAbilities = uniqueStrings([
      ...base.abilities,
      ...(explicitReasoning ? ["REASONING"] : []),
      ...(explicitTools ? ["TOOL"] : []),
    ]);
    byId.set(modelId, enrichModel({ ...base, abilities: seedAbilities }, value));
  }

  return [...byId.values()];
}

const OAUTH_LIVE_MODEL_ADAPTERS: Partial<Record<OAuthFlowId, OAuthLiveModelAdapter>> = {
  "openai-codex": {
    endpoint: CODEX_OAUTH_MODELS_URL,
    trustedHost: "chatgpt.com",
    buildHeaders(credential) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${credential.access}`,
        Accept: "application/json",
        originator: CODEX_DISCOVERY_ORIGINATOR,
        version: CODEX_DISCOVERY_CLIENT_VERSION,
      };
      if (typeof credential.accountId === "string" && credential.accountId.trim().length > 0) {
        headers["chatgpt-account-id"] = credential.accountId.trim();
      }
      return headers;
    },
    parseModels(raw) {
      return parseCodexLiveModels(raw);
    },
  },
  "openai-chatgpt": {
    endpoint: OPENAI_CHATGPT_MODELS_URL,
    trustedHost: "api.openai.com",
    buildHeaders(credential) {
      return {
        Authorization: `Bearer ${credential.access}`,
        Accept: "application/json",
      };
    },
    parseModels(raw, providerItem) {
      return normalizeFetchedModels(providerItem, raw).filter((item) => isOpenAiChatCapableModelId(item.modelId));
    },
  },
};

/** 合并上游动态发现模型与随包静态目录:
 *  - 动态模型在前(反映账号实时开放集),随包目录补齐基线;
 *  - Model.id 严格按 existing → bundled → live 顺序继承,确保刷新不换 UUID;
 *  - 显示名优先取上游显式人类可读名,其次取随包精修名;能力与模态位取并集。 */
export function mergeOAuthDiscoveredModels(
  liveModels: readonly Model[],
  bundledModels: readonly Model[],
  existingModels: readonly Model[] = [],
): Model[] {
  const existingById = new Map(existingModels.map((item) => [item.modelId, item]));
  const bundledById = new Map(bundledModels.map((item) => [item.modelId, item]));
  const merged = new Map<string, Model>();

  for (const live of liveModels) {
    const existing = existingById.get(live.modelId);
    const bundled = bundledById.get(live.modelId);
    const displayName =
      live.displayName && live.displayName !== live.modelId
        ? live.displayName
        : bundled && bundled.displayName !== bundled.modelId
          ? bundled.displayName
          : live.displayName || live.modelId;
    merged.set(live.modelId, {
      ...live,
      id: existing?.id ?? bundled?.id ?? live.id,
      displayName,
      abilities: uniqueStrings([...(bundled?.abilities ?? []), ...live.abilities]),
      inputModalities: uniqueStrings([...(bundled?.inputModalities ?? []), ...live.inputModalities]),
      outputModalities: uniqueStrings([...(bundled?.outputModalities ?? []), ...live.outputModalities]),
      tools: existing?.tools?.length ? existing.tools : bundled?.tools?.length ? bundled.tools : live.tools,
    });
  }

  for (const bundled of bundledModels) {
    if (merged.has(bundled.modelId)) continue;
    const existing = existingById.get(bundled.modelId);
    merged.set(bundled.modelId, existing ? { ...bundled, id: existing.id } : bundled);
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

export async function discoverOAuthProviderModels(providerItem: Provider): Promise<{
  endpoint: string;
  models: Model[];
  preview: string;
}> {
  const flow = oauthFlowFor(providerItem);
  const bundled = flow ? bundledModelsFor(flow.id, providerItem.models, providerItem.oauth?.credential) : [];
  const bundledResult = () => ({
    endpoint: `bundled-catalog://${flow?.piProviderId ?? "unknown"}`,
    models: bundled,
    preview: `订阅供应商的模型目录随应用内置(${bundled.length} 个模型),不经上游模型列表接口获取。`,
  });

  if (!flow) return bundledResult();
  const adapter = OAUTH_LIVE_MODEL_ADAPTERS[flow.id];
  if (!adapter || !providerItem.oauth?.credential) {
    return bundledResult();
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(adapter.endpoint);
  } catch {
    return bundledResult();
  }
  if (targetUrl.protocol !== "https:" || targetUrl.hostname !== adapter.trustedHost) {
    return bundledResult();
  }

  let credential: OAuthCredential | null;
  try {
    credential = await resolveDiscoveryCredential(providerItem);
  } catch {
    return bundledResult();
  }
  if (!credential?.access) return bundledResult();

  const headers = adapter.buildHeaders(credential);
  for (const header of providerCustomHeaderRecords(providerItem)) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] ??= String(header.value ?? "");
  }

  const started = Date.now();
  let response: Response;
  try {
    response = await fetchWithTimeout(adapter.endpoint, {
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
      url: adapter.endpoint,
      ok: false,
      status: 0,
      kind: "provider:models",
      durationMs: Date.now() - started,
      method: "GET",
      requestHeaders: headers,
      error: detail,
    });
    return bundledResult();
  }

  let text = "";
  try {
    text = await response.text();
  } catch {
    return bundledResult();
  }

  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url: adapter.endpoint,
    ok: response.ok,
    status: response.status,
    kind: "provider:models",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });

  if (!response.ok || !text.trim()) {
    return bundledResult();
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bundledResult();
  }

  const liveModels = adapter.parseModels(raw, providerItem);
  if (liveModels.length === 0) {
    return bundledResult();
  }

  return {
    endpoint: adapter.endpoint,
    models: mergeOAuthDiscoveredModels(liveModels, bundled, providerItem.models),
    preview: textBody(text),
  };
}
