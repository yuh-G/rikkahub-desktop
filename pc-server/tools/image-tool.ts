// tools/image-tool.ts — 双引擎共享对话生图工具 (generate_image) 执行器
//
// 职责：
// 1. 严格经单源 ImageService 解析目标生图模型（场景默认 imageGenerationModelId → 主模型能力兜底 fallbackChatModelUuid）；
// 2. 未配置任何可用生图模型时走 0ms 非阻塞结构化软跳过 (status: "skipped")，绝不挂起审批、绝不中断主模型回复流；
// 3. 支持多轮参考图完整寻址：
//    - `latest_user_image`: 回溯当前/历史轮用户上传的一张或多张附图（兼容纯文本主模型 + OCR/无 OCR 占位）；
//    - `latest_generated_image`: 回溯最近一次生成图（含同轮连续双调工具的内存作品库兜底）；
//    - `reference_file_ids`: 多轮多次生图后精确指定修改第 N 轮的某张历史生成图（带当前会话归属防越权校验）；
//    - `workspace_image_path`: 工作区模式下安全读取工作区目录内的现有图片作为参考图（realpath 边界防逃逸）；
// 4. 工作区会话出图成功后额外在结构化 JSON 中附带 `local_file_path`，便于编码 Agent 直接将图片拷入工程目录；
// 5. 生成成功的图片 UI 条目携带 `uiOnlyImage: true`，杜绝多轮回放时多张高清 Base64 图撑爆请求体或触发纯文本模型 400。

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import type {
  Assistant,
  Conversation,
  GeneratedImage,
  JsonValue,
  StoredFile,
  ToolOutputEntry,
} from "../foundation/types";
import type { ToolContext, ToolResult } from "../inference-engine/events";
import { getConversation } from "../conversations";
import { filesDir } from "../foundation/paths";
import { extensionFromMime, isRecord } from "../foundation/utils";
import { sniffImageDimensions } from "../media/image-gen";
import { ImageService, parseLocalStoredFileId } from "../media/image-service";
import { saveState, state } from "../persistence/json-store";
import { getWorkspace } from "../workspace";
import { isLexicallyOutsideRoot, lexicalWorkspaceCwd } from "../workspace/approval";
import {
  type GenerateImageFailureCode,
  type GenerateImageSourceMode,
  type GenerateImageToolAspectRatio,
  type GenerateImageToolPayload,
  buildGenerateImageFailedPayload,
  buildGenerateImageSkippedPayload,
  buildGenerateImageSucceededPayload,
  parseGenerateImageToolInput,
} from "./generate-image-contract";

const MAX_WORKSPACE_REF_IMAGE_BYTES = 20 * 1024 * 1024;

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
 * 收集属于本会话的合法文件 ID 集合（防止外部网页提示词注入诱导模型跨会话越权读取其他私密会话的 file_id）。
 */
function collectAuthorizedConversationFileIds(
  conversation: Conversation | null | undefined,
  conversationId?: string,
  upToNodeId?: string,
): Set<number> {
  const allowed = new Set<number>();
  const cid = conversation?.id || conversationId || "";
  if (cid) {
    for (const img of state.generatedImages) {
      if (img.origin?.conversationId === cid && typeof img.fileId === "number" && img.fileId > 0) {
        allowed.add(img.fileId);
      }
    }
  }
  if (!conversation || !Array.isArray(conversation.messages)) return allowed;

  let endIndex = conversation.messages.length - 1;
  if (upToNodeId) {
    const idx = conversation.messages.findIndex((n) => n.id === upToNodeId);
    if (idx >= 0) endIndex = idx;
  }

  for (let i = 0; i <= endIndex; i++) {
    const node = conversation.messages[i];
    if (!node) continue;
    for (const msg of node.messages) {
      for (const part of msg.parts) {
        if (!isRecord(part)) continue;
        if (part.type === "image" && typeof part.url === "string") {
          const fid = parseLocalStoredFileId(part.url);
          if (fid !== null) allowed.add(fid);
        } else if (part.type === "tool" && Array.isArray(part.output)) {
          for (const out of part.output) {
            if (isRecord(out) && out.type === "image" && typeof out.url === "string") {
              const fid = parseLocalStoredFileId(out.url);
              if (fid !== null) allowed.add(fid);
            }
          }
        }
      }
    }
  }
  return allowed;
}

async function importWorkspaceReferenceImageFileId(
  conversation: Conversation | null | undefined,
  rawWorkspacePath: string,
): Promise<number> {
  if (!conversation?.workspaceId) {
    throw new Error(
      "Parameter 'workspace_image_path' is only supported in Workspace conversations. Ask the user to attach the image directly in chat.",
    );
  }
  const workspace = getWorkspace(conversation.workspaceId);
  if (!workspace || !workspace.root || !existsSync(workspace.root)) {
    throw new Error("The bound workspace directory is unavailable.");
  }

  const cwd = lexicalWorkspaceCwd(workspace.root, conversation.workspaceCwd);
  const lexicalTarget = isAbsolute(rawWorkspacePath)
    ? resolve(rawWorkspacePath)
    : resolve(cwd, rawWorkspacePath);

  if (isLexicallyOutsideRoot(lexicalTarget, workspace.root)) {
    throw new Error(`Reference image path '${rawWorkspacePath}' is outside the workspace root.`);
  }
  if (!existsSync(lexicalTarget)) {
    throw new Error(`Workspace image file not found: '${rawWorkspacePath}'.`);
  }

  const realRoot = realpathSync(workspace.root);
  const realTarget = realpathSync(lexicalTarget);
  if (isLexicallyOutsideRoot(realTarget, realRoot)) {
    throw new Error(`Reference image symlink '${rawWorkspacePath}' resolves outside the workspace root.`);
  }

  const st = statSync(realTarget);
  if (!st.isFile()) {
    throw new Error(`Workspace path '${rawWorkspacePath}' is not a regular file.`);
  }
  if (st.size <= 0 || st.size > MAX_WORKSPACE_REF_IMAGE_BYTES) {
    throw new Error(`Workspace image '${rawWorkspacePath}' exceeds the 20MB limit or is empty.`);
  }

  const bytes = readFileSync(realTarget);
  const sniffed = sniffImageDimensions(bytes);
  if (!sniffed) {
    throw new Error(
      `Workspace file '${rawWorkspacePath}' is not a supported raster image (PNG / JPEG / WebP / GIF).`,
    );
  }

  mkdirSync(filesDir, { recursive: true });
  const fileId = state.nextFileId++;
  const safeBase = basename(realTarget).replace(/[^a-zA-Z0-9._-]/g, "_") || "workspace-ref";
  const ext = extensionFromMime(sniffed.mime) || ".png";
  const fileName = `wsref-${Date.now()}-${fileId}-${safeBase.endsWith(ext) ? safeBase : `${safeBase}${ext}`}`;
  const destPath = join(filesDir, fileName);
  await Bun.write(destPath, bytes);
  const stored: StoredFile = {
    id: fileId,
    path: destPath,
    fileName,
    mime: sniffed.mime,
    size: statSync(destPath).size,
  };
  state.files.push(stored);
  saveState();
  return fileId;
}

/**
 * 按会话上下文回溯参考图并实体化为 `state.files` 中的文件 ID 列表。
 * `upToNodeId` 支持原地补画/重试或历史分支重生成时仅回溯该消息节点及之前的历史，不误读后续轮次新发图片。
 */
export async function resolveConversationReferenceFileIds(
  conversation: Conversation | null | undefined,
  sourceMode: GenerateImageSourceMode,
  options?: {
    conversationId?: string;
    explicitReferenceFileIds?: readonly number[];
    workspaceImagePath?: string;
    upToNodeId?: string;
    excludeToolCallId?: string;
    signal?: AbortSignal;
  },
): Promise<
  | { ok: true; fileIds: number[] }
  | { ok: false; code: GenerateImageFailureCode; error: string }
> {
  const fileIds: number[] = [];

  // 1. 工作区本地文件参考图（如 assets/logo.png）
  if (options?.workspaceImagePath) {
    try {
      const wsFileId = await importWorkspaceReferenceImageFileId(
        conversation,
        options.workspaceImagePath,
      );
      fileIds.push(wsFileId);
    } catch (err) {
      return {
        ok: false,
        code: "WORKSPACE_IMAGE_ERROR",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 2. 显式指定的历史生成图/会话附图 file_id（多轮多次生图后回头修改第 1 张旧图）
  if (options?.explicitReferenceFileIds && options.explicitReferenceFileIds.length > 0) {
    const authorized = collectAuthorizedConversationFileIds(
      conversation,
      options.conversationId,
      options.upToNodeId,
    );
    for (const candidateId of options.explicitReferenceFileIds) {
      if (!authorized.has(candidateId)) continue;
      const stored = state.files.find((f) => f.id === candidateId && existsSync(f.path));
      if (stored && !fileIds.includes(stored.id)) {
        fileIds.push(stored.id);
      }
    }
    if (fileIds.length === 0 && (!sourceMode || sourceMode === "none")) {
      return {
        ok: false,
        code: "REFERENCE_IMAGE_NOT_FOUND",
        error:
          "The specified reference_file_ids were not found in this conversation (or their files were deleted).",
      };
    }
  }

  if (!sourceMode || sourceMode === "none") {
    return { ok: true, fileIds };
  }

  const hasMessages = Boolean(
    conversation && Array.isArray(conversation.messages) && conversation.messages.length > 0,
  );
  let endIndex = hasMessages ? conversation!.messages.length - 1 : -1;
  if (hasMessages && options?.upToNodeId) {
    const idx = conversation!.messages.findIndex((n) => n.id === options.upToNodeId);
    if (idx >= 0) endIndex = idx;
  }

  const findLatestUserUrls = (): string[] => {
    if (!hasMessages) return [];
    for (let i = endIndex; i >= 0; i--) {
      const node = conversation!.messages[i];
      if (!node) continue;
      const msg = node.messages[node.selectIndex] ?? node.messages[0];
      if (!msg || msg.role !== "USER") continue;
      const urls = extractUserImageUrlsFromMessage(msg.parts);
      if (urls.length > 0) return urls;
    }
    return [];
  };

  const findLatestGeneratedUrls = (): string[] => {
    if (hasMessages) {
      for (let i = endIndex; i >= 0; i--) {
        const node = conversation!.messages[i];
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
    }
    // 同轮连续两次调用 generate_image 时的进程内作品账本兜底（消除子进程事件桥异步落点微小窗口）
    const cid = conversation?.id || options?.conversationId || "";
    if (cid) {
      const latestInLedger = state.generatedImages.find(
        (img) =>
          img.origin?.conversationId === cid &&
          typeof img.fileId === "number" &&
          state.files.some((f) => f.id === img.fileId && existsSync(f.path)),
      );
      if (latestInLedger) return [latestInLedger.url];
    }
    return [];
  };

  let targetUrls: string[] = [];
  if (sourceMode === "latest_user_image") {
    targetUrls = findLatestUserUrls();
    if (targetUrls.length === 0 && fileIds.length === 0) {
      return {
        ok: false,
        code: "REFERENCE_IMAGE_NOT_FOUND",
        error: "No user-attached image was found in this conversation.",
      };
    }
  } else if (sourceMode === "latest_generated_image") {
    targetUrls = findLatestGeneratedUrls();
    if (targetUrls.length === 0) {
      // 第一轮误传 latest_generated_image 时先尝试回退用户附图，再无则平滑退化为文生图
      targetUrls = findLatestUserUrls();
    }
  }

  for (const url of targetUrls) {
    const stored = await ImageService.ensureAsset({ url }, options?.signal);
    if (!fileIds.includes(stored.id)) {
      fileIds.push(stored.id);
    }
  }
  return { ok: true, fileIds };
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

function lookupConversationSafe(
  explicitConv: Conversation | null | undefined,
  conversationId?: string,
): Conversation | null {
  if (explicitConv) return explicitConv;
  if (!conversationId) return null;
  try {
    return getConversation(conversationId) ?? null;
  } catch {
    return null;
  }
}

export async function executeGenerateImageCore(options: {
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
  explicitReferenceFileIds?: readonly number[];
  workspaceImagePath?: string;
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

  const needsConversationLookup =
    options.sourceImage !== "none" ||
    Boolean(options.explicitReferenceFileIds?.length) ||
    Boolean(options.workspaceImagePath) ||
    Boolean(options.conversationId);
  const conv = needsConversationLookup
    ? lookupConversationSafe(options.conversation, options.conversationId)
    : null;

  let referenceFileIds: number[] = [];
  if (
    options.sourceImage !== "none" ||
    Boolean(options.explicitReferenceFileIds?.length) ||
    Boolean(options.workspaceImagePath)
  ) {
    try {
      const refOutcome = await resolveConversationReferenceFileIds(conv, options.sourceImage, {
        conversationId: options.conversationId,
        explicitReferenceFileIds: options.explicitReferenceFileIds,
        workspaceImagePath: options.workspaceImagePath,
        upToNodeId: options.messageNodeId,
        excludeToolCallId: options.toolCallId,
        signal: options.signal,
      });
      if (!refOutcome.ok) {
        const failed = buildGenerateImageFailedPayload({
          code: refOutcome.code,
          error: refOutcome.error,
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

    const includeWorkspaceLocalPath = Boolean(conv?.workspaceId);
    const first = generated[0];
    const succeeded = buildGenerateImageSucceededPayload({
      model: first?.model || resolvedTarget.model.displayName || resolvedTarget.model.modelId,
      provider: first?.providerName || resolvedTarget.provider.name,
      aspectRatio: options.aspectRatio,
      sourceImage: options.sourceImage,
      images: generated.map((img) => {
        const storedFile = includeWorkspaceLocalPath
          ? state.files.find((f) => f.id === img.fileId)
          : undefined;
        return {
          id: img.id,
          file_id: img.fileId,
          ...(typeof img.width === "number" ? { width: img.width } : {}),
          ...(typeof img.height === "number" ? { height: img.height } : {}),
          ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
          ...(storedFile?.path ? { local_file_path: storedFile.path } : {}),
        };
      }),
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
    explicitReferenceFileIds: normalized.referenceFileIds,
    workspaceImagePath: normalized.workspaceImagePath,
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
