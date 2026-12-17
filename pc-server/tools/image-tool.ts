// tools/image-tool.ts — generate_image 执行器(对话引擎与工作区 Pi 引擎共用)
//
// 流程:解析模型 → 解析参考图 → 生成 → 可选写入工作区 → 组装结构化载荷。
// - 模型解析单源:ImageService.resolveModel(显式覆盖 → 场景模型 → 具备生图能力的主模型兜底);
//   都不可用时返回 0ms 软跳过载荷(status: "skipped"),绝不中断主模型回复。
// - 参考图寻址只经会话自身(conversation-image-index):选中路径、锚点之前;唯一的账本兜底是
//   「本条助手消息里已生成但尚未写回消息部件」的同轮作品。
// - 工作区能力(workspace_image_path / save_to)按会话当前运行时判定(image-tool-workspace)。
// - 写入历史的载荷只含与模式、机器无关的事实(见 generate-image-contract 的契约纪律)。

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
import { ImageService, parseLocalStoredFileId } from "../media/image-service";
import { state } from "../persistence/json-store";
import { collectConversationImages, latestImageGroup } from "./conversation-image-index";
import {
  type GenerateImageFailureCode,
  type GenerateImageSucceededItem,
  type GenerateImageToolPayload,
  type NormalizedGenerateImageToolInput,
  buildGenerateImageFailedPayload,
  buildGenerateImageSkippedPayload,
  buildGenerateImageSucceededPayload,
  parseGenerateImageToolInput,
} from "./generate-image-contract";
import { importWorkspaceReferenceImage, saveImageToWorkspace } from "./image-tool-workspace";

/** 一次 generate_image 调用的会话上下文(实时工具调用与原地重试共用)。 */
export interface GenerateImageCallContext {
  conversation?: Conversation | null;
  conversationId?: string;
  conversationTitle?: string;
  /** 工具部件所在的消息节点(参考图扫描锚点)。 */
  messageNodeId?: string;
  /** 工具部件所在的助手消息(作品来源 + 同轮兜底)。 */
  assistantMessageId?: string;
  /** 工具调用 ID:参考图扫描在该工具部件处停止,不含自身及其后的部件。 */
  toolCallId?: string;
  overrideModelUuid?: string;
  fallbackChatModelUuid?: string;
  /** 原地重试时保留原工具输出首条 text 的 metadata(如 Pi 引擎的 metadata.pi 通道标记)。 */
  preserveTextMetadata?: Record<string, JsonValue>;
  signal?: AbortSignal;
}

export interface GenerateImageOutcome {
  payload: GenerateImageToolPayload;
  images: GeneratedImage[];
  output: ToolOutputEntry[];
}

type ReferenceResolution =
  | { ok: true; fileIds: number[] }
  | { ok: false; code: GenerateImageFailureCode; error: string };

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (err instanceof Error || err instanceof DOMException) && err.name === "AbortError";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function lookupConversation(ctx: GenerateImageCallContext): Conversation | null {
  if (ctx.conversation) return ctx.conversation;
  if (!ctx.conversationId) return null;
  try {
    return getConversation(ctx.conversationId) ?? null;
  } catch {
    return null;
  }
}

/** 指定助手消息中已经写回部件的全部图片 URL(含工具输出)。 */
function materializedMessageImageUrls(conversation: Conversation | null, messageId: string | undefined): Set<string> {
  const urls = new Set<string>();
  if (!conversation || !messageId) return urls;
  for (const node of conversation.messages) {
    const message = node.messages.find((m) => m.id === messageId);
    if (!message) continue;
    for (const part of message.parts) {
      if (!isRecord(part)) continue;
      if (part.type === "image" && typeof part.url === "string") urls.add(part.url.trim());
      if (part.type === "tool" && Array.isArray(part.output)) {
        for (const out of part.output) {
          if (isRecord(out) && out.type === "image" && typeof out.url === "string") urls.add(out.url.trim());
        }
      }
    }
    break;
  }
  return urls;
}

async function resolveReferenceFileIds(
  input: NormalizedGenerateImageToolInput,
  conversation: Conversation | null,
  ctx: GenerateImageCallContext,
): Promise<ReferenceResolution> {
  const fileIds: number[] = [];
  const addFileId = (id: number) => {
    if (!fileIds.includes(id)) fileIds.push(id);
  };

  if (input.workspaceImagePath) {
    try {
      addFileId(await importWorkspaceReferenceImage(conversation, input.workspaceImagePath));
    } catch (err) {
      return { ok: false, code: "WORKSPACE_IMAGE_ERROR", error: errorText(err) };
    }
  }

  const entries = collectConversationImages(conversation, {
    nodeId: ctx.messageNodeId,
    toolCallId: ctx.toolCallId,
  });
  // 同轮兜底:本条助手消息里已入作品库、但尚未写回消息部件的作品(同轮连续调用时的异步落点窗口)。
  // 一旦写回部件即由索引接管,因此原地重试时它天然为空,不会误取锚点之后的产物。
  const conversationId = conversation?.id || ctx.conversationId || "";
  const materialized = materializedMessageImageUrls(conversation, ctx.assistantMessageId);
  const sameTurnPending = ctx.assistantMessageId
    ? state.generatedImages.filter(
        (img) =>
          img.origin?.conversationId === conversationId &&
          img.origin?.messageId === ctx.assistantMessageId &&
          !materialized.has(img.url),
      )
    : [];

  const urls: string[] = [];
  const missing: string[] = [];
  for (const id of input.referenceImageIds) {
    const url =
      entries.find((entry) => entry.artworkId === id)?.url ?? sameTurnPending.find((img) => img.id === id)?.url;
    if (url) urls.push(url);
    else missing.push(id);
  }
  for (const fileId of input.legacyReferenceFileIds) {
    const url = entries.find(
      (entry) => entry.legacyFileId === fileId || parseLocalStoredFileId(entry.url) === fileId,
    )?.url;
    if (url) urls.push(url);
    else missing.push(`file_id ${fileId}`);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      code: "REFERENCE_IMAGE_NOT_FOUND",
      error: `Reference image(s) not found in this conversation: ${missing.join(", ")}.`,
    };
  }

  if (input.sourceImage === "latest_user_image") {
    const group = latestImageGroup(entries, "user");
    if (group.length === 0 && urls.length === 0 && fileIds.length === 0) {
      return {
        ok: false,
        code: "REFERENCE_IMAGE_NOT_FOUND",
        error: "No user-attached image was found in this conversation.",
      };
    }
    urls.push(...group.map((entry) => entry.url));
  } else if (input.sourceImage === "latest_generated_image") {
    const pending = sameTurnPending[0];
    const group = latestImageGroup(entries, "generated");
    if (pending) urls.push(pending.url);
    else if (group.length > 0) urls.push(...group.map((entry) => entry.url));
    // 首轮误传 latest_generated_image:回退到用户附图;仍没有则平滑退化为文生图。
    else urls.push(...latestImageGroup(entries, "user").map((entry) => entry.url));
  }

  for (const url of urls) {
    addFileId((await ImageService.ensureAsset({ url }, ctx.signal)).id);
  }
  return { ok: true, fileIds };
}

function toolOutputEntries(
  payload: GenerateImageToolPayload,
  images: readonly GeneratedImage[],
  preserveTextMetadata?: Record<string, JsonValue>,
): ToolOutputEntry[] {
  const textEntry: ToolOutputEntry = {
    type: "text",
    text: JSON.stringify(payload),
    ...(preserveTextMetadata && Object.keys(preserveTextMetadata).length > 0
      ? { metadata: preserveTextMetadata }
      : {}),
  };
  return [
    textEntry,
    ...images.map(
      (img): ToolOutputEntry => ({
        type: "image",
        url: img.url,
        metadata: {
          // 仅供界面展示:回放给模型时跳过,杜绝高清 Base64 撑爆请求体或触发纯文本模型 400。
          uiOnlyImage: true,
          source: "generate_image",
          artworkId: img.id,
          mime: img.mime,
          model: img.model,
          ...(img.modelId ? { modelId: img.modelId } : {}),
          ...(img.providerName ? { providerName: img.providerName } : {}),
          ...(img.aspectRatio ? { aspectRatio: img.aspectRatio } : {}),
          ...(typeof img.width === "number" ? { width: img.width } : {}),
          ...(typeof img.height === "number" ? { height: img.height } : {}),
          prompt: img.prompt,
        },
      }),
    ),
  ];
}

/** 执行一次生图调用,恒返回结构化结果(仅用户中止时上抛 AbortError)。 */
export async function executeGenerateImage(
  input: NormalizedGenerateImageToolInput,
  ctx: GenerateImageCallContext,
): Promise<GenerateImageOutcome> {
  const prompt = input.prompt.trim();
  const common = { prompt, aspectRatio: input.aspectRatio, sourceImage: input.sourceImage };
  const finish = (payload: GenerateImageToolPayload, images: GeneratedImage[] = []): GenerateImageOutcome => ({
    payload,
    images,
    output: toolOutputEntries(payload, images, ctx.preserveTextMetadata),
  });
  const fail = (code: GenerateImageFailureCode, error: string) =>
    finish(buildGenerateImageFailedPayload({ ...common, code, error }));

  if (!prompt) return fail("INVALID_ARGUMENTS", "Parameter 'prompt' must be a non-empty visual description.");

  const target = ImageService.resolveModel({
    overrideModelUuid: ctx.overrideModelUuid,
    fallbackChatModelUuid: ctx.fallbackChatModelUuid,
  });
  if (!target) return finish(buildGenerateImageSkippedPayload(common));

  const conversation = lookupConversation(ctx);
  let referenceFileIds: number[];
  try {
    const resolved = await resolveReferenceFileIds(input, conversation, ctx);
    if (!resolved.ok) return fail(resolved.code, resolved.error);
    referenceFileIds = resolved.fileIds;
  } catch (err) {
    if (isAbortError(err, ctx.signal)) throw err;
    return fail("REFERENCE_IMAGE_NOT_FOUND", errorText(err));
  }

  let generated: GeneratedImage[];
  try {
    generated = await ImageService.generate({
      prompt,
      numberOfImages: 1,
      aspectRatio: input.aspectRatio,
      referenceFileIds,
      overrideModelUuid: target.modelUuid,
      origin: {
        surface: "chat",
        ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
        ...(ctx.conversationTitle ? { conversationTitle: ctx.conversationTitle } : {}),
        ...(ctx.assistantMessageId ? { messageId: ctx.assistantMessageId } : {}),
      },
      signal: ctx.signal,
    });
  } catch (err) {
    if (isAbortError(err, ctx.signal)) throw err;
    return fail("UPSTREAM_GENERATION_ERROR", errorText(err));
  }

  const warnings: string[] = [];
  const items: GenerateImageSucceededItem[] = [];
  for (const [index, img] of generated.entries()) {
    let savedTo: string | undefined;
    if (input.saveTo && index === 0) {
      const stored = state.files.find((file) => file.id === img.fileId);
      try {
        if (!stored) throw new Error("generated file is missing");
        savedTo = await saveImageToWorkspace(conversation, input.saveTo, stored);
      } catch (err) {
        warnings.push(`save_to was not applied: ${errorText(err)}`);
      }
    }
    items.push({
      id: img.id,
      ...(typeof img.width === "number" ? { width: img.width } : {}),
      ...(typeof img.height === "number" ? { height: img.height } : {}),
      ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
      ...(savedTo ? { saved_to: savedTo } : {}),
    });
  }

  return finish(
    buildGenerateImageSucceededPayload({
      model: generated[0]?.model || target.model.displayName || target.model.modelId,
      provider: generated[0]?.providerName || target.provider.name,
      aspectRatio: input.aspectRatio,
      sourceImage: input.sourceImage,
      images: items,
      warnings,
    }),
    generated,
  );
}

/** 工具入口(tools/execution.ts 分派)。 */
export async function runGenerateImageTool(
  args: Record<string, JsonValue>,
  assistant: Assistant,
  context?: ToolContext & { toolCallId?: string },
): Promise<ToolResult> {
  const outcome = await executeGenerateImage(parseGenerateImageToolInput(args), {
    conversationId: context?.conversationId,
    conversationTitle: context?.conversationTitle,
    messageNodeId: context?.messageNodeId,
    assistantMessageId: context?.assistantMessageId,
    toolCallId: context?.toolCallId,
    fallbackChatModelUuid: context?.activeModelId || assistant.chatModelId || state.settings.chatModelId,
    signal: context?.signal,
  });
  return { output: outcome.output };
}
