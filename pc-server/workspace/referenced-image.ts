import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Conversation, Workspace } from "../foundation/types";
import { isWindowsReservedName } from "../foundation/windows-names";
import { assertInsideWorkspace } from "./boundary";
import { imageReferences } from "./image-references";
import { detectSupportedImageMimeType } from "./tools/mime";

export async function referencedImage(
  conversation: Pick<Conversation, "workspaceId" | "messages">,
  workspace: Pick<Workspace, "id" | "root" | "trustedAt" | "permissionPreset">,
  messageId: string,
  path: string,
) {
  if (!workspace.trustedAt || conversation.workspaceId !== workspace.id || !isAbsolute(path)) return null;
  const node = conversation.messages.find((n) => n.messages[n.selectIndex]?.id === messageId);
  const message = node?.messages[node.selectIndex];
  if (message?.role !== "ASSISTANT" ||
      !message.parts.some((p) => p.type === "text" && imageReferences(p.text).includes(path))) return null;

  if (process.platform === "win32" &&
      (!/^[a-z]:[\\/]/i.test(path) || path.split(/[\\/]/).some(isWindowsReservedName))) return null;
  const file = workspace.permissionPreset === "full_access" ? path : assertInsideWorkspace(path, workspace.root);
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > 10 * 1024 * 1024) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== buffer.length) return null;
    const mime = detectSupportedImageMimeType(buffer);
    if (!mime || mime === "image/bmp") return null;
    return "data:" + mime + ";base64," + buffer.toString("base64");
  } finally {
    await handle.close();
  }
}
