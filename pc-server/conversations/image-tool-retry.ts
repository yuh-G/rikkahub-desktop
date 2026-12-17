// conversations/image-tool-retry.ts — generate_image 工具卡的原地出图 / 重试(一等会话操作)
//
// 归属规则:
// 1. 定位:同一 toolCallId 可能因编辑助手消息出现在多个分支,优先当前选中路径;
// 2. 回复进行中的消息不接受原地改写(409):对话引擎后续轮次已看过原结果,Pi 引擎收尾时还会按当时内容
//    seal 原生条目——此刻改写会让模型永远看不到新结果。卡片侧同步禁用按钮;
// 3. 单飞:同一工具调用同一时刻只允许一次出图(多标签页 / 连点不会重复扣费、不会后写覆盖先写);
// 4. 仅成功结果写回部件。回复结束后改写历史工具结果,Pi 原生条目的摘要随之失配,下一轮自动按中立编码
//    回放新结果(一次性缓存失效,可接受)。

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
import { getConversation, markMessageNodeDirty, persistConversation } from "./index";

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
  if (outcome.payload.status === "succeeded") writeBackOutput(conversation.id, located.message.id, options.toolCallId, outcome);
  return outcome;
}

/** 按 (消息 ID, toolCallId) 精确写回;等待期间消息被删除 / 截断则静默放弃(作品仍在作品库)。 */
function writeBackOutput(conversationId: string, messageId: string, toolCallId: string, outcome: GenerateImageOutcome) {
  const live = getConversation(conversationId);
  if (!live) return;
  for (const node of live.messages) {
    const message = node.messages.find((m) => m.id === messageId);
    if (!message) continue;
    let hit = false;
    message.parts = message.parts.map((part) => {
      if (!isImageToolPart(part, toolCallId)) return part;
      hit = true;
      const metadata = isRecord(part.metadata) ? part.metadata : {};
      return { ...part, output: outcome.output, metadata: { ...metadata, toolFinishedAt: new Date().toISOString() } };
    });
    if (!hit) return;
    live.updateAt = Date.now();
    markMessageNodeDirty(live.id, node.id);
    persistConversation(live);
    broadcastNodeUpdate(live, node);
    if (!generating.has(live.id)) broadcastConversation(live);
    return;
  }
}
