// media/image-service.ts — 全应用统一图像服务门面 (Single-Source ImageService)
//
// 「一擎双域」:同一套 14 方言协议内核,按归属拆成两个互不写对方账本的域——
// 1. 画室域 generateStudio:/images 专业画板产物,独占 state.generatedImages(500 张上限);
// 2. 会话域 generateForConversation:generate_image 工具产物,只落独立 StoredFile,
//    归属与生命周期完全跟随会话消息(删会话/删消息/截断即回收),作品库仅做只读投影。
// 跨域流转只有一条单向路:cloneAssetForStudio 物理复制一份全新文件进画室(Copy-on-Edit),零共享 fileId。
//
// 模型解析优先级(resolveModel):
//   ① 调用方显式指定 overrideModelUuid → ② 设置「场景模型 → 图像生成」→ ③ 具备生图能力的会话主模型兜底。

import { existsSync, readFileSync } from "node:fs";
import { safeDataFilePath } from "../files";
import type { GeneratedImage, StoredFile } from "../foundation/types";
import { state } from "../persistence/json-store";
import {
  callImageGeneration,
  type CallImageGenerationInput,
  type ConversationGeneratedImage,
  type ConversationImageGenerationInput,
  deleteGeneratedImagesById,
  generateConversationImages,
  type ImageFetchFn,
  importReferenceImageFromUrl,
  optimizeImagePrompt,
  readReferenceImageFromUrl,
  type ReferenceImagePayload,
  type ResolvedImageModelTarget,
  resolveTargetImageModel,
  sniffImageDimensions,
  writeOwnedImageFile,
} from "./image-gen";

const LOCAL_FILE_URL_RE = /(?:^|https?:\/\/[^/]+)\/api\/files\/(\d+)\/content(?:\?.*)?$/i;
const LOCAL_PATH_URL_RE = /(?:^|https?:\/\/[^/]+)\/api\/files\/path\/([^?#]+)/i;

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

async function cloneLocalBytes(sourcePath: string, fallbackMime: string): Promise<StoredFile> {
  const bytes = readFileSync(sourcePath);
  const sniffed = sniffImageDimensions(bytes);
  if (!sniffed) {
    throw new Error("目标文件不是受支持的有效图片格式 (PNG / JPEG / WebP / GIF)");
  }
  return (await writeOwnedImageFile(bytes, sniffed.mime || fallbackMime, "studioref")).file;
}

/**
 * Copy-on-Edit:把任意来源的图片(本地 fileId / `/api/files/{id}/content` / `/api/files/path/...` /
 * `data:image/...` / `https://...`)物理复制为一份**全新独立**的 StoredFile 交给画室当参考底图。
 * 源文件与副本互不持有——此后删原会话不影响画室,删画室作品也不影响原会话。
 */
export async function cloneImageAssetForStudio(
  input: { fileId?: number | null; url?: string | null },
  signal?: AbortSignal,
  fetchImpl?: ImageFetchFn,
): Promise<StoredFile> {
  const candidateId =
    (typeof input.fileId === "number" && Number.isFinite(input.fileId) && input.fileId > 0 ? input.fileId : null) ??
    parseLocalStoredFileId(input.url);

  if (candidateId !== null) {
    const existing = state.files.find((f) => f.id === candidateId);
    if (!existing || !existsSync(existing.path)) {
      throw new Error(`目标图片文件 (#${candidateId}) 已不存在或已被清理`);
    }
    return cloneLocalBytes(existing.path, existing.mime || "image/png");
  }

  const rawUrl = String(input.url ?? "").trim();
  if (!rawUrl) {
    throw new Error("未提供有效的图片地址或文件 ID");
  }
  const pathMatch = rawUrl.match(LOCAL_PATH_URL_RE);
  if (pathMatch) {
    const target = safeDataFilePath(pathMatch[1]!);
    if (!target) throw new Error("目标图片文件已不存在或已被清理");
    return cloneLocalBytes(target, "image/png");
  }
  // data:image/ 与公网直链本就会落盘为全新文件(带 SSRF 校验与魔数嗅探)。
  return importReferenceImageFromUrl(rawUrl, signal, fetchImpl);
}

export type ResolvedReferenceImageInput =
  | { kind: "stored"; fileId: number }
  | { kind: "payload"; payload: ReferenceImagePayload };

/**
 * 生图「输入」参考图解析(只读用途,零 state.files 污染):
 * - 本地 `/api/files/{id}/content` 零拷贝返回现有 fileId;
 * - 其余来源(`/api/files/path/...`、data:image/、公网直链)直接在内存中读取/校验字节,不写临时文件、不触发全库 GC。
 */
export async function resolveReferenceImageInput(
  rawUrl: string,
  signal?: AbortSignal,
  fetchImpl?: ImageFetchFn,
): Promise<ResolvedReferenceImageInput> {
  const localId = parseLocalStoredFileId(rawUrl);
  if (localId !== null) {
    const existing = state.files.find((f) => f.id === localId);
    if (!existing || !existsSync(existing.path)) {
      throw new Error(`Reference image file #${localId} no longer exists.`);
    }
    return { kind: "stored", fileId: existing.id };
  }
  const trimmed = String(rawUrl ?? "").trim();
  const pathMatch = trimmed.match(LOCAL_PATH_URL_RE);
  if (pathMatch) {
    const target = safeDataFilePath(pathMatch[1]!);
    if (!target) throw new Error("目标图片文件已不存在或已被清理");
    const bytes = readFileSync(target);
    const sniffed = sniffImageDimensions(bytes);
    if (!sniffed) throw new Error("目标文件不是受支持的有效图片格式 (PNG / JPEG / WebP / GIF)");
    return { kind: "payload", payload: { bytes, mime: sniffed.mime } };
  }
  return {
    kind: "payload",
    payload: await readReferenceImageFromUrl(trimmed, signal, fetchImpl),
  };
}

export const ImageService = {
  resolveModel(options?: {
    overrideModelUuid?: string;
    fallbackChatModelUuid?: string;
  }): ResolvedImageModelTarget | null {
    return resolveTargetImageModel(options);
  },

  /** 画室域:产物写入 state.generatedImages。 */
  generateStudio(request: CallImageGenerationInput): Promise<GeneratedImage[]> {
    return callImageGeneration(request);
  },

  /** 会话域:产物只落独立文件,不进画室账本。 */
  generateForConversation(request: ConversationImageGenerationInput): Promise<ConversationGeneratedImage[]> {
    return generateConversationImages(request);
  },

  cloneAssetForStudio: cloneImageAssetForStudio,
  optimizePrompt: optimizeImagePrompt,
  deleteByIds: deleteGeneratedImagesById,
} as const;
