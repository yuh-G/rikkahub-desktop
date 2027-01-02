// foundation/types/android-contract.ts — 安卓跨端契约判别符「单一事实源」。
//
// 背景(两起真实事故,见 backup/android-contract-sync.test.ts 头注):
//   ① custom_js 曾被误判 PC-only 过滤——其实它是安卓正式类型(人工核对看错模块);
//   ② PC 的 loading 占位 part 未过滤,导出到安卓 = 会话打不开。
// 结论:兼容性判定不能靠"开发新功能时惦记着"。本模块把「安卓认识哪些判别符」收敛成
// 唯一权威来源,两类消费方共享同一份,杜绝口径分叉:
//   - 同步哨兵(backup/android-contract-sync.test.ts):本机有安卓参考仓时,把这些清单
//     直接和 Kotlin 源码里的 @SerialName 比对,腐化即红——清单的可信度由它保证;
//   - 导出降级(backup/android-codec/):凡不在清单内的判别符一律降级/过滤,绝不让未知值硬发
//     给旧版 APP(那是"会话打不开"事故的来源)。
//
// ⚠️ 这些清单是"vendored 快照",会随安卓版本演进。要改它们,先更新安卓参考仓,再让
// android-contract-sync.test.ts 的同步层来核对——别手改清单去迁就测试。
//
// 归置说明:消息 part / 注解的「PC 全集」由各自类型文件就近维护(PC_MESSAGE_PART_TYPES /
// PC_MESSAGE_ANNOTATION_TYPES,带编译期双向断言),本模块不重复;TTS 的 PC 全集单源在
// media/tts-providers/registry.ts(TTS_PROVIDER_TYPES,由注册表键推导);ASR 的「本端认识」
// 集单源在 foundation/types/index.ts(PC_KNOWN_ASR_TYPES,此处中转再导出供媒体/契约两处消费)。
// 本模块只承载一类新数据:安卓判别符全集(vendored,供哨兵核对 + 导出降级共用)。

export { PC_KNOWN_ASR_TYPES } from "./index";

// ── 安卓 Room Schema 与判别符全集(vendored,以安卓参考仓 v3.5.1 Kotlin 源码 @SerialName 为准) ──
// 来源模块(由 backup/android-contract-sync.test.ts 在参考仓在场时自动机械比对):
// - app/schemas/me.rerere.rikkahub.data.db.AppDatabase/36.json
// - app/src/main/java/me/rerere/rikkahub/data/datastore/Settings.kt
// - app/src/main/java/me/rerere/rikkahub/data/sync/BackupManager.kt
// - app/src/main/java/me/rerere/rikkahub/data/model/Assistant.kt
// - app/src/main/java/me/rerere/rikkahub/data/ai/mcp/McpConfig.kt
// - app/src/main/java/me/rerere/rikkahub/data/ai/tools/local/LocalToolOption.kt
// - ai/src/main/java/me/rerere/ai/provider/ProviderSetting.kt
// - ai/src/main/java/me/rerere/ai/core/{Reasoning.kt, MessageRole.kt}
// - ai/src/main/java/me/rerere/ai/ui/{UIMessagePart.kt, UIMessageAnnotation.kt}
// - mediagen/src/main/java/me/rerere/mediagen/provider/MediaGenerationProviderSetting.kt
// - search/src/main/java/me/rerere/search/SearchService.kt
// - speech/.../tts/provider/TTSProviderSetting.kt
// - speech/.../asr/ASRProviderSetting.kt

export const ANDROID_ROOM_SCHEMA_VERSION = 36;
export const ANDROID_ROOM_IDENTITY_HASH = "8f4773902922a17974986d8e4646c090";

export const ANDROID_SEARCH_SERVICE_TYPES: ReadonlySet<string> = new Set([
  "bing_local", "zhipu", "tavily", "exa", "searxng", "linkup", "brave", "metaso", "ollama",
  "perplexity", "firecrawl", "jina", "bocha", "rikkahub", "grok", "tinyfish", "serper", "custom_js",
  "doubao", "deepseek", "kimi", "anysearch",
]);

/** 安卓 UIMessagePart 全判别符（含已 @Deprecated 但仍接受反序列化的 search/tool_call/tool_result 及 server_tool / notice）。 */
export const ANDROID_MESSAGE_PART_TYPES: ReadonlySet<string> = new Set([
  "text", "image", "video", "audio", "document", "reasoning",
  "search", "tool_call", "tool_result", "tool", "server_tool", "notice",
]);

export const ANDROID_ANNOTATION_TYPES: ReadonlySet<string> = new Set(["url_citation"]);

export const ANDROID_TTS_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  "openai", "gemini", "system", "minimax", "qwen", "groq", "xai", "mimo",
  "elevenlabs", "step", "fish-audio", "volcengine", "deepseek",
]);

export const ANDROID_ASR_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  "openai_realtime", "dashscope", "volcengine", "mimo", "step", "deepseek",
]);

export const ANDROID_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  "openai", "google", "claude", "chatgpt", "grok",
]);

export const ANDROID_MEDIA_GEN_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  "openai", "aliyun", "volcengine", "minimax", "openrouter", "apimart",
]);

export const ANDROID_MCP_SERVER_TYPES: ReadonlySet<string> = new Set([
  "sse", "streamable_http",
]);

export const ANDROID_REASONING_LEVELS: ReadonlySet<string> = new Set([
  "off", "auto", "low", "medium", "high", "xhigh", "max",
]);

export const ANDROID_INJECTION_POSITIONS: ReadonlySet<string> = new Set([
  "before_system_prompt",
  "after_system_prompt",
  "top_of_chat",
  "bottom_of_chat",
  "at_depth",
]);

export const ANDROID_MESSAGE_ROLES: ReadonlySet<string> = new Set([
  "system", "user", "assistant", "tool",
]);

export const ANDROID_TOOL_APPROVAL_STATES: ReadonlySet<string> = new Set([
  "auto", "pending", "approved", "auto_approved", "denied", "answered",
]);

export const ANDROID_CHAT_FONT_FAMILIES: ReadonlySet<string> = new Set([
  "default", "serif", "monospace", "custom",
]);

export const ANDROID_LOCAL_TOOL_OPTIONS: ReadonlySet<string> = new Set([
  "javascript_engine",
  "time_info",
  "clipboard",
  "tts",
  "ask_user",
  "screen_time",
  "calendar",
  "chart_display",
  "phone_use",
]);

export const ANDROID_DOUBAO_SEARCH_MODES: ReadonlySet<string> = new Set([
  "global",
  "custom",
]);

export const ANDROID_SERVER_TOOL_STATUSES: ReadonlySet<string> = new Set([
  "in_progress",
  "completed",
  "failed",
]);

export const ANDROID_REASONING_TYPES: ReadonlySet<string> = new Set([
  "reasoning_text",
  "summary_text",
]);

export const ANDROID_CHAIN_OF_THOUGHT_STYLES: ReadonlySet<string> = new Set([
  "card",
  "text",
]);

export const ANDROID_CHAT_SCROLL_MODES: ReadonlySet<string> = new Set([
  "pin_message",
  "follow_reply",
]);

export const ANDROID_BACKGROUND_EFFECT_TYPES: ReadonlySet<string> = new Set([
  "blur",
  "glass",
]);

export const ANDROID_CONVERSATION_SORT_ORDERS: ReadonlySet<string> = new Set([
  "update_time",
  "create_time",
]);

export const ANDROID_CLAUDE_PROMPT_CACHE_TTLS: ReadonlySet<string> = new Set([
  "5m",
  "1h",
]);

export const ANDROID_INPUT_SCHEMA_TYPES: ReadonlySet<string> = new Set([
  "object",
]);

// ── Android `Settings.kt` 全字段注册表（由 `backup/android-contract-sync.test.ts` 机械核对）──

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

/**
 * 单源自动派生的 Android `settings.json` 合法顶层键全集：
 * - 当前 `Settings.kt` 55 项注册表属性；
 * - `BackupManager.encodeSettings` 显式注入的 `"launchCount"`（BackupManager.kt:206）；
 * - 早期 Android `Settings` 历史废弃字段 `"titleModelId"` / `"suggestionModelId"`。
 */
export const ANDROID_RECOGNIZED_BACKUP_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(ANDROID_SETTINGS_PROPERTY_REGISTRY),
  "launchCount",
  "titleModelId",
  "suggestionModelId",
]);

/**
 * 校验解析后的 `settings.json` 对象是否确属 RikkaHub Android 备份配置（且非未初始化态）。
 */
export function isRecognizedAndroidSettingsObject(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj.init === true) {
    return false;
  }
  for (const key of Object.keys(obj)) {
    if (ANDROID_RECOGNIZED_BACKUP_SETTINGS_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

// ── PC-only 判别符导出过滤黑名单（与上方 ANDROID_* 严格不相交，由哨兵单测锁死）──────────

export const PC_ONLY_SEARCH_SERVICE_TYPES: ReadonlySet<string> = new Set<string>();

export const PC_ONLY_MESSAGE_PART_TYPES: ReadonlySet<string> = new Set(["loading"]);

export const PC_ONLY_ANNOTATION_TYPES: ReadonlySet<string> = new Set([
  "model_call_error",
  "ocr_fallback_error",
  "pi-fidelity",
  "compaction_boundary",
  "steered",
]);
