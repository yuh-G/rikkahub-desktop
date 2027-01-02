// services/backup-refresh.ts — 备份恢复后的前端单一 10 路零 F5 热刷新协调器（总方案 §7.3）
//
// 触发源：
//   1. 全局 `/api/events` SSE `"backup_restored"` 事件（覆盖本地导入、WebDAV/S3 云端恢复、多标签页/外部 CLI 恢复）；
//   2. 本地导入与云端恢复 HTTP/SSE 完成回调的幂等直调（可率先注入响应携带的新 `settings`，
//      随后到达的同批次 SSE `"backup_restored"` 在去重窗口内自动合并，避免双倍风暴请求）。

import * as React from "react";

import { invalidateSkillsCache } from "~/components/settings/extensions/skills";
import { resetWorkspaceShellStatusCache } from "~/components/workspace/workspace-shell-notice";
import { resetConversationListCache } from "~/hooks/use-conversation-list";
import { clearSharedModelSpecCache } from "~/hooks/use-model-reasoning-spec";
import { clearDecodedImageUrlCacheForTests } from "~/lib/decoded-image-cache";
import { stopAudio } from "~/lib/global-audio";
import { refreshPluginList, refreshPluginUpdates } from "~/lib/plugins-api";
import { appQueryClient } from "~/lib/query-client";
import { resetDisplayPatchesForRestore } from "~/lib/settings-patch";
import { ttsController } from "~/lib/tts/tts-controller";
import { voiceMode } from "~/lib/voice/voice-mode";
import api, { ApiError } from "~/services/api";
import { onAppEvent } from "~/services/app-events";
import { useChatInputStore, useSettingsStore } from "~/stores/app-store";
import { clearRemoteBackupItemsForRestore } from "~/stores/backup-task-store";
import { useCompressStore } from "~/stores/compress-store";
import { useContainerTabsStore } from "~/stores/container-tabs-store";
import { evictConversations } from "~/stores/conversation-store";
import { reconcileConversationsAfterRestore } from "~/stores/conversation-stream";
import { useEditingStore } from "~/stores/editing-store";
import { useImageStudioStore } from "~/stores/image-studio-store";
import { invalidatePluginsViewCache } from "~/stores/plugins-view-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import type { BackupItem, BackupRestoredEventDto, ConversationDto, Settings } from "~/types";

export interface BackupRestoredNotification {
  timestamp: number;
  source: string;
  format?: "pc-zip" | "android-zip";
  appliedItems: BackupItem[];
}

type NavigateFn = (to: string, options?: { replace?: boolean }) => void;

const restoreListeners = new Set<(notification: BackupRestoredNotification) => void>();
let registeredNavigate: NavigateFn | null = null;
let lastHandledTimestamp = 0;
let lastHandledWallTimeMs = 0;

const DEDUP_WINDOW_MS = 800;

export function registerBackupRestoreNavigator(navigate: NavigateFn): () => void {
  registeredNavigate = navigate;
  return () => {
    if (registeredNavigate === navigate) {
      registeredNavigate = null;
    }
  };
}

/**
 * 订阅备份恢复完成通知（供 `AssistantRecoveryCard`、`GlobalAgentsCard`、`WebDavBackupCard`、`S3BackupCard` 等同步状态）。
 */
export function onBackupRestored(
  listener: (notification: BackupRestoredNotification) => void,
): () => void {
  restoreListeners.add(listener);
  return () => {
    restoreListeners.delete(listener);
  };
}

function readRouteConversationId(): string | null {
  if (typeof window === "undefined") return null;
  const match = /^\/c\/([^/?#]+)/.exec(window.location.pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function collectOpenConversationIds(): string[] {
  const ids = new Set<string>();
  const { panes } = useContainerTabsStore.getState();
  for (const paneList of Object.values(panes)) {
    for (const pane of paneList) {
      for (const tabId of pane.tabs) {
        if (tabId) ids.add(tabId);
      }
      if (pane.active) ids.add(pane.active);
    }
  }
  const routeConvId = readRouteConversationId();
  if (routeConvId) ids.add(routeConvId);
  return [...ids];
}

function resolveFocusedActiveConversationId(): string | null {
  const store = useContainerTabsStore.getState();
  const activeContainer = store.activeTab;
  const panes = store.panes[activeContainer] ?? [];
  if (panes.length === 0) return null;
  const focusedIdx = Math.max(0, Math.min(store.focusedPane[activeContainer] ?? 0, panes.length - 1));
  return panes[focusedIdx]?.active ?? null;
}

async function pruneMissingOpenConversationsAndSyncRoute(): Promise<void> {
  const candidateIds = collectOpenConversationIds();
  if (candidateIds.length === 0) return;

  const missingIds: string[] = [];
  await Promise.allSettled(
    candidateIds.map(async (convId) => {
      try {
        await api.get<ConversationDto>(`conversations/${encodeURIComponent(convId)}`, {
          searchParams: { window: 1 },
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === 404) {
          missingIds.push(convId);
        }
      }
    }),
  );

  if (missingIds.length > 0) {
    evictConversations(missingIds);
    const tabsStore = useContainerTabsStore.getState();
    for (const id of missingIds) {
      tabsStore.forgetConversation(id);
    }
  }

  const routeConvId = readRouteConversationId();
  if (routeConvId && missingIds.includes(routeConvId)) {
    const fallbackActive = resolveFocusedActiveConversationId();
    const nextTarget = fallbackActive ? `/c/${encodeURIComponent(fallbackActive)}` : "/";
    if (registeredNavigate) {
      registeredNavigate(nextTarget, { replace: true });
    } else if (typeof window !== "undefined") {
      window.history.replaceState(window.history.state, "", nextTarget);
    }
  }
}

function collectValidModelIds(settings: Settings | null | undefined): Set<string> | undefined {
  if (!settings || !Array.isArray(settings.providers)) return undefined;
  const ids = new Set<string>();
  for (const p of settings.providers) {
    for (const m of p.models ?? []) {
      if (m && typeof m.id === "string" && m.id) ids.add(m.id);
    }
  }
  return ids;
}

/**
 * 严格遵循总方案 §4.3 `4×2` (`[hasDb, hasFiles]`) 域隔离不变式清理输入与任务状态：
 * - 仅当 `hasDb === true`（`conversations.db` 已替换/合并）时才清空消息编辑绑定、中止在途压缩、清空会话草稿；
 * - 当 `hasDb === false`（`[]` 纯设置恢复或 `["FILES"]` 仅文件恢复）时，本机会话与存活 `fileId` 均冻结未动，
 *   保留用户正在编辑的消息绑定、输入框草稿与在途压缩，杜绝误把消息编辑降级为发新消息或误删草稿附件！
 */
function clearTransientInputAndTaskStores(hasDb: boolean): void {
  if (!hasDb) return;

  useEditingStore.setState({ byConversation: {} });

  const compressByConv = useCompressStore.getState().byConversation;
  for (const controller of Object.values(compressByConv)) {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
  useCompressStore.setState({ byConversation: {} });

  useChatInputStore.setState({
    drafts: {},
    extensionDrafts: {},
    uploading: false,
    uploadProgress: null,
    parsingFileIds: [],
  });
}

/**
 * 执行完整多通道前端零 F5 热状态刷新（严格按 `appliedItems` 域裁剪、单次幂等防抖合并）。
 */
export async function handleBackupRestored(options?: {
  event?: Partial<BackupRestoredEventDto>;
  settings?: Settings;
}): Promise<void> {
  // 通道 1a：优先清空待发 displaySetting 队列与乐观回声守卫，再灌入最新 Settings。
  // 注意：服务端先推 `backup_restored` SSE、随后才推 `settings` / HTTP `done` 载荷；
  // 因此即便命下方 800ms 去重窗口，只要本轮显式携带了新 `options.settings`，
  // 都必须立即基于最新供应商目录复核画室 `studioModelOverrideId`，杜绝用恢复前的旧模型集合漏筛已失效模型！
  resetDisplayPatchesForRestore();
  if (options?.settings) {
    useSettingsStore.getState().setSettings(options.settings);
    const freshValidModelIds = collectValidModelIds(options.settings);
    const studioState = useImageStudioStore.getState();
    if (
      studioState.studioModelOverrideId &&
      freshValidModelIds &&
      !freshValidModelIds.has(studioState.studioModelOverrideId)
    ) {
      useImageStudioStore.setState({ studioModelOverrideId: null });
    }
  }

  const now = Date.now();
  const eventTs = typeof options?.event?.timestamp === "number" ? options.event.timestamp : 0;
  if (
    (eventTs > 0 && eventTs === lastHandledTimestamp) ||
    (lastHandledWallTimeMs > 0 && now - lastHandledWallTimeMs < DEDUP_WINDOW_MS)
  ) {
    return;
  }
  if (eventTs > 0) lastHandledTimestamp = eventTs;
  lastHandledWallTimeMs = now;

  const appliedItems: BackupItem[] = Array.isArray(options?.event?.appliedItems)
    ? options.event.appliedItems
    : ["DATABASE", "FILES"];
  const hasDb = appliedItems.includes("DATABASE");
  const hasFiles = appliedItems.includes("FILES");

  const notification: BackupRestoredNotification = {
    timestamp: eventTs || now,
    source: options?.event?.source ?? "manual",
    format: options?.event?.format,
    appliedItems,
  };

  // 通道 1b：停掉可能指向旧 ASR/TTS 供应商或旧会话的语音模式与音频朗读，清空模型规格与终端探测缓存
  if (voiceMode.getState().phase !== "off") {
    voiceMode.stop();
  }
  ttsController.resetLocalForRestore();
  stopAudio();
  clearSharedModelSpecCache();
  resetWorkspaceShellStatusCache();
  clearRemoteBackupItemsForRestore();
  if (hasFiles) {
    clearDecodedImageUrlCacheForTests();
  }
  void appQueryClient.invalidateQueries();

  // 通道 5 & 6：按 `4×2` 域边界重置画室与输入态（`[]` 纯设置恢复仅校验画室模型 ID，不杀在途生图与手绘遮罩）
  const validModelIds = collectValidModelIds(
    options?.settings ?? useSettingsStore.getState().settings,
  );
  useImageStudioStore.getState().resetForBackupRestore({
    preserveInFlightAndDraftMask: !hasDb && !hasFiles,
    validModelIds,
  });
  clearTransientInputAndTaskStores(hasDb);

  // 通道 3 & 4a：当 DATABASE 域变更时重置跨助手列表镜像与会话详情流；仅 FILES 变更时重连活跃会话流以刷新图片状态
  if (hasDb) {
    resetConversationListCache();
    reconcileConversationsAfterRestore();
  } else if (hasFiles) {
    reconcileConversationsAfterRestore();
  }

  // 通道 7：清空技能页静态缓存与插件（含市场源/市场结果）缓存，通知订阅组件重扫
  invalidateSkillsCache();
  invalidatePluginsViewCache();
  void refreshPluginList().catch(() => {});
  void refreshPluginUpdates().catch(() => {});

  for (const listener of restoreListeners) {
    try {
      listener(notification);
    } catch (err) {
      console.error("Backup restored listener error:", err);
    }
  }

  // 通道 2 & 4b：强制刷新工作区列表并裁剪失效工作区页签；当 DATABASE 域变更时核查并驱逐 404 幽灵会话页签
  await Promise.allSettled([
    useWorkspaceStore
      .getState()
      .refresh({ force: true })
      .then(() => {
        const validIds = new Set(useWorkspaceStore.getState().workspaces.map((w) => w.id));
        useContainerTabsStore.getState().pruneWorkspaces(validIds);
      }),
    ...(hasDb ? [pruneMissingOpenConversationsAndSyncRoute()] : []),
  ]);
}

/**
 * 根组件挂载一次：监听服务端 `/api/events` 的 `"backup_restored"` 广播并绑定路由导航器。
 */
export function useBackupRestoredSubscription(navigate: NavigateFn): void {
  React.useEffect(() => registerBackupRestoreNavigator(navigate), [navigate]);
  React.useEffect(
    () =>
      onAppEvent("backup_restored", (event) => {
        void handleBackupRestored({ event });
      }),
    [],
  );
}

/** 测试专用：重置协调器内部去重时间戳与监听器。 */
export function resetBackupRefreshCoordinatorForTest(): void {
  lastHandledTimestamp = 0;
  lastHandledWallTimeMs = 0;
  restoreListeners.clear();
  registeredNavigate = null;
}
