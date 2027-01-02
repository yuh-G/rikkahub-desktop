// conversations/inline-image-externalizer.ts — 助手原生直出图的会话内原位外部化
//
// 支持原生图像输出的对话模型(Gemini inlineData / OpenAI Responses image_generation_call)会在助手消息
// 顶层吐出 `{ type: "image", url: "data:image/...;base64,..." }`。回复结束后把这些几 MB 的内联 Base64
// 原位落盘为会话域独立文件,部件改写为 `/api/files/<id>/content` + 完整元数据:
//   ① SQLite 消息行不再背负大段 Base64;② 备份导入导出的 /api/files/ 扫描器自动打包与重映射;
//   ③ 作品库只读投影直接读到轻量 URL 与元数据。图片始终只归会话所有,不进画室账本。

import { unlinkSync } from "node:fs";
import { broadcastConversation, broadcastNodeUpdate } from "../api/sse";
import { getConversationRestoreEpoch, isConversationRestoreEpochCurrent } from "../backup/mutex";
import { collectMessagePartFileIds, releaseUnreferencedFileIds } from "../files/live-refs";
import type { Conversation, JsonValue } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { newConversationArtworkId, writeOwnedImageFile } from "../media/image-gen";
import { findModel } from "../model-providers";
import { state } from "../persistence/json-store";
import { generating } from "./generation-state";
import { getConversation, markMessageNodeDirty, persistConversation } from "./index";

export const NATIVE_INLINE_IMAGE_SOURCE = "native_inline_image";

const DATA_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i;

function precedingUserPrompt(conversation: Conversation, nodeIndex: number): string {
  for (let j = nodeIndex - 1; j >= 0; j--) {
    const prevNode = conversation.messages[j]!;
    const prevMsg = prevNode.messages[prevNode.selectIndex] ?? prevNode.messages[0];
    if (!prevMsg || prevMsg.role !== "USER") continue;
    const text = prevMsg.parts
      .filter((p) => isRecord(p) && p.type === "text" && typeof p.text === "string")
      .map((p) => String((p as { text: string }).text).trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return conversation.title?.trim() || "";
}

function modelMetadata(modelUuid: string | null | undefined): Record<string, JsonValue> {
  try {
    const picked = findModel(modelUuid || state.settings.chatModelId);
    return {
      model: picked.model.displayName || picked.model.modelId,
      modelId: picked.model.id,
      ...(picked.provider ? { providerId: picked.provider.id, providerName: picked.provider.name } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * 外部化指定助手消息顶层的内联 data:image/ 图片。幂等:已外部化的部件不再是 data: URL,自然跳过。
 * 返回外部化的图片数量。
 */
export async function externalizeConversationInlineImages(
  conversationId: string,
  assistantMessageId: string,
): Promise<number> {
  const capturedEpoch = getConversationRestoreEpoch();
  const live = getConversation(conversationId);
  if (!live) return 0;
  const nodeIndex = live.messages.findIndex((node) => node.messages.some((m) => m.id === assistantMessageId));
  if (nodeIndex < 0) return 0;
  const node = live.messages[nodeIndex]!;
  const message = node.messages.find((m) => m.id === assistantMessageId);
  if (!message || message.role !== "ASSISTANT") return 0;

  const targets = message.parts
    .map((part, index) => ({ part, index }))
    .filter(
      ({ part }) => isRecord(part) && part.type === "image" && typeof part.url === "string" && DATA_IMAGE_RE.test(part.url.trim()),
    );
  if (targets.length === 0) return 0;

  const prompt = precedingUserPrompt(live, nodeIndex);
  const modelMeta = modelMetadata(message.modelId);
  const replacements = new Map<number, { original: string; next: Record<string, JsonValue>; filePath: string }>();
  for (const { part, index } of targets) {
    if (!isConversationRestoreEpochCurrent(capturedEpoch)) break;
    const record = part as Record<string, JsonValue>;
    const original = String(record.url);
    const match = original.trim().match(DATA_IMAGE_RE);
    if (!match) continue;
    const bytes = Buffer.from(match[2]!.replace(/\s+/g, ""), "base64");
    if (bytes.byteLength < 16) continue;
    const { file, width, height } = await writeOwnedImageFile(bytes, match[1]!, "convimg");
    const existingMeta = isRecord(record.metadata) ? record.metadata : {};
    replacements.set(index, {
      original,
      filePath: file.path,
      next: {
        ...record,
        url: `/api/files/${file.id}/content`,
        metadata: {
          ...existingMeta,
          source: NATIVE_INLINE_IMAGE_SOURCE,
          artworkId: newConversationArtworkId(),
          mime: file.mime,
          ...modelMeta,
          ...(width && height ? { width, height } : {}),
          ...(prompt ? { prompt } : {}),
          createdAt: Date.now(),
        },
      },
    });
  }
  if (replacements.size === 0) return 0;

  if (!isConversationRestoreEpochCurrent(capturedEpoch)) {
    for (const { filePath } of replacements.values()) {
      if (filePath && !state.files.some((f) => f.path === filePath)) {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
    }
    return 0;
  }

  // 落盘是异步的:写回前重新取活实例并按消息 ID 精确定位;期间被删除/截断则新文件无人持有,当即回收。
  const newFileIds = [...replacements.values()].flatMap(({ next }) => [...collectMessagePartFileIds(next.url)]);
  const current = getConversation(conversationId);
  const currentNode = current?.messages.find((n) => n.messages.some((m) => m.id === assistantMessageId));
  const currentMessage = currentNode?.messages.find((m) => m.id === assistantMessageId);
  if (!current || !currentNode || !currentMessage) {
    releaseUnreferencedFileIds(newFileIds);
    return 0;
  }
  let applied = 0;
  currentMessage.parts = currentMessage.parts.map((part, index) => {
    const replacement = replacements.get(index);
    // 仅当该位置仍是同一个内联图时才替换;已被并发改写则保留现状。
    if (!replacement || !isRecord(part) || part.type !== "image" || part.url !== replacement.original) return part;
    applied++;
    return replacement.next as typeof part;
  });
  if (applied === 0) {
    releaseUnreferencedFileIds(newFileIds);
    return 0;
  }
  current.updateAt = Date.now();
  markMessageNodeDirty(current.id, currentNode.id);
  persistConversation(current);
  broadcastNodeUpdate(current, currentNode);
  if (!generating.has(current.id)) broadcastConversation(current);
  // 部分位置未应用时,其新文件同样回收(已应用的仍被消息引用,裁决时自然保留)。
  if (applied < replacements.size) releaseUnreferencedFileIds(newFileIds);
  return applied;
}
