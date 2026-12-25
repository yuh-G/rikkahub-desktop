// lib/send-shortcut.ts — 全应用多行输入区发送快捷键统一裁决与平台文案格式化。
//
// 三档模式:
//   - "enter":       Enter 发送，Shift + Enter 换行（默认）
//   - "shift_enter": Shift + Enter 发送，Enter 换行
//   - "mod_enter":   仅 Ctrl + Enter(Windows/Linux) / ⌘ + Enter(macOS) 发送，Enter 与 Shift + Enter 均换行
//
// 通用约定:
//   - 全部三档模式下 Ctrl + Enter 与 ⌘ + Enter 始终作为快捷发送键生效；
//   - IME 组合输入态(isComposing / keyCode 229)与 Alt + Enter(表格换行习惯)一律放行，绝不误触发提交；
//   - 存储保持 sendOnEnter: boolean 兼容 APP 端备份契约，modifierOnlySend 为桌面端扩展布尔位。
import { IS_MAC_PLATFORM } from "~/lib/hotkeys";
import { useSettingsStore } from "~/stores";
import type { DisplaySetting } from "~/types/settings";

export type SendShortcutMode = "enter" | "shift_enter" | "mod_enter";

export const SEND_SHORTCUT_MODES = ["enter", "shift_enter", "mod_enter"] as const;

export interface SendShortcutKeyEventLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export function resolveSendShortcutMode(
  display?: Pick<DisplaySetting, "sendOnEnter" | "modifierOnlySend"> | null,
): SendShortcutMode {
  if (display?.modifierOnlySend === true) return "mod_enter";
  return display?.sendOnEnter === false ? "shift_enter" : "enter";
}

export function toSendShortcutDisplayPatch(
  mode: SendShortcutMode,
): Pick<DisplaySetting, "sendOnEnter" | "modifierOnlySend"> {
  switch (mode) {
    case "enter":
      return { sendOnEnter: true, modifierOnlySend: false };
    case "shift_enter":
      return { sendOnEnter: false, modifierOnlySend: false };
    case "mod_enter":
      // 同步将 sendOnEnter 置为 false：即使导出至仅识别 sendOnEnter 布尔位的 APP 端，裸按 Enter 也不会违背意图误发。
      return { sendOnEnter: false, modifierOnlySend: true };
  }
}

export function getPlatformModKeyLabel(isMac: boolean = IS_MAC_PLATFORM): "⌘" | "Ctrl" {
  return isMac ? "⌘" : "Ctrl";
}

export function formatSendShortcutLabel(
  mode: SendShortcutMode,
  isMac: boolean = IS_MAC_PLATFORM,
): string {
  switch (mode) {
    case "enter":
      return "Enter";
    case "shift_enter":
      return "Shift + Enter";
    case "mod_enter":
      return `${getPlatformModKeyLabel(isMac)} + Enter`;
  }
}

export function isImeComposingEvent(
  event: Pick<SendShortcutKeyEventLike, "isComposing" | "keyCode" | "nativeEvent">,
): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

export function isSendShortcutEvent(
  event: SendShortcutKeyEventLike,
  mode: SendShortcutMode,
): boolean {
  if (event.key !== "Enter") return false;
  if (isImeComposingEvent(event)) return false;
  if (event.altKey) return false;
  if (event.ctrlKey || event.metaKey) return true;
  if (mode === "enter") return !event.shiftKey;
  if (mode === "shift_enter") return event.shiftKey;
  return false;
}

export function useSendShortcutMode(): SendShortcutMode {
  return useSettingsStore((state) => resolveSendShortcutMode(state.settings?.displaySetting));
}
