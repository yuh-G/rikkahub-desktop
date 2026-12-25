/**
 * 全局快捷键 hook。挂在 root,生命周期内常驻。
 *
 * 职责:keydown 匹配 binding → 触发对应 action;Ctrl+滚轮 → 字号缩放。
 * - 打开设置(openSettings):桌面端开合设置模态,窄屏进 /settings 整页。
 * - 打开图像生成(openImageGeneration):直接 navigate。
 * - 字号缩放(zoomInOut):直接 POST settings/display。
 * - 需要组件上下文的 action(新建/切换/重命名/搜索):走事件总线,由组件挂监听响应。
 *
 * keydown 用 capture 阶段抢在 webview 默认行为之前;wheel 用 passive:false 才能 preventDefault
 * (阻止 WebView2 自带的 Ctrl+滚轮页面缩放,改走我们的 rem 等比缩放)。
 */
import * as React from "react";
import { useNavigate } from "react-router";

import { isDesktopViewport } from "~/hooks/use-mobile";
import { areHotkeysPaused, emitHotkeyAction, type HotkeyBusAction } from "~/lib/hotkey-events";
import { DEFAULT_KEYBINDINGS, eventToTokens, hasModifier, isTextInputFocused, tokensEqual } from "~/lib/hotkeys";
import { persistDisplayPatchSilent } from "~/lib/settings-patch";
import { useSettingsStore } from "~/stores";
import { useImageStudioStore } from "~/stores/image-studio-store";
import {
  closeSettingsDialog,
  toggleSettingsDialog,
  useSettingsDialogStore,
} from "~/stores/settings-dialog-store";
import type { KeybindingAction, KeybindingEntry } from "~/types/settings";

const FONT_MIN = 0.85;
// issue5:4K 屏 120% 仍偏小,上限放宽到 180%(滑块与快捷键 clamp 保持同范围)。
const FONT_MAX = 1.8;
const FONT_STEP = 0.01;

/** 走事件总线的 action 集合(需要组件上下文响应)。 */
const BUS_ACTIONS = new Set<KeybindingAction>([
  "newConversation",
  "prevConversation",
  "nextConversation",
  "renameConversation",
  "searchConversations",
]);

export function useHotkeys(): void {
  const navigate = useNavigate();
  const keybindings = useSettingsStore((s) => s.settings?.keybindings);

  // ref 持有最新值,避免每次 settings 变化都重建监听器。
  const keybindingsRef = React.useRef(keybindings);
  keybindingsRef.current = keybindings;
  const navigateRef = React.useRef(navigate);
  navigateRef.current = navigate;

  // 合并默认 + 用户配置,得到每个 action 的生效 binding(用户未改的回落到默认)。
  const resolveBindings = React.useCallback(() => {
    const user = keybindingsRef.current ?? {};
    const merged: Partial<Record<KeybindingAction, KeybindingEntry>> = {};
    for (const action of Object.keys(DEFAULT_KEYBINDINGS) as KeybindingAction[]) {
      merged[action] = user[action] ?? DEFAULT_KEYBINDINGS[action];
    }
    return merged;
  }, []);

  // 字号缩放:读当前 uiFontSize,±step,clamp 到滑块同范围,1.00 存 null(与字号滑块一致)。
  const adjustFontScale = React.useCallback((direction: 1 | -1) => {
    const display = useSettingsStore.getState().settings?.displaySetting;
    const current = typeof display?.uiFontSize === "number" ? display.uiFontSize : 1;
    let next = current + direction * FONT_STEP;
    next = Math.min(FONT_MAX, Math.max(FONT_MIN, next));
    next = Math.round(next * 100) / 100;
    const normalized = Math.abs(next - 1) < 0.001 ? null : next;
    void persistDisplayPatchSilent({ uiFontSize: normalized });
  }, []);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (areHotkeysPaused()) return; // 设置页录制中,放行让录制组件接收
      if (event.isComposing || event.key === "Process") return;
      const tokens = eventToTokens(event);
      if (tokens.length === 0) return;

      const bindings = resolveBindings();
      let matched: KeybindingAction | null = null;
      for (const action of Object.keys(bindings) as KeybindingAction[]) {
        const entry = bindings[action];
        if (!entry?.enabled || !entry.keys || entry.keys.length === 0) continue;
        if (tokensEqual(entry.keys, tokens)) {
          matched = action;
          break;
        }
      }
      if (!matched) return;

      // 输入框聚焦时,只响应带修饰键的;F2 等单键在输入框内不触发,避免吞打字。
      if (isTextInputFocused() && !hasModifier(tokens)) return;
      // 会话类动作作用于主界面;设置模态开着时用户的焦点在设置里,不应在背后悄悄切会话。
      if (BUS_ACTIONS.has(matched) && useSettingsDialogStore.getState().open) return;

      event.preventDefault();
      if (BUS_ACTIONS.has(matched)) {
        emitHotkeyAction(matched as HotkeyBusAction);
      } else if (matched === "openSettings") {
        // 桌面端开合设置模态(再按一次关闭);窄屏进整页。
        if (isDesktopViewport()) toggleSettingsDialog();
        else navigateRef.current("/settings");
      } else if (matched === "openImageGeneration") {
        closeSettingsDialog();
        const atImages = typeof window !== "undefined" && window.location.pathname === "/images";
        if (atImages) {
          navigateRef.current(useImageStudioStore.getState().lastChatPath || "/");
        } else {
          useImageStudioStore.getState().rememberChatPath();
          navigateRef.current("/images");
        }
      }
      // zoomInOut 无 keys,keydown 永远匹配不到;缩放在 onWheel 里处理。
    };

    let wheelAttached = false;
    const attachWheel = () => {
      if (wheelAttached) return;
      wheelAttached = true;
      window.addEventListener("wheel", onWheel, { passive: false });
    };
    const detachWheel = () => {
      if (!wheelAttached) return;
      wheelAttached = false;
      window.removeEventListener("wheel", onWheel);
    };

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) {
        detachWheel();
        return;
      }
      if (areHotkeysPaused()) return;
      const bindings = resolveBindings();
      if (!bindings.zoomInOut?.enabled) return;
      event.preventDefault();
      adjustFontScale(event.deltaY < 0 ? 1 : -1);
    };

    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Control" || event.ctrlKey) {
        attachWheel();
      }
      onKeyDown(event);
    };

    const onCaptureKeyUp = (event: KeyboardEvent) => {
      if (!event.ctrlKey) {
        detachWheel();
      }
    };

    const onMouseEnter = (event: MouseEvent) => {
      if (event.ctrlKey) attachWheel();
      else detachWheel();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") detachWheel();
    };

    const rootEl = document.documentElement;
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keyup", onCaptureKeyUp, true);
    window.addEventListener("blur", detachWheel);
    document.addEventListener("visibilitychange", onVisibilityChange);
    rootEl.addEventListener("mouseenter", onMouseEnter);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keyup", onCaptureKeyUp, true);
      window.removeEventListener("blur", detachWheel);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      rootEl.removeEventListener("mouseenter", onMouseEnter);
      detachWheel();
    };
  }, [resolveBindings, adjustFontScale]);
}
