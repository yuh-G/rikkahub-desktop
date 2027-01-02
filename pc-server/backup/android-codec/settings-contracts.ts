// backup/android-codec/settings-contracts.ts — 编译期穷举 Settings 双向契约与子模型正向白名单编解码器
//
// 核心职责（第六章 §6.1~§6.2，修复 P0-2、P0-3、P1-3、P1-7、D-1、D-2、D-4）：
//   1. 编译期穷举门禁：`SETTINGS_FIELD_CONTRACTS: { [K in keyof Settings]: TopLevelFieldPolicy<K> }`
//      覆盖 PC `Settings` 全部 57 项字段，未来新增字段漏配备份策略则 `tsc` 直接报错；
//   2. Android 全字段注册表：`ANDROID_SETTINGS_PROPERTY_REGISTRY`（55 项）与
//      `ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY`（44 项），由 `android-contract-sync.test.ts`
//      直接解析 `Settings.kt` 源码机械核对（含可空性 `?`）；
//   3. 子模型正向白名单输出（彻底取代旧 200 行 `rewriteAvatarsInSettings(settings: any)` 黑名单打地鼠）：
//      - `Assistant`：**强制不输出 `allowConversationPromptInjection`**（根除 D-1 `PreferenceStoreV4Migration` 清空世界书炸弹）、
//        `chatModelId` 非法置 `null`、`reasoningLevel` 转小写并校验 7 枚举、过滤插件源 MCP、6 项 Android 独有字段旁车保真；
//      - `Lorebook` & `ModeInjection`：`role` 强制小写 `"user" | "assistant"`（根治 P0-2）；
//      - `DisplaySetting`：`sendOnEnter` 与 `chatFontFamily / chatCustomFont*` 双端人体工学隔离（根治 P1-7），
//        剥离 22 项 PC-only 显示字段，还原 23 项 Android 显示开关；
//      - `McpServerConfig`、`SearchServices`、`TTS`（13 类）、`ASR`（6 类，HTTP 子类绝不写冗余 `websocketUrl`）；
//      - 顶层 UUID 精确区分 `UUID_NULLABLE`（`selectedASRProviderId`、`memoryModelId` 非法置 `null`）与
//        `UUID_REQUIRED_FALLBACK`（`chatModelId/fastModelId/translateModeId/ocrModelId/imageGenerationModelId`）。

import { normalizeBackupItems, normalizeS3Config, normalizeWebDavConfig } from "../../app-config/backup-config";
import {
  DEFAULT_LEARNING_MODE_ID,
  defaultSettings,
  SUNSET_SEARCH_SERVICE_TYPES,
} from "../../app-config/defaults";
import { DEFAULT_ASSISTANT_ID } from "../../conversations";
import { insertListItem } from "../../foundation/list-insert";
import type { JsonValue } from "../../foundation/types";
import {
  ANDROID_ASR_PROVIDER_TYPES,
  ANDROID_CHAT_FONT_FAMILIES,
  ANDROID_INJECTION_POSITIONS,
  ANDROID_LOCAL_TOOL_OPTIONS,
  ANDROID_MCP_SERVER_TYPES,
  ANDROID_REASONING_LEVELS,
  ANDROID_TTS_PROVIDER_TYPES,
  PC_ONLY_SEARCH_SERVICE_TYPES,
} from "../../foundation/types/android-contract";
import type { Settings } from "../../foundation/types/settings";
import { isRecord, mergeById, uniqueStrings } from "../../foundation/utils";
import { DEFAULT_SYSTEM_TTS_ID } from "../../media/tts";
import { DEFAULT_AUTO_MODEL_ID } from "../../model-providers";
import { isSearchServiceConfigured } from "../../persistence/state-load";
import { normalizeMcpHeaders } from "../../tools/mcp-headers";
import { pluginMcpSource } from "../../tools/mcp-source";
import { rewriteAndroidFileUrlsDeep } from "../file-refs";
import { migrateAndroidSettingsJsonObject } from "./json-migrator";
import {
  isValidUuid,
  rewritePcUrlsToAndroidUpload,
  toAndroidPresetMessage,
  toDeterministicUuid,
  toDeterministicUuidOrNull,
} from "./message-codec";
import {
  encodeProvidersForAndroid,
  mergeAppProvidersIntoPc,
} from "./provider-merge";
import type { AndroidSidecarData } from "./sidecar-store";

// ── Avatar FQN 双向映射表（兼容 Avatar.Dummy / Emoji / Image 非空字段要求）──────

export const PC_AVATAR_TYPE_TO_ANDROID: Readonly<Record<string, string>> = {
  dummy: "me.rerere.rikkahub.data.model.Avatar.Dummy",
  emoji: "me.rerere.rikkahub.data.model.Avatar.Emoji",
  image: "me.rerere.rikkahub.data.model.Avatar.Image",
  url: "me.rerere.rikkahub.data.model.Avatar.Image",
};

export const ANDROID_AVATAR_TYPE_TO_PC: Readonly<Record<string, string>> = {
  "me.rerere.rikkahub.data.model.Avatar.Dummy": "dummy",
  "me.rerere.rikkahub.data.model.Avatar.Emoji": "emoji",
  "me.rerere.rikkahub.data.model.Avatar.Image": "url",
};

export function encodeAvatarForAndroid(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) {
    return { type: PC_AVATAR_TYPE_TO_ANDROID.dummy };
  }
  const rawType = String(raw.type ?? "").trim();
  if (rawType === "emoji" || rawType === PC_AVATAR_TYPE_TO_ANDROID.emoji) {
    const content =
      typeof raw.content === "string" && raw.content
        ? raw.content
        : typeof raw.value === "string" && raw.value
          ? raw.value
          : "🤖";
    return {
      type: PC_AVATAR_TYPE_TO_ANDROID.emoji,
      content,
    };
  }
  if (
    rawType === "url" ||
    rawType === "image" ||
    rawType === PC_AVATAR_TYPE_TO_ANDROID.image
  ) {
    const url =
      typeof raw.url === "string" && raw.url.trim()
        ? raw.url.trim()
        : typeof raw.value === "string" && raw.value.trim()
          ? raw.value.trim()
          : "";
    if (!url) {
      return { type: PC_AVATAR_TYPE_TO_ANDROID.dummy };
    }
    return {
      type: PC_AVATAR_TYPE_TO_ANDROID.image,
      url,
    };
  }
  return { type: PC_AVATAR_TYPE_TO_ANDROID.dummy };
}

export function decodeAvatarFromAndroid(raw: unknown): Record<string, JsonValue> {
  if (!isRecord(raw)) return { type: "dummy" };
  const rawType = String(raw.type ?? "").trim();
  const mapped = ANDROID_AVATAR_TYPE_TO_PC[rawType] ?? rawType.toLowerCase();
  if (mapped === "emoji") {
    const content =
      typeof raw.content === "string"
        ? raw.content
        : typeof raw.value === "string"
          ? raw.value
          : "";
    return { type: "emoji", content };
  }
  if (mapped === "url" || mapped === "image") {
    const url =
      typeof raw.url === "string"
        ? raw.url
        : typeof raw.value === "string"
          ? raw.value
          : "";
    return url ? { type: "url", url } : { type: "dummy" };
  }
  return { type: "dummy" };
}

// ── 编译期穷举契约表：PC `Settings` 57 字段（新增漏配即编译失败）──────────────

export type TopLevelFieldPolicyKind =
  | "pc_only_strip"
  | "platform_isolated"
  | "bidirectional_renamed"
  | "shared_scalar"
  | "uuid_required_model"
  | "uuid_image_gen_model"
  | "uuid_required_assistant"
  | "uuid_required_tts"
  | "uuid_nullable_asr"
  | "custom_submodel"
  | "custom_collection";

export interface TopLevelFieldPolicy<K extends keyof Settings> {
  readonly pcKey: K;
  readonly policy: TopLevelFieldPolicyKind;
  readonly androidKey?: string;
}

export const SETTINGS_FIELD_CONTRACTS: { readonly [K in keyof Settings]: TopLevelFieldPolicy<K> } = {
  // AppConfig (12)
  dynamicColor: { pcKey: "dynamicColor", policy: "shared_scalar", androidKey: "dynamicColor" },
  themeId: { pcKey: "themeId", policy: "shared_scalar", androidKey: "themeId" },
  developerMode: { pcKey: "developerMode", policy: "shared_scalar", androidKey: "developerMode" },
  displaySetting: { pcKey: "displaySetting", policy: "custom_submodel", androidKey: "displaySetting" },
  preferredPort: { pcKey: "preferredPort", policy: "pc_only_strip" },
  workspaceLastPermissionPreset: { pcKey: "workspaceLastPermissionPreset", policy: "pc_only_strip" },
  keybindings: { pcKey: "keybindings", policy: "pc_only_strip" },
  webServerJwtEnabled: { pcKey: "webServerJwtEnabled", policy: "platform_isolated", androidKey: "webServerJwtEnabled" },
  webPasswordHash: { pcKey: "webPasswordHash", policy: "pc_only_strip" },
  shellPath: { pcKey: "shellPath", policy: "pc_only_strip" },
  devPiPluginPaths: { pcKey: "devPiPluginPaths", policy: "pc_only_strip" },
  lastRestoreReport: { pcKey: "lastRestoreReport", policy: "pc_only_strip" },

  // ModelConfig (12)
  favoriteModels: { pcKey: "favoriteModels", policy: "custom_collection", androidKey: "favoriteModels" },
  chatModelId: { pcKey: "chatModelId", policy: "uuid_required_model", androidKey: "chatModelId" },
  fastModelId: { pcKey: "fastModelId", policy: "uuid_required_model", androidKey: "fastModelId" },
  enableSuggestion: { pcKey: "enableSuggestion", policy: "shared_scalar", androidKey: "enableSuggestion" },
  titleGenerationEnabled: { pcKey: "titleGenerationEnabled", policy: "bidirectional_renamed", androidKey: "enableAutoTitle" },
  translateModeId: { pcKey: "translateModeId", policy: "uuid_required_model", androidKey: "translateModeId" },
  imageGenerationModelId: { pcKey: "imageGenerationModelId", policy: "uuid_image_gen_model", androidKey: "imageGenerationModelId" },
  enableImageGeneration: { pcKey: "enableImageGeneration", policy: "pc_only_strip" },
  ocrModelId: { pcKey: "ocrModelId", policy: "uuid_required_model", androidKey: "ocrModelId" },
  compressModelId: { pcKey: "compressModelId", policy: "pc_only_strip" },
  promptOptimizeModelId: { pcKey: "promptOptimizeModelId", policy: "pc_only_strip" },
  assistantId: { pcKey: "assistantId", policy: "uuid_required_assistant", androidKey: "assistantId" },

  // PromptConfig (8)
  promptOptimizePrompt: { pcKey: "promptOptimizePrompt", policy: "pc_only_strip" },
  imageGenerationPrompt: { pcKey: "imageGenerationPrompt", policy: "pc_only_strip" },
  translateThinkingBudget: { pcKey: "translateThinkingBudget", policy: "shared_scalar", androidKey: "translateThinkingBudget" },
  titlePrompt: { pcKey: "titlePrompt", policy: "shared_scalar", androidKey: "titlePrompt" },
  translatePrompt: { pcKey: "translatePrompt", policy: "shared_scalar", androidKey: "translatePrompt" },
  suggestionPrompt: { pcKey: "suggestionPrompt", policy: "shared_scalar", androidKey: "suggestionPrompt" },
  ocrPrompt: { pcKey: "ocrPrompt", policy: "shared_scalar", androidKey: "ocrPrompt" },
  compressPrompt: { pcKey: "compressPrompt", policy: "pc_only_strip" },

  // SearchConfig (5)
  enableWebSearch: { pcKey: "enableWebSearch", policy: "pc_only_strip" },
  searchServices: { pcKey: "searchServices", policy: "custom_collection", androidKey: "searchServices" },
  searchCommonOptions: { pcKey: "searchCommonOptions", policy: "custom_submodel", androidKey: "searchCommonOptions" },
  searchServiceSelected: { pcKey: "searchServiceSelected", policy: "custom_collection", androidKey: "searchServiceSelected" },
  dismissedSearchServiceTypes: { pcKey: "dismissedSearchServiceTypes", policy: "pc_only_strip" },

  // VoiceConfig (4)
  asrProviders: { pcKey: "asrProviders", policy: "custom_collection", androidKey: "asrProviders" },
  selectedASRProviderId: { pcKey: "selectedASRProviderId", policy: "uuid_nullable_asr", androidKey: "selectedASRProviderId" },
  ttsProviders: { pcKey: "ttsProviders", policy: "custom_collection", androidKey: "ttsProviders" },
  selectedTTSProviderId: { pcKey: "selectedTTSProviderId", policy: "uuid_required_tts", androidKey: "selectedTTSProviderId" },

  // ModelLayerConfig (6)
  providers: { pcKey: "providers", policy: "custom_collection", androidKey: "providers" },
  assistants: { pcKey: "assistants", policy: "custom_collection", androidKey: "assistants" },
  assistantTags: { pcKey: "assistantTags", policy: "custom_collection", androidKey: "assistantTags" },
  dismissedProviderIds: { pcKey: "dismissedProviderIds", policy: "pc_only_strip" },
  dismissedAssistantIds: { pcKey: "dismissedAssistantIds", policy: "pc_only_strip" },
  deletedProviderPositions: { pcKey: "deletedProviderPositions", policy: "pc_only_strip" },

  // ToolConfig (4)
  mcpServers: { pcKey: "mcpServers", policy: "custom_collection", androidKey: "mcpServers" },
  modeInjections: { pcKey: "modeInjections", policy: "custom_collection", androidKey: "modeInjections" },
  lorebooks: { pcKey: "lorebooks", policy: "custom_collection", androidKey: "lorebooks" },
  quickMessages: { pcKey: "quickMessages", policy: "custom_collection", androidKey: "quickMessages" },

  // StorageConfig (2)
  webDavConfig: { pcKey: "webDavConfig", policy: "custom_submodel", androidKey: "webDavConfig" },
  s3Config: { pcKey: "s3Config", policy: "custom_submodel", androidKey: "s3Config" },

  // NetworkConfig (1)
  proxyConfig: { pcKey: "proxyConfig", policy: "pc_only_strip" },

  // MemoryConfig (1)
  memorySettings: { pcKey: "memorySettings", policy: "pc_only_strip" },

  // PluginConfig (2)
  enginePlugins: { pcKey: "enginePlugins", policy: "pc_only_strip" },
  pluginMarketSources: { pcKey: "pluginMarketSources", policy: "pc_only_strip" },
};

// ── Android `Settings.kt` 全字段注册表（由 `android-contract-sync.test.ts` 机械核对）──

export interface AndroidPropertySpec {
  readonly kind: "transient" | "shared" | "sidecar" | "isolated" | "renamed";
  readonly nullable: boolean;
}

export const ANDROID_SETTINGS_PROPERTY_REGISTRY: Readonly<Record<string, AndroidPropertySpec>> = {
  init: { kind: "transient", nullable: false },
  dynamicColor: { kind: "shared", nullable: false },
  themeId: { kind: "shared", nullable: false },
  customThemes: { kind: "sidecar", nullable: false },
  developerMode: { kind: "shared", nullable: false },
  displaySetting: { kind: "shared", nullable: false },
  networkSetting: { kind: "sidecar", nullable: false },
  favoriteModels: { kind: "shared", nullable: false },
  chatModelId: { kind: "shared", nullable: false },
  fastModelId: { kind: "shared", nullable: false },
  fastModelReasoningLevel: { kind: "sidecar", nullable: false },
  memoryModelId: { kind: "sidecar", nullable: true },
  memoryModelReasoningLevel: { kind: "sidecar", nullable: false },
  imageGenerationModelId: { kind: "isolated", nullable: false },
  enableAutoTitle: { kind: "renamed", nullable: false },
  enableToolAutoApproval: { kind: "sidecar", nullable: false },
  titlePrompt: { kind: "shared", nullable: false },
  translateModeId: { kind: "shared", nullable: false },
  translatePrompt: { kind: "shared", nullable: false },
  translateThinkingBudget: { kind: "shared", nullable: false },
  translateTargetLanguage: { kind: "sidecar", nullable: false },
  enableSuggestion: { kind: "shared", nullable: false },
  suggestionPrompt: { kind: "shared", nullable: false },
  enableAutoCompress: { kind: "sidecar", nullable: false },
  autoCompressThreshold: { kind: "sidecar", nullable: false },
  ocrModelId: { kind: "shared", nullable: false },
  ocrPrompt: { kind: "shared", nullable: false },
  assistantId: { kind: "shared", nullable: false },
  providers: { kind: "shared", nullable: false },
  chatGPTRegistrations: { kind: "sidecar", nullable: false },
  assistants: { kind: "shared", nullable: false },
  assistantTags: { kind: "shared", nullable: false },
  searchServices: { kind: "shared", nullable: false },
  searchCommonOptions: { kind: "shared", nullable: false },
  searchServiceSelected: { kind: "shared", nullable: false },
  mcpServers: { kind: "shared", nullable: false },
  webDavConfig: { kind: "shared", nullable: false },
  s3Config: { kind: "shared", nullable: false },
  uploadS3Config: { kind: "sidecar", nullable: false },
  mediaGenerationProviders: { kind: "sidecar", nullable: false },
  ttsProviders: { kind: "shared", nullable: false },
  selectedTTSProviderId: { kind: "shared", nullable: false },
  defaultTTSPlaybackSpeed: { kind: "sidecar", nullable: false },
  asrProviders: { kind: "shared", nullable: false },
  selectedASRProviderId: { kind: "shared", nullable: true },
  modeInjections: { kind: "shared", nullable: false },
  lorebooks: { kind: "shared", nullable: false },
  quickMessages: { kind: "shared", nullable: false },
  webServerEnabled: { kind: "sidecar", nullable: false },
  webServerPort: { kind: "sidecar", nullable: false },
  webServerJwtEnabled: { kind: "isolated", nullable: false },
  webServerAccessPassword: { kind: "sidecar", nullable: false },
  webServerLocalhostOnly: { kind: "sidecar", nullable: false },
  backupReminderConfig: { kind: "sidecar", nullable: false },
  sponsorAlertDismissedAt: { kind: "sidecar", nullable: false },
};

export const ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY: Readonly<Record<string, AndroidPropertySpec>> = {
  userAvatar: { kind: "shared", nullable: false },
  userNickname: { kind: "shared", nullable: false },
  showUserAvatar: { kind: "shared", nullable: false },
  showAssistantBubble: { kind: "shared", nullable: false },
  splitAssistantBubbleByParagraph: { kind: "sidecar", nullable: false },
  bubbleOpacity: { kind: "sidecar", nullable: false },
  showModelIcon: { kind: "shared", nullable: false },
  showModelName: { kind: "shared", nullable: false },
  showDateTimeInMessage: { kind: "sidecar", nullable: false },
  showTokenUsage: { kind: "shared", nullable: false },
  showThinkingContent: { kind: "shared", nullable: false },
  autoCloseThinking: { kind: "shared", nullable: false },
  chainOfThoughtStyle: { kind: "sidecar", nullable: false },
  updateCheckDisabledUntilEpochMillis: { kind: "sidecar", nullable: false },
  showMessageJumper: { kind: "sidecar", nullable: false },
  messageJumperOnLeft: { kind: "sidecar", nullable: false },
  fontSizeRatio: { kind: "shared", nullable: false },
  enableMessageGenerationHapticEffect: { kind: "sidecar", nullable: false },
  skipCropImage: { kind: "sidecar", nullable: false },
  enableNotificationOnMessageGeneration: { kind: "sidecar", nullable: false },
  enableLiveUpdateNotification: { kind: "sidecar", nullable: false },
  enableFloatingChatWindow: { kind: "sidecar", nullable: false },
  codeBlockAutoWrap: { kind: "shared", nullable: false },
  codeBlockAutoCollapse: { kind: "shared", nullable: false },
  showLineNumbers: { kind: "shared", nullable: false },
  ttsOnlyReadQuoted: { kind: "shared", nullable: false },
  ttsOnlyReadOutsideBrackets: { kind: "shared", nullable: false },
  autoPlayTTSAfterGeneration: { kind: "sidecar", nullable: false },
  voiceModeListenWhileReplying: { kind: "sidecar", nullable: false },
  pasteLongTextAsFile: { kind: "shared", nullable: false },
  pasteLongTextThreshold: { kind: "shared", nullable: false },
  sendOnEnter: { kind: "isolated", nullable: false },
  chatScrollMode: { kind: "sidecar", nullable: false },
  swipeToConversationMap: { kind: "sidecar", nullable: false },
  enableLatexRendering: { kind: "sidecar", nullable: false },
  enableQuoteHighlight: { kind: "sidecar", nullable: false },
  enableBlurEffect: { kind: "sidecar", nullable: false },
  backgroundEffectType: { kind: "sidecar", nullable: false },
  chatFontFamily: { kind: "isolated", nullable: false },
  chatCustomFontPath: { kind: "isolated", nullable: false },
  chatCustomFontName: { kind: "isolated", nullable: false },
  enableVolumeKeyScroll: { kind: "sidecar", nullable: false },
  volumeKeyScrollRatio: { kind: "sidecar", nullable: false },
  conversationSortOrder: { kind: "sidecar", nullable: false },
};

const ANDROID_TOP_LEVEL_SIDECAR_KEYS = Object.entries(ANDROID_SETTINGS_PROPERTY_REGISTRY)
  .filter(([, spec]) => spec.kind === "sidecar")
  .map(([key]) => key);

const ANDROID_DISPLAY_SIDECAR_KEYS = Object.entries(ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY)
  .filter(([, spec]) => spec.kind === "sidecar" || spec.kind === "isolated")
  .map(([key]) => key);

const ANDROID_DISPLAY_SHARED_KEYS = Object.entries(ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY)
  .filter(([key, spec]) => spec.kind === "shared" && key !== "userAvatar")
  .map(([key]) => key);

// ── 搜索、TTS、ASR、键值合并通用纯函数 ────────────────────────────────────────

export function filterSearchServicesForAndroid(
  services: unknown[],
  selectedIndex: unknown,
  pcOnlyTypes: ReadonlySet<string> = PC_ONLY_SEARCH_SERVICE_TYPES,
): { services: unknown[]; selectedIndex: number } {
  const safeList = Array.isArray(services) ? services : [];
  const selected = safeList[Number(selectedIndex) || 0];
  const kept = safeList.filter((svc) => !(isRecord(svc) && pcOnlyTypes.has(String(svc.type))));
  const idx = kept.indexOf(selected);
  return { services: kept, selectedIndex: idx >= 0 ? idx : 0 };
}

export function filterTtsProvidersForAndroid(providers: unknown): Record<string, unknown>[] {
  if (!Array.isArray(providers)) return [];
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const p of providers) {
    if (!isRecord(p)) continue;
    const type = String(p.type ?? "").trim();
    if (!ANDROID_TTS_PROVIDER_TYPES.has(type)) continue;
    const id = toDeterministicUuid(p.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      ...p,
      id,
      type,
      name: typeof p.name === "string" && p.name ? p.name : `${type} TTS`,
    });
  }
  return out;
}

/**
 * 正向构造 Android `ASRProviderSetting`（6 个密封子类），杜绝向 HTTP 子类 (`mimo/step/deepseek`) 注入非法 `websocketUrl`。
 */
export function filterAsrProvidersForAndroid(providers: unknown): Record<string, unknown>[] {
  if (!Array.isArray(providers)) return [];
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const p of providers) {
    if (!isRecord(p)) continue;
    const type = String(p.type ?? "").trim();
    if (!ANDROID_ASR_PROVIDER_TYPES.has(type)) continue;
    const id = toDeterministicUuid(p.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const name = typeof p.name === "string" && p.name ? p.name : `${type} ASR`;
    const apiKey = typeof p.apiKey === "string" ? p.apiKey : "";

    if (type === "openai_realtime") {
      out.push({
        type,
        id,
        name,
        apiKey,
        websocketUrl:
          typeof p.websocketUrl === "string" && p.websocketUrl
            ? p.websocketUrl
            : "wss://api.openai.com/v1/realtime?intent=transcription",
        model: typeof p.model === "string" && p.model ? p.model : "gpt-4o-transcribe",
        language: typeof p.language === "string" ? p.language : "",
        prompt: typeof p.prompt === "string" ? p.prompt : "",
        sampleRate: typeof p.sampleRate === "number" && Number.isFinite(p.sampleRate) ? Math.trunc(p.sampleRate) : 24000,
        vadThreshold: typeof p.vadThreshold === "number" && Number.isFinite(p.vadThreshold) ? p.vadThreshold : 0.5,
        prefixPaddingMs:
          typeof p.prefixPaddingMs === "number" && Number.isFinite(p.prefixPaddingMs)
            ? Math.trunc(p.prefixPaddingMs)
            : 300,
        silenceDurationMs:
          typeof p.silenceDurationMs === "number" && Number.isFinite(p.silenceDurationMs)
            ? Math.trunc(p.silenceDurationMs)
            : 500,
      });
    } else if (type === "dashscope") {
      out.push({
        type,
        id,
        name,
        apiKey,
        websocketUrl:
          typeof p.websocketUrl === "string" && p.websocketUrl
            ? p.websocketUrl
            : "wss://dashscope.aliyuncs.com/api-ws/v1/realtime",
        model: typeof p.model === "string" && p.model ? p.model : "qwen3-asr-flash-realtime",
        language: typeof p.language === "string" ? p.language : "",
        sampleRate: typeof p.sampleRate === "number" && Number.isFinite(p.sampleRate) ? Math.trunc(p.sampleRate) : 16000,
        vadThreshold: typeof p.vadThreshold === "number" && Number.isFinite(p.vadThreshold) ? p.vadThreshold : 0.0,
        silenceDurationMs:
          typeof p.silenceDurationMs === "number" && Number.isFinite(p.silenceDurationMs)
            ? Math.trunc(p.silenceDurationMs)
            : 400,
      });
    } else if (type === "volcengine") {
      out.push({
        type,
        id,
        name,
        apiKey,
        websocketUrl:
          typeof p.websocketUrl === "string" && p.websocketUrl
            ? p.websocketUrl
            : "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async",
        resourceId:
          typeof p.resourceId === "string" && p.resourceId ? p.resourceId : "volc.seedasr.sauc.duration",
        language: typeof p.language === "string" ? p.language : "",
        silenceDurationMs:
          typeof p.silenceDurationMs === "number" && Number.isFinite(p.silenceDurationMs)
            ? Math.trunc(p.silenceDurationMs)
            : 800,
      });
    } else if (type === "mimo") {
      out.push({
        type,
        id,
        name,
        apiKey,
        baseUrl: typeof p.baseUrl === "string" && p.baseUrl ? p.baseUrl : "https://api.xiaomimimo.com/v1",
        model: typeof p.model === "string" && p.model ? p.model : "mimo-v2.5-asr",
        language: typeof p.language === "string" ? p.language : "auto",
        sampleRate: typeof p.sampleRate === "number" && Number.isFinite(p.sampleRate) ? Math.trunc(p.sampleRate) : 16000,
        segmentDurationSec:
          typeof p.segmentDurationSec === "number" && Number.isFinite(p.segmentDurationSec)
            ? Math.trunc(p.segmentDurationSec)
            : 30,
      });
    } else if (type === "step") {
      out.push({
        type,
        id,
        name,
        apiKey,
        baseUrl: typeof p.baseUrl === "string" && p.baseUrl ? p.baseUrl : "https://api.stepfun.com",
        model: typeof p.model === "string" && p.model ? p.model : "stepaudio-2.5-asr",
        language: typeof p.language === "string" ? p.language : "auto",
        sampleRate: typeof p.sampleRate === "number" && Number.isFinite(p.sampleRate) ? Math.trunc(p.sampleRate) : 16000,
        segmentDurationSec:
          typeof p.segmentDurationSec === "number" && Number.isFinite(p.segmentDurationSec)
            ? Math.trunc(p.segmentDurationSec)
            : 30,
        enableItn: p.enableItn !== false,
        enableTimestamp: p.enableTimestamp === true,
        hotwords: Array.isArray(p.hotwords) ? p.hotwords.filter((w): w is string => typeof w === "string") : [],
      });
    } else if (type === "deepseek") {
      out.push({
        type,
        id,
        name,
        apiKey,
        baseUrl: typeof p.baseUrl === "string" && p.baseUrl ? p.baseUrl : "https://api.deepseek.com",
        sampleRate: typeof p.sampleRate === "number" && Number.isFinite(p.sampleRate) ? Math.trunc(p.sampleRate) : 16000,
        segmentDurationSec:
          typeof p.segmentDurationSec === "number" && Number.isFinite(p.segmentDurationSec)
            ? Math.trunc(p.segmentDurationSec)
            : 30,
      });
    }
  }
  return out;
}

export function mergeKeyedCollectionById<T extends { id: string; apiKey?: unknown }>(
  pcList: T[],
  appList: T[],
): T[] {
  const result = [...pcList];
  const idxById = new Map(result.map((item, i) => [item.id, i] as const));
  for (const appItem of appList) {
    const idx = idxById.get(appItem.id);
    if (idx === undefined) {
      idxById.set(appItem.id, result.length);
      result.push(appItem);
    } else if (
      String(appItem.apiKey ?? "").trim() &&
      !String(result[idx]!.apiKey ?? "").trim() &&
      (result[idx] as { oauth?: unknown }).oauth == null
    ) {
      result[idx] = appItem;
    }
  }
  return result;
}

export function withPcEnginePluginBindings<T extends { id: string }>(
  merged: T[],
  pcAssistants: readonly { id: string; enginePluginIds?: unknown }[],
): T[] {
  const bindings = new Map(pcAssistants.map((assistant) => [assistant.id, assistant.enginePluginIds]));
  return merged.map((assistant) =>
    bindings.has(assistant.id)
      ? { ...assistant, enginePluginIds: bindings.get(assistant.id) }
      : assistant,
  );
}

export function mergeAppSearchServicesIntoPc<T extends { type?: string; apiKey?: JsonValue; id: string }>(
  pcList: T[],
  appList: T[],
): T[] {
  let result = pcList.filter(
    (s) => !SUNSET_SEARCH_SERVICE_TYPES.has(String(s?.type ?? "").trim().toLowerCase()),
  );
  const isBuiltinType = (t: string) => t === "bing_local";
  for (const appSvc of appList) {
    if (!appSvc) continue;
    const appId = String(appSvc.id ?? "");
    const t = String(appSvc.type ?? "").trim().toLowerCase();
    if (t && SUNSET_SEARCH_SERVICE_TYPES.has(t)) continue;
    if (!t) {
      result.push(appSvc);
      continue;
    }
    if (appId) {
      const byId = result.findIndex((s) => String(s.id ?? "") === appId);
      if (byId >= 0) {
        if (String(appSvc.apiKey ?? "").trim() && !String(result[byId]!.apiKey ?? "").trim()) {
          result[byId] = appSvc;
        }
        continue;
      }
    }
    if (!isBuiltinType(t) && !isSearchServiceConfigured(appSvc)) {
      continue;
    }
    if (isBuiltinType(t)) {
      const sameIdx = result.findIndex((s) => String(s.type ?? "").trim().toLowerCase() === t);
      if (sameIdx >= 0) {
        if (String(appSvc.apiKey ?? "").trim() && !String(result[sameIdx]!.apiKey ?? "").trim()) {
          result[sameIdx] = appSvc;
        }
        continue;
      }
    } else {
      const emptySameIdx = result.findIndex(
        (s) => String(s.type ?? "").trim().toLowerCase() === t && !isSearchServiceConfigured(s),
      );
      if (emptySameIdx >= 0) {
        result[emptySameIdx] = appSvc;
        continue;
      }
    }
    result = insertListItem(result, appSvc, {
      getId: (item) => String(item.id ?? ""),
      getFamilyKey: (item) => String(item.type ?? "").trim().toLowerCase() || null,
      isAnchor: (item) => isBuiltinType(String(item.type ?? "").trim().toLowerCase()),
    });
  }
  return result;
}

// ── 子模型编码器（PC → Android `settings.json`）──────────────────────────────

export function encodeDisplaySettingForAndroid(
  pcDisplayRaw: unknown,
  sidecarDisplay?: Record<string, JsonValue> | null,
): Record<string, unknown> {
  const pcDisplay = isRecord(pcDisplayRaw) ? pcDisplayRaw : {};
  const sidecar = isRecord(sidecarDisplay) ? sidecarDisplay : {};
  const out: Record<string, unknown> = {
    userAvatar: encodeAvatarForAndroid(pcDisplay.userAvatar),
  };

  for (const key of ANDROID_DISPLAY_SHARED_KEYS) {
    if (key in pcDisplay && pcDisplay[key] !== undefined && pcDisplay[key] !== null) {
      out[key] = pcDisplay[key];
    } else if (key in sidecar && sidecar[key] !== undefined && sidecar[key] !== null) {
      out[key] = sidecar[key];
    }
  }

  for (const key of ANDROID_DISPLAY_SIDECAR_KEYS) {
    if (key === "sendOnEnter" || key === "chatFontFamily" || key === "chatCustomFontPath" || key === "chatCustomFontName") {
      continue;
    }
    if (key in sidecar && sidecar[key] !== undefined && sidecar[key] !== null) {
      out[key] = structuredClone(sidecar[key]);
    }
  }

  // 双端人体工学隔离 1：sendOnEnter 优先还原旁车手机值，无旁车默认 false（绝不把 PC 的 true 强灌给手机触屏键盘）
  out.sendOnEnter = typeof sidecar.sendOnEnter === "boolean" ? sidecar.sendOnEnter : false;

  // 双端人体工学隔离 2：chatFontFamily / chatCustomFont* 仅输出合法 ChatFontFamily 枚举
  const rawSidecarFont = typeof sidecar.chatFontFamily === "string" ? sidecar.chatFontFamily.toLowerCase() : "";
  const rawPcFont = typeof pcDisplay.chatFontFamily === "string" ? pcDisplay.chatFontFamily.toLowerCase() : "";
  out.chatFontFamily = ANDROID_CHAT_FONT_FAMILIES.has(rawSidecarFont)
    ? rawSidecarFont
    : ANDROID_CHAT_FONT_FAMILIES.has(rawPcFont)
      ? rawPcFont
      : "default";
  out.chatCustomFontPath =
    typeof sidecar.chatCustomFontPath === "string" ? sidecar.chatCustomFontPath : "";
  out.chatCustomFontName =
    typeof sidecar.chatCustomFontName === "string" ? sidecar.chatCustomFontName : "";

  return out;
}

function encodeMcpServersForAndroid(rawServers: unknown): {
  servers: Record<string, unknown>[];
  pluginServerIds: Set<string>;
  validServerIds: Set<string>;
} {
  const pluginServerIds = new Set<string>();
  const validServerIds = new Set<string>();
  const servers: Record<string, unknown>[] = [];
  if (!Array.isArray(rawServers)) return { servers, pluginServerIds, validServerIds };

  for (const srv of rawServers) {
    if (!isRecord(srv)) continue;
    const rawId = typeof srv.id === "string" ? srv.id.trim() : "";
    if (pluginMcpSource(srv)) {
      if (rawId) pluginServerIds.add(rawId);
      continue;
    }
    const id = toDeterministicUuid(rawId);
    if (validServerIds.has(id)) continue;
    const rawType = typeof srv.type === "string" ? srv.type.trim() : "streamable_http";
    const type = ANDROID_MCP_SERVER_TYPES.has(rawType) ? rawType : "streamable_http";
    const rawCommon = isRecord(srv.commonOptions) ? srv.commonOptions : {};

    const tools = Array.isArray(rawCommon.tools)
      ? rawCommon.tools
          .filter(isRecord)
          .map((t) => ({
            enable: t.enable !== false,
            name: typeof t.name === "string" ? t.name : "",
            title: typeof t.title === "string" ? t.title : null,
            description: typeof t.description === "string" ? t.description : null,
            inputSchema: isRecord(t.inputSchema) ? t.inputSchema : null,
            needsApproval: t.needsApproval === true,
          }))
      : [];

    const commonOptions: Record<string, unknown> = {
      enable: rawCommon.enable !== false,
      name:
        typeof rawCommon.name === "string" && rawCommon.name
          ? rawCommon.name
          : typeof srv.name === "string"
            ? srv.name
            : "",
      headers: normalizeMcpHeaders(rawCommon.headers),
      tools,
      skills: Array.isArray(rawCommon.skills) ? rawCommon.skills : [],
      oauth: isRecord(rawCommon.oauth) ? rawCommon.oauth : null,
      serverInfo: isRecord(rawCommon.serverInfo) ? rawCommon.serverInfo : null,
    };

    validServerIds.add(id);
    servers.push({
      type,
      id,
      url: typeof srv.url === "string" ? srv.url : "",
      commonOptions,
    });
  }

  return { servers, pluginServerIds, validServerIds };
}

function encodeModeInjectionEntryForAndroid(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const id = toDeterministicUuid(raw.id);
  const rawPos = typeof raw.position === "string" ? raw.position.trim().toLowerCase() : "after_system_prompt";
  const position = ANDROID_INJECTION_POSITIONS.has(rawPos) ? rawPos : "after_system_prompt";
  const rawRole = typeof raw.role === "string" ? raw.role.trim().toLowerCase() : "user";
  const role = rawRole === "assistant" ? "assistant" : "user";
  return {
    type: "mode",
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    enabled: raw.enabled !== false,
    priority: typeof raw.priority === "number" && Number.isFinite(raw.priority) ? Math.trunc(raw.priority) : 0,
    position,
    content: typeof raw.content === "string" ? raw.content : "",
    injectDepth:
      typeof raw.injectDepth === "number" && Number.isFinite(raw.injectDepth)
        ? Math.max(0, Math.trunc(raw.injectDepth))
        : 4,
    role,
  };
}

function encodeLorebookForAndroid(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const id = toDeterministicUuid(raw.id);
  const entries = Array.isArray(raw.entries)
    ? raw.entries
        .filter(isRecord)
        .map((entry) => {
          const entryId = toDeterministicUuid(entry.id);
          const rawPos =
            typeof entry.position === "string" ? entry.position.trim().toLowerCase() : "after_system_prompt";
          const position = ANDROID_INJECTION_POSITIONS.has(rawPos) ? rawPos : "after_system_prompt";
          // 根治 P0-2：Lorebook RegexInjection.role 必须转小写 "user" | "assistant"
          const rawRole = typeof entry.role === "string" ? entry.role.trim().toLowerCase() : "user";
          const role = rawRole === "assistant" ? "assistant" : "user";
          return {
            type: "regex",
            id: entryId,
            name: typeof entry.name === "string" ? entry.name : "",
            enabled: entry.enabled !== false,
            priority:
              typeof entry.priority === "number" && Number.isFinite(entry.priority)
                ? Math.trunc(entry.priority)
                : 0,
            position,
            content: typeof entry.content === "string" ? entry.content : "",
            injectDepth:
              typeof entry.injectDepth === "number" && Number.isFinite(entry.injectDepth)
                ? Math.max(0, Math.trunc(entry.injectDepth))
                : 4,
            role,
            keywords: Array.isArray(entry.keywords)
              ? entry.keywords.filter((k): k is string => typeof k === "string")
              : [],
            useRegex: entry.useRegex === true,
            caseSensitive: entry.caseSensitive === true,
            scanDepth:
              typeof entry.scanDepth === "number" && Number.isFinite(entry.scanDepth)
                ? Math.max(1, Math.trunc(entry.scanDepth))
                : 4,
            constantActive: entry.constantActive === true,
          };
        })
    : [];

  return {
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    description: typeof raw.description === "string" ? raw.description : "",
    enabled: raw.enabled !== false,
    entries,
  };
}

function encodeAssistantForAndroid(
  raw: unknown,
  ctx: {
    pluginMcpServerIds: ReadonlySet<string>;
    validMcpServerIds: ReadonlySet<string>;
    validModeInjectionIds: ReadonlySet<string>;
    validLorebookIds: ReadonlySet<string>;
    validQuickMessageIds: ReadonlySet<string>;
    validTagIds: ReadonlySet<string>;
    sidecarAssistantExtras?: Record<string, JsonValue>;
    counter?: { downgraded: number };
  },
): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const id = toDeterministicUuid(raw.id);
  const extras = isRecord(ctx.sidecarAssistantExtras) ? ctx.sidecarAssistantExtras : {};

  // 修复 P0-3①：Assistant.chatModelId 为空串、"auto" 时置 null；非空引用走确定性 UUID 对齐 Model.id
  const chatModelId = toDeterministicUuidOrNull(raw.chatModelId);

  // 修复 P0-3②：Assistant.reasoningLevel 转小写并校验 7 枚举，非法值回退 "auto"
  const rawReasoning = typeof raw.reasoningLevel === "string" ? raw.reasoningLevel.trim().toLowerCase() : "auto";
  const reasoningLevel = ANDROID_REASONING_LEVELS.has(rawReasoning) ? rawReasoning : "auto";

  const filterUuidSet = (arr: unknown, allowSet?: ReadonlySet<string>, denySet?: ReadonlySet<string>): string[] => {
    if (!Array.isArray(arr)) return [];
    return uniqueStrings(
      arr
        .map((x) => {
          const rawStr = typeof x === "string" ? x.trim() : "";
          if (denySet && rawStr && denySet.has(rawStr)) return "";
          return toDeterministicUuidOrNull(rawStr) ?? "";
        })
        .filter((x) => isValidUuid(x) && (!denySet || !denySet.has(x)) && (!allowSet || allowSet.has(x))),
    );
  };

  const localTools = Array.isArray(raw.localTools)
    ? uniqueStrings(
        raw.localTools
          .map((t) => (typeof t === "string" ? t : isRecord(t) && typeof t.type === "string" ? t.type : ""))
          .map((t) => t.trim())
          .filter((t) => ANDROID_LOCAL_TOOL_OPTIONS.has(t)),
      ).map((t) => ({ type: t }))
    : Array.isArray(extras.localTools)
      ? extras.localTools
      : [{ type: "time_info" }];

  const regexes = Array.isArray(raw.regexes)
    ? raw.regexes
        .filter(isRecord)
        .map((r) => ({
          id: isValidUuid(r.id) ? r.id.trim() : crypto.randomUUID(),
          name: typeof r.name === "string" ? r.name : "",
          enabled: r.enabled !== false,
          findRegex: typeof r.findRegex === "string" ? r.findRegex : "",
          replaceString: typeof r.replaceString === "string" ? r.replaceString : "",
          affectingScope: Array.isArray(r.affectingScope)
            ? uniqueStrings(
                r.affectingScope
                  .map((s) => String(s ?? "").toUpperCase())
                  .filter((s) => s === "USER" || s === "ASSISTANT"),
              )
            : [],
          visualOnly: r.visualOnly === true,
        }))
    : [];

  // 正向构造 Assistant.kt 全部字段 —— 绝对禁止输出 `allowConversationPromptInjection`（根除 D-1 清空世界书炸弹！）
  const encoded: Record<string, unknown> = {
    id,
    chatModelId,
    name: typeof raw.name === "string" ? raw.name : "",
    avatar: encodeAvatarForAndroid(raw.avatar),
    useAssistantAvatar: raw.useAssistantAvatar === true,
    tags: filterUuidSet(raw.tags, ctx.validTagIds),
    systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : "",
    temperature:
      typeof raw.temperature === "number" && Number.isFinite(raw.temperature) ? raw.temperature : null,
    topP: typeof raw.topP === "number" && Number.isFinite(raw.topP) ? raw.topP : null,
    contextMessageLimit:
      typeof raw.contextMessageLimit === "number" && Number.isFinite(raw.contextMessageLimit)
        ? Math.max(0, Math.trunc(raw.contextMessageLimit))
        : 0,
    streamOutput: raw.streamOutput !== false,
    enableMemory: raw.enableMemory === true,
    useGlobalMemory: raw.useGlobalMemory === true,
    autoConsolidateMemory:
      typeof extras.autoConsolidateMemory === "boolean" ? extras.autoConsolidateMemory : true,
    enableRecentChatsReference: raw.enableRecentChatsReference === true,
    messageTemplate:
      typeof raw.messageTemplate === "string" && raw.messageTemplate
        ? raw.messageTemplate
        : "{{ message }}",
    presetMessages: Array.isArray(raw.presetMessages)
      ? raw.presetMessages.map((pm) => toAndroidPresetMessage(pm, ctx.counter))
      : [],
    quickMessageIds: filterUuidSet(raw.quickMessageIds, ctx.validQuickMessageIds),
    regexes,
    reasoningLevel,
    maxTokens:
      typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0
        ? Math.trunc(raw.maxTokens)
        : null,
    customHeaders: Array.isArray(raw.customHeaders)
      ? raw.customHeaders
          .filter(isRecord)
          .filter((h) => typeof h.name === "string" && h.name.trim())
          .map((h) => ({ name: String(h.name), value: String(h.value ?? "") }))
      : [],
    customBodies: Array.isArray(raw.customBodies)
      ? raw.customBodies
          .filter(isRecord)
          .filter((b) => typeof b.key === "string" && b.key.trim())
          .map((b) => ({ key: String(b.key), value: (b.value ?? null) as JsonValue }))
      : [],
    mcpServers: filterUuidSet(raw.mcpServers, ctx.validMcpServerIds, ctx.pluginMcpServerIds),
    localTools,
    enableWebSearch:
      typeof raw.enableWebSearch === "boolean"
        ? raw.enableWebSearch
        : typeof extras.enableWebSearch === "boolean"
          ? extras.enableWebSearch
          : false,
    workspaceId: isValidUuid(extras.workspaceId) ? String(extras.workspaceId) : null,
    extraWorkspaceIds: filterUuidSet(extras.extraWorkspaceIds),
    background: typeof raw.background === "string" && raw.background ? raw.background : null,
    backgroundOpacity:
      typeof raw.backgroundOpacity === "number" && Number.isFinite(raw.backgroundOpacity)
        ? Math.min(1, Math.max(0, raw.backgroundOpacity))
        : 1.0,
    useGradientBackground:
      typeof extras.useGradientBackground === "boolean" ? extras.useGradientBackground : false,
    modeInjectionIds: filterUuidSet(raw.modeInjectionIds, ctx.validModeInjectionIds),
    lorebookIds: filterUuidSet(raw.lorebookIds, ctx.validLorebookIds),
    enabledSkills: Array.isArray(raw.enabledSkills)
      ? uniqueStrings(raw.enabledSkills.filter((s): s is string => typeof s === "string" && s.trim() !== ""))
      : [],
    enableTimeReminder: raw.enableTimeReminder === true,
    timeReminderIntervalMinutes:
      typeof raw.timeReminderIntervalMinutes === "number" &&
      Number.isFinite(raw.timeReminderIntervalMinutes) &&
      raw.timeReminderIntervalMinutes >= 1
        ? Math.trunc(raw.timeReminderIntervalMinutes)
        : typeof extras.timeReminderIntervalMinutes === "number" &&
            Number.isFinite(extras.timeReminderIntervalMinutes) &&
            extras.timeReminderIntervalMinutes >= 1
          ? Math.trunc(extras.timeReminderIntervalMinutes)
          : 60,
    allowConversationSystemPrompt: raw.allowConversationSystemPrompt === true,
  };

  // 透传任何旁车中登记的未来新增 Android 助手级扩展属性（但绝不放行被禁黑名单）
  const forbiddenAssistantKeys = new Set([
    "allowConversationPromptInjection",
    "mcpToolOverrides",
    "enginePluginIds",
    "contextMessageSize",
  ]);
  for (const [k, v] of Object.entries(extras)) {
    if (!(k in encoded) && !forbiddenAssistantKeys.has(k)) {
      encoded[k] = structuredClone(v);
    }
  }

  return encoded;
}

// ── 完整 `PC → APP` `settings.json` 编码入口 ────────────────────────────────

export interface EncodeAndroidSettingsOptions {
  sidecar?: AndroidSidecarData | null;
  backupNameById?: ReadonlyMap<number, string>;
  downgradeCounter?: { downgraded: number };
}

export function encodeSettingsForAndroid(
  nativeSettings: Settings,
  options?: EncodeAndroidSettingsOptions,
): Record<string, unknown> {
  const sidecar = options?.sidecar ?? null;
  const topSidecar = isRecord(sidecar?.topLevelSettings) ? sidecar!.topLevelSettings : {};

  const providers = encodeProvidersForAndroid(nativeSettings.providers ?? [], sidecar);
  const exportedModelIds = new Set<string>();
  for (const p of providers) {
    if (Array.isArray(p.models)) {
      for (const m of p.models) {
        if (isRecord(m) && isValidUuid(m.id)) exportedModelIds.add(m.id);
      }
    }
  }

  // 收集旁车 mediaGenerationProviders 中的模型 UUID（供 imageGenerationModelId 校验）
  const mediaGenModelIds = new Set<string>();
  if (Array.isArray(topSidecar.mediaGenerationProviders)) {
    for (const mp of topSidecar.mediaGenerationProviders) {
      if (isRecord(mp) && Array.isArray(mp.models)) {
        for (const mm of mp.models) {
          if (isRecord(mm) && isValidUuid(mm.id)) mediaGenModelIds.add(mm.id);
        }
      }
    }
  }

  const assistantTags = Array.isArray(nativeSettings.assistantTags)
    ? nativeSettings.assistantTags
        .filter(isRecord)
        .filter((t) => typeof t.id === "string" && t.id.trim() !== "" && typeof t.name === "string")
        .map((t) => ({ id: toDeterministicUuid(t.id), name: String(t.name) }))
    : [];
  const validTagIds = new Set(assistantTags.map((t) => t.id));

  const quickMessages = Array.isArray(nativeSettings.quickMessages)
    ? nativeSettings.quickMessages
        .filter(isRecord)
        .map((qm) => ({
          id: toDeterministicUuid(qm.id),
          title: typeof qm.title === "string" ? qm.title : "",
          content: typeof qm.content === "string" ? qm.content : "",
        }))
    : [];
  const validQuickMessageIds = new Set(quickMessages.map((q) => q.id));

  const modeInjections = Array.isArray(nativeSettings.modeInjections)
    ? nativeSettings.modeInjections
        .map(encodeModeInjectionEntryForAndroid)
        .filter((x): x is Record<string, unknown> => x !== null)
    : [];
  const validModeInjectionIds = new Set(modeInjections.map((m) => String(m.id)));

  const lorebooks = Array.isArray(nativeSettings.lorebooks)
    ? nativeSettings.lorebooks
        .map(encodeLorebookForAndroid)
        .filter((x): x is Record<string, unknown> => x !== null)
    : [];
  const validLorebookIds = new Set(lorebooks.map((l) => String(l.id)));

  const mcpEncoded = encodeMcpServersForAndroid(nativeSettings.mcpServers);

  const assistants = Array.isArray(nativeSettings.assistants)
    ? nativeSettings.assistants
        .map((a) => {
          const aid = isRecord(a) && typeof a.id === "string" ? a.id : "";
          return encodeAssistantForAndroid(a, {
            pluginMcpServerIds: mcpEncoded.pluginServerIds,
            validMcpServerIds: mcpEncoded.validServerIds,
            validModeInjectionIds,
            validLorebookIds,
            validQuickMessageIds,
            validTagIds,
            sidecarAssistantExtras: aid ? sidecar?.assistantExtras?.[aid] : undefined,
            counter: options?.downgradeCounter,
          });
        })
        .filter((x): x is Record<string, unknown> => x !== null)
    : [];

  const ttsProviders = filterTtsProvidersForAndroid(nativeSettings.ttsProviders);
  const asrProviders = filterAsrProvidersForAndroid(nativeSettings.asrProviders);
  const searchFiltered = filterSearchServicesForAndroid(
    nativeSettings.searchServices ?? [],
    nativeSettings.searchServiceSelected,
  );

  // 顶层非空模型 UUID 解析：合法非空 ID 走确定性 UUID 对齐 Model.id；空串或 "auto" 回退 DEFAULT_AUTO_MODEL_ID
  const resolveRequiredModelUuid = (pcValue: string): string => {
    return toDeterministicUuidOrNull(pcValue) ?? DEFAULT_AUTO_MODEL_ID;
  };

  // imageGenerationModelId：PC 为空时优先还原手机端旁车里的 mediaGenerationProviders 模型 UUID（修复 P1-3）
  const resolveImageGenModelUuid = (): string => {
    const pcImg = toDeterministicUuidOrNull(nativeSettings.imageGenerationModelId);
    if (pcImg) return pcImg;
    const sidecarImg = sidecar?.isolatedSettings?.imageGenerationModelId;
    if (isValidUuid(sidecarImg) && (mediaGenModelIds.has(sidecarImg) || exportedModelIds.has(sidecarImg))) {
      return sidecarImg;
    }
    if (isValidUuid(sidecarImg)) return sidecarImg;
    return DEFAULT_AUTO_MODEL_ID;
  };

  const mappedAssistantId = toDeterministicUuidOrNull(nativeSettings.assistantId);
  const assistantId =
    mappedAssistantId && assistants.some((a) => a.id === mappedAssistantId)
      ? mappedAssistantId
      : (typeof assistants[0]?.id === "string" && isValidUuid(assistants[0].id)
          ? String(assistants[0].id)
          : DEFAULT_ASSISTANT_ID);

  const mappedSelectedTts = toDeterministicUuidOrNull(nativeSettings.selectedTTSProviderId);
  const selectedTTSProviderId =
    mappedSelectedTts && ttsProviders.some((p) => p.id === mappedSelectedTts)
      ? mappedSelectedTts
      : (typeof ttsProviders[0]?.id === "string" && isValidUuid(ttsProviders[0].id)
          ? String(ttsProviders[0].id)
          : DEFAULT_SYSTEM_TTS_ID);

  // 修复 D-2：selectedASRProviderId 在 Settings.kt 是可空 `Uuid? = null`！未命中或为空时必须写 null，绝不填假随机 UUID！
  const mappedSelectedAsr = toDeterministicUuidOrNull(nativeSettings.selectedASRProviderId);
  const selectedASRProviderId =
    mappedSelectedAsr && asrProviders.some((p) => p.id === mappedSelectedAsr)
      ? mappedSelectedAsr
      : null;

  const favoriteModels = uniqueStrings(
    (nativeSettings.favoriteModels ?? [])
      .map((id) => toDeterministicUuidOrNull(id) ?? "")
      .filter((id) => isValidUuid(id)),
  );

  const webDav = normalizeWebDavConfig(nativeSettings.webDavConfig);
  const s3 = normalizeS3Config(nativeSettings.s3Config);

  const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

  const checkReasoningEnum = (v: unknown): string => {
    const s = typeof v === "string" ? v.trim().toLowerCase() : "auto";
    return ANDROID_REASONING_LEVELS.has(s) ? s : "auto";
  };

  // 正向组装完整 Android Settings JSON（不含 `@Transient init`，附带 `BackupManager` 外置 `launchCount`）
  const out: Record<string, unknown> = {
    dynamicColor: nativeSettings.dynamicColor !== false,
    themeId: typeof nativeSettings.themeId === "string" && nativeSettings.themeId ? nativeSettings.themeId : "default",
    customThemes: Array.isArray(topSidecar.customThemes) ? topSidecar.customThemes : [],
    developerMode: nativeSettings.developerMode === true,
    displaySetting: encodeDisplaySettingForAndroid(nativeSettings.displaySetting, sidecar?.displaySetting),
    networkSetting: isRecord(topSidecar.networkSetting)
      ? topSidecar.networkSetting
      : { userAgent: "", proxyUrl: "", proxyUsername: "", proxyPassword: "", enableAutoRetry: true },
    favoriteModels,
    chatModelId: resolveRequiredModelUuid(nativeSettings.chatModelId),
    fastModelId: resolveRequiredModelUuid(nativeSettings.fastModelId),
    fastModelReasoningLevel: checkReasoningEnum(topSidecar.fastModelReasoningLevel),
    memoryModelId: isValidUuid(topSidecar.memoryModelId) ? String(topSidecar.memoryModelId).trim() : null,
    memoryModelReasoningLevel: checkReasoningEnum(topSidecar.memoryModelReasoningLevel),
    imageGenerationModelId: resolveImageGenModelUuid(),
    // 双向改名：PC titleGenerationEnabled → Android enableAutoTitle
    enableAutoTitle: nativeSettings.titleGenerationEnabled !== false,
    enableToolAutoApproval:
      typeof topSidecar.enableToolAutoApproval === "boolean" ? topSidecar.enableToolAutoApproval : true,
    titlePrompt: nativeSettings.titlePrompt ?? "",
    translateModeId: resolveRequiredModelUuid(nativeSettings.translateModeId),
    translatePrompt: nativeSettings.translatePrompt ?? "",
    translateThinkingBudget:
      typeof nativeSettings.translateThinkingBudget === "number" &&
      Number.isFinite(nativeSettings.translateThinkingBudget)
        ? Math.max(0, Math.trunc(nativeSettings.translateThinkingBudget))
        : 0,
    translateTargetLanguage:
      typeof topSidecar.translateTargetLanguage === "string" && topSidecar.translateTargetLanguage
        ? topSidecar.translateTargetLanguage
        : "zh-CN",
    enableSuggestion: nativeSettings.enableSuggestion !== false,
    suggestionPrompt: nativeSettings.suggestionPrompt ?? "",
    enableAutoCompress:
      typeof topSidecar.enableAutoCompress === "boolean" ? topSidecar.enableAutoCompress : true,
    autoCompressThreshold: clampNum(topSidecar.autoCompressThreshold, 0.5, 0.95, 0.8),
    ocrModelId: resolveRequiredModelUuid(nativeSettings.ocrModelId),
    ocrPrompt: nativeSettings.ocrPrompt ?? "",
    assistantId,
    providers,
    chatGPTRegistrations: Array.isArray(topSidecar.chatGPTRegistrations)
      ? topSidecar.chatGPTRegistrations
      : [],
    assistants,
    assistantTags,
    ...(searchFiltered.services.length > 0
      ? {
          searchServices: searchFiltered.services,
          searchServiceSelected: searchFiltered.selectedIndex,
        }
      : {}),
    searchCommonOptions: isRecord(nativeSettings.searchCommonOptions)
      ? {
          resultSize:
            typeof nativeSettings.searchCommonOptions.resultSize === "number" &&
            Number.isFinite(nativeSettings.searchCommonOptions.resultSize)
              ? Math.max(1, Math.trunc(nativeSettings.searchCommonOptions.resultSize))
              : 10,
        }
      : { resultSize: 10 },
    mcpServers: mcpEncoded.servers,
    webDavConfig: {
      url: webDav.url,
      username: webDav.username,
      password: webDav.password,
      path: webDav.path,
      items: normalizeBackupItems(webDav.items),
    },
    s3Config: {
      endpoint: s3.endpoint,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      bucket: s3.bucket,
      region: s3.region,
      pathStyle: s3.pathStyle,
      path: s3.path,
      items: normalizeBackupItems(s3.items),
    },
    uploadS3Config: isRecord(topSidecar.uploadS3Config)
      ? normalizeS3Config(topSidecar.uploadS3Config as Record<string, unknown>)
      : normalizeS3Config({}),
    mediaGenerationProviders: Array.isArray(topSidecar.mediaGenerationProviders)
      ? topSidecar.mediaGenerationProviders
      : [],
    ttsProviders,
    selectedTTSProviderId,
    defaultTTSPlaybackSpeed: clampNum(topSidecar.defaultTTSPlaybackSpeed, 0.5, 2.0, 1.0),
    asrProviders,
    selectedASRProviderId,
    modeInjections:
      modeInjections.length > 0
        ? modeInjections
        : [
            {
              type: "mode",
              id: DEFAULT_LEARNING_MODE_ID,
              name: "Learning Mode",
              enabled: true,
              priority: 0,
              position: "after_system_prompt",
              content:
                "Use Socratic guidance. Ask questions, give hints, and help the user build understanding.",
              injectDepth: 4,
              role: "user",
            },
          ],
    lorebooks,
    quickMessages,
    webServerEnabled: typeof topSidecar.webServerEnabled === "boolean" ? topSidecar.webServerEnabled : false,
    webServerPort:
      typeof topSidecar.webServerPort === "number" && Number.isFinite(topSidecar.webServerPort)
        ? Math.trunc(topSidecar.webServerPort)
        : 8080,
    webServerJwtEnabled:
      typeof sidecar?.isolatedSettings?.webServerJwtEnabled === "boolean"
        ? sidecar.isolatedSettings.webServerJwtEnabled
        : false,
    webServerAccessPassword:
      typeof topSidecar.webServerAccessPassword === "string" ? topSidecar.webServerAccessPassword : "",
    webServerLocalhostOnly:
      typeof topSidecar.webServerLocalhostOnly === "boolean" ? topSidecar.webServerLocalhostOnly : false,
    backupReminderConfig: isRecord(topSidecar.backupReminderConfig)
      ? topSidecar.backupReminderConfig
      : { enabled: false, intervalDays: 7, lastBackupTime: 0 },
    sponsorAlertDismissedAt:
      typeof topSidecar.sponsorAlertDismissedAt === "number" &&
      Number.isFinite(topSidecar.sponsorAlertDismissedAt)
        ? Math.trunc(topSidecar.sponsorAlertDismissedAt)
        : 0,
    launchCount:
      typeof sidecar?.launchCount === "number" && Number.isFinite(sidecar.launchCount) && sidecar.launchCount >= 0
        ? Math.trunc(sidecar.launchCount)
        : 0,
  };

  // 透传任何未来 Android 新增的未知顶层键（排除已知 PC-only 键与 transient `init`）
  const pcKnownKeys = new Set(Object.keys(SETTINGS_FIELD_CONTRACTS));
  for (const [k, v] of Object.entries(topSidecar)) {
    if (k !== "init" && !(k in out) && !pcKnownKeys.has(k)) {
      out[k] = structuredClone(v);
    }
  }

  if (options?.backupNameById && options.backupNameById.size > 0) {
    return JSON.parse(
      rewritePcUrlsToAndroidUpload(JSON.stringify(out), options.backupNameById),
    ) as Record<string, unknown>;
  }

  return out;
}

// ── `APP → PC` `settings.json` 解码与七层合并（零污染运行时 `state.settings`）──

const KNOWN_PC_ASSISTANT_KEYS = new Set([
  "id",
  "chatModelId",
  "name",
  "avatar",
  "useAssistantAvatar",
  "tags",
  "systemPrompt",
  "temperature",
  "topP",
  "contextMessageLimit",
  "contextMessageSize",
  "streamOutput",
  "enableMemory",
  "useGlobalMemory",
  "enableRecentChatsReference",
  "messageTemplate",
  "presetMessages",
  "quickMessageIds",
  "regexes",
  "reasoningLevel",
  "maxTokens",
  "customHeaders",
  "customBodies",
  "mcpServers",
  "mcpToolOverrides",
  "enginePluginIds",
  "localTools",
  "enableWebSearch",
  "background",
  "backgroundOpacity",
  "modeInjectionIds",
  "lorebookIds",
  "enabledSkills",
  "enableTimeReminder",
  "timeReminderIntervalMinutes",
  "allowConversationSystemPrompt",
]);

export function decodeAndMergeAndroidSettingsIntoPc(
  pcSettings: Settings,
  rawAndroidSettings: Record<string, unknown>,
  options?: {
    priorSidecar?: AndroidSidecarData | null;
    androidFilenameToPcId?: ReadonlyMap<string, number>;
  },
): {
  mergedSettings: Settings;
  nextSidecar: AndroidSidecarData;
} {
  const migratedApp = migrateAndroidSettingsJsonObject(rawAndroidSettings);
  const pc = pcSettings;
  const defaults = defaultSettings();

  const nextSidecar: AndroidSidecarData = {
    version: 1,
    updatedAt: new Date().toISOString(),
    ...(options?.priorSidecar ? structuredClone(options.priorSidecar) : {}),
  };
  nextSidecar.updatedAt = new Date().toISOString();

  // 1) 提取顶层 Android 独有旁车项 + 外置 launchCount + 未知未来 Android 顶层字段
  if (typeof migratedApp.launchCount === "number" && Number.isFinite(migratedApp.launchCount)) {
    nextSidecar.launchCount = Math.max(0, Math.trunc(migratedApp.launchCount));
  }
  const topSidecar: Record<string, JsonValue> = {
    ...(nextSidecar.topLevelSettings ?? {}),
  };
  for (const key of ANDROID_TOP_LEVEL_SIDECAR_KEYS) {
    if (key in migratedApp && migratedApp[key] !== undefined) {
      topSidecar[key] = structuredClone(migratedApp[key] as JsonValue);
    }
  }
  const knownAllKeys = new Set([
    ...Object.keys(ANDROID_SETTINGS_PROPERTY_REGISTRY),
    ...Object.keys(SETTINGS_FIELD_CONTRACTS),
    "launchCount",
    "titleModelId",
    "suggestionModelId",
  ]);
  for (const [k, v] of Object.entries(migratedApp)) {
    if (!knownAllKeys.has(k) && v !== undefined) {
      topSidecar[k] = structuredClone(v as JsonValue);
    }
  }
  if (Object.keys(topSidecar).length > 0) {
    nextSidecar.topLevelSettings = topSidecar;
  }

  // 双端物理隔离顶层项：webServerJwtEnabled 仅入旁车，不覆盖桌面端
  const isolated: NonNullable<AndroidSidecarData["isolatedSettings"]> = {
    ...(nextSidecar.isolatedSettings ?? {}),
  };
  if (typeof migratedApp.webServerJwtEnabled === "boolean") {
    isolated.webServerJwtEnabled = migratedApp.webServerJwtEnabled;
  }

  // 2) 供应商合并（含 Sean AI 跳过、22+2 空壳跳过、ChatGPT SIWC/Grok 双轨、Model 负向墓碑反推）
  const accountProviders: Record<string, Record<string, JsonValue>> = {
    ...(nextSidecar.accountProviders ?? {}),
  };
  const mergedProviders = mergeAppProvidersIntoPc(
    pc.providers ?? [],
    (Array.isArray(migratedApp.providers) ? migratedApp.providers : []) as any[],
    accountProviders,
  );
  if (Object.keys(accountProviders).length > 0) {
    nextSidecar.accountProviders = accountProviders;
  }

  // 收集存活模型 ID 集（含 DEFAULT_AUTO_MODEL_ID），用于防止跳过 Sean AI 或随机占位后写入悬空 UUID（修复 D-4）
  const validMergedModelIds = new Set<string>([DEFAULT_AUTO_MODEL_ID]);
  for (const provider of mergedProviders) {
    for (const model of provider?.models ?? []) {
      if (typeof model?.id === "string" && model.id) validMergedModelIds.add(model.id);
      if (typeof model?.modelId === "string" && model.modelId) validMergedModelIds.add(model.modelId);
    }
  }

  const mediaGenModelIds = new Set<string>();
  if (Array.isArray(migratedApp.mediaGenerationProviders)) {
    for (const mp of migratedApp.mediaGenerationProviders) {
      if (isRecord(mp) && Array.isArray(mp.models)) {
        for (const mm of mp.models) {
          if (isRecord(mm) && typeof mm.id === "string" && mm.id) mediaGenModelIds.add(mm.id);
        }
      }
    }
  }

  const pickScalar = <K extends keyof Settings>(pcKey: K, androidKey: string = pcKey): Settings[K] => {
    const pcVal = pc[pcKey];
    if (!(androidKey in migratedApp)) return pcVal;
    const defVal = defaults[pcKey];
    return (pcVal == null || pcVal === defVal ? migratedApp[androidKey] : pcVal) as Settings[K];
  };

  // 模型 ID 安全合并：PC 已定制且存活 → 保 PC；否则仅当 APP 模型在合并后供应商中真实存在时采纳（根治 D-4 悬空 UUID）
  const pickValidModelId = (
    pcKey: "chatModelId" | "fastModelId" | "translateModeId" | "ocrModelId",
    androidKeys: readonly string[],
  ): string => {
    const pcVal = typeof pc[pcKey] === "string" ? pc[pcKey].trim() : "";
    const defVal = typeof defaults[pcKey] === "string" ? defaults[pcKey].trim() : "";
    if (pcVal && pcVal !== defVal && validMergedModelIds.has(pcVal)) {
      return pcVal;
    }
    for (const ak of androidKeys) {
      const appVal = typeof migratedApp[ak] === "string" ? String(migratedApp[ak]).trim() : "";
      if (appVal && validMergedModelIds.has(appVal)) {
        return appVal;
      }
    }
    if (pcVal && validMergedModelIds.has(pcVal)) return pcVal;
    return defVal;
  };

  // imageGenerationModelId：若命中手机端独立 mediaGenerationProviders，存入旁车保真，不把悬空 UUID 写进 PC
  const resolveImportedImageGenModelId = (): string => {
    const appImg = typeof migratedApp.imageGenerationModelId === "string"
      ? migratedApp.imageGenerationModelId.trim()
      : "";
    if (appImg && mediaGenModelIds.has(appImg)) {
      isolated.imageGenerationModelId = appImg;
    }
    const pcImg = typeof pc.imageGenerationModelId === "string" ? pc.imageGenerationModelId.trim() : "";
    if (pcImg && validMergedModelIds.has(pcImg)) return pcImg;
    if (appImg && appImg !== DEFAULT_AUTO_MODEL_ID && validMergedModelIds.has(appImg)) return appImg;
    return defaults.imageGenerationModelId;
  };
  const nextImageGenModelId = resolveImportedImageGenModelId();
  if (Object.keys(isolated).length > 0) {
    nextSidecar.isolatedSettings = isolated;
  }

  // 3) DisplaySetting 合并：双端人体工学隔离 sendOnEnter 与 chatFontFamily/chatCustomFont*，Android 独有项入旁车
  const pcDisplay = isRecord(pc.displaySetting) ? { ...pc.displaySetting } : {};
  const appDisplay = isRecord(migratedApp.displaySetting) ? migratedApp.displaySetting : {};
  const sidecarDisplay: Record<string, JsonValue> = {
    ...(nextSidecar.displaySetting ?? {}),
  };

  for (const key of ANDROID_DISPLAY_SIDECAR_KEYS) {
    if (key in appDisplay && appDisplay[key] !== undefined) {
      sidecarDisplay[key] = structuredClone(appDisplay[key] as JsonValue);
    }
  }
  if (Object.keys(sidecarDisplay).length > 0) {
    nextSidecar.displaySetting = sidecarDisplay;
  }

  if (typeof appDisplay.userNickname === "string" && appDisplay.userNickname.trim()) {
    pcDisplay.userNickname = appDisplay.userNickname;
  }
  if (isRecord(appDisplay.userAvatar)) {
    const decodedAvatar = decodeAvatarFromAndroid(appDisplay.userAvatar);
    if (decodedAvatar.type !== "dummy") {
      pcDisplay.userAvatar = decodedAvatar;
    }
  }
  for (const key of ANDROID_DISPLAY_SHARED_KEYS) {
    if (key === "userNickname") continue;
    if (key in appDisplay && appDisplay[key] !== undefined) {
      pcDisplay[key] = appDisplay[key] as JsonValue;
    }
  }

  // 4) Assistants 解码与旁车提取
  const assistantExtras: Record<string, Record<string, JsonValue>> = {
    ...(nextSidecar.assistantExtras ?? {}),
  };
  const decodedAppAssistants = (Array.isArray(migratedApp.assistants) ? migratedApp.assistants : [])
    .filter(isRecord)
    .map((rawA) => {
      const aid = typeof rawA.id === "string" && rawA.id.trim() ? rawA.id.trim() : crypto.randomUUID();
      const perExtra: Record<string, JsonValue> = { ...(assistantExtras[aid] ?? {}) };
      for (const [k, v] of Object.entries(rawA)) {
        if (!KNOWN_PC_ASSISTANT_KEYS.has(k) && v !== undefined) {
          perExtra[k] = structuredClone(v as JsonValue);
        }
      }
      if (Object.keys(perExtra).length > 0) {
        assistantExtras[aid] = perExtra;
      }

      // 校验助手级 chatModelId：若指向已跳过的 Sean AI 体验模型则置 null 回落全局模型
      const rawChatMid = typeof rawA.chatModelId === "string" ? rawA.chatModelId.trim() : "";
      const validChatMid =
        rawChatMid && validMergedModelIds.has(rawChatMid) ? rawChatMid : null;

      const copyA: Record<string, unknown> = {};
      for (const k of KNOWN_PC_ASSISTANT_KEYS) {
        if (k in rawA) copyA[k] = rawA[k];
      }
      copyA.id = aid;
      copyA.chatModelId = validChatMid;
      if (isRecord(rawA.avatar)) {
        copyA.avatar = decodeAvatarFromAndroid(rawA.avatar);
      }
      if (Array.isArray(rawA.localTools)) {
        copyA.localTools = rawA.localTools
          .map((t) => (typeof t === "string" ? t : isRecord(t) && typeof t.type === "string" ? t.type : ""))
          .filter(Boolean);
      }
      return copyA;
    });
  if (Object.keys(assistantExtras).length > 0) {
    nextSidecar.assistantExtras = assistantExtras;
  }

  const mergedAssistants = withPcEnginePluginBindings(
    mergeById(decodedAppAssistants as any[], pc.assistants ?? []),
    pc.assistants ?? [],
  );

  // 5) SearchServices 合并与下标重定位
  const mergedSearchServices = mergeAppSearchServicesIntoPc(
    (Array.isArray(pc.searchServices) ? pc.searchServices : []) as { type?: string; apiKey?: JsonValue; id: string }[],
    (Array.isArray(migratedApp.searchServices) ? migratedApp.searchServices : []) as {
      type?: string;
      apiKey?: JsonValue;
      id: string;
    }[],
  );
  const resolveSearchSelected = (): number => {
    const pcServices = (Array.isArray(pc.searchServices) ? pc.searchServices : []) as { id?: string; type?: string }[];
    if (pc.searchServiceSelected !== defaults.searchServiceSelected) {
      const pcSelId = String(pcServices[pc.searchServiceSelected]?.id ?? "");
      if (pcSelId) {
        const relocated = mergedSearchServices.findIndex((s) => String(s.id ?? "") === pcSelId);
        if (relocated >= 0) return relocated;
      }
      return Math.min(Math.max(0, pc.searchServiceSelected), Math.max(0, mergedSearchServices.length - 1));
    }
    const appIdx = Number(migratedApp.searchServiceSelected);
    const appList = (Array.isArray(migratedApp.searchServices) ? migratedApp.searchServices : []) as {
      id?: string;
      type?: string;
    }[];
    const target = appList[appIdx];
    if (!target) return 0;
    const targetId = String(target.id ?? "");
    if (targetId) {
      const byId = mergedSearchServices.findIndex((s) => String(s.id ?? "") === targetId);
      if (byId >= 0) return byId;
    }
    const targetType = String(target.type ?? "");
    if (!targetType) return 0;
    const found = mergedSearchServices.findIndex((s) => String(s.type ?? "") === targetType);
    return found >= 0 ? found : 0;
  };

  // 6) WebDAV & S3（PC 未配 URL/Endpoint 时采用 APP 配置，完整保留 S3Config.path 与空数组 items）
  const mergedWebDav = String(pc.webDavConfig?.url ?? "").trim()
    ? pc.webDavConfig
    : isRecord(migratedApp.webDavConfig)
      ? normalizeWebDavConfig(migratedApp.webDavConfig as Record<string, unknown>)
      : pc.webDavConfig;

  const mergedS3 = String(pc.s3Config?.endpoint ?? "").trim()
    ? pc.s3Config
    : isRecord(migratedApp.s3Config)
      ? normalizeS3Config(migratedApp.s3Config as Record<string, unknown>)
      : pc.s3Config;

  const mergedAsr = mergeKeyedCollectionById(
    pc.asrProviders ?? [],
    (Array.isArray(migratedApp.asrProviders) ? migratedApp.asrProviders : []) as any[],
  );
  const mergedTts = mergeKeyedCollectionById(
    pc.ttsProviders ?? [],
    (Array.isArray(migratedApp.ttsProviders) ? migratedApp.ttsProviders : []) as any[],
  );

  // 双向改名：Android enableAutoTitle → PC titleGenerationEnabled（当 PC 仍为默认值时采纳 APP）
  const nextTitleGenerationEnabled =
    pc.titleGenerationEnabled === defaults.titleGenerationEnabled &&
    typeof migratedApp.enableAutoTitle === "boolean"
      ? migratedApp.enableAutoTitle
      : pc.titleGenerationEnabled;

  const rawSelectedAssistantId = pickScalar("assistantId");
  const resolvedAssistantId = mergedAssistants.some((a) => a.id === rawSelectedAssistantId)
    ? rawSelectedAssistantId
    : (mergedAssistants[0]?.id ?? DEFAULT_ASSISTANT_ID);

  const rawSelectedAsr = pickScalar("selectedASRProviderId");
  const resolvedAsrId =
    typeof rawSelectedAsr === "string" && mergedAsr.some((a) => a.id === rawSelectedAsr)
      ? rawSelectedAsr
      : null;

  const rawSelectedTts = pickScalar("selectedTTSProviderId");
  const resolvedTtsId =
    typeof rawSelectedTts === "string" && mergedTts.some((t) => t.id === rawSelectedTts)
      ? rawSelectedTts
      : (mergedTts[0]?.id ?? DEFAULT_SYSTEM_TTS_ID);

  let mergedSettings: Settings = {
    // AppConfig
    dynamicColor: Boolean(pickScalar("dynamicColor")),
    themeId: String(pickScalar("themeId") ?? defaults.themeId),
    developerMode: Boolean(pickScalar("developerMode")),
    displaySetting: pcDisplay,
    preferredPort: pc.preferredPort,
    workspaceLastPermissionPreset: pc.workspaceLastPermissionPreset,
    keybindings: pc.keybindings,
    webServerJwtEnabled: pc.webServerJwtEnabled,
    ...(pc.webPasswordHash !== undefined ? { webPasswordHash: pc.webPasswordHash } : {}),
    ...(pc.shellPath !== undefined ? { shellPath: pc.shellPath } : {}),
    ...(pc.devPiPluginPaths !== undefined ? { devPiPluginPaths: pc.devPiPluginPaths } : {}),

    // ModelConfig
    favoriteModels: uniqueStrings([
      ...(Array.isArray(pc.favoriteModels) ? pc.favoriteModels : []),
      ...(Array.isArray(migratedApp.favoriteModels)
        ? migratedApp.favoriteModels
            .filter((x): x is string => typeof x === "string")
            .filter((id) => validMergedModelIds.has(id))
        : []),
    ]),
    chatModelId: pickValidModelId("chatModelId", ["chatModelId"]),
    fastModelId: pickValidModelId("fastModelId", ["fastModelId", "titleModelId", "suggestionModelId"]),
    enableSuggestion: Boolean(pickScalar("enableSuggestion")),
    titleGenerationEnabled: nextTitleGenerationEnabled,
    translateModeId: pickValidModelId("translateModeId", ["translateModeId"]),
    imageGenerationModelId: nextImageGenModelId,
    enableImageGeneration: pc.enableImageGeneration,
    ocrModelId: pickValidModelId("ocrModelId", ["ocrModelId"]),
    compressModelId: pc.compressModelId,
    promptOptimizeModelId: pc.promptOptimizeModelId,
    assistantId: resolvedAssistantId,

    // PromptConfig
    promptOptimizePrompt: pc.promptOptimizePrompt,
    imageGenerationPrompt: pc.imageGenerationPrompt,
    translateThinkingBudget: Number(pickScalar("translateThinkingBudget") ?? 0),
    titlePrompt: String(pickScalar("titlePrompt") ?? defaults.titlePrompt),
    translatePrompt: String(pickScalar("translatePrompt") ?? defaults.translatePrompt),
    suggestionPrompt: String(pickScalar("suggestionPrompt") ?? defaults.suggestionPrompt),
    ocrPrompt: String(pickScalar("ocrPrompt") ?? defaults.ocrPrompt),
    compressPrompt: pc.compressPrompt,

    // SearchConfig
    enableWebSearch: pc.enableWebSearch,
    searchServices: mergedSearchServices as unknown as JsonValue[],
    searchCommonOptions: {
      ...(pc.searchCommonOptions ?? {}),
      ...(isRecord(migratedApp.searchCommonOptions)
        ? (migratedApp.searchCommonOptions as Record<string, JsonValue>)
        : {}),
    },
    searchServiceSelected: resolveSearchSelected(),
    dismissedSearchServiceTypes: pc.dismissedSearchServiceTypes,

    // VoiceConfig
    asrProviders: mergedAsr,
    selectedASRProviderId: resolvedAsrId,
    ttsProviders: mergedTts,
    selectedTTSProviderId: resolvedTtsId,

    // ModelLayerConfig
    providers: mergedProviders,
    assistants: mergedAssistants,
    assistantTags: mergeById(
      (Array.isArray(migratedApp.assistantTags) ? migratedApp.assistantTags.filter(isRecord) : []) as any[],
      (pc.assistantTags ?? []) as any[],
    ),
    dismissedProviderIds: pc.dismissedProviderIds,
    dismissedAssistantIds: pc.dismissedAssistantIds,
    ...(pc.deletedProviderPositions !== undefined
      ? { deletedProviderPositions: pc.deletedProviderPositions }
      : {}),

    // ToolConfig
    mcpServers: mergeById(
      (Array.isArray(migratedApp.mcpServers) ? migratedApp.mcpServers.filter(isRecord) : []) as any[],
      (pc.mcpServers ?? []) as any[],
    ),
    modeInjections: mergeById(
      (Array.isArray(migratedApp.modeInjections) ? migratedApp.modeInjections.filter(isRecord) : []) as any[],
      (pc.modeInjections ?? []) as any[],
    ),
    lorebooks: mergeById(
      (Array.isArray(migratedApp.lorebooks) ? migratedApp.lorebooks.filter(isRecord) : []) as any[],
      (pc.lorebooks ?? []) as any[],
    ),
    quickMessages: mergeById(
      (Array.isArray(migratedApp.quickMessages) ? migratedApp.quickMessages.filter(isRecord) : []) as any[],
      (pc.quickMessages ?? []) as any[],
    ),

    // StorageConfig
    webDavConfig: mergedWebDav,
    s3Config: mergedS3,

    // NetworkConfig / MemoryConfig / PluginConfig
    proxyConfig: pc.proxyConfig,
    memorySettings: pc.memorySettings,
    enginePlugins: pc.enginePlugins,
    pluginMarketSources: pc.pluginMarketSources,
  };

  if (options?.androidFilenameToPcId && options.androidFilenameToPcId.size > 0) {
    mergedSettings = rewriteAndroidFileUrlsDeep(
      mergedSettings as unknown as JsonValue,
      options.androidFilenameToPcId as Map<string, number>,
      { fileSchemeOnly: true },
    ) as unknown as Settings;
  }

  return {
    mergedSettings,
    nextSidecar,
  };
}
