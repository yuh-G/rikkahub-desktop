// api/handlers/settings.ts — 设置路由（settings GET/stream、display/keybindings、assistant/*、mcp-server/*、
// mode-injection/*、lorebook/*、quick-message/*、search/*、模型与 provider/*、proxy/port）
// 纪律：纯搬迁自 server.ts routeApi()；settings 数据契约冻结。

import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { getRestoreEpoch, isRestoreCommitActive, isRestoreEpochCurrent } from "../../backup/mutex";
import type { Assistant, JsonValue, Provider, ProxyConfig, SearchService } from "../../foundation/types";
import type { Settings } from "../../foundation/types/settings";
import {
  DEFAULT_CHAT_COLUMN_MAX_REM,
  DEFAULT_WIDE_LAYOUT_MARGIN,
  MAX_WIDE_LAYOUT_MARGIN_PERCENT,
  MAX_WIDE_LAYOUT_MARGIN_PX,
  normalizeWideLayoutMarginOrDefault,
  parseWideLayoutMargin,
  resolveChatColumnCssMaxWidth,
} from "../../foundation/chat-layout";
import { getStringArray, id, isRecord } from "../../foundation/utils";
import { RUNNING_IN_CONTAINER } from "../../foundation/platform";
import { searchSelectionAfterDelete } from "../../foundation/search-selection";
import { handleSetWebPassword, handleWebAuthStatus, stripAuthSecrets } from "../auth";
import { refreshShellAvailability } from "../../workspace/runtime";
import { enginePluginsChanged } from "../../engines/index";
import { shellStatusPayload } from "./workspaces";
import {
  applyEffectiveProxy,
  friendlyRequestError,
  proxyStatusPayload,
  detectSystemProxy,
  detectSystemPacUrl,
  resolveEffectiveProxy,
} from "../../foundation/net";
import { state } from "../../persistence/json-store";
import { defaultAssistant, SECOND_DEFAULT_ASSISTANT_ID } from "../../assistants/index";
import { pickNonRepeatingAssistantId, resolveAssistantBauhausPresets } from "../../assets/icon-rules";
import { selectionOf, withMcpServerSelected, withMcpToolOverride, type McpSelection } from "../../assistants/extension-selection";
import { effectiveProviderForModel, firstProviderModel, CORE_PROVIDER_IDS, companionParentIdOfProvider, isCoreProviderId, normalizeDisabledAbilities, normalizeDisabledModalities, presetIdOfProvider, providerTestModel } from "../../model-providers/index";
import { oauthFlowFor } from "../../model-providers/auth/flows";
import { loadModelsDev, modelsDevCache, resetModelsDevRetryCooldown } from "../../inference-engine/providers";
import { normalizeUserContextLength } from "../../model-providers/model-limits";
import { normalizeModelReasoningOverride } from "../../model-providers/model-spec";
import { backfillModelCapabilities, backfillModelDisplayNames } from "../../model-providers/display-names";
import { syncMcpServerTools } from "../../tools/mcp";
import { normalizeMcpHeaders } from "../../tools/mcp-headers";
import { clearMcpOAuth, completeMcpOAuth, ensureFreshMcpToken, startMcpOAuth } from "../../tools/mcp-oauth";
import { retryMcpServerNow } from "../../tools/mcp-health";
import { listSkills } from "../../tools/skills";
import { testSearchService } from "../../search/index";
import { callImageGeneration } from "../../media/image-gen";
import { isImageCapableModel } from "../../media/image-capabilities";
import { memoryStore } from "../../memory/index";
import { invalidateContextSnapshots } from "../../inference-engine/context-snapshots";
import { addLog } from "../logs";
import { error, json, readJson, sseHeaders } from "../request";
import { broadcastMemoryUpdate, sseFrame } from "../sse";
import { deleteById, reorderByIds, uniqueStrings, upsertById, validateKnownJsonIds } from "../../foundation/utils";
import { captureDeletedPosition, insertListItem, upsertOrderedById } from "../../foundation/list-insert";
import { normalizePreferredPort, normalizeProxyConfig } from "../../foundation/net";
import { DEFAULT_LEARNING_MODE_ID, defaultSettings } from "../../app-config/defaults";
import { DEFAULT_ASSISTANT_ID } from "../../conversations";
import { DEFAULT_COMPRESS_PROMPT, DEFAULT_IMAGE_GENERATION_PROMPT, DEFAULT_OCR_PROMPT, DEFAULT_PROMPT_OPTIMIZE_PROMPT, DEFAULT_SUGGESTION_PROMPT, DEFAULT_TITLE_PROMPT, DEFAULT_TRANSLATION_PROMPT } from "../../app-config/prompts";
import { PI_COMPACTION_PROMPT } from "../../pi-engine/compaction-prompt-text";
import { updateSettings } from "../../app-config";
import { markProviderTestResult, providerAuthChanged } from "../../model-providers/checks";
import { endpointFor, fetchProviderBalance, fetchProviderModels, runProviderCheck } from "../../model-providers/checks";
import {
  cachedUsageSnapshotOf,
  invalidateProviderUsage,
  listUsageSnapshots,
  providerUsageConfigChanged,
  recordBalanceUsage,
  refreshProvidersUsage,
  refreshProviderUsage,
} from "../../model-providers/usage/executor";
import { defaultBalanceCurrencyFor, resolveUsageCapability } from "../../model-providers/usage/probe-meta";
import type { UsageAxis, UsageCapability } from "../../model-providers/usage/types";
import { cancelLogin, currentLoginEvent, loginInProgress, logoutProvider, resumePrompt, shapingFor, startLogin } from "../../model-providers/auth";

// 全面审查 R5-4:MCP 服务器写操作按 id 串行化。detail/sync 在 await 网络同步(秒级)
// 期间存在并发写窗口——同 id 的第二个写请求先落地后,慢的那个整对象覆盖会吃掉它的改动
// (多标签页/双窗口下真实可触发);sync 期间的 DELETE 也会被 sync 完成后的 upsert 复活。
// per-id 队列让同一服务器的 detail/sync/delete 严格排队,彻底关掉窗口。Map 尺寸以用户
// 配置的 MCP 服务器数为上界,无需清理。不同 id 之间不互斥(各写各的,现读现改,安全)。
// 搜索服务的鉴权/端点字段。两处消费必须共用同一集合:detail 保存时任一变更即撤销
// testPassed(R5-3 失效规则);service/test 落章前复核当前配置与被测 body 是否仍一致
// (飞行竞态守卫)。改这份清单 = 同时改两处语义。
const SEARCH_SERVICE_AUTH_FIELDS = ["type", "apiKey", "url", "customUrl", "model", "username", "password", "engines", "mode"] as const;

const mcpServerWriteQueues = new Map<string, Promise<unknown>>();
function withMcpServerWriteLock(serverId: string, task: () => Promise<Response>): Promise<Response> {
  const prev = mcpServerWriteQueues.get(serverId) ?? Promise.resolve();
  const run = prev.then(task, task);
  mcpServerWriteQueues.set(serverId, run.catch(() => { /* 失败已由 task 内部/路由层处理 */ }));
  return run;
}

export interface AssistantInjectionPatch {
  modeInjectionIds?: string[];
  lorebookIds?: string[];
  quickMessageIds?: string[];
}

/** A1复检终极化:助手注入绑定改"部分更新"——只校验并覆盖 body 中出现的数组。
 *  旧的三数组整体覆盖要求每个调用方回填另外两个数组的正确现值,任何一处取错
 *  作用域(如把会话级集当助手级)都会静默改写助手默认;部分更新让这类交叉污染
 *  在结构上不可能发生。省略字段=不动,显式空数组=清空。 */
export function buildAssistantInjectionPatch(
  settings: { modeInjections?: unknown; lorebooks?: unknown; quickMessages?: unknown },
  body: { modeInjectionIds?: unknown; lorebookIds?: unknown; quickMessageIds?: unknown },
): AssistantInjectionPatch {
  const patch: AssistantInjectionPatch = {};
  if (body.modeInjectionIds !== undefined) {
    patch.modeInjectionIds = validateKnownJsonIds(settings.modeInjections, body.modeInjectionIds, "modeInjectionIds");
  }
  if (body.lorebookIds !== undefined) {
    patch.lorebookIds = validateKnownJsonIds(settings.lorebooks, body.lorebookIds, "lorebookIds");
  }
  if (body.quickMessageIds !== undefined) {
    patch.quickMessageIds = validateKnownJsonIds(settings.quickMessages, body.quickMessageIds, "quickMessageIds");
  }
  return patch;
}

export async function handleSettingsRoutes(request: Request, url: URL, path: string): Promise<Response | null> {
  if (path === "settings" && request.method === "GET") return json(stripAuthSecrets(state.settings));
  // 各引擎原生压缩 prompt(只读展示,设置页压缩 prompt 对话框的引擎切换标签)。
  // chat 引擎的 prompt 可编辑、走 settings.compressPrompt,不在此列;此端点只暴露
  // "引擎自带、不可编辑"的原生 prompt。数组形状留第三引擎拓展。
  if (path === "settings/engine-compaction-prompts" && request.method === "GET") {
    return json({ engines: [{ engine: "pi", prompt: PI_COMPACTION_PROMPT }] });
  }
  // settings 快照推送已并入 /api/events 通道(settings 事件)。
  if (path === "settings/display" && request.method === "POST") {
    const body = await readJson<Record<string, JsonValue>>(request);
    const patch: Record<string, JsonValue> = { ...body };
    if ("wideLayout" in patch && typeof patch.wideLayout !== "boolean") {
      return error("wideLayout must be a boolean", 400);
    }
    if ("notifyOnTaskComplete" in patch && typeof patch.notifyOnTaskComplete !== "boolean") {
      return error("notifyOnTaskComplete must be a boolean", 400);
    }
    if ("sendOnEnter" in patch && typeof patch.sendOnEnter !== "boolean") {
      return error("sendOnEnter must be a boolean", 400);
    }
    if ("modifierOnlySend" in patch && typeof patch.modifierOnlySend !== "boolean") {
      return error("modifierOnlySend must be a boolean", 400);
    }
    if ("wideLayoutMargin" in patch) {
      const raw = patch.wideLayoutMargin;
      if (raw === null || raw === "") {
        patch.wideLayoutMargin = DEFAULT_WIDE_LAYOUT_MARGIN;
      } else {
        const parsed = parseWideLayoutMargin(raw);
        if (!parsed) {
          return error(
            `Invalid wideLayoutMargin: expected 0..${MAX_WIDE_LAYOUT_MARGIN_PX}px or "0%".."${MAX_WIDE_LAYOUT_MARGIN_PERCENT}%"`,
            400,
          );
        }
        patch.wideLayoutMargin = parsed.css;
      }
    }
    updateSettings({ ...state.settings, displaySetting: { ...state.settings.displaySetting, ...patch } });
    return json({ status: "ok" });
  }
  // 开发调参专用接口:查询或实时调节对话界面宽布局左右单侧边距(写入 displaySetting 并经 SSE 即时推送前端热更新;
  // 用户侧设置界面仅呈现「宽布局模式」开/关两档)。
  if (path === "settings/chat-layout") {
    if (request.method === "GET") {
      const wideLayout = state.settings.displaySetting.wideLayout === true;
      const wideLayoutMargin = normalizeWideLayoutMarginOrDefault(
        state.settings.displaySetting.wideLayoutMargin,
      );
      return json({
        wideLayout,
        wideLayoutMargin,
        defaultWideLayoutMargin: DEFAULT_WIDE_LAYOUT_MARGIN,
        defaultMaxWidthRem: DEFAULT_CHAT_COLUMN_MAX_REM,
        cssMaxWidth: resolveChatColumnCssMaxWidth(wideLayout, wideLayoutMargin),
      });
    }
    if (request.method === "POST" || request.method === "PATCH" || request.method === "PUT") {
      const body = await readJson<{
        wideLayout?: unknown;
        margin?: unknown;
        wideLayoutMargin?: unknown;
        marginPx?: unknown;
        marginPercent?: unknown;
        reset?: unknown;
      }>(request);
      if (!isRecord(body)) return error("Invalid JSON object", 400);
      if (body.reset !== undefined && typeof body.reset !== "boolean") {
        return error("reset must be a boolean", 400);
      }
      if (body.wideLayout !== undefined && typeof body.wideLayout !== "boolean") {
        return error("wideLayout must be a boolean", 400);
      }

      let nextWideLayout =
        body.reset === true
          ? false
          : state.settings.displaySetting.wideLayout === true;
      if (typeof body.wideLayout === "boolean") {
        nextWideLayout = body.wideLayout;
      }

      let nextMargin =
        body.reset === true
          ? DEFAULT_WIDE_LAYOUT_MARGIN
          : normalizeWideLayoutMarginOrDefault(state.settings.displaySetting.wideLayoutMargin);

      const hasMarginInput =
        body.margin !== undefined ||
        body.wideLayoutMargin !== undefined ||
        body.marginPx !== undefined ||
        body.marginPercent !== undefined;

      if (hasMarginInput) {
        let candidate: unknown;
        if (body.marginPx !== undefined) {
          if (typeof body.marginPx !== "number") {
            return error(`marginPx must be a number between 0 and ${MAX_WIDE_LAYOUT_MARGIN_PX}`, 400);
          }
          candidate = body.marginPx;
        } else if (body.marginPercent !== undefined) {
          if (typeof body.marginPercent !== "number" || !Number.isFinite(body.marginPercent)) {
            return error(`marginPercent must be a number between 0 and ${MAX_WIDE_LAYOUT_MARGIN_PERCENT}`, 400);
          }
          candidate = `${body.marginPercent}%`;
        } else {
          candidate = body.margin !== undefined ? body.margin : body.wideLayoutMargin;
        }

        if (candidate === null || candidate === "") {
          nextMargin = DEFAULT_WIDE_LAYOUT_MARGIN;
        } else {
          const parsed = parseWideLayoutMargin(candidate);
          if (!parsed) {
            return error(
              `Invalid horizontal margin: expected 0..${MAX_WIDE_LAYOUT_MARGIN_PX} (px) or "0%".."${MAX_WIDE_LAYOUT_MARGIN_PERCENT}%"`,
              400,
            );
          }
          nextMargin = parsed.css;
        }
      }

      updateSettings({
        ...state.settings,
        displaySetting: {
          ...state.settings.displaySetting,
          wideLayout: nextWideLayout,
          wideLayoutMargin: nextMargin,
        },
      });
      return json({
        status: "ok",
        wideLayout: nextWideLayout,
        wideLayoutMargin: nextMargin,
        defaultWideLayoutMargin: DEFAULT_WIDE_LAYOUT_MARGIN,
        defaultMaxWidthRem: DEFAULT_CHAT_COLUMN_MAX_REM,
        cssMaxWidth: resolveChatColumnCssMaxWidth(nextWideLayout, nextMargin),
      });
    }
  }
  // 更新单个 action 的快捷键(keys 录制结果)或 enabled 开关。仅接受默认 action 列表内的条目。
  if (path === "settings/keybindings" && request.method === "POST") {
    const body = await readJson<{ action: string; keys?: string[]; enabled?: boolean }>(request);
    const defaults = defaultSettings().keybindings;
    // 批次二 R5-6:`in` 含原型链,"__proto__"/"constructor"/"toString" 都能过检——
    // __proto__ 会把 current 的原型换成请求体(本次写入静默丢失),constructor 等则以
    // 垃圾键持久化进 settings。Object.hasOwn 只认自有键。
    if (typeof body.action !== "string" || !Object.hasOwn(defaults, body.action)) {
      return error("Unknown keybinding action", 400);
    }
    const current = { ...defaults, ...state.settings.keybindings } as Record<string, JsonValue>;
    const existing = isRecord(current[body.action]) ? (current[body.action] as Record<string, JsonValue>) : {};
    const next: Record<string, JsonValue> = { ...existing };
    if (Array.isArray(body.keys)) next.keys = body.keys.filter((k) => typeof k === "string");
    if (typeof body.enabled === "boolean") next.enabled = body.enabled;
    current[body.action] = next;
    updateSettings({ ...state.settings, keybindings: current });
    return json({ status: "ok" });
  }
  // 重置全部快捷键到默认(设置页「全部恢复默认」)。Enter 发送与快捷键同页,一并恢复;
  // 一次 updateSettings 原子写入,只广播一次,前端不必发两笔请求。
  if (path === "settings/keybindings/reset" && request.method === "POST") {
    const defaults = defaultSettings();
    updateSettings({
      ...state.settings,
      keybindings: defaults.keybindings,
      displaySetting: {
        ...state.settings.displaySetting,
        sendOnEnter: defaults.displaySetting.sendOnEnter,
        modifierOnlySend: defaults.displaySetting.modifierOnlySend,
      },
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant" && request.method === "POST") {
    const body = await readJson<{ assistantId: string }>(request);
    if (!state.settings.assistants.some((assistant) => assistant.id === body.assistantId)) return error("Assistant not found", 404);
    updateSettings({ ...state.settings, assistantId: body.assistantId });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/detail" && request.method === "POST") {
    const body = await readJson<Assistant>(request);
    let nextId = body.id;
    if (!nextId) {
      const presetMap = resolveAssistantBauhausPresets(state.settings.assistants.map((item) => item.id));
      const lastId = state.settings.assistants[state.settings.assistants.length - 1]?.id;
      const lastPreset = lastId ? presetMap.get(lastId) : undefined;
      nextId = pickNonRepeatingAssistantId(lastPreset, id);
    }
    const assistant = { ...defaultAssistant(), ...body, id: nextId };
    const defaultAssistantIds = [DEFAULT_ASSISTANT_ID, SECOND_DEFAULT_ASSISTANT_ID];
    const { items: assistants } = upsertOrderedById(state.settings.assistants, assistant, {
      getId: (item) => item.id,
      anchorIds: defaultAssistantIds,
    });
    updateSettings({
      ...state.settings,
      assistantId: assistant.id,
      assistants,
      // 保存/重加预置助手 id → 撤销其删除墓碑(同供应商保存语义)。
      dismissedAssistantIds: state.settings.dismissedAssistantIds.filter((item) => item !== assistant.id),
    });
    // 助手改名后刷新 assistant_memory.json 里的 assistantName 快照(§12.4-22),推前端同步。
    memoryStore.refreshAssistantNames(state.settings.assistants);
    broadcastMemoryUpdate();
    return json({ status: "ok", assistant, assistants });
  }
  // 复制助手:克隆配置(新 id、名字由前端算好序号后缀传入)+ 可选一并复制独立记忆。
  // 一条端点做完两件事是刻意的原子性——拆两条会让"助手落库成功、记忆复制失败"留下
  // 一个无声缺记忆的副本。克隆永远不携带 oauth 类凭据(助手无此面),头像 Image→Dummy
  // (对齐 APP copyAssistant:引用同一图片文件的两份助手,删一份会连带删掉另一份的头像)。
  if (path === "settings/assistant/copy" && request.method === "POST") {
    const body = await readJson<{ id?: string; name?: string; copyMemories?: boolean }>(request);
    const sourceIndex = state.settings.assistants.findIndex((item) => item.id === body.id);
    const source = sourceIndex >= 0 ? state.settings.assistants[sourceIndex] : undefined;
    if (!source) return error("Assistant not found", 404);
    const presetMap = resolveAssistantBauhausPresets(state.settings.assistants.map((item) => item.id));
    const avoidPresets = [
      presetMap.get(source.id),
      state.settings.assistants[sourceIndex + 1] ? presetMap.get(state.settings.assistants[sourceIndex + 1]!.id) : undefined,
    ].filter((value): value is number => typeof value === "number");
    const copied: Assistant = {
      ...source,
      id: pickNonRepeatingAssistantId(avoidPresets, id),
      name: String(body.name ?? "").trim() || source.name,
      // 头像 Image/Url→Dummy:头像图片是文件系统实体,两份助手引用同一文件,删一份连带
      // 删文件会让另一份头像裂图(对齐 APP copyAssistant 同款处理)。
      avatar: source.avatar?.type === "image" || source.avatar?.type === "url" ? { type: "dummy" } : source.avatar,
    };
    const assistants = insertListItem(state.settings.assistants, copied, {
      getId: (item) => item.id,
      duplicateAfterId: source.id,
    });
    updateSettings({
      ...state.settings,
      assistants,
    });
    if (body.copyMemories) memoryStore.copyAssistantMemories(source.id, copied.id);
    return json({ status: "ok", assistant: copied, assistants });
  }
  const assistantDelete = path.match(/^settings\/assistant\/([^/]+)$/);
  if (assistantDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(assistantDelete[1]);
    if (state.settings.assistants.length <= 1) return error("At least one assistant is required", 400);
    const deleteMemories = url.searchParams.get("deleteMemories") === "true";
    const assistants = state.settings.assistants.filter((item) => item.id !== idValue);
    // M4:默认保留记忆为孤儿(防误删助手导致记忆连带丢失);仅 deleteMemories=true 时连带清。
    if (deleteMemories) {
      memoryStore.deleteMemoriesByAssistant(idValue);
      invalidateContextSnapshots();
      broadcastMemoryUpdate();
    }
    // 删的是预置助手 → 记墓碑(同供应商删除;否则 mergeById 缺省补齐下次启动复活默认助手)。
    const isPresetAssistant = defaultSettings().assistants.some((item) => item.id === idValue);
    updateSettings({
      ...state.settings,
      assistants,
      dismissedAssistantIds: isPresetAssistant
        ? uniqueStrings([...state.settings.dismissedAssistantIds, idValue])
        : state.settings.dismissedAssistantIds,
      assistantId: state.settings.assistantId === idValue ? assistants[0].id : state.settings.assistantId,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/assistants/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.assistants.map((item) => [item.id, item]));
    const ordered = body.ids.map((itemId) => byId.get(itemId)).filter(Boolean) as Assistant[];
    const rest = state.settings.assistants.filter((item) => !body.ids.includes(item.id));
    updateSettings({ ...state.settings, assistants: [...ordered, ...rest] });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/model" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; modelId: string }>(request);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, chatModelId: body.modelId } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/thinking-budget" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; reasoningLevel: string }>(request);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, reasoningLevel: body.reasoningLevel } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/mcp" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; mcpServerIds: string[] }>(request);
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === body.assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    let mcpServerIds: string[];
    try {
      mcpServerIds = validateKnownJsonIds(state.settings.mcpServers, body.mcpServerIds, "mcpServerIds");
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) => {
        if (assistant.id !== body.assistantId) return assistant;
        // 逐台走 withMcpServerSelected:新勾上的服务器套用「逐工具全关时重开即复活」规则。
        let selection: McpSelection = selectionOf(assistant);
        for (const serverId of mcpServerIds) {
          selection = withMcpServerSelected(selection, serverId, true, state.settings.mcpServers);
        }
        return { ...assistant, mcpServers: mcpServerIds, mcpToolOverrides: selection.mcpToolOverrides };
      }),
    });
    return json({ status: "ok" });
  }
  // Per-tool override within one MCP server, for ONE assistant. Body shape:
  //   { assistantId, serverId, toolName, enable?, needsApproval? }
  // - enable: null/undefined → clear override (revert to global); true/false → set
  // - needsApproval: same semantics
  // Sending both nulls removes the entry from mcpToolOverrides[serverId][toolName]. If that
  // makes the server's override map empty, we drop the server key as well to keep state.json
  // tidy.
  if (path === "settings/assistant/mcp-tool-override" && request.method === "POST") {
    const body = await readJson<{
      assistantId?: string;
      serverId?: string;
      toolName?: string;
      enable?: boolean | null;
      needsApproval?: boolean | null;
    }>(request);
    const assistantId = String(body.assistantId ?? "");
    const serverId = String(body.serverId ?? "");
    const toolName = String(body.toolName ?? "");
    if (!assistantId || !serverId || !toolName) {
      return error("assistantId, serverId, toolName are required", 400);
    }
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    const serverKnown = (state.settings.mcpServers as Array<Record<string, JsonValue>>).some((server) => String(server.id) === serverId);
    if (!serverKnown) return error("MCP server not found", 404);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) => {
        if (assistant.id !== assistantId) return assistant;
        const next = withMcpToolOverride(
          selectionOf(assistant),
          serverId,
          toolName,
          { enable: body.enable, needsApproval: body.needsApproval },
          state.settings.mcpServers,
        );
        return { ...assistant, ...next };
      }),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/injections" && request.method === "POST") {
    const body = await readJson<{
      assistantId: string;
      modeInjectionIds?: string[];
      lorebookIds?: string[];
      quickMessageIds?: string[];
    }>(request);
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === body.assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    let patch: AssistantInjectionPatch;
    try {
      patch = buildAssistantInjectionPatch(state.settings, body);
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, ...patch } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  // 助手的引擎插件绑定(D16):整表替换,只认插件记录里有的 id。
  if (path === "settings/assistant/plugins" && request.method === "POST") {
    const body = await readJson<{ assistantId?: string; pluginIds?: unknown }>(request);
    if (!state.settings.assistants.some((assistant) => assistant.id === body.assistantId)) return error("Assistant not found", 404);
    if (!Array.isArray(body.pluginIds)) return error("pluginIds 必须是字符串数组", 400);
    const known = new Set((state.settings.enginePlugins ?? []).map((record) => record.id));
    const enginePluginIds = uniqueStrings(getStringArray(body.pluginIds));
    const unknown = enginePluginIds.find((pluginId) => !known.has(pluginId));
    if (unknown) return error(`pluginIds contains unknown plugin: ${unknown}`, 400);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, enginePluginIds } : assistant,
      ),
    });
    return json({ status: "ok", enginePluginIds });
  }
  if (path === "settings/assistant/skills" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; enabledSkills: string[] }>(request);
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === body.assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    const installedSkillNames = new Set(listSkills().map((skill) => skill.name));
    const enabledSkills = getStringArray(body.enabledSkills);
    const unknownSkill = enabledSkills.find((skillName) => !installedSkillNames.has(skillName));
    if (unknownSkill) return error(`enabledSkills contains unknown skill: ${unknownSkill}`, 400);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, enabledSkills } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/mcp-server/detail" && request.method === "POST") {
    const rawBody = await readJson<Record<string, JsonValue> & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    const serverId = String(body.id ?? id());
    return withMcpServerWriteLock(serverId, async () => {
      const common = isRecord(body.commonOptions) ? body.commonOptions : {};
      // Read the previous server state so we can detect the user transitioning the main MCP
      // switch from off→on, which has special "revive child switches" semantics (see below).
      const prevServer = (state.settings.mcpServers as Array<Record<string, JsonValue>>)
        .find((item) => String(item.id) === String(body.id ?? "")) ?? null;
      const prevCommon = prevServer && isRecord(prevServer.commonOptions) ? prevServer.commonOptions : null;
      const wasEnabled = prevCommon ? prevCommon.enable !== false : false;
      const willEnable = common.enable !== false;
      // 专题9 MCP OAuth:oauth 状态的权威在服务端(令牌只由后端变更),重建 commonOptions 时
      // 现读最新值透传,避免前端防抖快照把刚刷新的令牌冲掉;新建/导入时取 body 里的。
      const liveOauth = () => {
        const live = (state.settings.mcpServers as Array<Record<string, JsonValue>>)
          .find((item) => String(item.id) === serverId);
        const liveCommon = live && isRecord(live.commonOptions) ? live.commonOptions : null;
        if (liveCommon && "oauth" in liveCommon) return liveCommon.oauth ?? null;
        return isRecord(common.oauth) ? (common.oauth as JsonValue) : null;
      };
      let server: Record<string, JsonValue> = {
        type: String(body.type ?? "streamable_http") === "sse" ? "sse" : "streamable_http",
        url: String(body.url ?? ""),
        ...body,
        id: serverId,
        commonOptions: {
          ...(prevCommon ?? {}),
          ...common,
          enable: willEnable,
          name: String(common.name ?? body.name ?? "MCP Server"),
          // 落盘统一成安卓 Pair 形状({first,second}),历史元组/键值写法在此收敛。
          headers: normalizeMcpHeaders(common.headers) as unknown as JsonValue[],
          tools: Array.isArray(common.tools) ? common.tools : [],
          lastSyncAt: typeof common.lastSyncAt === "number" ? common.lastSyncAt : null,
          lastSyncError: String(common.lastSyncError ?? ""),
          connected: common.connected === true,
          oauth: liveOauth(),
        },
      };
      // R3-3:ssePostEndpoint 是运行时会话缓存(见 tools/mcp.ts 的 mcpSsePostEndpointCache),
      // 不再持久化。剥掉前端经 ...body 回传的旧值,避免它又写回 settings。
      delete (server as Record<string, JsonValue>).ssePostEndpoint;
      const capturedEpoch = getRestoreEpoch();
      if (isRecord(server.commonOptions) && server.commonOptions.enable !== false && String(server.url ?? "").trim()) {
        // 专题9 MCP OAuth:同步前补新临期令牌(对齐安卓 ensureFreshToken),刷新后重取现值。
        if (prevServer) {
          await ensureFreshMcpToken(prevServer);
          server.commonOptions = { ...server.commonOptions, oauth: liveOauth() };
        }
        server = await syncMcpServerTools(server, addLog);
        if (!isRestoreEpochCurrent(capturedEpoch)) {
          return error("MCP 服务器同步期间已发生备份恢复，本次保存已丢弃", 409, "restore_in_progress");
        }
        // 全域复审 H2:上面的内嵌工具同步是长 await,期间备份恢复/导入可整体替换 settings
        // (不走 per-id 锁)。仅"更新既有服务器"需要防陈旧写回:保存开始时捕获的条目引用
        // 已不在当前 settings → 结果作废;新建(prevServer 为空)保持创建语义不受影响。
        if (prevServer && !(state.settings.mcpServers as JsonValue[]).includes(prevServer)) {
          return error("MCP 服务器在保存期间已被删除或替换,本次保存已丢弃", 409);
        }
      }
      // ── Master/child switch coupling ─────────────────────────────────────────────────
      // The MCP server's `commonOptions.enable` is a master switch; each tool's `enable`
      // is a child switch that persists across master toggles to preserve user intent.
      //
      // Transition 1 — master off → on:
      //   If every child is currently off (i.e. there's no surviving user preference),
      //   revive them all to ON so the freshly-enabled MCP isn't a no-op surprise. If even
      //   one child is on, the user has expressed an intentional subset — leave it alone.
      //
      // Transition 2 — master is on AND user just turned every child off:
      //   Auto-flip master to off, since an MCP with no enabled tools is a dead control.
      //   This pairs with Transition 1: re-enabling later will revive everything.
      //
      // Transition 3 — master on → off (manual):
      //   DON'T touch child states. The user might just be temporarily hiding MCP from
      //   chat; we want their next re-enable to remember which tools were on.
      if (isRecord(server.commonOptions)) {
        const finalCommon = server.commonOptions as Record<string, JsonValue>;
        const tools = Array.isArray(finalCommon.tools) ? finalCommon.tools.filter(isRecord) : [];
        const allOff = tools.length > 0 && tools.every((tool) => tool.enable === false);
        if (!wasEnabled && willEnable && allOff) {
          // Transition 1: revive child switches.
          server.commonOptions = {
            ...finalCommon,
            tools: tools.map((tool) => ({ ...tool, enable: true })),
          };
        } else if (willEnable && allOff) {
          // Transition 2: auto-flip master off. This catches the "user turned off the last
          // tool" case from the per-tool save path (settings/mcp-server/detail also handles
          // tool toggle saves since the UI debounces a full server snapshot).
          server.commonOptions = { ...finalCommon, enable: false };
        }
        // Transition 3 needs no action — the tools array is already preserved verbatim.
      }
      // 落盘前再取一次最新 oauth:同步的长 await 期间可能发生过回调授权/令牌刷新。
      if (isRecord(server.commonOptions)) {
        server.commonOptions = { ...server.commonOptions, oauth: liveOauth() };
      }
      // 来源(插件带来的服务器,engines/plugin-mcp)只由服务端维护:取现值,不信页面回传的快照(启停镜像可能已过时)。
      const liveSource = (state.settings.mcpServers as Array<Record<string, JsonValue>>).find((item) => String(item.id) === serverId)?.source;
      delete server.source;
      if (liveSource !== undefined) server.source = liveSource;
      const result = upsertOrderedById(state.settings.mcpServers as JsonValue[], server as JsonValue, {
        getId: (entry) => (isRecord(entry) ? String(entry.id ?? "") : ""),
        duplicateAfterId: insertAfterId,
      });
      updateSettings({ ...state.settings, mcpServers: result.items });
      return json({ status: "ok", server: result.item, mcpServers: result.items });
    });
  }
  const mcpDelete = path.match(/^settings\/mcp-server\/([^/]+)$/);
  if (mcpDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(mcpDelete[1]);
    return withMcpServerWriteLock(idValue, async () => {
      updateSettings({
        ...state.settings,
        mcpServers: deleteById(state.settings.mcpServers as JsonValue[], idValue),
        assistants: state.settings.assistants.map((assistant) => ({
          ...assistant,
          mcpServers: assistant.mcpServers.filter((serverId) => serverId !== idValue),
        })),
      });
      return json({ status: "deleted" });
    });
  }
  if (path === "settings/mcp-server/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, mcpServers: reorderByIds(state.settings.mcpServers as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/mcp-server/sync" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    return withMcpServerWriteLock(String(body.serverId ?? ""), async () => {
      const server = (state.settings.mcpServers as Array<Record<string, JsonValue>>).find((item) => String(item.id) === body.serverId);
      if (!server) return error("MCP server not found", 404);
      // 专题9 MCP OAuth:同步前补新临期令牌。persistOauth 原地替换 commonOptions、保留 server
      // 引用,下方的防陈旧写回守卫(includes(server))不受影响。
      await ensureFreshMcpToken(server);
      const nextServer = await syncMcpServerTools(server, addLog);
      // 全域复审 H1:per-id 写锁只串行化 detail/sync/delete,挡不住备份恢复/导入(它整体替换
      // settings,不走锁)。同步的长 await 期间若完成了恢复,下面的 upsertById 会把旧世界的
      // 服务器插回新 settings(复活已删/覆盖已改)。写前身份重查(同批6 G1 会话守卫):
      // 起始捕获的条目引用已不在当前 settings → 本次结果作废。其余端点保留引用不变
      // (upsertById/deleteById/reorderByIds 均复用未触及项),不会误伤。
      if (!(state.settings.mcpServers as JsonValue[]).includes(server)) {
        return error("MCP 服务器在同步期间已被删除或替换,同步结果已丢弃", 409);
      }
      const result = upsertById(state.settings.mcpServers as JsonValue[], nextServer);
      updateSettings({ ...state.settings, mcpServers: result.items });
      const common = (isRecord(nextServer.commonOptions) ? nextServer.commonOptions : {}) as Record<string, JsonValue>;
      if (common.connected === false) return error(String(common.lastSyncError ?? "MCP sync failed"), 502);
      return json({ status: "ok", tools: Array.isArray(common.tools) ? common.tools : [], server: result.item });
    });
  }
  // 专题9 MCP OAuth 2.1(对齐安卓 McpOAuthCoordinator):发起授权 → 浏览器完成 → 回调落盘。
  // 回调 redirect_uri 取自发起请求的 origin(本机回环,RFC 8252),DCR 注册与换码保持一致。
  // 回环主机统一写成 localhost 字面量(APP #1972):部分授权服务器前置的 WAF 拦截请求体里
  // 带 IPv4 主机的 URL,127.0.0.1 写法会让动态注册直接 403;服务端回环组占满 127.0.0.1 与
  // ::1(issue #62),localhost 回调一样落回本进程。非回环部署(网页形态)不归一,origin 原样。
  if (path === "settings/mcp-server/oauth/start" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    const origin = new URL(url.origin);
    if (origin.hostname === "127.0.0.1" || origin.hostname === "[::1]") origin.hostname = "localhost";
    const redirectUri = `${origin.origin}/api/mcp/oauth/callback`;
    try {
      const result = await startMcpOAuth(String(body.serverId ?? ""), redirectUri);
      return json(result);
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "settings/mcp-server/oauth/clear" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    try {
      clearMcpOAuth(String(body.serverId ?? ""));
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 404);
    }
    return json({ status: "ok" });
  }
  // 设置页"立即重连"按钮(7.2):清失败计数并立即重探一次,绕开重连退避等待。
  if (path === "settings/mcp-server/reconnect" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    retryMcpServerNow(String(body.serverId ?? ""));
    return json({ status: "ok" });
  }
  // 浏览器重定向目标(GET,无鉴权 token —— 在 api/auth.ts 白名单豁免)。state 一次性校验 +
  // PKCE verifier 只存服务端内存,泄露面仅限展示性 HTML。
  if (path === "mcp/oauth/callback" && request.method === "GET") {
    let outcome: { ok: boolean; message: string; serverName?: string };
    try {
      outcome = await completeMcpOAuth({
        code: url.searchParams.get("code"),
        state: url.searchParams.get("state"),
        error: url.searchParams.get("error"),
        errorDescription: url.searchParams.get("error_description"),
      });
    } catch (err) {
      outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const title = outcome.ok ? "授权成功" : "授权失败";
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title} - RikkaHub</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f6f6f7;color:#1c1c1e}
.card{background:#fff;border-radius:12px;padding:32px 40px;box-shadow:0 4px 24px rgba(0,0,0,.08);text-align:center;max-width:28rem}
h1{font-size:1.25rem;margin:0 0 8px}p{margin:4px 0;color:#6b6b70;font-size:.9rem}</style></head>
<body><div class="card"><h1>${outcome.ok ? "✅" : "❌"} ${title}</h1>
${outcome.serverName ? `<p>${esc(outcome.serverName)}</p>` : ""}
<p>${esc(outcome.message)}</p><p>${outcome.ok ? "现在可以关闭此页面,回到 RikkaHub 继续使用。" : "请回到 RikkaHub 重新发起授权。"}</p></div></body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (path === "settings/mode-injection/detail" && request.method === "POST") {
    const rawBody = await readJson<Record<string, JsonValue> & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    const item = {
      type: "mode",
      enabled: true,
      priority: 0,
      position: "after_system_prompt",
      content: "",
      injectDepth: 4,
      role: "USER",
      ...body,
      id: String(body.id ?? id()),
      name: String(body.name ?? "Mode Injection"),
    };
    const result = upsertOrderedById(state.settings.modeInjections as JsonValue[], item as JsonValue, {
      getId: (entry) => (isRecord(entry) ? String(entry.id ?? "") : ""),
      duplicateAfterId: insertAfterId,
      anchorIds: [DEFAULT_LEARNING_MODE_ID],
    });
    updateSettings({ ...state.settings, modeInjections: result.items });
    return json({ status: "ok", item: result.item, modeInjections: result.items });
  }
  const modeDelete = path.match(/^settings\/mode-injection\/([^/]+)$/);
  if (modeDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(modeDelete[1]);
    updateSettings({
      ...state.settings,
      modeInjections: deleteById(state.settings.modeInjections as JsonValue[], idValue),
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        modeInjectionIds: assistant.modeInjectionIds.filter((itemId) => itemId !== idValue),
      })),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/mode-injection/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, modeInjections: reorderByIds(state.settings.modeInjections as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/lorebook/detail" && request.method === "POST") {
    const rawBody = await readJson<Record<string, JsonValue> & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    const item = {
      enabled: true,
      description: "",
      entries: [] as JsonValue[],
      ...body,
      id: String(body.id ?? id()),
      name: String(body.name ?? "Lorebook"),
    };
    const result = upsertOrderedById(state.settings.lorebooks as JsonValue[], item as JsonValue, {
      getId: (entry) => (isRecord(entry) ? String(entry.id ?? "") : ""),
      duplicateAfterId: insertAfterId,
    });
    updateSettings({ ...state.settings, lorebooks: result.items });
    return json({ status: "ok", item: result.item, lorebooks: result.items });
  }
  const lorebookDelete = path.match(/^settings\/lorebook\/([^/]+)$/);
  if (lorebookDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(lorebookDelete[1]);
    updateSettings({
      ...state.settings,
      lorebooks: deleteById(state.settings.lorebooks as JsonValue[], idValue),
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        lorebookIds: assistant.lorebookIds.filter((itemId) => itemId !== idValue),
      })),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/lorebook/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, lorebooks: reorderByIds(state.settings.lorebooks as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/quick-message/detail" && request.method === "POST") {
    const rawBody = await readJson<Record<string, JsonValue> & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    const item = { title: "", content: "", ...body, id: String(body.id ?? id()) };
    const result = upsertOrderedById(state.settings.quickMessages as JsonValue[], item as JsonValue, {
      getId: (entry) => (isRecord(entry) ? String(entry.id ?? "") : ""),
      duplicateAfterId: insertAfterId,
    });
    updateSettings({ ...state.settings, quickMessages: result.items });
    return json({ status: "ok", item: result.item, quickMessages: result.items });
  }
  const quickMessageDelete = path.match(/^settings\/quick-message\/([^/]+)$/);
  if (quickMessageDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(quickMessageDelete[1]);
    updateSettings({
      ...state.settings,
      quickMessages: deleteById(state.settings.quickMessages as JsonValue[], idValue),
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        quickMessageIds: assistant.quickMessageIds.filter((itemId) => itemId !== idValue),
      })),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/quick-message/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, quickMessages: reorderByIds(state.settings.quickMessages as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/search/enabled" && request.method === "POST") {
    const body = await readJson<{ enabled: boolean }>(request);
    updateSettings({ ...state.settings, enableWebSearch: body.enabled });
    return json({ status: "ok" });
  }
  if (path === "settings/image-generation/enabled" && request.method === "POST") {
    const body = await readJson<{ enabled: boolean }>(request);
    if (typeof body.enabled === "boolean") {
      updateSettings({ ...state.settings, enableImageGeneration: body.enabled });
    }
    return json({ status: "ok" });
  }
  if (path === "settings/search/service" && request.method === "POST") {
    const body = await readJson<{ index: number }>(request);
    updateSettings({ ...state.settings, searchServiceSelected: body.index });
    return json({ status: "ok" });
  }
  if (path === "settings/search/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[]; selectedId?: string }>(request);
    const services = state.settings.searchServices as Array<Record<string, JsonValue>>;
    const byId = new Map(services.map((item) => [String(item.id), item]));
    const ordered = body.ids.map((itemId) => byId.get(String(itemId))).filter(Boolean) as JsonValue[];
    const rest = services.filter((item) => !body.ids.includes(String(item.id)));
    const searchServices = [...ordered, ...rest];
    const selectedId = body.selectedId ?? String(services[state.settings.searchServiceSelected]?.id ?? "");
    const selectedIndex = Math.max(0, searchServices.findIndex((item) => String((item as Record<string, JsonValue>).id) === selectedId));
    updateSettings({ ...state.settings, searchServices, searchServiceSelected: selectedIndex });
    return json({ status: "ok" });
  }
  if (path === "settings/search/service/detail" && request.method === "POST") {
    const rawBody = await readJson<SearchService & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    const service: SearchService = { ...body, id: String(body.id ?? id()) };
    const services = state.settings.searchServices as SearchService[];
    const existing = services.find((item) => String(item.id) === String(service.id));
    // Invalidate testPassed when any auth/endpoint field changes. Preset types
    // (bing_local) don't need testPassed gating — they always show in chat.
    if (existing && existing.testPassed === true) {
      const changed = SEARCH_SERVICE_AUTH_FIELDS.some((key) => String(existing[key] ?? "") !== String(service[key] ?? ""));
      if (changed) {
        service.testPassed = false;
        service.testPassedAt = 0;
      } else {
        service.testPassed = existing.testPassed;
        service.testPassedAt = existing.testPassedAt;
      }
    }
    const prevSelectedId = String(services[state.settings.searchServiceSelected]?.id ?? "");
    const { items: nextServices } = upsertOrderedById(services, service, {
      getId: (item) => String(item.id ?? ""),
      getFamilyKey: (item) => String(item.type ?? "").trim().toLowerCase() || null,
      duplicateAfterId: insertAfterId,
      isAnchor: (item) => {
        const t = String(item.type ?? "").trim().toLowerCase();
        return t === "bing_local";
      },
    });
    // 插入在原选中项之前会导致其下标右移：按原选中项 id 重算下标，确保对话正在用的搜索服务绝不漂移。
    const nextSelectedIdx = prevSelectedId
      ? Math.max(0, nextServices.findIndex((item) => String(item.id ?? "") === prevSelectedId))
      : state.settings.searchServiceSelected;
    updateSettings({
      ...state.settings,
      searchServices: nextServices,
      searchServiceSelected: nextSelectedIdx,
      // R1-12:手动保存/重加某 type → 撤销其删除墓碑(之后再删会重新记录)。
      dismissedSearchServiceTypes: state.settings.dismissedSearchServiceTypes
        .filter((t) => t !== String(service.type ?? "").toLowerCase()),
    });
    return json({ status: "ok", service, searchServices: nextServices, searchServiceSelected: nextSelectedIdx });
  }
  if (path === "settings/search/service/test" && request.method === "POST") {
    const body = await readJson<SearchService>(request);
    try {
      const result = await testSearchService(body);
      // 多 key 服务全量测试后始终返回结构化结果(含每个 key 的状态),不再用 502 表达"某个 key 失败"。
      // 只有 status=ok(至少一个 key 可用,或无 key 服务直连成功)才标 testPassed,让搜索 picker 放行。
      if (result.status === "ok") {
        const services = state.settings.searchServices as SearchService[];
        const targetId = String(body.id ?? "");
        if (targetId) {
          // R5-3 同型竞态:测试飞行期间用户改了该服务的鉴权/端点字段 → 结论属于旧配置,
          // 不盖章。字段集合与 detail 保存路径的失效规则共用 SEARCH_SERVICE_AUTH_FIELDS。
          updateSettings({
            ...state.settings,
            searchServices: services.map((item) =>
              String(item.id) === targetId
                  && SEARCH_SERVICE_AUTH_FIELDS.every((key) => String(item[key] ?? "") === String(body[key] ?? ""))
                ? { ...item, testPassed: true, testPassedAt: Date.now() }
                : item,
            ),
          });
        }
      }
      return json(result);
    } catch (err) {
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }
  const searchDelete = path.match(/^settings\/search\/service\/([^/]+)$/);
  if (searchDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(searchDelete[1]);
    const services = state.settings.searchServices as SearchService[];
    const removed = services.find((item) => String(item.id) === idValue) ?? null;
    const nextServices = services.filter((item) => String(item.id) !== idValue);
    // 全面审查 R1-12:被删 type 已无存活实例 → 记删除墓碑。state-load 的内置服务补齐
    // 与空列表回填都豁免墓碑,且墓碑随 settings 进备份——重启/备份恢复均不复活。
    const removedType = removed ? String(removed.type ?? "").toLowerCase() : "";
    const typeStillPresent = removedType !== "" && nextServices.some((item) => String(item.type ?? "").toLowerCase() === removedType);
    updateSettings({
      ...state.settings,
      searchServices: nextServices,
      dismissedSearchServiceTypes: removedType && !typeStillPresent
        ? uniqueStrings([...state.settings.dismissedSearchServiceTypes, removedType])
        : state.settings.dismissedSearchServiceTypes,
      searchServiceSelected: searchSelectionAfterDelete(services, state.settings.searchServiceSelected, idValue),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/default-models" && request.method === "POST") {
    const body = await readJson<Partial<Settings>>(request);
    updateSettings({
      ...state.settings,
      chatModelId: String(body.chatModelId ?? state.settings.chatModelId),
      fastModelId: String(body.fastModelId ?? state.settings.fastModelId),
      // 快速模型子功能开关:缺省不动现值(老前端/部分调用不回传布尔)。
      enableSuggestion: typeof body.enableSuggestion === "boolean" ? body.enableSuggestion : state.settings.enableSuggestion,
      titleGenerationEnabled: typeof body.titleGenerationEnabled === "boolean" ? body.titleGenerationEnabled : state.settings.titleGenerationEnabled,
      translateModeId: String(body.translateModeId ?? state.settings.translateModeId),
      imageGenerationModelId: String(body.imageGenerationModelId ?? state.settings.imageGenerationModelId),
      enableImageGeneration:
        typeof body.enableImageGeneration === "boolean"
          ? body.enableImageGeneration
          : state.settings.enableImageGeneration,
      ocrModelId: String(body.ocrModelId ?? state.settings.ocrModelId),
      compressModelId: String(body.compressModelId ?? state.settings.compressModelId),
      promptOptimizeModelId: String(body.promptOptimizeModelId ?? state.settings.promptOptimizeModelId ?? ""),
      promptOptimizePrompt: String(body.promptOptimizePrompt ?? state.settings.promptOptimizePrompt ?? DEFAULT_PROMPT_OPTIMIZE_PROMPT),
      imageGenerationPrompt: String(body.imageGenerationPrompt ?? state.settings.imageGenerationPrompt ?? DEFAULT_IMAGE_GENERATION_PROMPT),
      titlePrompt: String(body.titlePrompt ?? state.settings.titlePrompt ?? DEFAULT_TITLE_PROMPT),
      translatePrompt: String(body.translatePrompt ?? state.settings.translatePrompt ?? DEFAULT_TRANSLATION_PROMPT),
      suggestionPrompt: String(body.suggestionPrompt ?? state.settings.suggestionPrompt ?? DEFAULT_SUGGESTION_PROMPT),
      ocrPrompt: String(body.ocrPrompt ?? state.settings.ocrPrompt ?? DEFAULT_OCR_PROMPT),
      compressPrompt: String(body.compressPrompt ?? state.settings.compressPrompt ?? DEFAULT_COMPRESS_PROMPT),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/favorite-models" && request.method === "POST") {
    const body = await readJson<{ modelIds: string[] }>(request);
    updateSettings({ ...state.settings, favoriteModels: body.modelIds ?? [] });
    return json({ status: "ok" });
  }
  if (path === "settings/model/built-in-tool" && request.method === "POST") {
    const body = await readJson<{ modelId: string; tool: string; enabled: boolean }>(request);
    const toolName = String(body.tool ?? "").trim();
    updateSettings({
      ...state.settings,
      providers: state.settings.providers.map((providerItem) => ({
        ...providerItem,
        models: providerItem.models.map((modelItem) => {
          if (modelItem.id !== body.modelId) return modelItem;
          const existingTools = Array.isArray(modelItem.tools) ? modelItem.tools : [];
          const nextTools = body.enabled
            ? [...existingTools.filter((tool) => String((tool as Record<string, JsonValue>).type ?? tool) !== toolName), { type: toolName }]
            : existingTools.filter((tool) => String((tool as Record<string, JsonValue>).type ?? tool) !== toolName);
          return { ...modelItem, tools: nextTools };
        }),
      })),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/provider" && request.method === "POST") {
    // oauthStatus 是 stripAuthSecrets 下发给前端的派生视图,前端 draft 整对象回传时会带上它;
    // insertAfterId 是本次插入意图元数据(右键复制);两者入口即剥,绝不落进 state。
    const { oauthStatus: _view, insertAfterId: rawInsertAfterId, ...rawBody } = await readJson<
      Provider & { oauthStatus?: unknown; insertAfterId?: unknown }
    >(request);
    // 清洗模型的 contextLength / reasoningOverride / disabledAbilities:非法或空值一律剥离,防止脏值落盘。
    const body: Provider = {
      ...rawBody,
      models: Array.isArray(rawBody.models)
        ? rawBody.models.map((m) => {
            let next = m;
            if ("contextLength" in next) {
              const valid = normalizeUserContextLength(next.contextLength);
              if (valid != null) {
                next = valid === next.contextLength ? next : { ...next, contextLength: valid };
              } else {
                const { contextLength: _drop, ...rest } = next;
                next = rest;
              }
            }
            if ("reasoningOverride" in next) {
              const validOverride = normalizeModelReasoningOverride(next.reasoningOverride);
              if (validOverride != null) {
                next = { ...next, reasoningOverride: validOverride };
              } else {
                const { reasoningOverride: _drop, ...rest } = next;
                next = rest;
              }
            }
            if ("disabledAbilities" in next) {
              const validDisabled = normalizeDisabledAbilities(next.disabledAbilities);
              if (validDisabled != null) {
                next = { ...next, disabledAbilities: validDisabled };
              } else {
                const { disabledAbilities: _drop, ...rest } = next;
                next = rest;
              }
            }
            if ("disabledInputModalities" in next) {
              const validIn = normalizeDisabledModalities(next.disabledInputModalities);
              if (validIn != null) {
                next = { ...next, disabledInputModalities: validIn };
              } else {
                const { disabledInputModalities: _drop, ...rest } = next;
                next = rest;
              }
            }
            if ("disabledOutputModalities" in next) {
              const validOut = normalizeDisabledModalities(next.disabledOutputModalities);
              if (validOut != null) {
                next = { ...next, disabledOutputModalities: validOut };
              } else {
                const { disabledOutputModalities: _drop, ...rest } = next;
                next = rest;
              }
            }
            return next;
          })
        : [],
    };
    const insertAfterId = typeof rawInsertAfterId === "string" && rawInsertAfterId ? rawInsertAfterId : undefined;
    const exists = state.settings.providers.some((item) => item.id === body.id);
    let nextProviders: Provider[];
    let nextDeletedPositions = state.settings.deletedProviderPositions ?? {};
    let savedId = body.id;

    const previousProvider = exists ? state.settings.providers.find((item) => item.id === body.id) ?? null : null;
    if (exists) {
      nextProviders = state.settings.providers.map((item) => {
        if (item.id !== body.id) return item;
        // 订阅供应商(方案 §3):前端只见 oauthStatus 安全视图,绝不会回传 credential;
        // 若直接 {...item, ...body},body 缺 oauth 会把服务端凭证清空。这里强制保留现凭证,
        // 登录/注销只能走 oauth/start|logout 端点(它们才是凭证写路径)。
        const preservedOAuth = item.oauth;
        // 订阅供应商的 authMode / oauthFlow 由服务端唯一写路径管理,前端 draft 可能滞后于 SSE 同步。
        const preservedAuthMode = item.authMode === "oauth" ? item.authMode : body.authMode;
        const preservedOAuthFlow = item.oauthFlow ?? body.oauthFlow;
        const preservedPresetId = item.presetId ?? body.presetId;
        // 全面审查 R5-3:凭据/端点字段变更即撤销"已验证"(对齐 search/service/detail 的
        // 失效规则)——apiKey/baseUrl 都换了,旧测试结论不再成立,徽章不能继续绿着。
        if (providerAuthChanged(item, body)) {
          return {
            ...item,
            ...body,
            oauth: preservedOAuth,
            authMode: preservedAuthMode,
            ...(preservedOAuthFlow ? { oauthFlow: preservedOAuthFlow } : {}),
            ...(preservedPresetId ? { presetId: preservedPresetId } : {}),
            testPassed: false,
            testPassedAt: 0,
          };
        }
        return {
          ...item,
          ...body,
          oauth: preservedOAuth,
          authMode: preservedAuthMode,
          ...(preservedOAuthFlow ? { oauthFlow: preservedOAuthFlow } : {}),
          ...(preservedPresetId ? { presetId: preservedPresetId } : {}),
          testPassed: item.testPassed === true ? true : body.testPassed,
          testPassedAt: item.testPassed === true ? item.testPassedAt : body.testPassedAt,
        };
      });
    } else {
      savedId = body.id || id();
      const inferredPresetId = presetIdOfProvider({ ...body, id: savedId });
      const inferredFlow = body.oauthFlow ?? oauthFlowFor({ id: savedId, oauth: body.oauth, oauthFlow: body.oauthFlow })?.id;
      const created: Provider = {
        ...body,
        id: savedId,
        builtIn: inferredPresetId ? (body.builtIn ?? true) : false,
        ...(inferredPresetId ? { presetId: inferredPresetId } : {}),
        ...(inferredFlow ? { oauthFlow: inferredFlow } : {}),
      };
      const hasSameFamily = inferredPresetId
        ? state.settings.providers.some((p) => presetIdOfProvider(p) === inferredPresetId)
        : false;
      const restoredPosition =
        !insertAfterId && inferredPresetId && !hasSameFamily
          ? nextDeletedPositions[inferredPresetId] ?? null
          : null;
      nextProviders = insertListItem(state.settings.providers, created, {
        getId: (item) => item.id,
        getFamilyKey: (item) => presetIdOfProvider(item),
        getCompanionParentKey: (item) => companionParentIdOfProvider(item),
        duplicateAfterId: insertAfterId,
        restoredPosition,
        anchorIds: CORE_PROVIDER_IDS,
      });
      // 删后重加归位后消费掉位置快照(后续再删会重新记录最新位置)。
      if (restoredPosition && inferredPresetId) {
        const { [inferredPresetId]: _consumed, ...restPositions } = nextDeletedPositions;
        nextDeletedPositions = restPositions;
      }
    }

    updateSettings({
      ...state.settings,
      providers: nextProviders,
      deletedProviderPositions: nextDeletedPositions,
      // 保存/重加预置 id → 撤销其删除墓碑(同搜索服务 detail 的 R1-12 语义;新增的自定义
      // id 从未进过墓碑,filter 为天然 no-op)。
      dismissedProviderIds: state.settings.dismissedProviderIds.filter((item) => item !== savedId),
    });
    const updatedProvider = nextProviders.find((item) => item.id === savedId);
    if (previousProvider && updatedProvider && providerUsageConfigChanged(previousProvider, updatedProvider)) {
      invalidateProviderUsage(savedId);
    }
    const sanitizedProviders = stripAuthSecrets(state.settings).providers;
    return json({
      status: "ok",
      provider: sanitizedProviders.find((p) => p.id === savedId),
      providers: sanitizedProviders,
    });
  }
  const providerDelete = path.match(/^settings\/provider\/([^/]+)$/);
  if (providerDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(providerDelete[1]);
    if (state.settings.providers.length <= 1) return error("At least one provider is required", 400);
    const target = state.settings.providers.find((item) => item.id === idValue);
    const remaining = state.settings.providers.filter((item) => item.id !== idValue);
    // 删的是预置供应商且删后列表不再有该预置族的存活实例 → 记录相对位置快照,重加时精准归位。
    let nextDeletedPositions = state.settings.deletedProviderPositions ?? {};
    if (target) {
      const presetKey = presetIdOfProvider(target);
      const stillHasFamily = presetKey ? remaining.some((item) => presetIdOfProvider(item) === presetKey) : false;
      if (presetKey && !stillHasFamily) {
        const pos = captureDeletedPosition(state.settings.providers, idValue, (item) => item.id);
        if (pos) nextDeletedPositions = { ...nextDeletedPositions, [presetKey]: pos };
      }
    }
    // 删的是核心常驻预置 → 记墓碑,防 state-load 的缺省补齐在下次启动复活它。
    const isCorePreset = isCoreProviderId(idValue);
    updateSettings({
      ...state.settings,
      providers: remaining,
      deletedProviderPositions: nextDeletedPositions,
      dismissedProviderIds: isCorePreset
        ? uniqueStrings([...state.settings.dismissedProviderIds, idValue])
        : state.settings.dismissedProviderIds,
    });
    invalidateProviderUsage(idValue);
    return json({ status: "deleted" });
  }
  if (path === "settings/provider/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.providers.map((item) => [item.id, item]));
    const ordered = body.ids.map((itemId) => byId.get(itemId)).filter(Boolean) as Provider[];
    const rest = state.settings.providers.filter((item) => !body.ids.includes(item.id));
    updateSettings({ ...state.settings, providers: [...ordered, ...rest] });
    return json({ status: "ok" });
  }
  // ── 订阅供应商 OAuth(方案 §4.3)────────────────────────────────────────────
  // 凭据写路径只在 login.ts;这里只做编排转发。凭据永不下发前端(stripAuthSecrets
  // 剥成 oauthStatus),前端经 SSE provider_auth 事件跟踪三态进度。
  if (path === "settings/provider/oauth/start" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    // startLogin 只等到尝试登记完成即返回;授权流本身在后台跑、进度与终局全走 SSE。
    const result = await startLogin(String(body.providerId ?? ""));
    if (!result.ok) return error(result.error, 400);
    return json({ status: "ok" });
  }
  // 面板挂载/刷新后对齐:进行中的尝试把最近一帧原样给回去,前端据此恢复三态视图。
  if (path === "settings/provider/oauth/status" && request.method === "GET") {
    const providerId = url.searchParams.get("providerId") ?? "";
    return json({ inProgress: loginInProgress(providerId), event: currentLoginEvent(providerId) });
  }
  if (path === "settings/provider/oauth/cancel" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    cancelLogin(String(body.providerId ?? ""));
    return json({ status: "ok" });
  }
  if (path === "settings/provider/oauth/manual-code" && request.method === "POST") {
    const body = await readJson<{ providerId: string; input: string }>(request);
    const ok = resumePrompt(String(body.providerId ?? ""), String(body.input ?? ""));
    if (!ok) return error("No pending prompt for this provider", 400);
    return json({ status: "ok" });
  }
  if (path === "settings/provider/oauth/logout" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    const ok = logoutProvider(String(body.providerId ?? ""));
    if (!ok) return error("Provider not signed in", 400);
    return json({ status: "ok" });
  }
  if (path === "settings/provider/balance" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    try {
      const result = await fetchProviderBalance(providerItem);
      const numeric = Number(result.value);
      if (Number.isFinite(numeric)) {
        recordBalanceUsage(providerItem, numeric, result.preview, defaultBalanceCurrencyFor(providerItem));
      }
      return json(result);
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  // 统一用量/余额快照通道（始终返回规范化 UsageSnapshot 五态信封：idle/ok/stale/error/unavailable，
  // 保留 failureKind / code / retryAfterMs 与瞬时故障下的旧读数，供设置页及未来状态栏/侧栏共用）。
  if (path === "settings/provider/usage" && request.method === "POST") {
    const body = await readJson<{
      providerId: string;
      axis?: UsageAxis;
      force?: boolean;
      maxAgeMs?: number;
    }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    const axis: UsageAxis = body.axis === "windows" || body.axis === "balance" ? body.axis : "all";
    const snapshot = await refreshProviderUsage(providerItem, {
      axis,
      force: body.force ?? true,
      ...(typeof body.maxAgeMs === "number" && Number.isFinite(body.maxAgeMs) ? { maxAgeMs: body.maxAgeMs } : {}),
    });
    return json(snapshot);
  }
  if (path === "settings/provider/usage" && request.method === "GET") {
    const providerId = url.searchParams.get("providerId") ?? "";
    if (!providerId) return error("providerId is required", 400);
    return json(cachedUsageSnapshotOf(providerId));
  }
  // 批量快照与能力预解析（未来状态栏/侧栏首帧水合单次请求拿全，避免 N 次串行 GET）。
  if (path === "settings/providers/usage" && request.method === "GET") {
    const capabilities: Record<string, UsageCapability> = {};
    for (const provider of state.settings.providers) {
      capabilities[provider.id] = resolveUsageCapability(provider);
    }
    return json({
      snapshots: listUsageSnapshots(state.settings.providers),
      capabilities,
    });
  }
  if (path === "settings/providers/usage/refresh" && request.method === "POST") {
    const body = await readJson<{ providerIds?: string[]; force?: boolean; maxAgeMs?: number }>(request).catch(
      () => ({}) as { providerIds?: string[]; force?: boolean; maxAgeMs?: number },
    );
    const filterSet = Array.isArray(body.providerIds) ? new Set(body.providerIds.map(String)) : null;
    const targets = filterSet
      ? state.settings.providers.filter((item) => filterSet.has(item.id))
      : state.settings.providers.filter((item) => item.enabled);
    const snapshots = await refreshProvidersUsage(targets, {
      force: body.force ?? false,
      ...(typeof body.maxAgeMs === "number" && Number.isFinite(body.maxAgeMs) ? { maxAgeMs: body.maxAgeMs } : {}),
    });
    return json({ snapshots });
  }
  if (path === "settings/provider/test" && request.method === "POST") {
    const body = await readJson<{ providerId: string; modelId?: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    try {
      const result = await fetchProviderModels(providerItem);
      const selectedModel = firstProviderModel(providerItem, body.modelId, result.models);
      const effectiveProvider = effectiveProviderForModel(
        providerItem,
        providerTestModel(providerItem, selectedModel, result.models),
      );
      const isStreamingOnly =
        effectiveProvider.authMode === "oauth" &&
        effectiveProvider.oauth != null &&
        shapingFor(effectiveProvider.oauth.flow).streamingOnly === true;
      const checks = [];
      for (const mode of ["non_stream", "stream", "tools"] as const) {
        if (isStreamingOnly && mode === "non_stream") {
          checks.push({
            mode,
            ok: true,
            status: 200,
            endpoint: endpointFor(effectiveProvider),
            preview: "该订阅通道仅开放 SSE 流式端点，非流式调用已自动转为流式收集。",
          });
          continue;
        }
        checks.push(await runProviderCheck(providerItem, mode, selectedModel, result.models).catch((err) => ({
          mode,
          ok: false,
          status: 0,
          endpoint: endpointFor(effectiveProvider),
          preview: friendlyRequestError(err, state.settings.proxyConfig),
        })));
      }
      markProviderTestResult(providerItem, checks);
      return json({
        status: "ok",
        endpoint: result.endpoint,
        responseApiEndpoint: endpointFor(effectiveProvider),
        testModelId: selectedModel,
        modelCount: result.models.length,
        models: result.models.slice(0, 20),
        checks,
        preview: result.preview,
      });
    } catch (err) {
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }

  if (path === "settings/provider/test/image" && request.method === "POST") {
    const body = await readJson<{ providerId: string; modelId?: string; prompt?: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    const requestedModelId = String(body.modelId ?? "").trim();
    const modelItem = (providerItem.models ?? []).find((item) => item.modelId === requestedModelId)
      ?? (providerItem.models ?? []).find((item) => isImageCapableModel(item, providerItem))
      ?? null;
    if (!modelItem) return error("No image model available for this provider", 400);
    // 4-4:显式 modelId 覆盖复用生图管线;此前临时改写全局 imageGenerationModelId
    // 再 finally 还原,测试期间的真实生图/并发的另一个测试会读到被测模型(多标签页下必现)。
    try {
      const prompt = String(body.prompt ?? "A red apple on a white background").trim() || "A red apple on a white background";
      const images = await callImageGeneration({
        prompt,
        numberOfImages: 1,
        aspectRatio: "square",
        overrideModelUuid: modelItem.id,
        ephemeralTest: true,
      });
      const generated = images[0];
      if (!generated) return error("Image generation returned no images", 502);
      return json({
        status: "ok",
        modelId: modelItem.modelId,
        image: { url: generated.url, mime: generated.mime, fileName: generated.fileName },
      });
    } catch (err) {
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }

  if (path === "settings/provider/test/stream" && request.method === "POST") {
    const body = await readJson<{ providerId: string; modelId?: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: JsonValue | object) => controller.enqueue(sseFrame(event, payload));
        try {
          send("progress", { message: "正在读取模型列表..." });
          const result = await fetchProviderModels(providerItem);
          const selectedModel = firstProviderModel(providerItem, body.modelId, result.models);
          const effectiveProvider = effectiveProviderForModel(
            providerItem,
            providerTestModel(providerItem, selectedModel, result.models),
          );
          const isStreamingOnly =
            effectiveProvider.authMode === "oauth" &&
            effectiveProvider.oauth != null &&
            shapingFor(effectiveProvider.oauth.flow).streamingOnly === true;
          send("models", {
            endpoint: result.endpoint,
            responseApiEndpoint: endpointFor(effectiveProvider),
            testModelId: selectedModel,
            modelCount: result.models.length,
            models: result.models.slice(0, 20),
            preview: result.preview,
          });
          const checks = [];
          for (const mode of ["non_stream", "stream", "tools"] as const) {
            send("progress", { message: `正在测试 ${mode}...` });
            if (isStreamingOnly && mode === "non_stream") {
              const skippedCheck = {
                mode,
                ok: true,
                status: 200,
                endpoint: endpointFor(effectiveProvider),
                preview: "该订阅通道仅开放 SSE 流式端点，非流式调用已自动转为流式收集。",
              };
              checks.push(skippedCheck);
              send("check", skippedCheck);
              continue;
            }
            const check = await runProviderCheck(providerItem, mode, selectedModel, result.models).catch((err) => ({
              mode,
              ok: false,
              status: 0,
              endpoint: endpointFor(effectiveProvider),
              preview: friendlyRequestError(err, state.settings.proxyConfig),
            }));
            checks.push(check);
            send("check", check);
          }
          markProviderTestResult(providerItem, checks);
          send("done", {
            status: "ok",
            endpoint: result.endpoint,
            responseApiEndpoint: endpointFor(effectiveProvider),
            testModelId: selectedModel,
            modelCount: result.models.length,
            models: result.models.slice(0, 20),
            checks,
            preview: result.preview,
          });
        } catch (err) {
          send("error", { error: friendlyRequestError(err, state.settings.proxyConfig) });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  }
  if (path === "settings/provider/models" && request.method === "POST") {
    const body = await readJson<{ providerId: string; save?: boolean }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    // 用户主动获取模型列表——大概率是想试新模型。顺带刷新 models.dev 缓存,让新模型
    // 的 context 上限与官方显示名立即可用(不用等每日 TTL)。fire-and-forget 列表返回
    // 不被阻塞;刷新完成后回填未认领行,前端经 SSE 静默收到规整名(第一帧已由渲染层
    // 启发式兜底,此处是权威真值落地)。
    const capturedEpoch = getRestoreEpoch();
    void loadModelsDev(true).then(() => {
      if (!isRestoreEpochCurrent(capturedEpoch) || isRestoreCommitActive()) return;
      backfillModelDisplayNames(modelsDevCache);
      backfillModelCapabilities(modelsDevCache);
    });
    try {
      const result = await fetchProviderModels(providerItem);
      if (body.save && isRestoreEpochCurrent(capturedEpoch) && !isRestoreCommitActive()) {
        updateSettings({
          ...state.settings,
          providers: state.settings.providers.map((item) =>
            item === providerItem ? { ...item, models: result.models } : item,
          ),
        });
      }
      return json({ status: "ok", endpoint: result.endpoint, models: result.models, preview: result.preview });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "settings/proxy" && request.method === "POST") {
    const body = await readJson<Partial<ProxyConfig>>(request);
    // P0-2: Bun fetch 静默丢弃 SOCKS 代理(表现为直连失败), 这里显式拒绝。
    // 前端 save() 也有同样校验, 此处为防御性(防止其它调用方绕过前端直接 POST)。
    const trimmedUrl = String(body?.url ?? "").trim();
    if (/^socks/i.test(trimmedUrl)) {
      return json(
        { error: "SOCKS proxy is not supported (Bun fetch only handles HTTP/HTTPS). Please use the proxy tool's HTTP port." },
        { status: 400 },
      );
    }
    // 字段级合并:代理页与「端口与请求」页各只提交自己的字段(代理五项 / UA),两页先后保存
    // 不会拿旧值互相覆盖。要清空某字段须显式发 ""(不发 = 保留原值)。
    const proxyConfig = normalizeProxyConfig({
      ...state.settings.proxyConfig,
      ...(body && typeof body === "object" ? body : {}),
    });
    updateSettings({ ...state.settings, proxyConfig });
    applyEffectiveProxy(state.settings.proxyConfig);
    resetModelsDevRetryCooldown();
    return json({ status: "ok", config: proxyConfig, ...proxyStatusPayload(state.settings.proxyConfig) });
  }
  if (path === "web-auth/status" && request.method === "GET") {
    // 只回布尔(enabled/configured/lockedByDeployment),不含哈希。供暴露横幅与设置页状态卡。
    return handleWebAuthStatus();
  }
  if (path === "settings/web-password" && request.method === "POST") {
    // 访问密码设/改/清(P1)。鉴权在 handler 内:部署者锁定(argv/env)→ 拒;已设密码 →
    // 验 currentPassword;容器首设(无密码)→ 放行。改/清令旧 token 全失效。
    return await handleSetWebPassword(request);
  }
  if (path === "settings/port" && request.method === "POST") {
    // D6(复查):容器内端口固定且启动时跳过该设置——静默接受会给用户"改了会生效"的
    // 假象,直接拒写并说明出路。
    if (RUNNING_IN_CONTAINER) {
      return error("容器部署的端口由 docker run -p 宿主机映射决定,应用内端口设置不生效。", 400);
    }
    const body = await readJson<{ port?: number | null }>(request).catch(
      () => ({}) as { port?: number | null },
    );
    const preferredPort = normalizePreferredPort(body?.port);
    updateSettings({ ...state.settings, preferredPort });
    // The port is only consulted at startup, so this change takes effect on the next launch.
    // The running server keeps its current port; we return requiresRestart so the UI can tell
    // the user to restart.
    return json({ status: "ok", preferredPort, requiresRestart: true });
  }
  if (path === "settings/shell-path" && request.method === "POST") {
    // shellPath 是 Windows 机器级 bash 路径;容器部署是 Linux,无此概念,直接拒写(同 port)。
    if (RUNNING_IN_CONTAINER) {
      return error("容器部署使用系统自带 shell,应用内 bash 路径设置不生效。", 400);
    }
    const body = await readJson<{ shellPath?: string | null }>(request).catch(
      () => ({}) as { shellPath?: string | null },
    );
    const shellPath = String(body?.shellPath ?? "").trim();
    // 非空则需指向真实存在的 .exe;空串 = 清除,回到自动探测。校验挡掉脏数据锁死 bash 的坑。
    if (shellPath) {
      if (!/\.exe$/i.test(shellPath)) {
        return error("请指向 bash 可执行文件(.exe)", 400);
      }
      if (!existsSync(shellPath)) {
        return error(`路径不存在: ${shellPath}`, 400);
      }
    }
    updateSettings({ ...state.settings, shellPath });
    // shellPath 变了必须重探(清 shellAvailability 与 shell.ts 两级缓存),返回最新状态。
    refreshShellAvailability();
    return json({ status: "ok", shellPath, shell: shellStatusPayload() });
  }
  // 开发者字段(P5a,无界面):工作区引擎插件的本机位置清单。整表替换;每项须是存在的绝对路径。
  if (path === "settings/dev/pi-plugin-paths" && request.method === "POST") {
    const body = await readJson<{ paths?: unknown }>(request).catch(() => ({}) as { paths?: unknown });
    if (!Array.isArray(body?.paths)) return error("paths 必须是字符串数组", 400);
    const paths = uniqueStrings(getStringArray(body.paths));
    for (const item of paths) {
      if (!isAbsolute(item)) return error(`插件路径必须是绝对路径: ${item}`, 400);
      if (!existsSync(item)) return error(`路径不存在: ${item}`, 400);
    }
    updateSettings({ ...state.settings, devPiPluginPaths: paths });
    // 改了插件:引擎宿主进程因连续失败停止重启的允许再起;在跑的那个空下来就换掉
    enginePluginsChanged();
    return json({ status: "ok", paths });
  }
  if (path === "settings/proxy/detect" && request.method === "POST") {
    // detectSystemProxy 按平台读 Windows 注册表 / GNOME gsettings,在探测线程里跑(foundation/system-proxy-probe.ts)。
    const detected = await detectSystemProxy();
    // 专题10-②:常规系统代理未检出时补测 PAC。只配了 PAC 的用户此前得到"未检测到系统
    // 代理"且毫无线索;现在前端据此提示去代理工具查 HTTP 端口手动填写。检出常规代理时
    // PAC 无关紧要(手动填的就是它),跳过探测少一次子进程调用。
    const pac = detected ? null : ((await detectSystemPacUrl()) ?? null);
    return json({ detected: detected ?? null, pac });
  }
  if (path === "settings/proxy/status" && request.method === "GET") {
    return json(proxyStatusPayload(state.settings.proxyConfig));
  }
  if (path === "settings/proxy/test" && request.method === "POST") {
    // 测试当前生效代理能否真的连通。显式传 proxy 选项绕过 env —— 否则降级态下 env 已清,
    // fetch 会直连成功, 误判成"代理通了"。用户可指定测试 URL (默认 generate_204 轻量快速)。
    const { url } = resolveEffectiveProxy(state.settings.proxyConfig);
    if (!url) return json({ ok: false, error: "no_proxy" });
    let testUrl = "https://www.gstatic.com/generate_204";
    try {
      const body = await request.json();
      if (typeof body?.url === "string") {
        let u = body.url.trim();
        // 用户可能填 "example.com" 不带协议 — 自动补 https://, 否则下面的正则会拒绝,
        // 回退到默认 gstatic, 表现为"改了测试 URL 但梯子日志仍 ping gstatic"。
        if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
        if (/^https?:\/\//i.test(u)) testUrl = u;
      }
    } catch { /* 空 body 用默认 */ }
    const t0 = Date.now();
    try {
      const resp = await fetch(testUrl, {
        proxy: url,
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
      });
      // 2xx/3xx 都算通 (代理能回应 = 通; 5xx 可能是代理报错或目标不可达, 算不通)
      const ok = resp.status >= 200 && resp.status < 400;
      return json({ ok, status: resp.status, latencyMs: Date.now() - t0 });
    } catch (e) {
      return json({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        latencyMs: Date.now() - t0,
      });
    }
  }
  return null;
}
