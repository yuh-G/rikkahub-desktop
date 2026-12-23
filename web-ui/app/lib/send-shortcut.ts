import type { DisplaySetting } from "~/types/settings";

export function sendMode(display?: Pick<DisplaySetting, "sendOnEnter" | "modifierOnlySend">) {
  return display?.modifierOnlySend ? "mod" : display?.sendOnEnter ?? true;
}

export function shouldSendOnEnter(
  mode: boolean | "mod",
  key: Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "metaKey">,
) {
  if (key.ctrlKey || key.metaKey) return true;
  return mode !== "mod" && mode !== key.shiftKey;
}
