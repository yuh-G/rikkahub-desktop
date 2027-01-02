//! Desktop task-completion & awaiting-input borderless notification popup subsystem.
//!
//! Architectural invariants:
//!   1. Triggered directly via the sidecar stdout pipe (`RIKKAHUB_DESKTOP_NOTIFY:` /
//!      `RIKKAHUB_DESKTOP_NOTIFY_CLEAR:`) so notifications fire reliably even when the main
//!      window has been hidden in the system tray for hours (WebView2 background JS frozen).
//!   2. Single-thread visibility authority (`sync_notification_window_on_main_thread`):
//!      all WebView wakeup, DOM payload injection, non-activating Win32 presentation, and
//!      off-screen hiding run serially on the main UI thread AFTER releasing the queue lock
//!      (eliminating `ShowWindow(SW_HIDE)` -> `WindowEvent::Focused` re-entrant mutex deadlocks).
//!   3. Root-cause Win32 protections (#101):
//!      - `WebviewWindowBuilder` omits builder-level `always_on_top` so `tao` never caches
//!        `WindowFlags::ALWAYS_ON_TOP` or re-applies `WS_EX_TOPMOST` during `WM_DPICHANGED`;
//!      - Hiding strips `WS_VISIBLE` (`ShowWindow(SW_HIDE)` + `SWP_HIDEWINDOW`), strips
//!        `WS_EX_TOPMOST` (`HWND_NOTOPMOST`), and parks the HWND off-screen at `(-32000, -32000)`
//!        while preserving `460px` width (avoiding 1px reflow and DWM `WS_EX_LAYERED` churn);
//!      - Main-window foreground detection on Windows queries Win32 `IsWindowVisible`, `!IsIconic`,
//!        and `GetForegroundWindow` ancestry directly, bypassing `tao`'s `WM_KILLFOCUS` false
//!        negative when WebView2's child `Chrome_WidgetWin_1` holds keyboard focus;
//!      - A `Condvar`-woken render-ACK watchdog wakes in 0ms upon normal DOM measurement, and
//!        tears down any crashed/blank WebView2 popup so a transparent glass HWND can never linger.

use std::{
    sync::{Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Emitter, Manager, WindowEvent};

use crate::{show_main_window, SidecarState, UiStartup};

pub(crate) const NOTIF_WINDOW_LABEL: &str = "desktop-notification";
const NOTIF_WIN_WIDTH_LOGICAL: f64 = 460.0;
const NOTIF_WIN_DEFAULT_HEIGHT_LOGICAL: f64 = 172.0;
const NOTIF_WIN_MIN_HEIGHT_LOGICAL: f64 = 96.0;
const NOTIF_WIN_MAX_HEIGHT_LOGICAL: f64 = 260.0;
const NOTIF_MARGIN_LOGICAL: f64 = 6.0;
const NOTIF_MAX_QUEUE_ITEMS: usize = 32;
pub(crate) const NOTIF_OFFSCREEN_COORD: i32 = -32000;
const NOTIF_WARM_RENDER_ACK_TIMEOUT_MS: u64 = 1500;
const NOTIF_COLD_BOOT_ACK_TIMEOUT_MS: u64 = 5000;

#[derive(Default, Clone)]
struct MainViewContext {
    /// True when Settings modal, /images, or /settings obscures the chat panes.
    obscured: bool,
    /// Conversation IDs currently visible in active panes (including in-flight new-chat submits).
    visible_conversation_ids: Vec<String>,
    /// Live resolved theme/motion tokens & pure @font-face CSS pushed from the main window.
    theme: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClearNotificationOutcome {
    NoChange,
    BecameEmpty,
    RetainedNewerItems,
}

#[derive(Default)]
struct NotificationQueueInner {
    /// Whether `desktop-notification.html` has completed its initial JS bootstrap (`notification_window_ready`).
    webview_ready: bool,
    /// Monotonically increasing revision bumped on every queue push, pop, or clear.
    revision: u64,
    /// Latest revision confirmed rendered & measured (`stageEl.offsetHeight > 0`) by `desktop-notification.html`.
    acked_revision: u64,
    /// Revision currently monitored by the single active `Condvar` watchdog waiter (`0` = idle).
    watchdog_active_revision: u64,
    /// Unread persistent notifications ordered oldest -> newest, deduplicated by `conversationId`.
    items: Vec<serde_json::Value>,
    /// Measured logical height (`stageEl.offsetHeight`) for the active visible card.
    measured_height_logical: Option<f64>,
    /// Tracks whether the outer OS window is currently physically presented.
    window_presented: bool,
    /// Tracks synthesized WebView focus state on `"main"` (used on non-Windows platforms).
    main_window_focused: bool,
    /// Single-retry budget for rebuilding an unresponsive notification WebView without infinite loops.
    recovery_attempts: u8,
    /// Live visibility/obscured/theme context pushed from the main window.
    view_context: MainViewContext,
}

impl NotificationQueueInner {
    fn clamp_height(height: f64) -> f64 {
        if height.is_finite() && height > 0.0 {
            height.clamp(NOTIF_WIN_MIN_HEIGHT_LOGICAL, NOTIF_WIN_MAX_HEIGHT_LOGICAL)
        } else {
            NOTIF_WIN_DEFAULT_HEIGHT_LOGICAL
        }
    }

    fn upsert_item(&mut self, payload: serde_json::Value) {
        if let Some(conv_id) = payload.get("conversationId").and_then(|v| v.as_str()) {
            self.items
                .retain(|it| it.get("conversationId").and_then(|v| v.as_str()) != Some(conv_id));
        }
        if self.items.len() >= NOTIF_MAX_QUEUE_ITEMS {
            self.items.remove(0);
        }
        self.items.push(payload);
        self.revision = self.revision.wrapping_add(1);
        if !self.window_presented {
            self.measured_height_logical = None;
        }
    }

    fn remove_conversations(&mut self, target_ids: &[&str]) -> bool {
        if target_ids.is_empty() || self.items.is_empty() {
            return false;
        }
        let prev_len = self.items.len();
        self.items.retain(|entry| {
            let cid = entry
                .get("conversationId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            !target_ids.contains(&cid)
        });
        if self.items.len() == prev_len {
            return false;
        }
        self.revision = self.revision.wrapping_add(1);
        if self.items.is_empty() {
            self.measured_height_logical = None;
            self.acked_revision = 0;
        }
        true
    }

    fn clear_all(&mut self, max_revision: Option<u64>) -> ClearNotificationOutcome {
        if self.items.is_empty() {
            self.measured_height_logical = None;
            self.acked_revision = 0;
            return if self.window_presented {
                self.revision = self.revision.wrapping_add(1);
                ClearNotificationOutcome::BecameEmpty
            } else {
                ClearNotificationOutcome::NoChange
            };
        }
        if let Some(limit_rev) = max_revision {
            if self.revision > limit_rev {
                // 用户点击 × 的退场过渡期内恰好有新提醒入队：仅清掉旧项，保留最新到达的顶层提醒不漏报
                if self.items.len() > 1 {
                    let newest = self.items.pop().unwrap();
                    self.items.clear();
                    self.items.push(newest);
                    self.revision = self.revision.wrapping_add(1);
                }
                return ClearNotificationOutcome::RetainedNewerItems;
            }
        }
        self.items.clear();
        self.measured_height_logical = None;
        self.acked_revision = 0;
        self.revision = self.revision.wrapping_add(1);
        ClearNotificationOutcome::BecameEmpty
    }

    fn record_measured_height(&mut self, content_height: Option<f64>, revision: Option<u64>) -> bool {
        if self.items.is_empty() {
            return false;
        }
        if let Some(reported_rev) = revision {
            if reported_rev != self.revision {
                return false;
            }
        }
        let resolved = match content_height.filter(|v| v.is_finite() && *v > 0.0) {
            Some(h) => Self::clamp_height(h),
            None => self
                .measured_height_logical
                .unwrap_or(NOTIF_WIN_DEFAULT_HEIGHT_LOGICAL),
        };
        self.measured_height_logical = Some(resolved);
        self.acked_revision = self.revision;
        self.recovery_attempts = 0;
        true
    }

    fn build_top_payload(&self) -> Option<serde_json::Value> {
        let mut top = self.items.last()?.clone();
        let extra_count = self.items.len().saturating_sub(1);
        if let Some(obj) = top.as_object_mut() {
            obj.insert("extraCount".to_string(), serde_json::json!(extra_count));
            obj.insert("revision".to_string(), serde_json::json!(self.revision));
            if let Some(theme) = self.view_context.theme.clone() {
                obj.insert("theme".to_string(), theme);
            }
        }
        Some(top)
    }
}

#[derive(Default)]
pub(crate) struct NotificationWindowState {
    /// Single-flight async lock preventing concurrent WebviewWindowBuilder races.
    build_lock: tauri::async_runtime::Mutex<()>,
    inner: Mutex<NotificationQueueInner>,
    /// Wakes any active render-ACK watchdog immediately (0ms) upon ACK, revision bump, or clear.
    ack_condvar: Condvar,
}

#[cfg(windows)]
fn win32_show_notification_hwnd_noactivate(
    hwnd: windows::Win32::Foundation::HWND,
    x: i32,
    y: i32,
    w_phys: i32,
    h_phys: i32,
) {
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW,
        SW_SHOWNOACTIVATE,
    };
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            x,
            y,
            w_phys,
            h_phys,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

/// 对外层通知父窗口 HWND 执行对称原生隐藏、退置顶与屏幕外停泊（根治 Issue #101）：
///   1. 剥离 `WS_VISIBLE`（`SWP_HIDEWINDOW` + `ShowWindow(SW_HIDE)`）与 `WS_EX_TOPMOST`（`HWND_NOTOPMOST`）；
///   2. 保持 `460px` 布局宽度不变（`SWP_NOSIZE`，避免下一次测量触发 1px 折行重排，且不触碰 `GWL_EXSTYLE`
///      `WS_EX_LAYERED` 免引发 DWM DirectComposition 重定向表面销毁重建闪烁），直接将坐标移至屏幕外
///      `(-32000, -32000)`，绝不在屏幕右下角驻留任何矩形。
#[cfg(windows)]
fn win32_hide_notification_hwnd(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::UI::WindowsAndMessaging::{
        IsWindowVisible, SetWindowPos, ShowWindow, HWND_NOTOPMOST, SWP_HIDEWINDOW,
        SWP_NOACTIVATE, SWP_NOSIZE, SW_HIDE,
    };
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_NOTOPMOST),
            NOTIF_OFFSCREEN_COORD,
            NOTIF_OFFSCREEN_COORD,
            0,
            0,
            SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOSIZE,
        );
        let _ = ShowWindow(hwnd, SW_HIDE);
        if IsWindowVisible(hwnd).as_bool() {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_NOTOPMOST),
                NOTIF_OFFSCREEN_COORD,
                NOTIF_OFFSCREEN_COORD,
                1,
                1,
                SWP_HIDEWINDOW | SWP_NOACTIVATE,
            );
        }
    }
}

/// Windows 原生前台活跃判定（绕过 Tauri 2 / tao 在 WebView2 子窗口获焦时的 `is_focused() == false` 缺陷）：
/// 当用户点击聊天输入框或正文时，Win32 键盘焦点移入 WebView2 内部 `Chrome_WidgetWin_1` 子窗口，
/// 外层 tao HWND 收到 `WM_KILLFOCUS` 导致 `main_win.is_focused()` 恒返回 `false`。
/// 直接查询内核 `IsWindowVisible`、`!IsIconic` 与 `GetForegroundWindow` 祖先归属，零假阴性且无跨线程通道阻塞。
#[cfg(windows)]
fn win32_is_hwnd_actively_foreground(main_hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, IsChild, IsIconic, IsWindowVisible, GA_ROOT,
    };
    unsafe {
        if main_hwnd.0.is_null()
            || !IsWindowVisible(main_hwnd).as_bool()
            || IsIconic(main_hwnd).as_bool()
        {
            return false;
        }
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return false;
        }
        fg == main_hwnd
            || IsChild(main_hwnd, fg).as_bool()
            || GetAncestor(fg, GA_ROOT) == main_hwnd
    }
}

/// Position the borderless notification window at the bottom-right corner of the monitor's
/// work area (above the taskbar) sized snugly to `logical_height`, and show it WITHOUT stealing
/// keyboard focus from whatever application the user is currently typing in.
fn present_notification_window_noactivate(
    app: &AppHandle,
    notif_win: &tauri::WebviewWindow,
    logical_height: f64,
) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| app.available_monitors().ok().and_then(|mut list| list.drain(..).next()));

    let clamped_height = NotificationQueueInner::clamp_height(logical_height);
    let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let w_phys = (NOTIF_WIN_WIDTH_LOGICAL * scale).round() as i32;
    let h_phys = (clamped_height * scale).round() as i32;
    let margin_phys = (NOTIF_MARGIN_LOGICAL * scale).round() as i32;
    let (x, y) = if let Some(m) = monitor {
        let area = m.work_area();
        (
            area.position.x + (area.size.width as i32) - w_phys - margin_phys,
            area.position.y + (area.size.height as i32) - h_phys - margin_phys,
        )
    } else {
        (40, 40)
    };

    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        let webview: &tauri::Webview = notif_win.as_ref();
        let _ = webview.show();
        if let Ok(raw_hwnd) = notif_win.hwnd() {
            win32_show_notification_hwnd_noactivate(HWND(raw_hwnd.0), x, y, w_phys, h_phys);
        }
    }

    #[cfg(not(windows))]
    {
        let _ = notif_win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            w_phys.max(1) as u32,
            h_phys.max(1) as u32,
        )));
        let _ = notif_win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
        let _ = notif_win.set_always_on_top(true);
        let _ = notif_win.show();
    }
}

/// 通知小窗主 UI 线程单一显隐对账权威：
/// 所有「唤醒 WebView 灌注数据 / 实测高度亮窗 / 清空隐藏退置顶」均收口至主事件循环线程串行执行，
/// 且一律在释放状态锁后再调用 Win32 / WebView 原语（彻底杜绝 `ShowWindow(SW_HIDE)` 同步切回主窗焦点时触发
/// `WindowEvent::Focused` 重入死锁，并根绝在途 IPC 把已消解窗口重新顶出的竞态）。
fn sync_notification_window_on_main_thread(app: &AppHandle, push_payload: bool) {
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let Some(notif_win) = app.get_webview_window(NOTIF_WINDOW_LABEL) else {
        return;
    };

    let (is_empty, payload_to_push, height_to_present, pushed_revision) = {
        let mut inner = notif_state.inner.lock().unwrap();
        if inner.items.is_empty() {
            inner.measured_height_logical = None;
            inner.acked_revision = 0;
            inner.window_presented = false;
            (true, None, None, None)
        } else {
            let payload = if push_payload && inner.webview_ready {
                inner.build_top_payload()
            } else {
                None
            };
            let target_rev = payload.as_ref().map(|_| inner.revision);
            // 仅在当前 revision 已由前端实测确认（acked_revision == revision），或窗口已在屏平滑切换下一条时保持亮窗；
            // 新一轮从隐藏态首次亮窗必须等待前端 DOM 渲染实测高度回传，绝不盲目顶出空白透明 HWND。
            let height = if inner.acked_revision == inner.revision || inner.window_presented {
                inner.measured_height_logical
            } else {
                None
            };
            if height.is_some() {
                inner.window_presented = true;
            }
            (false, payload, height, target_rev)
        }
    };

    if is_empty {
        let _ = notif_win.eval("window.__rkResetNotification && window.__rkResetNotification();");
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::HWND;
            let webview: &tauri::Webview = notif_win.as_ref();
            let _ = webview.hide();
            if let Ok(raw_hwnd) = notif_win.hwnd() {
                win32_hide_notification_hwnd(HWND(raw_hwnd.0));
            }
        }
        #[cfg(not(windows))]
        {
            let _ = notif_win.set_always_on_top(false);
            let _ = notif_win.hide();
        }
        return;
    }

    if let Some(top_payload) = payload_to_push {
        // 先唤醒可能因隐藏满 5 分钟而被 WebView2 节流的内层控制器（外层父 HWND 在首帧实测高度到达前保持隐藏，零闪屏），
        // 确保 eval 同步完成 DOM 更新、读取 offsetHeight 并回调 present_notification_window。
        #[cfg(windows)]
        {
            let webview: &tauri::Webview = notif_win.as_ref();
            let _ = webview.show();
        }
        let serialized = serde_json::to_string(&top_payload).unwrap_or_else(|_| "null".into());
        let notify_script = format!(
            "window.__rkReceiveNotification && window.__rkReceiveNotification({serialized});"
        );
        let _ = notif_win.eval(&notify_script);
        if let Some(expected_rev) = pushed_revision {
            spawn_notification_render_ack_watchdog(
                app.clone(),
                expected_rev,
                NOTIF_WARM_RENDER_ACK_TIMEOUT_MS,
            );
        }
    }

    if let Some(logical_height) = height_to_present {
        present_notification_window_noactivate(app, &notif_win, logical_height);
    } else {
        #[cfg(windows)]
        if let Ok(raw_hwnd) = notif_win.hwnd() {
            win32_hide_notification_hwnd(windows::Win32::Foundation::HWND(raw_hwnd.0));
        }
    }
}

/// 零残留线程 `Condvar` 渲染回执看门狗：
///   - 同一时刻至多存在 1 个活跃等待者；一旦前端在几毫秒内回传 `present_notification_window`、或队列被清空/推进，
///     `ack_condvar.notify_all()` 立即 0ms 唤醒并回收等待线程，绝不在后台堆积 `sleep` 线程；
///   - 仅当 WebView2 渲染子进程崩溃或卡死导致超时仍未回执时，在主线程强制隐藏并销毁故障小窗（带单次自愈重建上限）。
fn spawn_notification_render_ack_watchdog(
    app: AppHandle,
    expected_revision: u64,
    timeout_ms: u64,
) {
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    {
        let mut inner = notif_state.inner.lock().unwrap();
        if inner.items.is_empty()
            || inner.revision != expected_revision
            || inner.acked_revision >= expected_revision
            || inner.watchdog_active_revision == expected_revision
        {
            return;
        }
        inner.watchdog_active_revision = expected_revision;
        notif_state.ack_condvar.notify_all();
    }

    thread::spawn(move || {
        let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
            return;
        };
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let replay_payload = {
            let mut inner = notif_state.inner.lock().unwrap();
            loop {
                if inner.items.is_empty()
                    || inner.revision != expected_revision
                    || inner.acked_revision >= expected_revision
                    || inner.watchdog_active_revision != expected_revision
                {
                    if inner.watchdog_active_revision == expected_revision {
                        inner.watchdog_active_revision = 0;
                    }
                    return;
                }
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let (guard, timeout_res) = notif_state
                    .ack_condvar
                    .wait_timeout(inner, deadline - now)
                    .unwrap();
                inner = guard;
                if timeout_res.timed_out() {
                    break;
                }
            }

            if inner.items.is_empty()
                || inner.revision != expected_revision
                || inner.acked_revision >= expected_revision
            {
                if inner.watchdog_active_revision == expected_revision {
                    inner.watchdog_active_revision = 0;
                }
                return;
            }

            inner.watchdog_active_revision = 0;
            inner.webview_ready = false;
            inner.window_presented = false;
            inner.measured_height_logical = None;
            if inner.recovery_attempts < 1 {
                inner.recovery_attempts += 1;
                inner.items.last().cloned()
            } else {
                inner.items.clear();
                inner.acked_revision = 0;
                None
            }
        };

        let app_for_cleanup = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(notif_win) = app_for_cleanup.get_webview_window(NOTIF_WINDOW_LABEL) {
                #[cfg(windows)]
                if let Ok(raw_hwnd) = notif_win.hwnd() {
                    win32_hide_notification_hwnd(windows::Win32::Foundation::HWND(raw_hwnd.0));
                }
                let _ = notif_win.destroy();
            }
            if let Some(payload) = replay_payload {
                let app_rebuild = app_for_cleanup.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = present_or_create_notification_window(app_rebuild, payload).await;
                });
            }
        });
    });
}

fn schedule_notification_main_thread_sync(app: &AppHandle, push_payload: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        sync_notification_window_on_main_thread(&handle, push_payload);
    });
}

fn is_main_window_actively_focused(app: &AppHandle) -> bool {
    let Some(main_win) = app.get_webview_window("main") else {
        return false;
    };
    #[cfg(windows)]
    {
        if let Ok(raw_hwnd) = main_win.hwnd() {
            return win32_is_hwnd_actively_foreground(windows::Win32::Foundation::HWND(raw_hwnd.0));
        }
    }
    let tracked_focused = app
        .try_state::<NotificationWindowState>()
        .map(|s| s.inner.lock().unwrap().main_window_focused)
        .unwrap_or(false);
    let visible = main_win.is_visible().unwrap_or(false);
    let minimized = main_win.is_minimized().unwrap_or(false);
    let focused = tracked_focused || main_win.is_focused().unwrap_or(false);
    visible && !minimized && focused
}

/// 主进程权威免打扰门控:
/// 1. 主窗口不可见 / 已最小化 / 未获焦点 -> 一律弹出提醒;
/// 2. 主窗口处于前台聚焦 -> 仅当主对话区被设置弹窗/图像页遮挡,或目标会话不在当前任何可见窗格内时才弹出。
fn should_present_desktop_notification(app: &AppHandle, conversation_id: Option<&str>) -> bool {
    let Some(conv_id) = conversation_id.filter(|s| !s.is_empty()) else {
        return false;
    };
    if !is_main_window_actively_focused(app) {
        return true;
    }
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return false;
    };
    let inner = notif_state.inner.lock().unwrap();
    if inner.view_context.obscured {
        return true;
    }
    !inner
        .view_context
        .visible_conversation_ids
        .iter()
        .any(|id| id == conv_id)
}

fn hide_notification_window(app: &AppHandle, max_revision: Option<u64>) {
    let outcome = if let Some(state) = app.try_state::<NotificationWindowState>() {
        let res = state.inner.lock().unwrap().clear_all(max_revision);
        state.ack_condvar.notify_all();
        res
    } else {
        ClearNotificationOutcome::BecameEmpty
    };
    match outcome {
        ClearNotificationOutcome::RetainedNewerItems => {
            schedule_notification_main_thread_sync(app, true);
        }
        ClearNotificationOutcome::BecameEmpty | ClearNotificationOutcome::NoChange => {
            if app.get_webview_window(NOTIF_WINDOW_LABEL).is_some() {
                schedule_notification_main_thread_sync(app, false);
            }
        }
    }
}

fn remove_conversations_from_notifications(app: &AppHandle, target_ids: &[&str]) {
    if target_ids.is_empty() {
        return;
    }
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let changed = {
        let mut inner = notif_state.inner.lock().unwrap();
        inner.remove_conversations(target_ids)
    };
    if !changed {
        return;
    }
    notif_state.ack_condvar.notify_all();
    schedule_notification_main_thread_sync(app, true);
}

fn dismiss_notification_if_matches(
    app: &AppHandle,
    conversation_id: Option<&str>,
    max_revision: Option<u64>,
) {
    match conversation_id.filter(|s| !s.is_empty()) {
        Some(target_id) => remove_conversations_from_notifications(app, &[target_id]),
        None => hide_notification_window(app, max_revision),
    }
}

fn dismiss_viewed_notifications_if_main_focused(app: &AppHandle) {
    if !is_main_window_actively_focused(app) {
        return;
    }
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let visible_ids = {
        let inner = notif_state.inner.lock().unwrap();
        if inner.view_context.obscured || inner.view_context.visible_conversation_ids.is_empty() {
            return;
        }
        inner.view_context.visible_conversation_ids.clone()
    };
    let refs: Vec<&str> = visible_ids.iter().map(String::as_str).collect();
    remove_conversations_from_notifications(app, &refs);
}

/// 处理来自 sidecar stdout 的 `RIKKAHUB_DESKTOP_NOTIFY:` 与 `RIKKAHUB_DESKTOP_NOTIFY_CLEAR:` 管道行。
/// 若命中通知协议前缀则消费并返回 `true`，否则返回 `false` 交由常规启动日志流处理。
pub(crate) fn try_handle_sidecar_stdout_line(app: &AppHandle, trimmed: &str) -> bool {
    if let Some(rest) = trimmed.strip_prefix("RIKKAHUB_DESKTOP_NOTIFY:") {
        match serde_json::from_str::<serde_json::Value>(rest.trim()) {
            Ok(payload) => {
                let conv_id = payload.get("conversationId").and_then(|v| v.as_str());
                if should_present_desktop_notification(app, conv_id) {
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = present_or_create_notification_window(app_clone, payload).await;
                    });
                }
            }
            Err(err) => {
                eprintln!("[sidecar] failed to parse desktop notification payload: {err}");
            }
        }
        return true;
    }
    if let Some(rest) = trimmed.strip_prefix("RIKKAHUB_DESKTOP_NOTIFY_CLEAR:") {
        let conv_id = rest.trim();
        if conv_id == "*" {
            dismiss_notification_if_matches(app, None, None);
        } else if !conv_id.is_empty() {
            dismiss_notification_if_matches(app, Some(conv_id), None);
        }
        return true;
    }
    false
}

/// 统一处理主窗口焦点同步与通知小窗的生命周期/DPI 漂移守卫事件。
pub(crate) fn handle_window_event(window: &tauri::Window, event: &WindowEvent) -> bool {
    match event {
        WindowEvent::Focused(true) => {
            if window.label() == "main" {
                if let Some(notif_state) = window.app_handle().try_state::<NotificationWindowState>() {
                    notif_state.inner.lock().unwrap().main_window_focused = true;
                }
                dismiss_viewed_notifications_if_main_focused(window.app_handle());
            }
            false
        }
        WindowEvent::Focused(false) => {
            if window.label() == "main" {
                if let Some(notif_state) = window.app_handle().try_state::<NotificationWindowState>() {
                    notif_state.inner.lock().unwrap().main_window_focused = false;
                }
            }
            false
        }
        WindowEvent::Destroyed => {
            if window.label() == NOTIF_WINDOW_LABEL {
                if let Some(notif_state) = window.app_handle().try_state::<NotificationWindowState>() {
                    let mut inner = notif_state.inner.lock().unwrap();
                    inner.webview_ready = false;
                    inner.window_presented = false;
                    inner.measured_height_logical = None;
                    inner.acked_revision = 0;
                    inner.watchdog_active_revision = 0;
                    notif_state.ack_condvar.notify_all();
                }
            }
            false
        }
        WindowEvent::ScaleFactorChanged { .. } | WindowEvent::Moved(_) => {
            if window.label() == NOTIF_WINDOW_LABEL {
                let should_rehide = window
                    .app_handle()
                    .try_state::<NotificationWindowState>()
                    .map(|s| {
                        let inner = s.inner.lock().unwrap();
                        inner.items.is_empty() || !inner.window_presented
                    })
                    .unwrap_or(true);
                if should_rehide {
                    schedule_notification_main_thread_sync(window.app_handle(), false);
                }
            }
            false
        }
        WindowEvent::CloseRequested { api, .. } if window.label() == NOTIF_WINDOW_LABEL => {
            api.prevent_close();
            hide_notification_window(window.app_handle(), None);
            true
        }
        _ => false,
    }
}

pub(crate) fn destroy_notification_window(app: &AppHandle) {
    if let Some(notif_state) = app.try_state::<NotificationWindowState>() {
        let mut inner = notif_state.inner.lock().unwrap();
        inner.items.clear();
        inner.window_presented = false;
        inner.watchdog_active_revision = 0;
        notif_state.ack_condvar.notify_all();
    }
    if let Some(notif) = app.get_webview_window(NOTIF_WINDOW_LABEL) {
        let _ = notif.destroy();
    }
}

/// 异步单飞创建或复用无边框常驻提醒小窗:
/// 严禁在同步 #[tauri::command] 主 UI 线程回调内调用 WebviewWindowBuilder::build()(Windows WebView2 wry#583 重入死锁)。
async fn present_or_create_notification_window(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    use std::sync::atomic::Ordering;

    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return Err("NotificationWindowState unavailable".to_string());
    };
    let _guard = notif_state.build_lock.lock().await;

    let window_exists = app.get_webview_window(NOTIF_WINDOW_LABEL).is_some();
    let (is_ready, current_rev) = {
        let mut inner = notif_state.inner.lock().unwrap();
        if !window_exists {
            inner.webview_ready = false;
            inner.window_presented = false;
            inner.measured_height_logical = None;
            inner.acked_revision = 0;
        }
        inner.upsert_item(payload);
        (inner.webview_ready, inner.revision)
    };
    notif_state.ack_condvar.notify_all();

    if window_exists {
        if is_ready {
            schedule_notification_main_thread_sync(&app, true);
        } else {
            spawn_notification_render_ack_watchdog(
                app.clone(),
                current_rev,
                NOTIF_COLD_BOOT_ACK_TIMEOUT_MS,
            );
        }
        return Ok(());
    }

    let origin = app
        .try_state::<SidecarState>()
        .and_then(|s| {
            s.ui_origin
                .lock()
                .unwrap()
                .clone()
                .or_else(|| {
                    let p = s.port.load(Ordering::Relaxed);
                    (p != 0).then(|| UiStartup::fallback(p).ui_origin)
                })
        })
        .ok_or_else(|| "Sidecar UI origin not ready".to_string())?;

    let url: tauri::Url = format!("{}/desktop-notification.html", origin.trim_end_matches('/'))
        .parse()
        .map_err(|e| format!("Invalid notification URL: {e}"))?;

    let notif_win =
        tauri::WebviewWindowBuilder::new(&app, NOTIF_WINDOW_LABEL, tauri::WebviewUrl::External(url))
            .title("RikkaHub")
            .inner_size(NOTIF_WIN_WIDTH_LOGICAL, NOTIF_WIN_DEFAULT_HEIGHT_LOGICAL)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .skip_taskbar(true)
            .focused(false)
            .visible(false)
            .build()
            .map_err(|e| format!("Failed to create notification window: {e}"))?;

    // 建窗初期同步停泊至屏幕外且不写入 tao ALWAYS_ON_TOP 标志位（仅在亮窗时按需置顶），
    // 防止 tao 在 DPI 变更重刷 GWL_EXSTYLE 时将隐藏窗口重新挂上 WS_EX_TOPMOST。
    #[cfg(windows)]
    if let Ok(raw_hwnd) = notif_win.hwnd() {
        win32_hide_notification_hwnd(windows::Win32::Foundation::HWND(raw_hwnd.0));
    }
    #[cfg(not(windows))]
    let _ = &notif_win;

    spawn_notification_render_ack_watchdog(
        app.clone(),
        current_rev,
        NOTIF_COLD_BOOT_ACK_TIMEOUT_MS,
    );

    Ok(())
}

#[tauri::command]
pub(crate) fn sync_notification_context(
    app: AppHandle,
    obscured: bool,
    visible_conversation_ids: Vec<String>,
    theme: Option<serde_json::Value>,
) {
    if let Some(notif_state) = app.try_state::<NotificationWindowState>() {
        let should_push_live_theme = {
            let mut inner = notif_state.inner.lock().unwrap();
            inner.view_context.obscured = obscured;
            inner.view_context.visible_conversation_ids = visible_conversation_ids;
            if theme.is_some() {
                inner.view_context.theme = theme.clone();
            }
            inner.webview_ready && !inner.items.is_empty()
        };
        if should_push_live_theme {
            if let Some(theme_val) = theme {
                if let Some(notif_win) = app.get_webview_window(NOTIF_WINDOW_LABEL) {
                    let serialized = serde_json::to_string(&theme_val).unwrap_or_else(|_| "null".into());
                    let theme_script = format!(
                        "window.__rkApplyTheme && window.__rkApplyTheme({serialized});"
                    );
                    let _ = notif_win.eval(&theme_script);
                }
            }
        }
    }
    dismiss_viewed_notifications_if_main_focused(&app);
}

#[tauri::command]
pub(crate) fn notification_window_ready(app: AppHandle) -> Option<serde_json::Value> {
    let notif_state = app.try_state::<NotificationWindowState>()?;
    let payload = {
        let mut inner = notif_state.inner.lock().unwrap();
        inner.webview_ready = true;
        inner.build_top_payload()
    };
    if payload.is_none() {
        schedule_notification_main_thread_sync(&app, false);
    }
    payload
}

#[tauri::command]
pub(crate) fn present_notification_window(
    app: AppHandle,
    content_height: Option<f64>,
    revision: Option<u64>,
) {
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let accepted = notif_state
        .inner
        .lock()
        .unwrap()
        .record_measured_height(content_height, revision);
    if !accepted {
        return;
    }
    notif_state.ack_condvar.notify_all();
    schedule_notification_main_thread_sync(&app, false);
}

#[tauri::command]
pub(crate) fn dismiss_task_notification(
    app: AppHandle,
    conversation_id: Option<String>,
    max_revision: Option<u64>,
    delay_ms: Option<u64>,
) {
    let wait_ms = delay_ms.unwrap_or(0).min(300);
    if wait_ms == 0 {
        dismiss_notification_if_matches(&app, conversation_id.as_deref(), max_revision);
        return;
    }
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(wait_ms));
        dismiss_notification_if_matches(&app, conversation_id.as_deref(), max_revision);
    });
}

#[tauri::command]
pub(crate) fn activate_task_notification(
    app: AppHandle,
    conversation_id: String,
    workspace_id: Option<String>,
) {
    remove_conversations_from_notifications(&app, &[conversation_id.as_str()]);
    show_main_window(&app);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.emit(
            "task-notification://open",
            serde_json::json!({
                "conversationId": conversation_id,
                "workspaceId": workspace_id,
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_queue_tracks_revisions_dedups_and_rejects_stale_measurements() {
        let mut q = NotificationQueueInner::default();
        assert_eq!(q.revision, 0);

        q.upsert_item(serde_json::json!({ "conversationId": "c1", "title": "First" }));
        assert_eq!(q.revision, 1);
        assert_eq!(q.measured_height_logical, None);

        // Stale revision 0 measurement must be rejected
        assert!(!q.record_measured_height(Some(130.0), Some(0)));
        assert_eq!(q.measured_height_logical, None);
        assert_eq!(q.acked_revision, 0);

        // Matching revision 1 measurement is accepted, clamped, and marks acked_revision
        assert!(q.record_measured_height(Some(130.0), Some(1)));
        assert_eq!(q.measured_height_logical, Some(130.0));
        assert_eq!(q.acked_revision, 1);
        q.window_presented = true;

        // Second conversation arrives while window is presented: keeps last height seamlessly until rev 2 measures
        q.upsert_item(serde_json::json!({ "conversationId": "c2", "title": "Second" }));
        assert_eq!(q.revision, 2);
        assert_eq!(q.items.len(), 2);
        assert_eq!(q.measured_height_logical, Some(130.0));
        let top = q.build_top_payload().unwrap();
        assert_eq!(top.get("conversationId").and_then(|v| v.as_str()), Some("c2"));
        assert_eq!(top.get("extraCount").and_then(|v| v.as_u64()), Some(1));
        assert_eq!(top.get("revision").and_then(|v| v.as_u64()), Some(2));

        // Same conversation updates in place (deduplicated) and bumps revision
        q.upsert_item(serde_json::json!({ "conversationId": "c1", "title": "First updated" }));
        assert_eq!(q.revision, 3);
        assert_eq!(q.items.len(), 2);
        assert_eq!(
            q.build_top_payload()
                .unwrap()
                .get("conversationId")
                .and_then(|v| v.as_str()),
            Some("c1")
        );

        // Removing all conversations resets measured_height_logical & acked_revision, rejecting late IPC from rev 3
        assert!(q.remove_conversations(&["c1", "c2"]));
        assert!(q.items.is_empty());
        assert_eq!(q.measured_height_logical, None);
        assert_eq!(q.acked_revision, 0);
        assert!(!q.record_measured_height(Some(148.0), Some(3)));
    }

    #[test]
    fn clear_all_preserves_brand_new_item_arriving_during_close_fade() {
        let mut q = NotificationQueueInner::default();
        q.upsert_item(serde_json::json!({ "conversationId": "c1" }));
        let clicked_close_rev = q.revision;

        // Brand-new notification c2 arrives during close fade-out before dismiss IPC executes
        q.upsert_item(serde_json::json!({ "conversationId": "c2" }));
        assert_eq!(
            q.clear_all(Some(clicked_close_rev)),
            ClearNotificationOutcome::RetainedNewerItems
        );
        assert_eq!(q.items.len(), 1);
        assert_eq!(
            q.items[0].get("conversationId").and_then(|v| v.as_str()),
            Some("c2")
        );

        // Normal close with current revision drains completely
        let current_rev = q.revision;
        assert_eq!(
            q.clear_all(Some(current_rev)),
            ClearNotificationOutcome::BecameEmpty
        );
        assert!(q.items.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn win32_notification_hwnd_show_then_hide_clears_visible_topmost_parks_offscreen_and_checks_child_focus() {
        use windows::core::w;
        use windows::Win32::Foundation::{POINT, RECT};
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GetWindowLongW, GetWindowRect, IsWindowVisible,
            WindowFromPoint, GWL_EXSTYLE, GWL_STYLE, WS_CHILD, WS_EX_LAYERED, WS_EX_TOPMOST,
            WS_POPUP, WS_VISIBLE,
        };

        unsafe {
            let hwnd = CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!("RikkaHubTestNotif"),
                WS_POPUP,
                0,
                0,
                460,
                130,
                None,
                None,
                None,
                None,
            )
            .expect("CreateWindowExW failed");

            assert!(!IsWindowVisible(hwnd).as_bool());

            // 1) Show without stealing focus at fixed screen coordinates (460x130)
            win32_show_notification_hwnd_noactivate(hwnd, 120, 120, 460, 130);
            assert!(IsWindowVisible(hwnd).as_bool());
            let shown_style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            let shown_ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            assert_ne!(shown_style & WS_VISIBLE.0, 0, "shown HWND must carry WS_VISIBLE");
            assert_ne!(
                shown_ex_style & WS_EX_TOPMOST.0,
                0,
                "shown HWND must carry WS_EX_TOPMOST"
            );

            // 2) Hide via symmetric native primitive (#101 root fix):
            //    strips WS_VISIBLE & WS_EX_TOPMOST, parks off-screen at (-32000, -32000) preserving
            //    460px width, and never mutates WS_EX_LAYERED on DirectComposition parents
            win32_hide_notification_hwnd(hwnd);
            assert!(
                !IsWindowVisible(hwnd).as_bool(),
                "hidden HWND must NOT remain IsWindowVisible"
            );
            let hidden_style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            let hidden_ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            assert_eq!(
                hidden_style & WS_VISIBLE.0,
                0,
                "hidden HWND must strip WS_VISIBLE so it cannot intercept clicks"
            );
            assert_eq!(
                hidden_ex_style & WS_EX_TOPMOST.0,
                0,
                "hidden HWND must strip WS_EX_TOPMOST"
            );
            assert_eq!(
                hidden_ex_style & WS_EX_LAYERED.0,
                0,
                "hidden HWND must not churn DWM WS_EX_LAYERED on DirectComposition parents"
            );
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).expect("GetWindowRect failed");
            assert_eq!(rect.left, NOTIF_OFFSCREEN_COORD);
            assert_eq!(rect.top, NOTIF_OFFSCREEN_COORD);
            assert_eq!(rect.right - rect.left, 460, "width preserved to avoid 1px reflow");

            let hit = WindowFromPoint(POINT { x: 350, y: 185 });
            assert_ne!(
                hit, hwnd,
                "hidden notification HWND must never intercept mouse hit-testing"
            );

            // 3) Hidden parent HWND with a child HWND (simulating WebView2 Chrome_WidgetWin_1)
            //    must report false for foreground when hidden
            let child = CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!("RikkaHubTestWebViewChild"),
                WS_CHILD | WS_VISIBLE,
                0,
                0,
                460,
                130,
                Some(hwnd),
                None,
                None,
                None,
            )
            .expect("CreateWindowExW child failed");
            assert!(!win32_is_hwnd_actively_foreground(hwnd));
            let _ = DestroyWindow(child);
            let _ = DestroyWindow(hwnd);
        }
    }
}
