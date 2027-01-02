// services/backup-refresh.ts — 备份恢复后的前端单一 10 路零 F5 热刷新协调器（总方案 §7.3）
//
// 触发源：
//   1. 全局 `/api/events` SSE `"backup_restored"` 事件（覆盖本地导入、WebDAV/S3 云端恢复、多标签页/外部 CLI 恢复）；
//   2. 本地导入与云端恢复 HTTP/SSE 完成回调的幂等直调（可率先注入响应携带的新 `settings`，
//      随后到达的同批次 SSE `"backup_restored"` 在去重窗口内自动合并，避免双倍风暴请求）。

import * as React from "react";

import { invalidateSkillsCache } from "~/components/settings/extensions/skills";
import { resetConversationListCache } from "~/hooks/use-conversation-list";
import { refreshPluginList, refreshPluginUpdates } from "~/lib/plugins-api";
import { appQueryClient } from "~/lib/query-client";
import { clearPendingDisplayPatches } from "~/lib/settings-patch";
import api, { ApiError } from "~/services/api";
import { onAppEvent } from "~/services/app-events";
import { useChatInputStore, useSettingsStore } from "~/stores/app-store";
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

const DEDUP_WINDOW_MS = 600;

export function registerBackupRestoreNavigator(navigate: NavigateFn): () => void {
  registeredNavigate = navigate;
  return () => {
    if (registeredNavigate === navigate) {
      registeredNavigate = null;
    }
  };
}

/**
 * 订阅备份恢复完成通知（供 `AssistantRecoveryCard`、`GlobalAgentsCard` 等挂载组件重扫状态）。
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

function clearTransientInputAndTaskStores(appliedItems: readonly BackupItem[]): void {
  // 1. 清空会话级消息编辑绑定
  useEditingStore.setState({ byConversation: {} });

  // 2. 中止并清空在途上下文压缩句柄
  const compressByConv = useCompressStore.getState().byConversation;
  for (const controller of Object.values(compressByConv)) {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
  useCompressStore.setState({ byConversation: {} });

  // 3. 清理输入草稿中指向恢复前旧 fileId / 旧会话的残留状态
  const resetFilesOrDb = appliedItems.includes("DATABASE") || appliedItems.includes("FILES");
  useChatInputStore.setState((prev) => {
    if (resetFilesOrDb) {
      // 保留纯文本草稿或清空旧附件 parts（旧 fileId 在恢复后已失效或易串号）
      const sanitizedDrafts: typeof prev.drafts = {};
      if (!appliedItems.includes("DATABASE")) {
        for (const [convId, draft] of Object.entries(prev.drafts)) {
          if (draft.text.trim().length > 0) {
            sanitizedDrafts[convId] = { text: draft.text, parts: [] };
          }
        }
      }
      return {
        drafts: sanitizedDrafts,
        extensionDrafts: {},
        uploading: false,
        uploadProgress: null,
        parsingFileIds: [],
      };
    }
    return {
      extensionDrafts: {},
      uploading: false,
      uploadProgress: null,
      parsingFileIds: [],
    };
  });
}

/**
 * 执行完整 10 路前端热状态刷新（幂等、防抖合并）。
 */
export async function handleBackupRestored(options?: {
  event?: Partial<BackupRestoredEventDto>;
  settings?: Settings;
}): Promise<void> {
  // 通道 1a：优先清掉在途 displaySetting 延迟补丁并灌入最新 Settings
  clearPendingDisplayPatches();
  if (options?.settings) {
    useSettingsStore.getState().setSettings(options.settings);
  }

  const now = Date.now();
  const eventTs = typeof options?.event?.timestamp === "number" ? options.event.timestamp : 0;
  if (
    (eventTs > 0 && eventTs === lastHandledTimestamp) ||
    (now - lastHandledWallTimeMs < DEDUP_WINDOW_MS && eventTs > 0 && lastHandledWallTimeMs > 0)
  ) {
    return;
  }
  if (eventTs > 0) lastHandledTimestamp = eventTs;
  lastHandledWallTimeMs = now;

  const appliedItems: BackupItem[] = Array.isArray(options?.event?.appliedItems)
    ? options.event.appliedItems
    : ["DATABASE", "FILES"];
  const notification: BackupRestoredNotification = {
    timestamp: eventTs || now,
    source: options?.event?.source ?? "manual",
    format: options?.event?.format,
    appliedItems,
  };

  // 通道 1b：失效全部 React Query 缓存（含 staleTime: Infinity 的自定义字体目录 @font-face 与模型目录）
  void appQueryClient.invalidateQueries();

  // 通道 5 & 6：重置画室旧资产引用、编辑态、压缩态与输入框旧附件草稿
  useImageStudioStore.getState().resetForBackupRestore();
  clearTransientInputAndTaskStores(appliedItems);

  // 通道 3：清空跨助手会话列表内存缓存与 localStorage 冷启动镜像，触发已挂载侧边栏重拉第 1 页
  resetConversationListCache();

  // 通道 4a：清空会话流协商令牌与后台缓存，重启活跃会话详情流
  reconcileConversationsAfterRestore();

  // 通道 7：清空技能页静态缓存与插件视图缓存，并通知 AssistantRecoveryCard / GlobalAgentsCard 重扫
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

  // 通道 2 & 4b：强制刷新工作区列表并裁剪已删除工作区容器标签，同时核查已打开会话标签驱逐 404 幽灵页签
  await Promise.allSettled([
    useWorkspaceStore
      .getState()
      .refresh({ force: true })
      .then(() => {
        const validIds = new Set(useWorkspaceStore.getState().workspaces.map((w) => w.id));
        useContainerTabsStore.getState().pruneWorkspaces(validIds);
      }),
    pruneMissingOpenConversationsAndSyncRoute(),
  ]);

  // 若当前路由所在的容器标签刚被 pruneWorkspaces 收起，且当前停留在已失效的 /c/:id，确保兜底归位
  const currentRouteConvId = readRouteConversationId();
  if (currentRouteConvId) {
    const stillOpen = collectOpenConversationIds().includes(currentRouteConvId);
    if (!stillOpen && !useContainerTabsStore.getState().panes[useContainerTabsStore.getState().activeTab]?.some((p) => p.tabs.includes(currentRouteConvId))) {
      // 保留直接通过 URL 打开单个有效会话的能力，上面 404 探测已专门处理不存在的会话
    }
  }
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
