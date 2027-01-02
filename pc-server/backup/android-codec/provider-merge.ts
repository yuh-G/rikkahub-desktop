// backup/android-codec/provider-merge.ts — 跨端供应商与模型双向白名单编解码器 (修复决策 3、P1-3、D-3、D-4、D-5)
//
// 核心职责（第六章 §6.2.2）：
//   1. 决策 3（Sean AI 公开体验 Key 与 22+2 预置空壳防污染）：
//      - `isUntouchedSeanAiTrialProvider` 精确比对 `SEAN_AI_TRIAL_API_KEY` + 4 个出厂模型 UUID，未改动一律跳过；
//      - 所有 PC 与 APP 内置/推荐供应商未填 Key 且无自定义模型时跳过不导入；
//   2. P1-3（ChatGPT 官方 SIWC & Grok 双轨无损往返）：
//      - `APP → PC`：`type: "chatgpt" | "grok"` 原始行（含 `registration` / `credential`）存入 `sidecar.accountProviders`，
//        携带的模型（保留原 `Model.id` UUID）合入 PC 官方 SIWC `ChatGPT` (`7ff4695a-...`, `openai-chatgpt`) 与 `Grok` (`5ec4bda4-...`, `xai`)；
//      - `PC → APP`：`openai-chatgpt` 输出原生 Android `type: "chatgpt"`（带回旁车 `registration`，`credential: null` 对齐 `withoutChatGPTCredentials`），
//        `xai` 输出原生 Android `type: "grok"`（带回旁车 `credential ?? null`，绝不外泄桌面端自身 OAuth 令牌），
//        其余 PC 独有未用空 OAuth 行（无模型）直接省略；
//   3. D-3（V5 `quotaQuery ↔ balanceOption` 双向桥接）：
//      - `APP → PC` 将 `quotaQuery` 转换为 PC `balanceOption` 供余额刷新，同时在旁车保留完整 `quotaQuery`（含 POST/自定义头）；
//      - `PC → APP` 按子类正向白名单输出 `ProviderSetting`（`openai` / `google` 6 项 Vertex 字段 / `claude` 布尔 `promptCaching`）；
//   4. D-5（`Model` 负向能力/模态墓碑防 `enrichModel` 二次冲刷）：
//      - `APP → PC` 解码模型时计算 `inferred - actual` 自动写入 `disabledAbilities / disabledInputModalities / disabledOutputModalities`；
//      - `PC → APP` 严格按 `Model.kt` 11 字段白名单输出，仅保留 `TEXT | IMAGE` 模态，无效 `contextLength` 省略键名走 Kotlin 默认值。

import type { JsonValue, Model, Provider } from "../../foundation/types";
import { isRecord, uniqueStrings } from "../../foundation/utils";
import { insertListItem } from "../../foundation/list-insert";
import { modelsDevCache } from "../../inference-engine/providers";
import {
  ANDROID_EXTRA_PRESET_PROVIDER_IDS,
  CHATGPT_SIWC_PROVIDER_ID,
  CORE_PROVIDER_IDS,
  GROK_OAUTH_PROVIDER_ID,
  SEAN_AI_PRESET_MODEL_IDS,
  SEAN_AI_PROVIDER_ID,
  SEAN_AI_TRIAL_API_KEY_B64,
  catalogEntryById,
  companionParentIdOfProvider,
  presetIdOfProvider,
} from "../../model-providers/catalog";
import {
  inferInputModalities,
  inferModelAbilities,
  inferOutputModalities,
  providerFromCatalogEntry,
} from "../../model-providers";
import { normalizeUserContextLength, resolveContextWindow } from "../../model-providers/model-limits";
import { hostOfProvider } from "../../model-providers/model-spec";
import { claudePromptCachingEnabled } from "../../model-providers/prompt-cache-defaults";
import { balanceOptionToAndroidQuotaQuery } from "./json-migrator";
import { isValidUuid, toDeterministicUuid } from "./message-codec";
import type { AndroidSidecarData } from "./sidecar-store";

export const SEAN_AI_TRIAL_API_KEY = Buffer.from(SEAN_AI_TRIAL_API_KEY_B64, "base64").toString("utf8");

const ANDROID_DEFAULT_MODEL_CONTEXT_LENGTH = 1_000_000;
const ANDROID_ALLOWED_MODALITIES = new Set(["TEXT", "IMAGE"]);
const ANDROID_ALLOWED_ABILITIES = new Set(["TOOL", "REASONING"]);
const ANDROID_ALLOWED_MODEL_TYPES = new Set(["CHAT", "IMAGE", "EMBEDDING"]);
const ANDROID_ALLOWED_BUILTIN_TOOLS = new Set(["search", "url_context", "image_generation"]);

const ANDROID_ACCOUNT_TO_PC_PRESET_ID: Readonly<Record<string, string>> = {
  chatgpt: CHATGPT_SIWC_PROVIDER_ID,
  grok: GROK_OAUTH_PROVIDER_ID,
};

/**
 * 决策 3：判定 APP 导入条目是否为出厂未改动的 `Sean AI`（仍携带公开体验 Key 或空 Key，且模型未超出 4 个预置体验模型）。
 */
export function isUntouchedSeanAiTrialProvider(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (String(raw.id ?? "").trim().toLowerCase() !== SEAN_AI_PROVIDER_ID) return false;

  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (apiKey !== "" && apiKey !== SEAN_AI_TRIAL_API_KEY) {
    return false;
  }

  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim().replace(/\/+$/, "") : "";
  if (baseUrl !== "" && baseUrl !== "https://api.seanaiai.org/v1") {
    return false;
  }

  if (Array.isArray(raw.customHeaders) && raw.customHeaders.length > 0) {
    return false;
  }

  const models = Array.isArray(raw.models) ? raw.models : [];
  if (models.length > SEAN_AI_PRESET_MODEL_IDS.size) {
    return false;
  }
  for (const m of models) {
    if (!isRecord(m)) return false;
    const mid = typeof m.id === "string" ? m.id.trim().toLowerCase() : "";
    if (!SEAN_AI_PRESET_MODEL_IDS.has(mid)) {
      return false;
    }
  }
  return true;
}

// ── QuotaQuery ↔ balanceOption 双向转换（修复 D-3）──────────────────────────

export function androidQuotaQueryToPcBalanceOption(
  quotaQuery: unknown,
  providerBaseUrl?: string,
): { enabled: boolean; apiPath: string; resultPath: string } | undefined {
  if (!isRecord(quotaQuery)) return undefined;
  const enabled = quotaQuery.enabled === true;
  const method = typeof quotaQuery.method === "string" ? quotaQuery.method.toUpperCase() : "GET";
  const rawUrl = typeof quotaQuery.url === "string" ? quotaQuery.url.trim() : "";
  const resultPath = typeof quotaQuery.resultPath === "string" ? quotaQuery.resultPath.trim() : "";
  if (!rawUrl && !resultPath && !enabled) return undefined;
  // PC balanceOption 仅支持 GET 请求
  if (method !== "GET") return undefined;

  let apiPath = rawUrl;
  if (apiPath.startsWith("{{baseUrl}}")) {
    apiPath = apiPath.slice("{{baseUrl}}".length) || "/credits";
  } else if (providerBaseUrl) {
    const cleanBase = providerBaseUrl.trim().replace(/\/+$/, "");
    if (cleanBase && apiPath.startsWith(`${cleanBase}/`)) {
      apiPath = apiPath.slice(cleanBase.length);
    }
  }
  if (!apiPath) apiPath = "/credits";

  return {
    enabled,
    apiPath,
    resultPath: resultPath || "data.total_usage",
  };
}

function resolveAndroidQuotaQueryOnExport(
  pcProvider: Record<string, unknown>,
  providerType: "openai" | "google" | "claude",
  sidecarProvider?: Record<string, JsonValue>,
): Record<string, unknown> {
  const pcBalance = isRecord(pcProvider.balanceOption) ? pcProvider.balanceOption : null;
  const sidecarQuota = sidecarProvider && isRecord(sidecarProvider.quotaQuery)
    ? (sidecarProvider.quotaQuery as Record<string, unknown>)
    : null;

  if (pcBalance) {
    const built = balanceOptionToAndroidQuotaQuery(pcBalance);
    // 若旁车里原本存有高级字段（如自定义鉴权头），且用户没在 PC 改掉 url/resultPath，保留原 headers
    if (
      sidecarQuota &&
      sidecarQuota.url === built.url &&
      sidecarQuota.resultPath === built.resultPath &&
      sidecarQuota.enabled === built.enabled
    ) {
      return structuredClone(sidecarQuota);
    }
    return built;
  }

  if (sidecarQuota) {
    return structuredClone(sidecarQuota);
  }

  // Android ProviderSetting.kt 各子类默认 quotaQuery
  if (providerType === "google") {
    return {
      enabled: false,
      method: "GET",
      url: "{{baseUrl}}/credits",
      headers: [{ name: "x-goog-api-key", value: "{{apiKey}}" }],
      body: "",
      resultPath: "data.total_usage",
    };
  }
  if (providerType === "claude") {
    return {
      enabled: false,
      method: "GET",
      url: "{{baseUrl}}/credits",
      headers: [{ name: "x-api-key", value: "{{apiKey}}" }],
      body: "",
      resultPath: "data.total_usage",
    };
  }
  return {
    enabled: false,
    method: "GET",
    url: "{{baseUrl}}/credits",
    headers: [{ name: "Authorization", value: "Bearer {{apiKey}}" }],
    body: "",
    resultPath: "data.total_usage",
  };
}

function sanitizeCustomHeadersForAndroid(raw: unknown): Array<{ name: string; value: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ name: string; value: string }> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = typeof item.name === "string"
      ? item.name
      : typeof item.key === "string"
        ? item.key
        : typeof item.first === "string"
          ? item.first
          : "";
    if (!name.trim()) continue;
    const value = typeof item.value === "string"
      ? item.value
      : typeof item.second === "string"
        ? item.second
        : String(item.value ?? "");
    out.push({ name, value });
  }
  return out;
}

function sanitizeCustomBodiesForAndroid(raw: unknown): Array<{ key: string; value: JsonValue }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ key: string; value: JsonValue }> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const key = typeof item.key === "string"
      ? item.key
      : typeof item.name === "string"
        ? item.name
        : "";
    if (!key.trim()) continue;
    out.push({ key, value: (item.value ?? null) as JsonValue });
  }
  return out;
}

// ── PC → APP Model & Provider 正向白名单编码 ──────────────────────────────────

export function encodeModelForAndroid(
  rawModel: unknown,
  sidecar?: AndroidSidecarData | null,
): Record<string, unknown> | null {
  if (!isRecord(rawModel)) return null;
  const modelId = typeof rawModel.modelId === "string" ? rawModel.modelId : "";
  const id = toDeterministicUuid(rawModel.id || modelId);
  const displayName = typeof rawModel.displayName === "string" && rawModel.displayName
    ? rawModel.displayName
    : modelId;
  const rawType = typeof rawModel.type === "string" ? rawModel.type.toUpperCase() : "CHAT";
  const type = ANDROID_ALLOWED_MODEL_TYPES.has(rawType) ? rawType : "CHAT";

  const filterMods = (rawMods: unknown): string[] => {
    if (!Array.isArray(rawMods)) return ["TEXT"];
    const kept = uniqueStrings(
      rawMods
        .map((m) => String(m ?? "").toUpperCase())
        .filter((m) => ANDROID_ALLOWED_MODALITIES.has(m)),
    );
    return kept.length > 0 ? kept : ["TEXT"];
  };

  const abilities = Array.isArray(rawModel.abilities)
    ? uniqueStrings(
        rawModel.abilities
          .map((a) => String(a ?? "").toUpperCase())
          .filter((a) => ANDROID_ALLOWED_ABILITIES.has(a)),
      )
    : [];

  const tools = Array.isArray(rawModel.tools)
    ? uniqueStrings(
        rawModel.tools
          .map((t) => (typeof t === "string" ? t : isRecord(t) && typeof t.type === "string" ? t.type : ""))
          .map((t) => t.trim().toLowerCase())
          .filter((t) => ANDROID_ALLOWED_BUILTIN_TOOLS.has(t)),
      )
    : [];

  const providerOverwrite = isRecord(rawModel.providerOverwrite)
    ? encodeSingleProviderForAndroid(rawModel.providerOverwrite, sidecar, { allowEmptyOAuth: true })
    : null;

  const rawCtx = rawModel.contextLength;
  const validContextLength =
    typeof rawCtx === "number" && Number.isFinite(rawCtx) && Math.round(rawCtx) > 0
      ? Math.round(rawCtx)
      : undefined;

  return {
    id,
    modelId,
    displayName,
    type,
    customHeaders: sanitizeCustomHeadersForAndroid(rawModel.customHeaders),
    customBodies: sanitizeCustomBodiesForAndroid(rawModel.customBodies),
    inputModalities: filterMods(rawModel.inputModalities),
    outputModalities: filterMods(rawModel.outputModalities),
    abilities,
    tools,
    providerOverwrite,
    ...(validContextLength !== undefined ? { contextLength: validContextLength } : {}),
  };
}

function findSidecarAccountByFlow(
  flow: "chatgpt" | "grok",
  pcProviderId: string,
  sidecar?: AndroidSidecarData | null,
): Record<string, JsonValue> | undefined {
  const map = sidecar?.accountProviders;
  if (!map) return undefined;
  if (isRecord(map[pcProviderId]) && String(map[pcProviderId]!.type ?? "").toLowerCase() === flow) {
    return map[pcProviderId];
  }
  for (const entry of Object.values(map)) {
    if (isRecord(entry) && String(entry.type ?? "").toLowerCase() === flow) {
      return entry;
    }
  }
  return undefined;
}

export function encodeSingleProviderForAndroid(
  rawProvider: unknown,
  sidecar?: AndroidSidecarData | null,
  options?: { allowEmptyOAuth?: boolean },
): Record<string, unknown> | null {
  if (!isRecord(rawProvider)) return null;
  const rawId = typeof rawProvider.id === "string" ? rawProvider.id.trim() : "";
  const id = toDeterministicUuid(rawId);
  const oauthFlow = String(
    (isRecord(rawProvider.oauth) ? rawProvider.oauth.flow : undefined) ??
      rawProvider.oauthFlow ??
      "",
  ).trim();
  const hadOAuth =
    rawProvider.authMode === "oauth" ||
    rawProvider.oauth !== undefined ||
    oauthFlow !== "";

  const encodedModels = Array.isArray(rawProvider.models)
    ? rawProvider.models
        .map((m) => encodeModelForAndroid(m, sidecar))
        .filter((m): m is Record<string, unknown> => m !== null)
    : [];
  const customHeaders = sanitizeCustomHeadersForAndroid(rawProvider.customHeaders);

  // 1) 官方 ChatGPT SIWC (openai-chatgpt) ↔ Android ProviderSetting.ChatGPT (type: "chatgpt")
  if (oauthFlow === "openai-chatgpt" || rawId === CHATGPT_SIWC_PROVIDER_ID || String(rawProvider.type) === "chatgpt") {
    const sidecarChatGpt = findSidecarAccountByFlow("chatgpt", rawId, sidecar);
    if (!sidecarChatGpt && encodedModels.length === 0 && !rawProvider.enabled && !options?.allowEmptyOAuth) {
      return null;
    }
    const outId =
      sidecarChatGpt && isValidUuid(sidecarChatGpt.id) ? String(sidecarChatGpt.id) : id;
    const registration =
      sidecarChatGpt && isRecord(sidecarChatGpt.registration)
        ? structuredClone(sidecarChatGpt.registration)
        : null;
    return {
      type: "chatgpt",
      id: outId,
      enabled:
        sidecarChatGpt && typeof sidecarChatGpt.enabled === "boolean"
          ? sidecarChatGpt.enabled
          : Boolean(registration),
      name: typeof rawProvider.name === "string" && rawProvider.name ? rawProvider.name : "ChatGPT",
      models: encodedModels,
      customHeaders:
        customHeaders.length > 0
          ? customHeaders
          : sidecarChatGpt
            ? sanitizeCustomHeadersForAndroid(sidecarChatGpt.customHeaders)
            : [],
      // 对齐 Android BackupManager.kt:50 withoutChatGPTCredentials()：离开设备恒置 credential: null，保留 registration
      credential: null,
      registration,
    };
  }

  // 2) Grok 订阅 (xai) ↔ Android ProviderSetting.Grok (type: "grok")
  if (oauthFlow === "xai" || rawId === GROK_OAUTH_PROVIDER_ID || String(rawProvider.type) === "grok") {
    const sidecarGrok = findSidecarAccountByFlow("grok", rawId, sidecar);
    if (!sidecarGrok && encodedModels.length === 0 && !rawProvider.enabled && !options?.allowEmptyOAuth) {
      return null;
    }
    const outId =
      sidecarGrok && isValidUuid(sidecarGrok.id) ? String(sidecarGrok.id) : id;
    // 仅还原来自手机端备份的旁车 credential；绝不把桌面端自身 OAuth refresh token 写进移动端备份
    const credential =
      sidecarGrok && isRecord(sidecarGrok.credential)
        ? structuredClone(sidecarGrok.credential)
        : null;
    return {
      type: "grok",
      id: outId,
      enabled:
        sidecarGrok && typeof sidecarGrok.enabled === "boolean"
          ? sidecarGrok.enabled
          : Boolean(credential),
      name: typeof rawProvider.name === "string" && rawProvider.name ? rawProvider.name : "Grok",
      models: encodedModels,
      customHeaders:
        customHeaders.length > 0
          ? customHeaders
          : sidecarGrok
            ? sanitizeCustomHeadersForAndroid(sidecarGrok.customHeaders)
            : [],
      credential,
    };
  }

  // 3) 其余 PC 独有 OAuth 订阅行（Codex / Claude Pro / Copilot / Kimi Code）：
  //    无模型空壳直接省略不污染手机；有模型时剥除全部 OAuth 凭据并置 enabled: false 保留模型引用防断链
  if (hadOAuth && encodedModels.length === 0 && !options?.allowEmptyOAuth) {
    return null;
  }

  const rawType = String(rawProvider.type ?? "openai").toLowerCase();
  const providerType: "openai" | "google" | "claude" =
    rawType === "google" || rawType === "claude" ? rawType : "openai";
  const sidecarEntry = sidecar?.accountProviders?.[rawId];
  const quotaQuery = resolveAndroidQuotaQueryOnExport(rawProvider, providerType, sidecarEntry);
  const enabled = hadOAuth ? false : rawProvider.enabled !== false;
  const apiKey = hadOAuth ? "" : typeof rawProvider.apiKey === "string" ? rawProvider.apiKey : "";
  const name = typeof rawProvider.name === "string" && rawProvider.name ? rawProvider.name : "OpenAI";

  if (providerType === "google") {
    return {
      type: "google",
      id,
      enabled,
      name,
      models: encodedModels,
      quotaQuery,
      customHeaders,
      apiKey,
      baseUrl:
        typeof rawProvider.baseUrl === "string" && rawProvider.baseUrl
          ? rawProvider.baseUrl
          : "https://generativelanguage.googleapis.com/v1beta",
      vertexAI: rawProvider.vertexAI === true,
      useServiceAccount: rawProvider.useServiceAccount === true,
      privateKey: typeof rawProvider.privateKey === "string" ? rawProvider.privateKey : "",
      serviceAccountEmail:
        typeof rawProvider.serviceAccountEmail === "string" ? rawProvider.serviceAccountEmail : "",
      location:
        typeof rawProvider.location === "string" && rawProvider.location
          ? rawProvider.location
          : "us-central1",
      projectId: typeof rawProvider.projectId === "string" ? rawProvider.projectId : "",
      useInteractionsApi: rawProvider.useInteractionsApi === true,
    };
  }

  if (providerType === "claude") {
    const promptCaching =
      typeof rawProvider.promptCaching === "boolean"
        ? rawProvider.promptCaching
        : claudePromptCachingEnabled(rawProvider as unknown as Provider);
    const ttl = rawProvider.promptCacheTtl === "1h" ? "1h" : "5m";
    return {
      type: "claude",
      id,
      enabled,
      name,
      models: encodedModels,
      quotaQuery,
      customHeaders,
      apiKey,
      baseUrl:
        typeof rawProvider.baseUrl === "string" && rawProvider.baseUrl
          ? rawProvider.baseUrl
          : "https://api.anthropic.com/v1",
      promptCaching,
      promptCacheTtl: ttl,
    };
  }

  return {
    type: "openai",
    id,
    enabled,
    name,
    models: encodedModels,
    quotaQuery,
    customHeaders,
    apiKey,
    baseUrl:
      typeof rawProvider.baseUrl === "string" && rawProvider.baseUrl
        ? rawProvider.baseUrl
        : "https://api.openai.com/v1",
    chatCompletionsPath:
      typeof rawProvider.chatCompletionsPath === "string" && rawProvider.chatCompletionsPath
        ? rawProvider.chatCompletionsPath
        : "/chat/completions",
    useResponseApi: rawProvider.useResponseApi === true,
    includeHistoryReasoning: rawProvider.includeHistoryReasoning !== false,
    responsesPath:
      typeof rawProvider.responsesPath === "string" && rawProvider.responsesPath
        ? rawProvider.responsesPath
        : "/responses",
  };
}

export function encodeProvidersForAndroid(
  providers: readonly unknown[],
  sidecar?: AndroidSidecarData | null,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  for (const p of providers) {
    const encoded = encodeSingleProviderForAndroid(p, sidecar);
    if (!encoded) continue;
    const id = String(encoded.id);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    out.push(encoded);
  }
  return out;
}

// ── APP → PC 模型墓碑反推与供应商无污染合入 ──────────────────────────────────

export function sanitizeAndroidImportedModelsWithTombstones<
  T extends { type?: unknown; baseUrl?: unknown; models?: unknown },
>(appProvider: T): T {
  if (!Array.isArray(appProvider.models)) return appProvider;
  const host = hostOfProvider({
    baseUrl: typeof appProvider.baseUrl === "string" ? appProvider.baseUrl : "",
  });

  const models = appProvider.models.map((raw) => {
    if (!isRecord(raw)) return raw;
    let modelCopy: Record<string, unknown> = { ...raw };

    // 1) contextLength=1_000_000 出厂默认值还原为自动识别（保留用户显式修改的非默认值及未知模型上的 1M）
    if ("contextLength" in modelCopy) {
      const valid = normalizeUserContextLength(modelCopy.contextLength);
      if (valid == null) {
        delete modelCopy.contextLength;
      } else if (
        valid === ANDROID_DEFAULT_MODEL_CONTEXT_LENGTH &&
        typeof modelCopy.modelId === "string" &&
        modelCopy.modelId.trim()
      ) {
        const auto = resolveContextWindow(
          modelsDevCache,
          appProvider as unknown as Provider,
          modelCopy.modelId,
        ).autoValue;
        if (auto != null) {
          delete modelCopy.contextLength;
        } else {
          modelCopy.contextLength = valid;
        }
      } else {
        modelCopy.contextLength = valid;
      }
    }

    // 2) 反推负向能力与模态墓碑（修复 D-5）：仅当 Android 模型对象显式携带 abilities/inputModalities/outputModalities
    //    且用户在手机端关闭了推断本应开启的 TOOL/REASONING/IMAGE 时，写入墓碑阻止 normalizeState → enrichModel 强行重开
    const modelIdStr = typeof modelCopy.modelId === "string" ? modelCopy.modelId.trim() : "";
    if (modelIdStr) {
      if (Array.isArray(modelCopy.abilities)) {
        const actualAbilities = new Set(
          modelCopy.abilities.map((a) => String(a ?? "").toUpperCase()),
        );
        const inferredAbilities = inferModelAbilities(modelIdStr, {
          catalog: modelsDevCache,
          host,
        });
        const disabledAbilities = inferredAbilities.filter((ab) => !actualAbilities.has(ab));
        if (disabledAbilities.length > 0) {
          modelCopy.disabledAbilities = uniqueStrings([
            ...(Array.isArray(modelCopy.disabledAbilities)
              ? modelCopy.disabledAbilities.map((x) => String(x))
              : []),
            ...disabledAbilities,
          ]);
        }
      }

      if (Array.isArray(modelCopy.inputModalities)) {
        const actualIn = new Set(
          modelCopy.inputModalities.map((m) => String(m ?? "").toUpperCase()),
        );
        const inferredIn = inferInputModalities(modelIdStr, undefined, {
          catalog: modelsDevCache,
          host,
        });
        // Android Modality 只有 TEXT / IMAGE，因此仅对 IMAGE 推导负向意图墓碑（不误杀 AUDIO/VIDEO/DOCUMENT）
        const disabledIn = inferredIn.filter(
          (mod) => mod === "IMAGE" && !actualIn.has("IMAGE"),
        );
        if (disabledIn.length > 0) {
          modelCopy.disabledInputModalities = uniqueStrings([
            ...(Array.isArray(modelCopy.disabledInputModalities)
              ? modelCopy.disabledInputModalities.map((x) => String(x))
              : []),
            ...disabledIn,
          ]);
        }
      }

      if (Array.isArray(modelCopy.outputModalities)) {
        const actualOut = new Set(
          modelCopy.outputModalities.map((m) => String(m ?? "").toUpperCase()),
        );
        const inferredOut = inferOutputModalities(modelIdStr, undefined, {
          catalog: modelsDevCache,
          host,
        });
        const disabledOut = inferredOut.filter(
          (mod) => mod === "IMAGE" && !actualOut.has("IMAGE"),
        );
        if (disabledOut.length > 0) {
          modelCopy.disabledOutputModalities = uniqueStrings([
            ...(Array.isArray(modelCopy.disabledOutputModalities)
              ? modelCopy.disabledOutputModalities.map((x) => String(x))
              : []),
            ...disabledOut,
          ]);
        }
      }
    }

    return modelCopy;
  });

  return { ...appProvider, models };
}

export function mergeAppProvidersIntoPc<
  T extends {
    id: string;
    type?: unknown;
    apiKey?: unknown;
    baseUrl?: unknown;
    models?: unknown;
    presetId?: string;
    oauthFlow?: unknown;
    balanceOption?: unknown;
    quotaQuery?: unknown;
  },
>(
  pcList: T[],
  appList: T[],
  sidecarAccountOut?: Record<string, Record<string, JsonValue>>,
): T[] {
  let result = [...pcList];

  for (const rawAppItem of appList) {
    if (!rawAppItem || typeof rawAppItem.id !== "string" || !rawAppItem.id) continue;

    // 决策 3：出厂未改动的 Sean AI（公开体验 Key）一律视同未配置跳过
    if (isUntouchedSeanAiTrialProvider(rawAppItem)) {
      continue;
    }

    const rawType = String(rawAppItem.type ?? "").toLowerCase();
    const mappedOAuthPresetId = ANDROID_ACCOUNT_TO_PC_PRESET_ID[rawType];

    // 1) ChatGPT (SIWC) / Grok 账号订阅双轨处理
    if (mappedOAuthPresetId) {
      if (sidecarAccountOut) {
        const { models: _dropModels, ...accountMeta } = rawAppItem as unknown as Record<string, JsonValue>;
        // 不在旁车落盘 ChatGPT 的 accessToken/refreshToken，保留 registration；Grok 保留原始行供回导手机
        if (rawType === "chatgpt") {
          accountMeta.credential = null;
        }
        sidecarAccountOut[mappedOAuthPresetId] = structuredClone(accountMeta);
      }

      const presetEntry = catalogEntryById(mappedOAuthPresetId);
      const rawModels = Array.isArray(rawAppItem.models) ? rawAppItem.models : [];
      if (!presetEntry || rawModels.length === 0) continue;

      const sanitizedModels = (
        sanitizeAndroidImportedModelsWithTombstones({
          type: presetEntry.type,
          baseUrl: presetEntry.baseUrl,
          models: rawModels,
        }).models ?? []
      ).filter(
        (m): m is Model =>
          isRecord(m) &&
          typeof m.id === "string" &&
          m.id.trim() !== "" &&
          typeof m.modelId === "string" &&
          m.modelId.trim() !== "",
      );
      if (sanitizedModels.length === 0) continue;

      const targetIdx = result.findIndex((item) => presetIdOfProvider(item as any) === presetEntry.id);
      if (targetIdx >= 0) {
        const existing = result[targetIdx]!;
        const existingModels = Array.isArray(existing.models)
          ? [...(existing.models as Record<string, unknown>[])]
          : [];
        const isSignedIn = (existing as { oauth?: unknown }).oauth != null;
        for (const appModel of sanitizedModels as unknown as Record<string, unknown>[]) {
          if (existingModels.some((m) => isRecord(m) && m.id === appModel.id)) continue;
          if (!isSignedIn) {
            const sameModelIdx = existingModels.findIndex(
              (m) => isRecord(m) && m.modelId === appModel.modelId,
            );
            if (sameModelIdx >= 0) {
              existingModels[sameModelIdx] = {
                ...existingModels[sameModelIdx],
                ...appModel,
                id: appModel.id,
              };
              continue;
            }
          }
          existingModels.push(appModel);
        }
        result[targetIdx] = { ...existing, models: existingModels } as T;
      } else {
        const rawHeaders = (rawAppItem as { customHeaders?: unknown }).customHeaders;
        const created = providerFromCatalogEntry(presetEntry, {
          enabled: false,
          models: sanitizedModels,
          ...(Array.isArray(rawHeaders) && rawHeaders.length > 0
            ? { customHeaders: rawHeaders as JsonValue[] }
            : {}),
        }) as unknown as T;
        result = insertListItem(result, created, {
          getId: (item) => item.id,
          getFamilyKey: (item) => presetIdOfProvider(item as any),
          getCompanionParentKey: (item) => companionParentIdOfProvider(item as any),
          anchorIds: CORE_PROVIDER_IDS,
        });
      }
      continue;
    }

    // 2) API Key 类供应商：桥接 V5 quotaQuery → balanceOption 并保存原始 quotaQuery 到旁车
    const preparedItem: Record<string, unknown> = { ...(rawAppItem as Record<string, unknown>) };
    if (isRecord(preparedItem.quotaQuery)) {
      if (sidecarAccountOut) {
        sidecarAccountOut[rawAppItem.id] = {
          quotaQuery: structuredClone(preparedItem.quotaQuery as Record<string, JsonValue>),
        };
      }
      if (!isRecord(preparedItem.balanceOption)) {
        const bridged = androidQuotaQueryToPcBalanceOption(
          preparedItem.quotaQuery,
          typeof preparedItem.baseUrl === "string" ? preparedItem.baseUrl : undefined,
        );
        if (bridged && (bridged.enabled || bridged.apiPath !== "/credits")) {
          preparedItem.balanceOption = bridged;
        }
      }
      delete preparedItem.quotaQuery;
    }

    const appItem = sanitizeAndroidImportedModelsWithTombstones(preparedItem as T);
    const idx = result.findIndex((item) => item.id === appItem.id);
    if (idx >= 0) {
      if (
        String(appItem.apiKey ?? "").trim() &&
        !String(result[idx]!.apiKey ?? "").trim() &&
        (result[idx] as { oauth?: unknown }).oauth == null
      ) {
        const existingPc = result[idx] as Record<string, unknown>;
        const preserved: Record<string, unknown> = {};
        if (existingPc.usageOption !== undefined) preserved.usageOption = existingPc.usageOption;
        if (existingPc.balanceApiKey !== undefined) preserved.balanceApiKey = existingPc.balanceApiKey;
        result[idx] = { ...appItem, ...preserved } as T;
      }
      continue;
    }

    const isKnownPreset =
      Boolean(catalogEntryById(appItem.id)) || ANDROID_EXTRA_PRESET_PROVIDER_IDS.has(appItem.id);
    const hasKey = String(appItem.apiKey ?? "").trim() !== "";
    const hasModels = Array.isArray(appItem.models) && appItem.models.length > 0;
    if (isKnownPreset && !hasKey && !hasModels) continue;

    result = insertListItem(result, appItem, {
      getId: (item) => item.id,
      getFamilyKey: (item) => presetIdOfProvider(item as any),
      getCompanionParentKey: (item) => companionParentIdOfProvider(item as any),
      anchorIds: CORE_PROVIDER_IDS,
    });
  }

  return result;
}
