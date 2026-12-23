import { expect, test } from "bun:test";
import { sendMode, shouldSendOnEnter } from "./send-shortcut";

test("desktop shortcut override preserves the legacy preference", () => {
  for (const sendOnEnter of [true, false]) {
    expect(sendMode({ sendOnEnter })).toBe(sendOnEnter);
    expect(sendMode({ sendOnEnter, modifierOnlySend: true })).toBe("mod");
    expect(sendMode({ sendOnEnter, modifierOnlySend: false })).toBe(sendOnEnter);
  }
});

test("Enter and Shift+Enter keep their existing roles unless modifier-only mode is selected", () => {
  for (const mode of [true, false, "mod"] as const) {
    for (const shiftKey of [true, false]) {
      const key = { shiftKey, ctrlKey: false, metaKey: false };
      expect(shouldSendOnEnter(mode, key)).toBe(shiftKey ? mode === false : mode === true);
      expect(shouldSendOnEnter(mode, { ...key, ctrlKey: true })).toBe(true);
      expect(shouldSendOnEnter(mode, { ...key, metaKey: true })).toBe(true);
    }
  }
});
