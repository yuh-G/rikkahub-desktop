// tools/conversation-image-index.ts — 会话图片索引(纯函数,零 IO)
//
// 生图工具的所有参考图寻址(latest_user_image / latest_generated_image / reference_image_ids)都只经这里:
// 只扫描**当前选中路径**上、锚点**之前**的图片。由此一次解决三件事——
// - 可移植:引用解析依据的是会话自身的消息部件(URL 在备份导入时会被重写),不依赖全局自增 ID;
// - 防越权:模型只能引用本会话当前路径上的图片,外部网页提示词注入无法诱导跨会话读取;
// - 分支正确:重新生成 / 编辑消息 / 删除消息之后,废弃分支里的图片天然不可见。
//
// 「生成图」只认 generate_image 工具产物与助手消息顶层的原生直出图;其他工具输出的图片(MCP 截图、
// 工作区 read 读到的图片等)不是生成作品,不参与 latest_generated_image。

import type { Conversation } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { GENERATE_IMAGE_TOOL_NAME } from "./generate-image-contract";

export type ConversationImageKind = "user" | "generated";

export interface ConversationImageEntry {
  kind: ConversationImageKind;
  url: string;
  nodeId: string;
  messageId: string;
  /** generate_image 产物所属工具调用;顶层原生直出图与用户附图为空。 */
  toolCallId?: string;
  /** generate_image 产物的作品句柄(载荷 images[].id / 部件 metadata.artworkId)。 */
  artworkId?: string;
  /** 旧版载荷暴露过的 file_id(部件 metadata.fileId),仅用于兼容旧参数。 */
  legacyFileId?: number;
}

export interface ConversationImageAnchor {
  /** 锚点消息节点;缺省或找不到时扫描整条选中路径。 */
  nodeId?: string;
  /** 锚点节点内的工具调用:扫描在该工具部件处停止(不含自身及其后的部件)。 */
  toolCallId?: string;
}

function stringMeta(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

/** 按时间顺序列出选中路径上、锚点之前的全部用户附图与生成图。 */
export function collectConversationImages(
  conversation: Pick<Conversation, "messages"> | null | undefined,
  anchor: ConversationImageAnchor = {},
): ConversationImageEntry[] {
  const entries: ConversationImageEntry[] = [];
  const nodes = conversation?.messages ?? [];
  const anchorIndex = anchor.nodeId ? nodes.findIndex((node) => node.id === anchor.nodeId) : -1;
  const lastIndex = anchorIndex >= 0 ? anchorIndex : nodes.length - 1;

  for (let i = 0; i <= lastIndex; i++) {
    const node = nodes[i];
    if (!node) continue;
    const message = node.messages[node.selectIndex] ?? node.messages[0];
    if (!message) continue;
    const isAnchorNode = i === anchorIndex;

    for (const part of message.parts) {
      if (!isRecord(part)) continue;
      if (isAnchorNode && anchor.toolCallId && part.type === "tool" && part.toolCallId === anchor.toolCallId) {
        break;
      }
      if (part.type === "image" && typeof part.url === "string" && part.url.trim()) {
        if (message.role !== "USER" && message.role !== "ASSISTANT") continue;
        entries.push({
          kind: message.role === "USER" ? "user" : "generated",
          url: part.url.trim(),
          nodeId: node.id,
          messageId: message.id,
        });
        continue;
      }
      if (
        message.role === "ASSISTANT" &&
        part.type === "tool" &&
        part.toolName === GENERATE_IMAGE_TOOL_NAME &&
        Array.isArray(part.output)
      ) {
        for (const out of part.output) {
          if (!isRecord(out) || out.type !== "image" || typeof out.url !== "string" || !out.url.trim()) continue;
          const metadata = isRecord(out.metadata) ? out.metadata : {};
          const legacyFileId = Number(metadata.fileId);
          const artworkId = stringMeta(metadata, "artworkId");
          entries.push({
            kind: "generated",
            url: out.url.trim(),
            nodeId: node.id,
            messageId: message.id,
            toolCallId: String(part.toolCallId ?? ""),
            ...(artworkId ? { artworkId } : {}),
            ...(Number.isInteger(legacyFileId) && legacyFileId > 0 ? { legacyFileId } : {}),
          });
        }
      }
    }
  }
  return entries;
}

/** 最近一组图片:同一条用户消息的全部附图,或同一次生成(同一工具调用 / 同一条消息顶层直出)的全部产物。 */
export function latestImageGroup(
  entries: readonly ConversationImageEntry[],
  kind: ConversationImageKind,
): ConversationImageEntry[] {
  let last: ConversationImageEntry | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.kind === kind) {
      last = entries[i];
      break;
    }
  }
  if (!last) return [];
  return entries.filter(
    (entry) =>
      entry.kind === kind &&
      entry.messageId === last.messageId &&
      (entry.toolCallId ?? "") === (last.toolCallId ?? ""),
  );
}
