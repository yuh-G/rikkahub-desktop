import * as React from "react";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import "~/i18n";
import { AppSection } from "~/components/settings/general";
import { searchSettings } from "~/components/settings/settings-search-index";
import {
  TaskCompletionFloatingCard,
  buildTaskNotificationCardViewModel,
  formatTaskDurationLabel,
  getCurrentlyVisibleConversationIds,
  registerPendingForegroundConversation,
  shouldShowTaskCompletionPopup,
} from "~/components/task-completion-notification";
import i18n from "~/i18n";
import type { Settings, TaskNotificationEventDto } from "~/types";

function makeMinimalSettings(overrides?: Partial<Settings["displaySetting"]>): Settings {
  return {
    displaySetting: {
      userNickname: "",
      showUserAvatar: true,
      showAssistantBubble: false,
      showModelIcon: true,
      showModelName: true,
      showTokenUsage: true,
      showMessageLinkIcons: true,
      showThinkingContent: true,
      autoCloseThinking: true,
      codeBlockAutoWrap: false,
      codeBlockAutoCollapse: false,
      showLineNumbers: false,
      sendOnEnter: true,
      enableAutoScroll: true,
      notifyOnTaskComplete: true,
      fontSizeRatio: 1,
      pasteLongTextAsFile: false,
      pasteLongTextThreshold: 1000,
      wideLayout: false,
      wideLayoutMargin: "8%",
      ...overrides,
    },
  } as unknown as Settings;
}

describe("统一桌面提醒弹窗（终局完成/异常 + 待审批/待回复）、防死锁契约与清理守卫", () => {
  test("通用 › 应用 › 对话显示将「任务完成后弹窗提醒」紧跟在「自动滚动」之后且默认开启", () => {
    const prevLng = i18n.language;
    void i18n.changeLanguage("zh-CN");
    try {
      const html = renderToStaticMarkup(
        React.createElement(AppSection, {
          settings: makeMinimalSettings(),
          onSettings: () => {},
        }),
      );
      const autoScrollIdx = html.indexOf("自动滚动");
      const notifyIdx = html.indexOf("任务完成后弹窗提醒");
      const linkIconIdx = html.indexOf("在消息链接中显示图标");
      expect(autoScrollIdx).toBeGreaterThan(0);
      expect(notifyIdx).toBeGreaterThan(autoScrollIdx);
      expect(linkIconIdx).toBeGreaterThan(notifyIdx);

      const betweenAutoAndLink = html.slice(autoScrollIdx, linkIconIdx);
      const checkedSwitches = betweenAutoAndLink.match(/aria-checked="true"/g) ?? [];
      expect(checkedSwitches.length).toBe(2);

      const t = (key: string) => i18n.t(key);
      const hits = searchSettings("桌面通知", t);
      expect(hits.some((hit) => hit.title === "任务完成后弹窗提醒")).toBe(true);
    } finally {
      void i18n.changeLanguage(prevLng);
    }
  });

  test("shouldShowTaskCompletionPopup 与首页在途发送防竞态登记（registerPendingForegroundConversation）", async () => {
    expect(
      shouldShowTaskCompletionPopup("c1", {
        enabled: false,
        windowVisibleAndFocused: false,
        pathname: "/c/c1",
        settingsDialogOpen: false,
        visibleConversationIds: ["c1"],
      }),
    ).toBe(false);

    expect(
      shouldShowTaskCompletionPopup("c1", {
        enabled: true,
        windowVisibleAndFocused: true,
        pathname: "/c/c1",
        settingsDialogOpen: false,
        visibleConversationIds: ["c1"],
      }),
    ).toBe(false);

    expect(
      shouldShowTaskCompletionPopup("c1", {
        enabled: true,
        windowVisibleAndFocused: false,
        pathname: "/c/c1",
        settingsDialogOpen: false,
        visibleConversationIds: ["c1"],
      }),
    ).toBe(true);

    // 首页 "/" 新建会话发出首条消息途中，即使路由尚未切到 /c/new-conv-1，在途登记已生效，绝不误判为后台会话
    const release = await registerPendingForegroundConversation("new-conv-1");
    try {
      const visibleOnHome = getCurrentlyVisibleConversationIds("/");
      expect(visibleOnHome).toContain("new-conv-1");
      expect(
        shouldShowTaskCompletionPopup("new-conv-1", {
          enabled: true,
          windowVisibleAndFocused: true,
          pathname: "/",
          settingsDialogOpen: false,
          visibleConversationIds: visibleOnHome,
        }),
      ).toBe(false);
    } finally {
      release();
    }
    expect(getCurrentlyVisibleConversationIds("/")).not.toContain("new-conv-1");
  });

  test("四态品牌卡片视图模型（completed / error / awaiting_approval / awaiting_input）渲染一致", () => {
    expect(formatTaskDurationLabel(1500)).toBe("");
    expect(formatTaskDurationLabel(14_200)).toBe("14s");
    expect(formatTaskDurationLabel(84_000)).toBe("1m 24s");

    const prevLng = i18n.language;
    void i18n.changeLanguage("zh-CN");
    try {
      const doneEvent: TaskNotificationEventDto = {
        type: "task_notification",
        id: "c9:m9:completed:100",
        kind: "completed",
        conversationId: "c9",
        messageId: "m9",
        workspaceId: "ws-rikka",
        workspaceName: "Rikkahub-pc",
        title: "优化虚拟列表滚动状态机",
        assistantName: "Rikka",
        preview: "已完成全部 5 个状态收敛与测试门禁验证。",
        hasImageOutput: false,
        toolCallCount: 4,
        durationMs: 42_000,
        timestamp: 100,
      };
      const doneVm = buildTaskNotificationCardViewModel(doneEvent);
      expect(doneVm.stateLabel).toBe("任务已完成 · 42s");
      expect("autoDismissMs" in doneVm).toBe(false);

      const approvalEvent: TaskNotificationEventDto = {
        ...doneEvent,
        id: "c9:await:tc1",
        kind: "awaiting_approval",
        toolName: "bash",
        preview: "git status --short",
        durationMs: 0,
      };
      const approvalVm = buildTaskNotificationCardViewModel(approvalEvent);
      expect(approvalVm.stateLabel).toBe("等待你审批");
      expect(approvalVm.body).toBe("bash: git status --short");

      const inputEvent: TaskNotificationEventDto = {
        ...doneEvent,
        id: "c9:await:ask1",
        kind: "awaiting_input",
        toolName: "ask_user",
        preview: "请选择构建目标架构 (x64 / arm64)",
        durationMs: 0,
      };
      const inputVm = buildTaskNotificationCardViewModel(inputEvent);
      expect(inputVm.stateLabel).toBe("等待你回复");
      expect(inputVm.body).toBe("请选择构建目标架构 (x64 / arm64)");

      const cardHtml = renderToStaticMarkup(
        React.createElement(TaskCompletionFloatingCard, {
          item: approvalVm,
          extraCount: 1,
          onActivate: () => {},
          onDismiss: () => {},
        }),
      );
      expect(cardHtml).toContain('data-kind="awaiting_approval"');
      expect(cardHtml).toContain("等待你审批");
      expect(cardHtml).toContain("+1");
      expect(cardHtml).toContain("--rikkahub-ui-font");
      expect(cardHtml).toContain("w-[428px]");
      expect(cardHtml).toContain("line-clamp-3");
    } finally {
      void i18n.changeLanguage(prevLng);
    }
  });

  test("架构防死锁与零双轨腐败门禁：异步建窗、隐藏态零 rAF 依赖、无全量样式表污染、旧原生通知栈已净除", () => {
    // 1. 旧双轨文件与旧插件依赖已彻底移除
    expect(existsSync(join(import.meta.dir, "..", "lib", "approval-notification.ts"))).toBe(false);
    const pkgJson = readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8");
    expect(pkgJson).not.toContain("@tauri-apps/plugin-notification");

    // 2. 弹窗 HTML 严禁在隐藏态使用 requestAnimationFrame 握手，且严禁加载主站 root-*.css 全量样式表
    const popupHtml = readFileSync(
      join(import.meta.dir, "..", "..", "public", "desktop-notification.html"),
      "utf8",
    );
    expect(popupHtml).not.toContain("requestAnimationFrame");
    expect(popupHtml).not.toContain("rk-main-stylesheet");
    expect(popupHtml).not.toContain("rk-notif-countdown");
    expect(popupHtml).not.toContain("DEFAULT_AUTO_DISMISS_MS");
    expect(popupHtml).toContain("-webkit-line-clamp: 3");
    expect(popupHtml).toContain("height: auto");
    expect(popupHtml).toContain("contentHeight: measured");
    expect(popupHtml).toContain("notification_window_ready");
    expect(popupHtml).toContain("present_notification_window");
    expect(popupHtml).toContain("__rkResetNotification");
    expect(popupHtml).toContain("delayMs: exitMs");

    // 3. Rust 壳统一由 sidecar stdout 直通 desktop_notification 模块（异步单飞锁 + 主线程显隐对账 + 屏幕外停泊 + WebView2 子窗口焦点穿透修复 #101 守卫）
    const rustSrcDir = join(import.meta.dir, "..", "..", "src-tauri", "src");
    const rustSrc = readdirSync(rustSrcDir)
      .filter((f) => f.endsWith(".rs"))
      .sort()
      .map((f) => readFileSync(join(rustSrcDir, f), "utf8"))
      .join("\n");
    expect(rustSrc).not.toContain("show_task_notification");
    expect(rustSrc).not.toContain(".always_on_top(true)");
    expect(rustSrc).toContain("async fn present_or_create_notification_window");
    expect(rustSrc).toContain("build_lock: tauri::async_runtime::Mutex<()>");
    expect(rustSrc).toContain("WindowEvent::Focused(true)");
    expect(rustSrc).toContain("win32_is_hwnd_actively_foreground");
    expect(rustSrc).toContain("NOTIF_OFFSCREEN_COORD");
    expect(rustSrc).toContain("spawn_notification_render_ack_watchdog");
    expect(rustSrc).toContain("ack_condvar: Condvar");
    expect(rustSrc).toContain("content_height: Option<f64>");
    expect(rustSrc).toContain("SW_SHOWNOACTIVATE");
    expect(rustSrc).toContain("SWP_NOACTIVATE");
    expect(rustSrc).toContain("SWP_HIDEWINDOW");
    expect(rustSrc).toContain("HWND_NOTOPMOST");
    expect(rustSrc).toContain("ShowWindow(hwnd, SW_HIDE)");
    expect(rustSrc).toContain("run_on_main_thread");
    expect(rustSrc).not.toContain("tauri_plugin_notification");
  });
});
