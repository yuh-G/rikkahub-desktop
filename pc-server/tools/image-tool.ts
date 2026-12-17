// tools/image-tool.ts — generate_image 执行器(对话引擎与工作区 Pi 引擎共用)
//
// 流程:解析模型 → 解析参考图 → 生成 → 可选写入工作区 → 组装结构化载荷。
// - 模型解析单源:ImageService.resolveModel(显式覆盖 → 场景模型 → 具备生图能力的主模型兜底);
//   都不可用时返回 0ms 软跳过载荷(status: "skipped"),绝不中断主模型回复。
// - 参考图寻址只经会话自身(conversation-image-index):选中路径、锚点之前;唯一的补充是模块内的
//   「同轮未落部件」窗口(同一条助手消息里已生成、尚未写回消息部件的作品)。
// - 产物归属会话:ImageService.generateForConversation 只落独立文件,不写画室账本。
// - 工作区能力(workspace_image_path / save_to)按会话当前运行时判定(image-tool-workspace)。
// - 写入历史的载荷只含与模式、机器无关的事实(见 generate-image-contract 的契约纪律)。

import type {
  Assistant,
  Conversation,
  JsonValue,
  ToolOutputEntry,
} from "../foundation/types";
import type { ToolContext, ToolResult } from "../inference-engine/events";
import { getConversation } from "../conversations";
import { releaseUnreferencedFileIds } from "../files/live-refs";
import { isRecord } from "../foundation/utils";
import type { ConversationGeneratedImage, ReferenceImagePayload } from "../media/image-gen";
import { ImageService, parseLocalStoredFileId, resolveReferenceImageInput } from "../media/image-service";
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
import { readWorkspaceReferenceImage, saveImageToWorkspace } from "./image-tool-workspace";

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
  images: ConversationGeneratedImage[];
  output: ToolOutputEntry[];
}

type ReferenceResolution =
  | { ok: true; fileIds: number[]; payloads: ReferenceImagePayload[] }
  | { ok: false; code: GenerateImageFailureCode; error: string };

// 同轮未落部件窗口:同一条助手消息内连续调用 generate_image 时,前一次产物可能还没写回消息部件。
// 只缓存句柄与 URL,有界(≤ 64 键 / 10 分钟),写回后由会话索引接管;进程重启即自然失效。
interface TurnPendingArtwork {
  artworkId: string;
  url: string;
  createdAt: number;
}
const TURN_PENDING_MAX_KEYS = 64;
const TURN_PENDING_TTL_MS = 10 * 60 * 1000;
const turnPendingArtworks = new Map<string, TurnPendingArtwork[]>();

function turnKey(conversationId: string, assistantMessageId: string): string {
  return `${conversationId}:${assistantMessageId}`;
}

function pruneTurnPending(now = Date.now()): void {
  for (const [key, list] of turnPendingArtworks) {
    const fresh = list.filter((item) => now - item.createdAt < TURN_PENDING_TTL_MS);
    if (fresh.length === 0) turnPendingArtworks.delete(key);
    else if (fresh.length !== list.length) turnPendingArtworks.set(key, fresh);
  }
  while (turnPendingArtworks.size > TURN_PENDING_MAX_KEYS) {
    const oldest = turnPendingArtworks.keys().next().value;
    if (oldest === undefined) break;
    turnPendingArtworks.delete(oldest);
  }
}

function rememberTurnArtworks(
  conversationId: string | undefined,
  assistantMessageId: string | undefined,
  images: readonly ConversationGeneratedImage[],
): void {
  if (!conversationId || !assistantMessageId || images.length === 0) return;
  const key = turnKey(conversationId, assistantMessageId);
  const existing = turnPendingArtworks.get(key) ?? [];
  turnPendingArtworks.delete(key);
  turnPendingArtworks.set(key, [
    ...images.map((img) => ({ artworkId: img.artworkId, url: img.url, createdAt: img.createdAt })),
    ...existing,
  ]);
  pruneTurnPending();
}

/** 测试接缝:清空同轮窗口。 */
export function resetTurnPendingArtworksForTest(): void {
  turnPendingArtworks.clear();
}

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

async function resolveReferenceInputs(
  input: NormalizedGenerateImageToolInput,
  conversation: Conversation | null,
  ctx: GenerateImageCallContext,
): Promise<ReferenceResolution> {
  const fileIds: number[] = [];
  const payloads: ReferenceImagePayload[] = [];
  const addFileId = (id: number) => {
    if (!fileIds.includes(id)) fileIds.push(id);
  };

  if (input.workspaceImagePath) {
    try {
      payloads.push(readWorkspaceReferenceImage(conversation, input.workspaceImagePath));
    } catch (err) {
      return { ok: false, code: "WORKSPACE_IMAGE_ERROR", error: errorText(err) };
    }
  }

  const entries = collectConversationImages(conversation, {
    nodeId: ctx.messageNodeId,
    toolCallId: ctx.toolCallId,
  });
  // 同轮窗口:一旦写回部件即由索引接管,因此原地重试时它天然为空,不会误取锚点之后的产物。
  const conversationId = conversation?.id || ctx.conversationId || "";
  const materialized = materializedMessageImageUrls(conversation, ctx.assistantMessageId);
  const sameTurnPending =
    conversationId && ctx.assistantMessageId
      ? (turnPendingArtworks.get(turnKey(conversationId, ctx.assistantMessageId)) ?? []).filter(
          (img) => !materialized.has(img.url),
        )
      : [];

  const urls: string[] = [];
  const missing: string[] = [];
  for (const id of input.referenceImageIds) {
    const url =
      entries.find((entry) => entry.artworkId === id)?.url ??
      sameTurnPending.find((img) => img.artworkId === id)?.url;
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
    if (group.length === 0 && urls.length === 0 && fileIds.length === 0 && payloads.length === 0) {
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
    const resolved = await resolveReferenceImageInput(url, ctx.signal);
    if (resolved.kind === "stored") addFileId(resolved.fileId);
    else payloads.push(resolved.payload);
  }
  return { ok: true, fileIds, payloads };
}

function toolOutputEntries(
  payload: GenerateImageToolPayload,
  images: readonly ConversationGeneratedImage[],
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
        // 不存数字 fileId:备份恢复会重映射 URL,数字 id 会陈旧;作品句柄 artworkId 永久稳定。
        metadata: {
          // 仅供界面展示:回放给模型时跳过,杜绝高清 Base64 撑爆请求体或触发纯文本模型 400。
          uiOnlyImage: true,
          source: "generate_image",
          artworkId: img.artworkId,
          mime: img.mime,
          model: img.model,
          modelId: img.modelId,
          providerId: img.providerId,
          providerName: img.providerName,
          type: img.type,
          ...(img.aspectRatio ? { aspectRatio: img.aspectRatio } : {}),
          ...(typeof img.width === "number" ? { width: img.width } : {}),
          ...(typeof img.height === "number" ? { height: img.height } : {}),
          prompt: img.prompt,
          ...(img.revisedPrompt ? { revisedPrompt: img.revisedPrompt } : {}),
          createdAt: img.createdAt,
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
  const finish = (
    payload: GenerateImageToolPayload,
    images: ConversationGeneratedImage[] = [],
  ): GenerateImageOutcome => ({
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
  let referenceFileIds: number[] = [];
  let referencePayloads: ReferenceImagePayload[] = [];
  try {
    const resolved = await resolveReferenceInputs(input, conversation, ctx);
    if (!resolved.ok) return fail(resolved.code, resolved.error);
    referenceFileIds = resolved.fileIds;
    referencePayloads = resolved.payloads;
  } catch (err) {
    if (isAbortError(err, ctx.signal)) throw err;
    return fail("REFERENCE_IMAGE_NOT_FOUND", errorText(err));
  }

  let generated: ConversationGeneratedImage[];
  try {
    generated = await ImageService.generateForConversation({
      prompt,
      numberOfImages: 1,
      aspectRatio: input.aspectRatio,
      referenceFileIds,
      referencePayloads,
      overrideModelUuid: target.modelUuid,
      signal: ctx.signal,
    });
  } catch (err) {
    if (isAbortError(err, ctx.signal)) throw err;
    return fail("UPSTREAM_GENERATION_ERROR", errorText(err));
  }

  // 若等待落盘期间用户点击了停止或删除了当前会话,立即回收刚写出的 convimg-* 文件,绝不遗留孤儿。
  if (
    ctx.signal?.aborted ||
    (ctx.conversationId && !ctx.conversation && lookupConversation(ctx) === null && conversation !== null)
  ) {
    releaseUnreferencedFileIds(generated.map((img) => img.fileId));
    throw new DOMException("Generation stopped", "AbortError");
  }

  rememberTurnArtworks(conversation?.id || ctx.conversationId, ctx.assistantMessageId, generated);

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
      id: img.artworkId,
      ...(typeof img.width === "number" ? { width: img.width } : {}),
      ...(typeof img.height === "number" ? { height: img.height } : {}),
      ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
      ...(savedTo ? { saved_to: savedTo } : {}),
    });
  }

  if (ctx.signal?.aborted) {
    releaseUnreferencedFileIds(generated.map((img) => img.fileId));
    throw new DOMException("Generation stopped", "AbortError");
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
