// media/image-service.ts — 全应用统一图像生成、编辑与资产归档服务 (Single-Source ImageService)
//
// 设计职责（「一核双端」架构）：
// 1. 统一封装 14 方言生图与改图引擎，同时对「专业画板工作台 (/images)」与「主对话 / Agent 工具层」暴露标准化服务契约；
// 2. 严格落实模型解析优先级：
//    ① 调用方显式指定 (overrideModelUuid，如画板局部切换模型)
//    ② 【设置 → 模型 → 场景模型 → 图像生成】(settings.imageGenerationModelId，全局权威默认生图模型)
//    ③ 当前会话主对话模型智能兜底 (fallbackChatModelUuid / settings.chatModelId，仅在未配置场景生图模型且主模型自身具备生图能力时启用)；
// 3. 统一处理跨端图像资产实体化 (ensureAsset：本地已存文件 ID 零拷贝复用、data:image/ 内联解码落盘、外链 SSRF 安全拉取)；
// 4. 自动幂等归档主对话中原生直出或工具产出的图像至全局作品库 (generatedImages)，打通对话与专业画室的资产闭环。

import { existsSync, readFileSync } from "node:fs";
import type {
  Conversation,
  GeneratedImage,
  GeneratedImageOrigin,
  StoredFile,
} from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { findModel } from "../model-providers";
import { saveState, state } from "../persistence/json-store";
import {
  callImageGeneration,
  type CallImageGenerationInput,
  deleteGeneratedImagesById,
  type ImageFetchFn,
  importReferenceImageFromUrl,
  optimizeImagePrompt,
  type ResolvedImageModelTarget,
  resolveTargetImageModel,
  saveGeneratedImageBytes,
  sniffImageDimensions,
} from "./image-gen";

export type ImageServiceGenerateRequest = CallImageGenerationInput;

const LOCAL_FILE_URL_RE = /(?:^|https?:\/\/[^/]+)\/api\/files\/(\d+)\/content(?:\?.*)?$/i;

export function parseLocalStoredFileId(rawUrlOrId: string | number | null | undefined): number | null {
  if (typeof rawUrlOrId === "number" && Number.isFinite(rawUrlOrId) && rawUrlOrId > 0) {
    return Math.floor(rawUrlOrId);
  }
  const trimmed = String(rawUrlOrId ?? "").trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  const match = trimmed.match(LOCAL_FILE_URL_RE);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 将任意来源的图片引用（已落盘 fileId / `/api/files/{id}/content` / `data:image/...` / `https://...`）
 * 归一化为 `state.files` 中的真实 `StoredFile`：
 * - 已存在于 `state.files` 的本地文件直接零拷贝返回，绝不重复写盘；
 * - 对话内联 Base64 或公网直链经魔数嗅探与 SSRF 校验落盘后返回。
 */
export async function ensureStudioImageAsset(
  input: { fileId?: number | null; url?: string | null },
  signal?: AbortSignal,
  fetchImpl?: ImageFetchFn,
): Promise<StoredFile> {
  const candidateId =
    (typeof input.fileId === "number" && Number.isFinite(input.fileId) ? input.fileId : null) ??
    parseLocalStoredFileId(input.url);

  if (candidateId !== null) {
    const existing = state.files.find((f) => f.id === candidateId);
    if (!existing || !existsSync(existing.path)) {
      throw new Error(`目标图片文件 (#${candidateId}) 已不存在或已被清理`);
    }
    return existing;
  }

  const rawUrl = String(input.url ?? "").trim();
  if (!rawUrl) {
    throw new Error("未提供有效的图片地址或文件 ID");
  }
  return importReferenceImageFromUrl(rawUrl, signal, fetchImpl);
}

function extractPrecedingUserPrompt(conversation: Conversation, assistantMessageId: string): string {
  for (let i = 0; i < conversation.messages.length; i++) {
    const node = conversation.messages[i]!;
    const hasTarget = node.messages.some((m) => m.id === assistantMessageId);
    if (!hasTarget) continue;
    for (let j = i - 1; j >= 0; j--) {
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
  }
  return conversation.title?.trim() || "对话生成图像";
}

/**
 * 幂等归档主对话助手消息中产出的图像（Gemini 原生 inlineData / OpenAI Responses image_generation_call / 工具输出图）
 * 至全局 `state.generatedImages` 作品库：
 * - 若该 `(conversationId, messageId)` 已归档过相同图片则自动跳过；
 * - 若图片已是 `/api/files/{id}/content`（如工具落盘产物），直接关联该 `fileId` 登记元数据，零重复写盘；
 * - 若图片是流式内联 `data:image/...;base64,...`，解码落盘至 `files/` 并登记作品账本。
 */
export async function archiveChatConversationImages(
  conversation: Conversation,
  assistantMessageId: string,
): Promise<GeneratedImage[]> {
  let targetMessage: Conversation["messages"][number]["messages"][number] | undefined;
  let targetModelUuid: string | undefined;
  for (const node of conversation.messages) {
    const found = node.messages.find((m) => m.id === assistantMessageId);
    if (found) {
      targetMessage = found;
      targetModelUuid = found.modelId ?? undefined;
      break;
    }
  }
  if (!targetMessage || targetMessage.role !== "ASSISTANT") return [];

  const candidateUrls: string[] = [];
  for (const part of targetMessage.parts) {
    if (!isRecord(part)) continue;
    if (part.type === "image" && typeof part.url === "string" && part.url.trim()) {
      candidateUrls.push(part.url.trim());
    } else if (part.type === "tool" && Array.isArray(part.output)) {
      for (const out of part.output) {
        if (isRecord(out) && out.type === "image" && typeof out.url === "string" && out.url.trim()) {
          candidateUrls.push(out.url.trim());
        }
      }
    }
  }
  if (candidateUrls.length === 0) return [];

  const prompt = extractPrecedingUserPrompt(conversation, assistantMessageId);
  const picked = findModel(targetModelUuid || state.settings.chatModelId);
  const batchId = `chat-${conversation.id.slice(0, 8)}-${assistantMessageId.slice(0, 8)}`;
  const origin: GeneratedImageOrigin = {
    surface: "chat",
    conversationId: conversation.id,
    conversationTitle: conversation.title,
    messageId: assistantMessageId,
  };

  const archived: GeneratedImage[] = [];
  let stateMutated = false;

  for (const rawUrl of candidateUrls) {
    const localFileId = parseLocalStoredFileId(rawUrl);
    if (localFileId !== null) {
      const alreadyRecorded = state.generatedImages.some(
        (img) =>
          img.fileId === localFileId ||
          (img.origin?.conversationId === conversation.id &&
            img.origin?.messageId === assistantMessageId &&
            img.url === `/api/files/${localFileId}/content`),
      );
      if (alreadyRecorded) continue;
      const storedFile = state.files.find((f) => f.id === localFileId);
      if (!storedFile || !existsSync(storedFile.path)) continue;
      let dims: { width: number; height: number; mime: string } | null = null;
      try {
        dims = sniffImageDimensions(readFileSync(storedFile.path));
      } catch {
        dims = null;
      }
      const entry: GeneratedImage = {
        id: String(state.nextGeneratedImageId++),
        prompt,
        fileId: storedFile.id,
        url: `/api/files/${storedFile.id}/content`,
        fileName: storedFile.fileName,
        mime: dims?.mime ?? storedFile.mime ?? "image/png",
        model: picked.model.displayName || picked.model.modelId,
        modelId: picked.model.id,
        providerId: picked.provider?.id,
        providerName: picked.provider?.name,
        type: "image_generation",
        sourceFileIds: [],
        origin,
        batchId,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        createdAt: Date.now(),
      };
      state.generatedImages.unshift(entry);
      archived.push(entry);
      stateMutated = true;
      continue;
    }

    if (rawUrl.startsWith("data:image/")) {
      const dataMatch = rawUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
      if (!dataMatch) continue;
      const alreadyCountForMsg = state.generatedImages.filter(
        (img) =>
          img.origin?.conversationId === conversation.id &&
          img.origin?.messageId === assistantMessageId,
      ).length;
      if (alreadyCountForMsg >= candidateUrls.length) continue;
      const bytes = Buffer.from(dataMatch[2]!.replace(/\s+/g, ""), "base64");
      if (bytes.byteLength < 16) continue;
      const saved = await saveGeneratedImageBytes(bytes, dataMatch[1]!, prompt, {
        provider: picked.provider,
        model: picked.model,
        type: "image_generation",
        sourceFileIds: [],
        origin,
        batchId,
        params: {},
      });
      archived.push(saved);
    }
  }

  if (stateMutated) {
    saveState();
  }
  return archived;
}

export const ImageService = {
  resolveModel(options?: {
    overrideModelUuid?: string;
    fallbackChatModelUuid?: string;
    ephemeralTest?: boolean;
  }): ResolvedImageModelTarget | null {
    return resolveTargetImageModel(options);
  },

  generate(request: ImageServiceGenerateRequest): Promise<GeneratedImage[]> {
    return callImageGeneration(request);
  },

  ensureAsset: ensureStudioImageAsset,
  archiveChatImages: archiveChatConversationImages,
  optimizePrompt: optimizeImagePrompt,
  deleteByIds: deleteGeneratedImagesById,
} as const;
