// conversations/image-tool-retry.ts — generate_image 工具卡的原地出图 / 重试(一等会话操作)
//
// 归属规则:
// 1. 定位:同一 toolCallId 可能因编辑助手消息出现在多个分支,优先当前选中路径;
// 2. 回复进行中的消息不接受原地改写(409):对话引擎后续轮次已看过原结果,Pi 引擎收尾时还会按当时内容
//    seal 原生条目——此刻改写会让模型永远看不到新结果。卡片侧同步禁用按钮;
// 3. 单飞:同一工具调用同一时刻只允许一次出图(多标签页 / 连点不会重复扣费、不会后写覆盖先写);
// 4. 仅成功结果写回部件。写回即清掉该消息的 Pi 封存条目,下一轮按中立编码回放新结果
//    (一次性缓存失效,可接受);产物只归会话,写回失败即回收。

import type { Conversation, JsonValue, Message, MessageNode } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { updateSettings } from "../app-config";
import { broadcastConversation, broadcastNodeUpdate } from "../api/sse";
import { isImageCapableModel } from "../media/image-capabilities";
import { state } from "../persistence/json-store";
import { GENERATE_IMAGE_TOOL_NAME, parseGenerateImageToolInput } from "../tools/generate-image-contract";
import { executeGenerateImage, type GenerateImageOutcome } from "../tools/image-tool";
import { generating } from "./generation-state";
import { conversationAssistant } from "./helpers";
import { clearEngineEntries } from "./engine-entries";
import { getConversation, getConversationsDb, markMessageNodeDirty, persistConversation } from "./index";
import { getConversationRestoreEpoch, isConversationRestoreEpochCurrent } from "../backup/mutex";
import { collectMessagePartFileIds, releaseUnreferencedFileIds } from "../files/live-refs";

export class ImageToolRetryError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface LocatedToolPart {
  nodeIndex: number;
  node: MessageNode;
  message: Message;
  part: Record<string, JsonValue>;
}

function isImageToolPart(part: unknown, toolCallId: string): part is Record<string, JsonValue> {
  return (
    isRecord(part) && part.type === "tool" && part.toolCallId === toolCallId && part.toolName === GENERATE_IMAGE_TOOL_NAME
  );
}

/** 定位工具部件:先扫选中路径,再扫非选中分支。 */
function locateImageToolPart(conversation: Conversation, toolCallId: string): LocatedToolPart | null {
  const candidates = (pickSelected: boolean) => {
    for (const [nodeIndex, node] of conversation.messages.entries()) {
      const messages = pickSelected
        ? [node.messages[node.selectIndex] ?? node.messages[0]]
        : node.messages.filter((_, index) => index !== node.selectIndex);
      for (const message of messages) {
        const part = message?.parts.find((p) => isImageToolPart(p, toolCallId));
        if (message && part) return { nodeIndex, node, message, part: part as Record<string, JsonValue> };
      }
    }
    return null;
  };
  return candidates(true) ?? candidates(false);
}

const inflight = new Set<string>();

export async function retryImageToolCall(
  conversation: Conversation,
  options: {
    toolCallId: string;
    /** 卡片「设为默认并出图」:先校验再写入场景模型,本次亦用它出图。 */
    setAsDefaultModelUuid?: string;
    overrideModelUuid?: string;
    signal?: AbortSignal;
  },
): Promise<GenerateImageOutcome> {
  const located = locateImageToolPart(conversation, options.toolCallId);
  if (!located) throw new ImageToolRetryError("Image generation tool call not found", 404);
  const approvalType = isRecord(located.part.approvalState) ? located.part.approvalState.type : undefined;
  if (approvalType === "pending" || approvalType === "denied") {
    throw new ImageToolRetryError("Tool call requires approval before execution.", 409);
  }
  const isLastNode = located.nodeIndex === conversation.messages.length - 1;
  if (generating.has(conversation.id) && isLastNode) {
    throw new ImageToolRetryError("The reply is still being generated; retry after it finishes.", 409);
  }
  const flightKey = `${conversation.id}:${options.toolCallId}`;
  if (inflight.has(flightKey)) throw new ImageToolRetryError("This image is already being generated.", 409);

  const defaultModelUuid = options.setAsDefaultModelUuid?.trim() ?? "";
  if (defaultModelUuid) {
    const valid = state.settings.providers.some(
      (provider) =>
        provider.enabled !== false &&
        provider.models.some((model) => model.id === defaultModelUuid && isImageCapableModel(model, provider)),
    );
    if (!valid) throw new ImageToolRetryError("Selected image generation model is not available", 400);
    updateSettings({ ...state.settings, imageGenerationModelId: defaultModelUuid });
  }

  const firstOutput = Array.isArray(located.part.output) ? located.part.output[0] : undefined;
  const preservedMetadata = isRecord(firstOutput) && isRecord(firstOutput.metadata) ? firstOutput.metadata : undefined;

  const capturedEpoch = getConversationRestoreEpoch();
  inflight.add(flightKey);
  let outcome: GenerateImageOutcome;
  try {
    outcome = await executeGenerateImage(parseGenerateImageToolInput(located.part.input), {
      conversation,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      messageNodeId: located.node.id,
      assistantMessageId: located.message.id,
      toolCallId: options.toolCallId,
      overrideModelUuid: options.overrideModelUuid?.trim() || defaultModelUuid || undefined,
      fallbackChatModelUuid:
        located.message.modelId || conversationAssistant(conversation).chatModelId || state.settings.chatModelId,
      preserveTextMetadata: preservedMetadata,
      signal: options.signal,
    });
  } finally {
    inflight.delete(flightKey);
  }
  if (!isConversationRestoreEpochCurrent(capturedEpoch)) {
    releaseUnreferencedFileIds(outcome.images.map((img) => img.fileId));
    return outcome;
  }
  if (outcome.payload.status === "succeeded") writeBackOutput(conversation.id, located.message.id, options.toolCallId, outcome);
  return outcome;
}

/**
 * 按 (消息 ID, toolCallId) 精确写回:
 * - 等待期间消息被删除 / 截断:新产物无人持有,当即回收文件(会话图只归会话,没有「留在作品库」一说);
 * - 写回后:被替换的旧输出里的文件交由单源裁决回收;并清掉该消息的 Pi 封存条目,让工作区引擎
 *   (及未来由对话转为工作区的会话)下一轮按最新中立消息重新编码,不再回放过时的 skipped/failed。
 */
function writeBackOutput(conversationId: string, messageId: string, toolCallId: string, outcome: GenerateImageOutcome) {
  const newFileIds = outcome.images.map((img) => img.fileId);
  const live = getConversation(conversationId);
  if (!live) {
    releaseUnreferencedFileIds(newFileIds);
    return;
  }
  for (const node of live.messages) {
    const message = node.messages.find((m) => m.id === messageId);
    if (!message) continue;
    let hit = false;
    const replacedFileIds = new Set<number>();
    message.parts = message.parts.map((part) => {
      if (!isImageToolPart(part, toolCallId)) return part;
      hit = true;
      for (const fid of collectMessagePartFileIds((part as Record<string, JsonValue>).output)) replacedFileIds.add(fid);
      const metadata = isRecord(part.metadata) ? part.metadata : {};
      return { ...part, output: outcome.output, metadata: { ...metadata, toolFinishedAt: new Date().toISOString() } };
    });
    if (!hit) break;
    live.updateAt = Date.now();
    markMessageNodeDirty(live.id, node.id);
    persistConversation(live);
    const db = getConversationsDb();
    if (db) clearEngineEntries(db, live.id, "pi", messageId);
    broadcastNodeUpdate(live, node);
    if (!generating.has(live.id)) broadcastConversation(live);
    if (replacedFileIds.size > 0) releaseUnreferencedFileIds(replacedFileIds);
    return;
  }
  releaseUnreferencedFileIds(newFileIds);
}
