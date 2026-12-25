import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  SEND_SHORTCUT_MODES,
  formatSendShortcutLabel,
  getPlatformModKeyLabel,
  isSendShortcutEvent,
  resolveSendShortcutMode,
  toSendShortcutDisplayPatch,
  type SendShortcutKeyEventLike,
} from "~/lib/send-shortcut";

const APP_ROOT = join(import.meta.dir, "..");

function makeKeyEvent(overrides: Partial<SendShortcutKeyEventLike> = {}): SendShortcutKeyEventLike {
  return {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    ...overrides,
  };
}

describe("全应用统一发送快捷键契约", () => {
  test("三档模式与持久化字段双向映射完备，且跨端回退语义自洽", () => {
    expect(resolveSendShortcutMode(undefined)).toBe("enter");
    expect(resolveSendShortcutMode({ sendOnEnter: true })).toBe("enter");
    expect(resolveSendShortcutMode({ sendOnEnter: false })).toBe("shift_enter");
    expect(resolveSendShortcutMode({ sendOnEnter: true, modifierOnlySend: true })).toBe("mod_enter");
    expect(resolveSendShortcutMode({ sendOnEnter: false, modifierOnlySend: true })).toBe("mod_enter");
    expect(resolveSendShortcutMode({ sendOnEnter: true, modifierOnlySend: false })).toBe("enter");

    expect(toSendShortcutDisplayPatch("enter")).toEqual({
      sendOnEnter: true,
      modifierOnlySend: false,
    });
    expect(toSendShortcutDisplayPatch("shift_enter")).toEqual({
      sendOnEnter: false,
      modifierOnlySend: false,
    });
    // mod_enter 同步落盘 sendOnEnter:false，即使备份导出到仅识别 sendOnEnter 的 APP 端也不会违背意图裸按回车误发
    expect(toSendShortcutDisplayPatch("mod_enter")).toEqual({
      sendOnEnter: false,
      modifierOnlySend: true,
    });
  });

  test("按键判定覆盖三档模式、Ctrl/⌘+Enter 全模式直发、IME 组合态保护与 Alt+Enter 防误触", () => {
    for (const mode of SEND_SHORTCUT_MODES) {
      // 非 Enter 键绝不触发
      expect(isSendShortcutEvent(makeKeyEvent({ key: "a", ctrlKey: true }), mode)).toBe(false);

      // Ctrl+Enter / ⌘+Enter(含同时按 Shift)在全部三档下始终触发发送
      for (const shiftKey of [false, true]) {
        expect(isSendShortcutEvent(makeKeyEvent({ ctrlKey: true, shiftKey }), mode)).toBe(true);
        expect(isSendShortcutEvent(makeKeyEvent({ metaKey: true, shiftKey }), mode)).toBe(true);
      }

      // Alt+Enter(表格换行习惯)在所有模式下均放行，绝不误触发发送
      expect(isSendShortcutEvent(makeKeyEvent({ altKey: true }), mode)).toBe(false);
      expect(isSendShortcutEvent(makeKeyEvent({ altKey: true, ctrlKey: true }), mode)).toBe(false);

      // IME 输入法候选上屏期间(DOM / React nativeEvent / WebKit keyCode 229)一律不触发发送
      expect(isSendShortcutEvent(makeKeyEvent({ isComposing: true, ctrlKey: true }), mode)).toBe(false);
      expect(
        isSendShortcutEvent(makeKeyEvent({ nativeEvent: { isComposing: true }, ctrlKey: true }), mode),
      ).toBe(false);
      expect(isSendShortcutEvent(makeKeyEvent({ keyCode: 229 }), mode)).toBe(false);
    }

    // 裸 Enter 与 Shift+Enter 在三档下的各自职责
    expect(isSendShortcutEvent(makeKeyEvent({ shiftKey: false }), "enter")).toBe(true);
    expect(isSendShortcutEvent(makeKeyEvent({ shiftKey: true }), "enter")).toBe(false);

    expect(isSendShortcutEvent(makeKeyEvent({ shiftKey: false }), "shift_enter")).toBe(false);
    expect(isSendShortcutEvent(makeKeyEvent({ shiftKey: true }), "shift_enter")).toBe(true);

    expect(isSendShortcutEvent(makeKeyEvent({ shiftKey: false }), "mod_enter")).toBe(false);
    expect(isSendShortcutEvent(makeKeyEvent({ shiftKey: true }), "mod_enter")).toBe(false);
  });

  test("平台原生键帽文案：Windows/Linux 显示 Ctrl + Enter，macOS 显示 ⌘ + Enter", () => {
    expect(getPlatformModKeyLabel(false)).toBe("Ctrl");
    expect(getPlatformModKeyLabel(true)).toBe("⌘");
    expect(formatSendShortcutLabel("enter", false)).toBe("Enter");
    expect(formatSendShortcutLabel("shift_enter", true)).toBe("Shift + Enter");
    expect(formatSendShortcutLabel("mod_enter", false)).toBe("Ctrl + Enter");
    expect(formatSendShortcutLabel("mod_enter", true)).toBe("⌘ + Enter");
  });

  test("主对话/工作区输入区、专业画室输入区与消息发送队列编辑框均统一走 isSendShortcutEvent", () => {
    for (const rel of [
      "components/input/chat-input.tsx",
      "components/image-studio/studio-composer.tsx",
      "components/input/message-queue-panel.tsx",
    ]) {
      const src = readFileSync(join(APP_ROOT, rel), "utf8");
      expect(src, `${rel} 应统一接入 isSendShortcutEvent`).toContain("isSendShortcutEvent");
      expect(src, `${rel} 应统一订阅 useSendShortcutMode`).toContain("useSendShortcutMode");
    }
  });
});
