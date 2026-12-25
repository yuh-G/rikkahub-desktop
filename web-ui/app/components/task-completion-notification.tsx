// components/task-completion-notification.tsx — 统一任务完成与待用户反馈提醒宿主。
//
// 架构边界（单轨、零后台休眠漏报、零前台发送竞态）：
// 1. 桌面壳（Tauri）：
//    - 触发链路：由后端 `pc-server` 直接经 sidecar stdout 管道向 Tauri Rust 主进程推送提醒与消解信号，
//      不绕道可能因托盘隐藏/最小化满 5 分钟而被 WebView2 冻结的主窗口 JS；
//    - 主窗口职责：仅做轻量状态同步（`sync_notification_context`：当前可见窗格会话列表、模态遮挡态、
//      经真实 DOM 求值展开的主题色值与纯 `@font-face` 字体规则）及点击弹窗后的深链路由跳转；
//    - 新会话首轮防竞态：首页 `/` 发出首条消息前通过 `registerPendingForegroundConversation` 先行登记在途会话 ID
//      并同步至主进程，彻底根绝路由 `/c/:id` 尚未提交前秒回/秒报错导致的假后台误触发。
// 2. Web 浏览器托管模式：
//    - 订阅单一 `/api/events` 的 `task_notification` / `task_notification_clear`，渲染右下角同构品牌四态浮卡
//      （完成 / 异常 / 待审批 / 待回复），并在后台标签页已授权时附带 Web Notification 轻兜底。

import * as React from "react";
import { AlertCircle, Check, Folder, HelpCircle, ShieldAlert, X } from "lucide-react";
import { useLocation, useNavigate } from "react-router";

import { AppBrandIcon } from "~/components/logo";
import i18n from "~/i18n";
import { isTauriEnvironment } from "~/lib/system-info";
import { cn } from "~/lib/utils";
import { onAppEvent } from "~/services/app-events";
import { useSettingsStore } from "~/stores/app-store";
import {
  CHAT_CONTAINER,
  flattenColumns,
  useContainerTabsStore,
} from "~/stores/container-tabs-store";
import { warmConversationStream } from "~/stores/conversation-stream";
import { closeSettingsDialog, useSettingsDialogStore } from "~/stores/settings-dialog-store";
import type { TaskNotificationEventDto, TaskNotificationKindDto } from "~/types";

const MAX_SEEN_EVENT_IDS = 128;
const MAX_NOTIFICATION_QUEUE_ITEMS = 32;

export interface TaskNotificationVisibilitySnapshot {
  readonly enabled: boolean;
  readonly windowVisibleAndFocused: boolean;
  readonly pathname: string;
  readonly settingsDialogOpen: boolean;
  readonly visibleConversationIds: readonly string[];
}

export function isMainConversationViewObscured(
  pathname: string,
  settingsDialogOpen: boolean,
): boolean {
  return (
    settingsDialogOpen ||
    pathname.startsWith("/images") ||
    pathname.startsWith("/settings")
  );
}

/** 纯决策：判断一次任务完成或待反馈事件是否应弹出提醒（供单元测试直接覆盖全部分支）。 */
export function shouldShowTaskCompletionPopup(
  conversationId: string,
  snapshot: TaskNotificationVisibilitySnapshot,
): boolean {
  if (!snapshot.enabled || !conversationId) return false;
  if (!snapshot.windowVisibleAndFocused) return true;
  if (isMainConversationViewObscured(snapshot.pathname, snapshot.settingsDialogOpen)) {
    return true;
  }
  return !snapshot.visibleConversationIds.includes(conversationId);
}

/** 格式化耗时：小于 3 秒不展示，3~59 秒显示 `12s`，1 分钟以上显示 `1m 24s`。 */
export function formatTaskDurationLabel(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 3000) return "";
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export interface TaskNotificationCardViewModel {
  readonly id: string;
  readonly conversationId: string;
  readonly workspaceId: string | null;
  readonly isWorkspace: boolean;
  readonly kind: TaskNotificationKindDto;
  readonly sourceLabel: string;
  readonly stateLabel: string;
  readonly title: string;
  readonly body: string;
  readonly closeLabel: string;
}

export function buildTaskNotificationCardViewModel(
  event: TaskNotificationEventDto,
  t: (key: string, options?: Record<string, unknown>) => string = (key, options) =>
    i18n.t(key, options),
): TaskNotificationCardViewModel {
  const isWorkspace = Boolean(event.workspaceId);
  const sourceLabel =
    (isWorkspace ? event.workspaceName : event.assistantName)?.trim() || "RikkaHub";

  let baseState: string;
  switch (event.kind) {
    case "error":
      baseState = t("common:task_notification.state_error");
      break;
    case "awaiting_approval":
      baseState = t("common:task_notification.state_awaiting_approval");
      break;
    case "awaiting_input":
      baseState = t("common:task_notification.state_awaiting_input");
      break;
    case "completed":
    default:
      baseState = isWorkspace
        ? t("common:task_notification.state_task_done")
        : t("common:task_notification.state_reply_done");
      break;
  }

  const durationLabel =
    event.kind === "completed" || event.kind === "error"
      ? formatTaskDurationLabel(event.durationMs)
      : "";
  const stateLabel = durationLabel ? `${baseState} · ${durationLabel}` : baseState;

  const title =
    event.title?.trim() ||
    (isWorkspace
      ? t("common:task_notification.untitled_task")
      : t("common:task_notification.untitled_chat"));

  let body = event.preview?.trim() || "";
  if (event.kind === "awaiting_approval") {
    if (body && event.toolName && !body.startsWith(event.toolName)) {
      body = `${event.toolName}: ${body}`;
    } else if (!body) {
      body = event.toolName
        ? t("common:task_notification.fallback_approval_tool", { tool: event.toolName })
        : t("common:task_notification.fallback_approval");
    }
  } else if (event.kind === "awaiting_input") {
    if (body && event.pluginName) {
      body = `${event.pluginName} · ${body}`;
    } else if (!body) {
      body = event.pluginName
        ? t("common:task_notification.fallback_input_plugin", { plugin: event.pluginName })
        : t("common:task_notification.fallback_input");
    }
  } else if (!body) {
    if (event.kind === "error") {
      body = t("common:task_notification.fallback_error");
    } else if (event.hasImageOutput) {
      body = t("common:task_notification.fallback_image");
    } else if (event.toolCallCount > 0 || isWorkspace) {
      body = t("common:task_notification.fallback_task");
    } else {
      body = t("common:task_notification.fallback_reply");
    }
  }

  return {
    id: event.id,
    conversationId: event.conversationId,
    workspaceId: event.workspaceId,
    isWorkspace,
    kind: event.kind,
    sourceLabel,
    stateLabel,
    title,
    body,
    closeLabel: t("common:task_notification.close"),
  };
}

// ── 首页 "/" 新建会话首条消息在途登记（根除 POST /messages 返回前秒报错/秒回的假后台竞态）──

const pendingForegroundConversationIds = new Set<string>();
const pendingContextListeners = new Set<() => void>();

function notifyPendingForegroundChanged(): void {
  for (const fn of pendingContextListeners) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

export function getCurrentlyVisibleConversationIds(pathname: string): string[] {
  const tabsState = useContainerTabsStore.getState();
  const ids = new Set<string>(pendingForegroundConversationIds);
  for (const col of flattenColumns(tabsState.groups, tabsState.panes, tabsState.activeTab)) {
    if (col.pane.active) ids.add(col.pane.active);
  }
  const routeMatch = /^\/c\/([^/?#]+)/.exec(pathname);
  if (routeMatch?.[1]) {
    try {
      ids.add(decodeURIComponent(routeMatch[1]));
    } catch {
      ids.add(routeMatch[1]);
    }
  }
  return [...ids];
}

/**
 * 首页 `/` 发送新会话首条消息前调用：同步记入可见会话集合，并在桌面壳内先行把可见上下文同步到
 * Rust 主进程后再发起 `POST /messages`，从时序根源上杜绝首轮请求秒报错/秒回误触发后台弹窗。
 */
export async function registerPendingForegroundConversation(
  conversationId: string,
): Promise<() => void> {
  if (!conversationId) return () => {};
  pendingForegroundConversationIds.add(conversationId);
  notifyPendingForegroundChanged();

  if (isTauriEnvironment() && typeof window !== "undefined") {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const pathname = window.location.pathname;
      const obscured = isMainConversationViewObscured(
        pathname,
        useSettingsDialogStore.getState().open,
      );
      await invoke("sync_notification_context", {
        obscured,
        visibleConversationIds: getCurrentlyVisibleConversationIds(pathname),
        theme: null,
      });
    } catch {
      // 非桌面壳或测试环境静默跳过
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (pendingForegroundConversationIds.delete(conversationId)) {
      notifyPendingForegroundChanged();
    }
  };
}

// ── 桌面小窗实时主题求值与纯 @font-face 抽取（零 Tailwind 全量样式表污染）──

interface NotificationThemePayload {
  isDark: boolean;
  rootFontSize: string;
  surfaceBg: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  brandPrimary: string;
  onSurface: string;
  onSurfaceHover: string;
  successColor: string;
  warningColor: string;
  dangerColor: string;
  elevationShadow: string;
  uiFont: string;
  fontFacesCss: string;
}

let cachedBuiltinUiFontFacesCss: string | null = null;

function extractBuiltinUiFontFacesCss(): string {
  if (cachedBuiltinUiFontFacesCss !== null) return cachedBuiltinUiFontFacesCss;
  if (typeof document === "undefined") return "";
  const chunks: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (typeof CSSFontFaceRule !== "undefined" && rule instanceof CSSFontFaceRule) {
        const text = rule.cssText;
        if (text.includes("Inter Variable") || text.includes("Noto Sans SC Variable")) {
          chunks.push(text);
        }
      }
    }
  }
  if (chunks.length > 0) {
    cachedBuiltinUiFontFacesCss = chunks.join("\n");
    return cachedBuiltinUiFontFacesCss;
  }
  return "";
}

let themeProbeContainer: HTMLDivElement | null = null;

function captureLiveNotificationTheme(): NotificationThemePayload | null {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    return null;
  }
  const root = document.documentElement;
  const bodyStyles = window.getComputedStyle(document.body);

  if (!themeProbeContainer || !themeProbeContainer.isConnected) {
    const el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.setAttribute("data-notif-theme-probe", "");
    el.style.cssText =
      "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;pointer-events:none;visibility:hidden;contain:strict;";
    document.body.appendChild(el);
    themeProbeContainer = el;
  }

  const probe = themeProbeContainer;
  const resolveBg = (cssExpr: string): string => {
    probe.style.backgroundColor = "";
    probe.style.backgroundColor = cssExpr;
    return window.getComputedStyle(probe).backgroundColor.trim();
  };
  const resolveColor = (cssExpr: string): string => {
    probe.style.color = "";
    probe.style.color = cssExpr;
    return window.getComputedStyle(probe).color.trim();
  };
  const resolveShadow = (cssExpr: string): string => {
    probe.style.boxShadow = "";
    probe.style.boxShadow = cssExpr;
    const val = window.getComputedStyle(probe).boxShadow.trim();
    return val && val !== "none" ? val : "";
  };

  const uiFont =
    bodyStyles.fontFamily?.trim() ||
    '"Inter Variable", "Noto Sans SC Variable", system-ui, sans-serif';
  const builtinFaces = extractBuiltinUiFontFacesCss();
  const customFaces = document.getElementById("rikkahub-font-faces")?.textContent?.trim() ?? "";
  const fontFacesCss = [builtinFaces, customFaces].filter(Boolean).join("\n");

  return {
    isDark: root.classList.contains("dark"),
    rootFontSize: window.getComputedStyle(root).fontSize?.trim() || "16px",
    surfaceBg: resolveBg("var(--ds-menu-bg, var(--ds-surface-elevated, var(--card)))"),
    textPrimary: resolveColor("var(--ds-text-primary, var(--foreground))"),
    textSecondary: resolveColor("var(--ds-text-secondary, var(--muted-foreground))"),
    textTertiary: resolveColor("var(--ds-text-tertiary, var(--muted-foreground))"),
    brandPrimary: resolveColor("var(--ds-brand-primary, var(--primary))"),
    onSurface: resolveBg("var(--ds-on-surface)"),
    onSurfaceHover: resolveBg("var(--ds-on-surface-hover)"),
    successColor: resolveColor("var(--ds-success)"),
    warningColor: resolveColor("var(--ds-warning)"),
    dangerColor: resolveColor("var(--ds-danger, var(--destructive))"),
    elevationShadow: resolveShadow("var(--ds-menu-shadow)"),
    uiFont,
    fontFacesCss,
  };
}

export interface TaskCompletionFloatingCardProps {
  readonly item: TaskNotificationCardViewModel;
  readonly extraCount?: number;
  readonly onActivate: () => void;
  readonly onDismiss: () => void;
}

/** Web 模式右下角同构四态品牌提醒卡片（亦供组件级单测直接渲染校验）。 */
export function TaskCompletionFloatingCard({
  item,
  extraCount = 0,
  onActivate,
  onDismiss,
}: TaskCompletionFloatingCardProps) {
  const isError = item.kind === "error";
  const isAttention = item.kind === "awaiting_approval" || item.kind === "awaiting_input";
  const accentColorVar = isError
    ? "var(--ds-danger)"
    : isAttention
      ? "var(--ds-warning)"
      : "var(--ds-success)";
  const accentGlow = `radial-gradient(195px circle at 32px 30px, color-mix(in srgb, ${accentColorVar} 14%, transparent), transparent 76%)`;

  return (
    <div
      role="alert"
      aria-live="polite"
      data-task-completion-card=""
      data-kind={item.kind}
      data-status={item.kind}
      onClick={onActivate}
      style={{ fontFamily: "var(--rikkahub-ui-font, var(--font-sans))" }}
      className="group/tasknotif ds-menu ds-inset-overlay pointer-events-auto relative flex w-[428px] max-w-[calc(100vw-2rem)] cursor-pointer items-start gap-3.5 overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-menu-bg)] py-4 pr-[18px] pl-4 text-[var(--ds-text-primary)] shadow-[var(--ds-menu-shadow)] select-none"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{ backgroundImage: accentGlow }}
      />

      <button
        type="button"
        aria-label={item.closeLabel}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }}
        className="absolute top-[11px] right-[11px] z-10 inline-flex size-[26px] items-center justify-center rounded-full text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)] focus-visible:ring-2 focus-visible:ring-ring/40 outline-none"
      >
        <X className="size-[15px]" />
      </button>

      <div aria-hidden="true" className="relative z-[1] mt-0.5 size-[42px] shrink-0">
        <AppBrandIcon className="size-10 drop-shadow-xs" />
        <span
          className={cn(
            "absolute -right-0.5 -bottom-0.5 flex size-[18px] items-center justify-center rounded-full text-white ring-2 ring-[var(--ds-menu-bg)]",
            isError
              ? "bg-[var(--ds-danger)]"
              : isAttention
                ? "bg-[var(--ds-warning)]"
                : "bg-[var(--ds-success)]",
          )}
        >
          {isError ? (
            <AlertCircle className="size-[11px]" strokeWidth={2.6} />
          ) : item.kind === "awaiting_approval" ? (
            <ShieldAlert className="size-[11px]" strokeWidth={2.4} />
          ) : item.kind === "awaiting_input" ? (
            <HelpCircle className="size-[11px]" strokeWidth={2.5} />
          ) : (
            <Check className="size-[11px]" strokeWidth={2.8} />
          )}
        </span>
      </div>

      <div className="relative z-[1] flex min-w-0 flex-1 flex-col gap-[5px]">
        <div className="flex min-w-0 items-center gap-1.5 pr-6 text-xs leading-[1.35] text-[var(--ds-text-tertiary)] tabular-nums">
          <span className="inline-flex min-w-0 max-w-[184px] items-center gap-1 truncate font-medium text-[var(--ds-text-secondary)]">
            {item.isWorkspace ? <Folder className="size-3 shrink-0" strokeWidth={1.8} /> : null}
            <span className="truncate">{item.sourceLabel}</span>
          </span>
          <span aria-hidden="true" className="opacity-55">
            ·
          </span>
          <span
            className={cn(
              "shrink-0",
              isAttention && "font-medium text-[var(--ds-warning)]",
            )}
          >
            {item.stateLabel}
          </span>
          {extraCount > 0 ? (
            <span className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--ds-on-surface)] px-1.5 text-mini font-medium text-[var(--ds-text-secondary)]">
              +{extraCount}
            </span>
          ) : null}
        </div>

        <div className="truncate pr-5 text-[0.9375rem] leading-[1.38] font-medium tracking-[-0.01em] text-[var(--ds-text-primary)]">
          {item.title}
        </div>

        {item.body ? (
          <p className="line-clamp-3 text-[0.84375rem] leading-[1.54] text-[var(--ds-text-secondary)]">
            {item.body}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function TaskCompletionNotificationHost() {
  const navigate = useNavigate();
  const location = useLocation();
  const pathnameRef = React.useRef(location.pathname);
  pathnameRef.current = location.pathname;

  const [webQueue, setWebQueue] = React.useState<TaskNotificationCardViewModel[]>([]);

  const openTargetConversation = React.useCallback(
    (conversationId: string, workspaceId: string | null | undefined) => {
      if (!conversationId) return;
      if (useSettingsDialogStore.getState().open) {
        closeSettingsDialog();
      }
      const container = workspaceId || CHAT_CONTAINER;
      useContainerTabsStore.getState().openConversation(container, conversationId);
      warmConversationStream(conversationId);
      navigate(`/c/${conversationId}`);
    },
    [navigate],
  );

  // Tauri 桌面端：监听原生无边框小窗点击激活事件，一键聚焦主窗并切入对应工作区/会话标签
  React.useEffect(() => {
    if (!isTauriEnvironment()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const off = await listen<{ conversationId?: string; workspaceId?: string | null }>(
          "task-notification://open",
          (event) => {
            const convId = event.payload?.conversationId;
            if (convId) {
              openTargetConversation(convId, event.payload?.workspaceId);
            }
          },
        );
        if (cancelled) off();
        else unlisten = off;
      } catch {
        // 非桌面壳或测试环境静默忽略
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [openTargetConversation]);

  // 可见性同步与已读自动消解
  const activeTab = useContainerTabsStore((s) => s.activeTab);
  const groups = useContainerTabsStore((s) => s.groups);
  const panes = useContainerTabsStore((s) => s.panes);
  const settingsOpen = useSettingsDialogStore((s) => s.open);
  const displaySetting = useSettingsStore((s) => s.settings?.displaySetting);

  const syncContextToDesktopShell = React.useCallback((includeTheme: boolean) => {
    if (!isTauriEnvironment() || typeof window === "undefined") return;
    const pathname = pathnameRef.current;
    const obscured = isMainConversationViewObscured(
      pathname,
      useSettingsDialogStore.getState().open,
    );
    const visibleConversationIds = getCurrentlyVisibleConversationIds(pathname);
    const theme = includeTheme ? captureLiveNotificationTheme() : null;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("sync_notification_context", {
          obscured,
          visibleConversationIds,
          theme,
        });
      } catch {
        // 忽略早期未就绪竞争
      }
    })();
  }, []);

  const dismissWebMatchingIfViewed = React.useCallback(() => {
    if (typeof document === "undefined" || document.visibilityState === "hidden") return;
    if (isMainConversationViewObscured(location.pathname, settingsOpen)) return;
    const visibleIds = getCurrentlyVisibleConversationIds(location.pathname);
    if (visibleIds.length === 0) return;
    setWebQueue((prev) =>
      prev.some((entry) => visibleIds.includes(entry.conversationId))
        ? prev.filter((entry) => !visibleIds.includes(entry.conversationId))
        : prev,
    );
  }, [location.pathname, settingsOpen]);

  // 路由 / 容器分栏 / 设置模态切换时同步可见上下文并消解已读卡片
  React.useEffect(() => {
    dismissWebMatchingIfViewed();
    syncContextToDesktopShell(false);
  }, [
    activeTab,
    dismissWebMatchingIfViewed,
    groups,
    location.pathname,
    panes,
    settingsOpen,
    syncContextToDesktopShell,
  ]);

  // 首页发送在途登记变化时同步
  React.useEffect(() => {
    const onPendingChanged = () => syncContextToDesktopShell(false);
    pendingContextListeners.add(onPendingChanged);
    return () => {
      pendingContextListeners.delete(onPendingChanged);
    };
  }, [syncContextToDesktopShell]);

  // 主题色 / 明暗模式 / 字体设置变化时同步最新求值后的主题与 @font-face 给桌面小窗缓存
  React.useEffect(() => {
    if (!isTauriEnvironment() || typeof document === "undefined") return;
    let timer: number | null = null;
    const scheduleThemeSync = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        syncContextToDesktopShell(true);
      }, 60);
    };
    scheduleThemeSync();

    const observer = new MutationObserver(scheduleThemeSync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });
    const fontEl = document.getElementById("rikkahub-font-faces");
    if (fontEl) {
      observer.observe(fontEl, { childList: true, characterData: true, subtree: true });
    }
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [
    displaySetting?.fontSizeRatio,
    displaySetting?.uiFontFamily,
    displaySetting?.uiFontFamilyCss,
    displaySetting?.uiFontFamilyCjkCss,
    syncContextToDesktopShell,
  ]);

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocusOrVisible = () => {
      dismissWebMatchingIfViewed();
      syncContextToDesktopShell(false);
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [dismissWebMatchingIfViewed, syncContextToDesktopShell]);

  // Web 浏览器托管模式：订阅 /api/events 的 task_notification 与 task_notification_clear（常驻不自动超时消失）
  // （桌面壳下已由 sidecar stdout 直通 Rust 主进程处理，此处跳过以避免休眠恢复补弹与双通道重复）
  React.useEffect(() => {
    if (isTauriEnvironment()) return;

    const seenIds = new Set<string>();
    const offNotify = onAppEvent("task_notification", (event) => {
      if (!event?.id || seenIds.has(event.id)) return;
      seenIds.add(event.id);
      if (seenIds.size > MAX_SEEN_EVENT_IDS) {
        const oldest = seenIds.values().next().value;
        if (oldest) seenIds.delete(oldest);
      }

      const enabled =
        useSettingsStore.getState().settings?.displaySetting.notifyOnTaskComplete !== false;
      if (!enabled) return;

      const windowVisibleAndFocused =
        typeof document !== "undefined" &&
        document.visibilityState !== "hidden" &&
        document.hasFocus();
      const pathname = pathnameRef.current;
      const shouldShow = shouldShowTaskCompletionPopup(event.conversationId, {
        enabled,
        windowVisibleAndFocused,
        pathname,
        settingsDialogOpen: useSettingsDialogStore.getState().open,
        visibleConversationIds: getCurrentlyVisibleConversationIds(pathname),
      });
      if (!shouldShow) return;

      const viewModel = buildTaskNotificationCardViewModel(event);
      setWebQueue((prev) => {
        const next = prev.filter((entry) => entry.conversationId !== viewModel.conversationId);
        if (next.length >= MAX_NOTIFICATION_QUEUE_ITEMS) {
          next.shift();
        }
        next.push(viewModel);
        return next;
      });

      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden" &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          const n = new Notification(`${viewModel.sourceLabel} · ${viewModel.stateLabel}`, {
            body: `${viewModel.title}\n${viewModel.body}`,
            tag: `rikkahub-task-${viewModel.conversationId}`,
          });
          n.onclick = () => {
            window.focus();
            openTargetConversation(viewModel.conversationId, viewModel.workspaceId);
            n.close();
          };
        } catch {
          // 浏览器环境限制静默跳过
        }
      }
    });

    const offClear = onAppEvent("task_notification_clear", (payload) => {
      const targetId = payload?.conversationId;
      if (!targetId) return;
      setWebQueue((prev) =>
        prev.some((entry) => entry.conversationId === targetId)
          ? prev.filter((entry) => entry.conversationId !== targetId)
          : prev,
      );
    });

    return () => {
      offNotify();
      offClear();
    };
  }, [openTargetConversation]);

  const topWebItem = webQueue[webQueue.length - 1];
  if (!topWebItem) return null;

  return (
    <div className="pointer-events-none fixed right-5 bottom-5 z-50 animate-in fade-in-0 slide-in-from-bottom-2 duration-(--ds-duration-fast) ease-(--ds-ease-soft)">
      <TaskCompletionFloatingCard
        item={topWebItem}
        extraCount={Math.max(0, webQueue.length - 1)}
        onActivate={() => {
          const { conversationId, workspaceId } = topWebItem;
          setWebQueue((prev) => prev.filter((entry) => entry.conversationId !== conversationId));
          openTargetConversation(conversationId, workspaceId);
        }}
        onDismiss={() => setWebQueue([])}
      />
    </div>
  );
}
