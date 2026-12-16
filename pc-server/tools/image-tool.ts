// tools/image-tool.ts — 双引擎共享对话生图工具 (generate_image) 执行器
//
// 职责：
// 1. 严格经单源 ImageService 解析目标生图模型（场景默认 imageGenerationModelId → 主模型能力兜底 fallbackChatModelUuid）；
// 2. 未配置任何可用生图模型时走 0ms 非阻塞结构化软跳过 (status: "skipped")，绝不挂起审批、绝不中断主模型回复流；
// 3. 支持会话内参考图自动回溯（latest_user_image 编辑用户刚上传的附图 / latest_generated_image 连续微调上一张生成图）；
// 4. 上游生图报错时（非用户主动停止）捕获为结构化软失败 (status: "failed")，保留提示词供前端内联卡片一键原地重试；
// 5. 生成成功的图片 UI 条目携带 `uiOnlyImage: true` 标记，使五条推理协议在多轮历史回放时只回传轻量结构化 JSON，
//    杜绝多张 4K PNG Base64 撑爆 32MB 请求体或触发纯文本模型视觉块 400 报错。

import type {
  Assistant,
  Conversation,
  GeneratedImage,
  JsonValue,
  ToolOutputEntry,
} from "../foundation/types";
import type { ToolContext, ToolResult } from "../inference-engine/events";
import { getConversation } from "../conversations";
import { isRecord } from "../foundation/utils";
import { ImageService } from "../media/image-service";
import { state } from "../persistence/json-store";
import {
  type GenerateImageSourceMode,
  type GenerateImageToolAspectRatio,
  type GenerateImageToolPayload,
  buildGenerateImageFailedPayload,
  buildGenerateImageSkippedPayload,
  buildGenerateImageSucceededPayload,
  parseGenerateImageToolInput,
} from "./generate-image-contract";

function extractUserImageUrlsFromMessage(parts: readonly unknown[]): string[] {
  const urls: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.type === "image" && typeof part.url === "string" && part.url.trim()) {
      urls.push(part.url.trim());
    }
  }
  return urls;
}

function extractGeneratedImageUrlsFromAssistantMessage(
  parts: readonly unknown[],
  excludeToolCallId?: string,
): string[] {
  const urls: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!isRecord(part)) continue;
    if (part.type === "tool") {
      if (excludeToolCallId && part.toolCallId === excludeToolCallId) continue;
      if (!Array.isArray(part.output)) continue;
      const toolImages: string[] = [];
      for (const out of part.output) {
        if (isRecord(out) && out.type === "image" && typeof out.url === "string" && out.url.trim()) {
          toolImages.push(out.url.trim());
        }
      }
      if (toolImages.length > 0) return toolImages;
    } else if (part.type === "image" && typeof part.url === "string" && part.url.trim()) {
      urls.push(part.url.trim());
    }
  }
  return urls;
}

/**
 * 按会话上下文回溯参考图并实体化为 `state.files` 中的文件 ID 列表。
 * `upToNodeId` 支持原地补画/重试时仅回溯该消息节点及之前的历史，不误读后续轮次新发图片。
 */
export async function resolveConversationReferenceFileIds(
  conversation: Conversation | null | undefined,
  sourceMode: GenerateImageSourceMode,
  options?: {
    upToNodeId?: string;
    excludeToolCallId?: string;
    signal?: AbortSignal;
  },
): Promise<{ fileIds: number[]; missingUserImage: boolean }> {
  if (!sourceMode || sourceMode === "none") {
    return { fileIds: [], missingUserImage: false };
  }
  if (!conversation || !Array.isArray(conversation.messages) || conversation.messages.length === 0) {
    return { fileIds: [], missingUserImage: sourceMode === "latest_user_image" };
  }

  let endIndex = conversation.messages.length - 1;
  if (options?.upToNodeId) {
    const idx = conversation.messages.findIndex((n) => n.id === options.upToNodeId);
    if (idx >= 0) endIndex = idx;
  }

  const findLatestUserUrls = (): string[] => {
    for (let i = endIndex; i >= 0; i--) {
      const node = conversation.messages[i];
      if (!node) continue;
      const msg = node.messages[node.selectIndex] ?? node.messages[0];
      if (!msg || msg.role !== "USER") continue;
      const urls = extractUserImageUrlsFromMessage(msg.parts);
      if (urls.length > 0) return urls;
    }
    return [];
  };

  const findLatestGeneratedUrls = (): string[] => {
    for (let i = endIndex; i >= 0; i--) {
      const node = conversation.messages[i];
      if (!node) continue;
      const msg = node.messages[node.selectIndex] ?? node.messages[0];
      if (!msg || msg.role !== "ASSISTANT") continue;
      const isAnchorNode = options?.upToNodeId ? node.id === options.upToNodeId : i === endIndex;
      const urls = extractGeneratedImageUrlsFromAssistantMessage(
        msg.parts,
        isAnchorNode ? options?.excludeToolCallId : undefined,
      );
      if (urls.length > 0) return urls;
    }
    return [];
  };

  let targetUrls: string[] = [];
  if (sourceMode === "latest_user_image") {
    targetUrls = findLatestUserUrls();
    if (targetUrls.length === 0) {
      return { fileIds: [], missingUserImage: true };
    }
  } else if (sourceMode === "latest_generated_image") {
    targetUrls = findLatestGeneratedUrls();
    if (targetUrls.length === 0) {
      // 第一轮误传 latest_generated_image 时先尝试回退用户附图，再无则平滑退化为文生图
      targetUrls = findLatestUserUrls();
    }
  }

  if (targetUrls.length === 0) {
    return { fileIds: [], missingUserImage: false };
  }

  const fileIds: number[] = [];
  for (const url of targetUrls) {
    const stored = await ImageService.ensureAsset({ url }, options?.signal);
    if (!fileIds.includes(stored.id)) {
      fileIds.push(stored.id);
    }
  }
  return { fileIds, missingUserImage: false };
}

export function buildGenerateImageToolOutputEntries(
  payload: GenerateImageToolPayload,
  generatedImages: readonly GeneratedImage[] = [],
  preserveTextMetadata?: Record<string, JsonValue>,
): ToolOutputEntry[] {
  const entries: ToolOutputEntry[] = [
    {
      type: "text",
      text: JSON.stringify(payload),
      ...(preserveTextMetadata && Object.keys(preserveTextMetadata).length > 0
        ? { metadata: preserveTextMetadata }
        : {}),
    },
  ];

  for (const img of generatedImages) {
    entries.push({
      type: "image",
      url: img.url,
      metadata: {
        uiOnlyImage: true,
        source: "generate_image",
        artworkId: img.id,
        fileId: img.fileId,
        mime: img.mime,
        model: img.model,
        ...(img.modelId ? { modelId: img.modelId } : {}),
        ...(img.providerName ? { providerName: img.providerName } : {}),
        ...(img.aspectRatio ? { aspectRatio: img.aspectRatio } : {}),
        ...(typeof img.width === "number" ? { width: img.width } : {}),
        ...(typeof img.height === "number" ? { height: img.height } : {}),
        prompt: img.prompt,
      },
    });
  }

  return entries;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === "AbortError";
}

export async function executeGenerateImageCore(options: {
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
  conversation?: Conversation | null;
  conversationId?: string;
  conversationTitle?: string;
  messageNodeId?: string;
  assistantMessageId?: string;
  toolCallId?: string;
  overrideModelUuid?: string;
  fallbackChatModelUuid?: string;
  preserveTextMetadata?: Record<string, JsonValue>;
  signal?: AbortSignal;
}): Promise<{
  payload: GenerateImageToolPayload;
  images: GeneratedImage[];
  output: ToolOutputEntry[];
}> {
  const prompt = options.prompt.trim();
  if (!prompt) {
    const failed = buildGenerateImageFailedPayload({
      code: "INVALID_ARGUMENTS",
      error: "Parameter 'prompt' must be a non-empty visual description.",
      prompt: "",
      aspectRatio: options.aspectRatio,
      sourceImage: options.sourceImage,
    });
    return {
      payload: failed,
      images: [],
      output: buildGenerateImageToolOutputEntries(failed, [], options.preserveTextMetadata),
    };
  }

  const resolvedTarget = ImageService.resolveModel({
    overrideModelUuid: options.overrideModelUuid,
    fallbackChatModelUuid: options.fallbackChatModelUuid,
  });

  if (!resolvedTarget) {
    const skipped = buildGenerateImageSkippedPayload({
      prompt,
      aspectRatio: options.aspectRatio,
      sourceImage: options.sourceImage,
    });
    return {
      payload: skipped,
      images: [],
      output: buildGenerateImageToolOutputEntries(skipped, [], options.preserveTextMetadata),
    };
  }

  let referenceFileIds: number[] = [];
  if (options.sourceImage !== "none") {
    const conv =
      options.conversation ??
      (options.conversationId
        ? (() => {
            try {
              return getConversation(options.conversationId!);
            } catch {
              return null;
            }
          })()
        : null);
    try {
      const refOutcome = await resolveConversationReferenceFileIds(conv, options.sourceImage, {
        upToNodeId: options.messageNodeId,
        excludeToolCallId: options.toolCallId,
        signal: options.signal,
      });
      if (refOutcome.missingUserImage) {
        const failed = buildGenerateImageFailedPayload({
          code: "REFERENCE_IMAGE_NOT_FOUND",
          error: "No user-attached image was found in this conversation.",
          prompt,
          aspectRatio: options.aspectRatio,
          sourceImage: options.sourceImage,
        });
        return {
          payload: failed,
          images: [],
          output: buildGenerateImageToolOutputEntries(failed, [], options.preserveTextMetadata),
        };
      }
      referenceFileIds = refOutcome.fileIds;
    } catch (err) {
      if (isAbortError(err, options.signal)) throw err;
      const failed = buildGenerateImageFailedPayload({
        code: "UPSTREAM_GENERATION_ERROR",
        error: err instanceof Error ? err.message : String(err),
        prompt,
        aspectRatio: options.aspectRatio,
        sourceImage: options.sourceImage,
      });
      return {
        payload: failed,
        images: [],
        output: buildGenerateImageToolOutputEntries(failed, [], options.preserveTextMetadata),
      };
    }
  }

  try {
    const generated = await ImageService.generate({
      prompt,
      numberOfImages: 1,
      aspectRatio: options.aspectRatio,
      referenceFileIds,
      overrideModelUuid: options.overrideModelUuid,
      fallbackChatModelUuid: options.fallbackChatModelUuid,
      origin: {
        surface: "chat",
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        ...(options.conversationTitle ? { conversationTitle: options.conversationTitle } : {}),
        ...(options.assistantMessageId ? { messageId: options.assistantMessageId } : {}),
      },
      signal: options.signal,
    });

    const first = generated[0];
    const succeeded = buildGenerateImageSucceededPayload({
      model: first?.model || resolvedTarget.model.displayName || resolvedTarget.model.modelId,
      provider: first?.providerName || resolvedTarget.provider.name,
      aspectRatio: options.aspectRatio,
      sourceImage: options.sourceImage,
      images: generated.map((img) => ({
        id: img.id,
        file_id: img.fileId,
        ...(typeof img.width === "number" ? { width: img.width } : {}),
        ...(typeof img.height === "number" ? { height: img.height } : {}),
        ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
      })),
    });

    return {
      payload: succeeded,
      images: generated,
      output: buildGenerateImageToolOutputEntries(
        succeeded,
        generated,
        options.preserveTextMetadata,
      ),
    };
  } catch (err) {
    if (isAbortError(err, options.signal)) throw err;
    const failed = buildGenerateImageFailedPayload({
      code: "UPSTREAM_GENERATION_ERROR",
      error: err instanceof Error ? err.message : String(err),
      prompt,
      aspectRatio: options.aspectRatio,
      sourceImage: options.sourceImage,
    });
    return {
      payload: failed,
      images: [],
      output: buildGenerateImageToolOutputEntries(failed, [], options.preserveTextMetadata),
    };
  }
}

export async function runGenerateImageTool(
  args: Record<string, JsonValue>,
  assistant: Assistant,
  context?: ToolContext & { toolCallId?: string },
): Promise<ToolResult> {
  const normalized = parseGenerateImageToolInput(args);
  const fallbackChatModelUuid =
    context?.activeModelId || assistant.chatModelId || state.settings.chatModelId;

  const outcome = await executeGenerateImageCore({
    prompt: normalized.prompt,
    aspectRatio: normalized.aspectRatio,
    sourceImage: normalized.sourceImage,
    conversationId: context?.conversationId,
    conversationTitle: context?.conversationTitle,
    messageNodeId: context?.messageNodeId,
    assistantMessageId: context?.assistantMessageId,
    toolCallId: context?.toolCallId,
    fallbackChatModelUuid,
    signal: context?.signal,
  });

  return { output: outcome.output };
}
