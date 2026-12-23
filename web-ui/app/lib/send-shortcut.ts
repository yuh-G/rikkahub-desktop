import type { DisplaySetting } from "~/types/settings";

export function shouldSendOnEnter(
  mode: DisplaySetting["sendOnEnter"],
  key: Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "metaKey">,
) {
  if (key.ctrlKey || key.metaKey) return true;
  return mode !== "mod" && mode !== key.shiftKey;
}
