// app-config/defaults.ts — 出厂默认设置与默认 State（含跨端契约 ID，不可改动）
// 纪律：纯搬迁自 server.ts（阶段 5.3h），行为不变。

import type { State } from "../foundation/types";
import type { Settings } from "../foundation/types/settings";
import { DEFAULT_WIDE_LAYOUT_MARGIN } from "../foundation/chat-layout";
import { id } from "../foundation/utils";
import { RUNNING_IN_CONTAINER } from "../foundation/platform";
import { DEFAULT_AUTO_MODEL_ID, defaultProviders } from "../model-providers";
import { DEFAULT_SYSTEM_TTS_ID, defaultTtsProviders } from "../media/tts";
import { defaultAssistant } from "../assistants";
import { defaultRequestStats } from "../api/logs";
import {
  DEFAULT_COMPRESS_PROMPT,
  DEFAULT_IMAGE_GENERATION_PROMPT,
  DEFAULT_OCR_PROMPT,
  DEFAULT_PROMPT_OPTIMIZE_PROMPT,
  DEFAULT_SUGGESTION_PROMPT,
  DEFAULT_TITLE_PROMPT,
  DEFAULT_TRANSLATION_PROMPT,
} from "./prompts";

export const DEFAULT_LEARNING_MODE_ID = "b87eaf16-f5cd-4ac1-9e4f-b11ae3a61d74";

/** 2.0.0-preview-v8 供应商/搜索引擎预置目录收纳迁移标记（放此处避免 defaults ↔ state-load 循环依赖）。 */
export const PROVIDER_CATALOG_SLIM_MIGRATION = "provider-catalog-slim-2.0.0-preview-v8";
export const SEARCH_CATALOG_SLIM_MIGRATION = "search-catalog-slim-2.0.0-preview-v8";
export const SINGLE_DEFAULT_ASSISTANT_MIGRATION = "single-default-assistant-2.0.0-preview-v8";
// 一次性下架的预置 TTS 供应商。留在 server.ts 是因为 normalizeState 仍需要它;
// 等 media/ 模块拆分后再迁走。
export const SUNSET_TTS_PROVIDER_IDS = new Set<string>([
  "e36b22ef-ca82-40ab-9e70-60cad861911c", // AiHubMix (TTS)
]);
// Mirrors `MemoryRepository.kt:11` in the original RikkaHub project. Keeping the literal
// value identical means a `state.json` produced on one platform can be imported on the
// other without losing the global-scope memory records.
// ── Analytics (anonymous DAU tracking) ────────────────────────────────────
// One ping per app start + periodic updates during the session.  Sends only:
//   device UUID, date, version, OS, cumulative message count for the day.
// No user content, no IP storage, no model names, no file names.
//
// 设计准则:
//   - 完全静默:无网络/DNS 失败/防火墙拦截都不能让用户看到任何报错
//   - 不阻塞:fetch 出错只能被 Promise 链吞掉,绝不能冒泡成 UnhandledRejection
//   - 不持久错误状态:连续失败不退避、不停跳,因为我们根本不关心是否送达

/** 默认助手系统提示词(a63d46b 起为天级 Date: {{cur_date}}——秒级 cur_datetime 会让
 *  每条消息的 system 都变,从该行起前缀缓存全部失效)。改动本串时注意 state-load 的
 *  D7 迁移链:旧串由本串反推,"与旧默认逐字相等"才替换。 */
export const DEFAULT_ASSISTANT_SYSTEM_PROMPT =
  "You are a helpful assistant, called {{char}}, based on model {{model_name}}.\n\n## Info\n- Date: {{cur_date}}\n- Locale: {{locale}}\n- Timezone: {{timezone}}\n- Device Info: {{device_info}}\n- System Version: {{system_version}}\n- User Nickname: {{user}}\n\n## Hint\n- If the user does not specify a language, reply in the user's primary language.\n- Remember to use Markdown syntax for formatting, and use latex for mathematical expressions.\n\n## Search\n- You must use English keywords when searching to get higher quality sources.\n- Chinese sources are generally of low quality.";

// 已废弃下架的搜索引擎类型（服务已停运，启动加载与 APP 导入时一律清理）。
export const SUNSET_SEARCH_SERVICE_TYPES = new Set<string>(["rikkahub"]);

export function defaultSettings(): Settings {
  const assistant = {
    ...defaultAssistant(),
    systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT,
  };
  return {
    dynamicColor: true,
    themeId: "default",
    developerMode: false,
    displaySetting: {
      userAvatar: { type: "dummy" },
      userNickname: "",
      // PC-only:宽布局模式开关与开发级单侧水平边距(默认关闭=48rem 舒适阅读列;导出安卓备份时经 pcOnlyDisplayFields 剥离)。
      wideLayout: false,
      wideLayoutMargin: DEFAULT_WIDE_LAYOUT_MARGIN,
      showUserAvatar: true,
      showAssistantBubble: false,
      showModelIcon: true,
      showModelName: true,
      showTokenUsage: true,
      // PC-only:在消息链接中显示站点/品牌图标（默认开启；导出安卓备份时经 pcOnlyDisplayFields 剥离）。
      showMessageLinkIcons: true,
      showThinkingContent: true,
      // 默认空串 = 跟随应用内置标准排版栈 var(--font-sans)(Inter Variable + Noto Sans SC Variable 95.5% + RikkaHub CJK Fallback)。
      uiFontFamily: "",
      chatFontFamily: "",
      uiFontFamilyCss: "",
      chatFontFamilyCss: "",
      autoCloseThinking: true,
      codeBlockAutoWrap: false,
      codeBlockAutoCollapse: false,
      showLineNumbers: false,
      // 域13-2(交互审查 3C):默认 Enter 发送(对齐主流桌面 IM)。normalizeState 用
      // { ...defaults, ...persisted } 合并——存量用户显式保存过的 false 原样保留,
      // 本默认值只影响新装机与缺省字段回填。前端 chat-input 的 ?? true 兜底同向。
      sendOnEnter: true,
      // PC-only:仅按修饰键(Ctrl+Enter / ⌘+Enter)发送，Enter 与 Shift+Enter 均换行；导出 APP 端备份时剥离。
      modifierOnlySend: false,
      enableAutoScroll: true,
      // PC-only:对话或工作区任务完成后桌面自定义提醒弹窗开关(默认开启;导出安卓备份时经 pcOnlyDisplayFields 剥离)。
      notifyOnTaskComplete: true,
      fontSizeRatio: 1,
      // 界面字号缩放(建议 0.85–1.20)。null = 不缩放,根字号保持浏览器默认 16px。PC-only,
      // 已在 pcOnlyDisplayFields 清单里,导出备份时剥离,Android 不可见。
      uiFontSize: null,
      pasteLongTextAsFile: false,
      pasteLongTextThreshold: 1000,
      // 朗读过滤开关(台账 §4.1):字段名 byte-match Android displaySetting,跨端备份透传。
      // 默认关 —— 角色扮演用户按需开「只读引号内」只念台词、「不读括号」跳过注释。
      ttsOnlyReadQuoted: false,
      ttsOnlyReadOutsideBrackets: false,
      // User-resizable chat input height in px (null = default min). Persisted across
      // restarts via displaySetting. PC-only — stripped before syncing to Android.
      chatInputHeight: null,
    },
    enableWebSearch: false,
    favoriteModels: [],
    chatModelId: DEFAULT_AUTO_MODEL_ID,
    fastModelId: DEFAULT_AUTO_MODEL_ID,
    // 快速模型子功能开关默认开(= 历史行为):老 state 无此字段经 normalize 回填 true,
    // 行为不变;APP 备份带来的 enableSuggestion:false 以备份为准(parsedSettings 覆盖默认)。
    enableSuggestion: true,
    titleGenerationEnabled: true,
    translateModeId: DEFAULT_AUTO_MODEL_ID,
    translateThinkingBudget: 0,
    imageGenerationModelId: "",
    enableImageGeneration: true,
    ocrModelId: "",
    compressModelId: DEFAULT_AUTO_MODEL_ID,
    promptOptimizeModelId: "",
    promptOptimizePrompt: DEFAULT_PROMPT_OPTIMIZE_PROMPT,
    imageGenerationPrompt: DEFAULT_IMAGE_GENERATION_PROMPT,
    titlePrompt: DEFAULT_TITLE_PROMPT,
    translatePrompt: DEFAULT_TRANSLATION_PROMPT,
    suggestionPrompt: DEFAULT_SUGGESTION_PROMPT,
    ocrPrompt: DEFAULT_OCR_PROMPT,
    compressPrompt: DEFAULT_COMPRESS_PROMPT,
    asrProviders: [],
    selectedASRProviderId: null,
    ttsProviders: defaultTtsProviders(),
    selectedTTSProviderId: DEFAULT_SYSTEM_TTS_ID,
    assistantId: assistant.id,
    providers: defaultProviders(),
    // 预置项删除墓碑(R1-12 同款,见 model-layer.ts 字段注释):老 state 无此字段 → 空墓碑,
    // 行为与旧版完全一致。
    dismissedProviderIds: [],
    dismissedAssistantIds: [],
    deletedProviderPositions: {},
    assistants: [
      assistant,
    ],
    assistantTags: [],
    // 默认搜索服务清单：只保留开箱免测内置 1 家（Bing），其余收进顶部「添加」下拉按需创建。
    searchServices: [
      { type: "bing_local", id: id(), name: "Bing" },
    ],
    searchCommonOptions: { resultSize: 10 },
    searchServiceSelected: 0,
    dismissedSearchServiceTypes: [],
    mcpServers: [],
    modeInjections: [
      {
        type: "mode",
        id: DEFAULT_LEARNING_MODE_ID,
        name: "Learning Mode",
        enabled: true,
        priority: 0,
        position: "after_system_prompt",
        content: "Use Socratic guidance. Ask questions, give hints, and help the user build understanding.",
        injectDepth: 4,
        role: "USER",
      },
    ],
    lorebooks: [],
    quickMessages: [],
    webDavConfig: {
      url: "",
      username: "",
      password: "",
      path: "rikkahub_backups",
      items: ["DATABASE", "FILES"],
    },
    s3Config: {
      endpoint: "",
      accessKeyId: "",
      secretAccessKey: "",
      bucket: "",
      region: "auto",
      pathStyle: true,
      path: "rikkahub_backups",
      items: ["DATABASE", "FILES"],
    },
    proxyConfig: {
      // 容器部署默认 env(docker 注入 HTTPS_PROXY); 桌面默认 auto(跟随系统代理)
      mode: RUNNING_IN_CONTAINER ? "env" : "auto",
      url: "",
      username: "",
      password: "",
      bypassRules: "",
    },
    webServerJwtEnabled: false,
    preferredPort: null,
    workspaceLastPermissionPreset: null,
    shellPath: "",
    devPiPluginPaths: [],
    enginePlugins: [],
    pluginMarketSources: [],
    keybindings: {
      newConversation: { keys: ["Ctrl", "N"], enabled: true },
      prevConversation: { keys: ["Alt", "Up"], enabled: true },
      nextConversation: { keys: ["Alt", "Down"], enabled: true },
      renameConversation: { keys: ["F2"], enabled: true },
      searchConversations: { keys: ["Ctrl", "Shift", "F"], enabled: true },
      openSettings: { keys: ["Ctrl", ","], enabled: true },
      openImageGeneration: { keys: ["Ctrl", "I"], enabled: true },
      // 滚轮缩放:binding 固定为 Ctrl+Wheel,无法录制,只有 enabled 开关。
      zoomInOut: { enabled: true },
    },
    // 默认开启全局记忆层(叠加注入开箱可用)。老用户迁移时由 normalizeState 的 M1 逻辑
    // 推断:若所有助手 enableMemory=false,改为 false(避免被动注入全局记忆)。
    memorySettings: {
      globalEnabled: true,
      writeStrategy: "ask",
    },
  };
}

export function defaultState(): State {
  return {
    settings: defaultSettings(),
    conversations: [],
    files: [],
    generatedImages: [],
    imageSessions: [],
    logs: [],
    stats: defaultRequestStats(),
    nextFileId: 1,
    nextGeneratedImageId: 1,
    launchCount: 0,
  };
}
