// media/image-gen.ts — 多协议图像生成工作室引擎
// 职责：
// 1. 跨供应商多方言生图与多参考图编辑（Gemini Native :generateContent / Imagen :predict / OpenRouter 双轨 /
//    OpenAI GPT-Image & DALL·E 3 & DALL·E 2 / xAI Grok / 火山 Seedream / 硅基流动 / 智谱 CogView / 阿里百炼 / 通用兼容网关）；
// 2. 自动并发拆单聚合（对单次仅产 1 张的端点按用户所选张数并发请求）、像素头嗅探真实宽高、拦截空响应与安全过滤原因；
// 3. 创作主题会话（ImageCreationSession）维护、引用计数安全删图（防误删会话/跨图共享参考图，同时杜绝超出上限截断导致磁盘泄漏）、
//    带 SSRF 防护的外链参考图导入与 AI 绘画提示词润色。

import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bumpAnalyticsImgCount } from "../app-config/analytics";
import { addLog } from "../api/logs";
import { isPrivateOrReservedIp, normalizePublicFaviconDomain } from "../assets/favicons";
import { fetchAuxiliaryText, modelExists } from "../conversations/auxiliary";
import { generatedImageFileIds, releaseUnreferencedFileIds } from "../files/live-refs";
import { warmImageCachesAsync } from "../files/image-cache";
import { fetchWithTimeout } from "../foundation/net";
import { filesDir } from "../foundation/paths";
import type {
  GeneratedImage,
  GeneratedImageOrigin,
  ImageCreationSession,
  JsonValue,
  Model,
  Provider,
  StoredFile,
} from "../foundation/types";
import { id } from "../foundation/utils";
import { hostOfProvider } from "../inference-engine/message-builder";
import {
  applyModelCustomBody,
  applyModelRequestHeaders,
  customBodyEntriesForForm,
  customFormValue,
  findModel,
  jsonBody,
  textBody,
} from "../model-providers";
import { resolveProviderAuthForProvider } from "../model-providers/auth";
import { saveState, state } from "../persistence/json-store";
import {
  type ImageBackgroundOption,
  type ImageGenerationParams,
  type ImageOutputFormat,
  type ImageProtocolDialect,
  type ImageQualityOption,
  type ImageResolutionTier,
  type ImageModelPickSource,
  type ImageStyleOption,
  isMultimodalChatImageModelId,
  normalizeImageAspectRatio,
  parseProviderHostname,
  pickImageGenerationModel,
  resolveDialectPixelSize,
  resolveImageModelCapability,
  sanitizeParamsForCapability,
} from "./image-capabilities";

const IMAGE_GEN_TIMEOUT_MS = 300_000;
const MAX_GENERATED_IMAGES = 500;
const MAX_IMPORT_IMAGE_BYTES = 20 * 1024 * 1024;

export type ImageFetchFn = (
  url: string,
  options?: RequestInit & { timeoutMs?: number },
) => Promise<Response>;

// Grok 生图不支持 size 参数(x.ai images API 只认默认尺寸或 aspect_ratio,带 size 即 400)。
export function isGrokImageHost(base: string, modelId: string): boolean {
  const host = hostOfProvider({ baseUrl: base } as Provider).toLowerCase();
  return host === "x.ai" || host.endsWith(".x.ai") || modelId.toLowerCase().includes("grok");
}

export function wantsImageSize(size: string): boolean {
  return size.trim() !== "" && size.toLowerCase() !== "auto";
}

export function isOpenRouterImageHost(base: string): boolean {
  return hostOfProvider({ baseUrl: base } as Provider).toLowerCase() === "openrouter.ai";
}

export function openRouterImageEditBody(input: {
  modelId: string;
  prompt: string;
  count: number;
  size: string;
  seed?: number;
  references: { data: Buffer; mime: string }[];
}): Record<string, JsonValue> {
  const body: Record<string, JsonValue> = {
    model: input.modelId,
    prompt: input.prompt,
    n: input.count,
  };
  if (wantsImageSize(input.size) && !isGrokImageHost("", input.modelId)) {
    body.size = input.size;
  }
  if (typeof input.seed === "number" && Number.isFinite(input.seed)) {
    body.seed = Math.floor(input.seed);
  }
  body.input_references = input.references.map((ref) => ({
    type: "image_url",
    image_url: {
      url: `data:${ref.mime || "image/png"};base64,${ref.data.toString("base64")}`,
    },
  }));
  return body;
}

function imageFileExtension(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  if (lower.includes("svg")) return ".svg";
  return ".png";
}

function imageFormatToMime(format: string | undefined): string {
  const f = (format ?? "").toLowerCase();
  if (f === "jpg" || f === "jpeg" || f === "image/jpeg") return "image/jpeg";
  if (f === "webp" || f === "image/webp") return "image/webp";
  if (f === "gif" || f === "image/gif") return "image/gif";
  if (f === "svg" || f === "image/svg+xml") return "image/svg+xml";
  return "image/png";
}

/**
 * 零依赖字节级图像尺寸与格式嗅探（PNG / WebP VP8·VP8L·VP8X / JPEG SOF / GIF）：
 * 生成图落盘前以 ~0.01ms 提取真实物理像素宽高，供画廊等比排版与详情检查器展示。
 */
export function sniffImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number; mime: string } | null {
  if (bytes.byteLength < 10) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR @ 16..24
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height, mime: "image/png" };
  }

  // GIF: "GIF87a" / "GIF89a"
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    const width = bytes[6]! | (bytes[7]! << 8);
    const height = bytes[8]! | (bytes[9]! << 8);
    if (width > 0 && height > 0) return { width, height, mime: "image/gif" };
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8 " && bytes.byteLength >= 30) {
      const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
      const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, mime: "image/webp" };
    } else if (chunk === "VP8L" && bytes.byteLength >= 25) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height, mime: "image/webp" };
    } else if (chunk === "VP8X" && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height, mime: "image/webp" };
    }
  }

  // JPEG: FF D8 ... SOF markers (C0..CF except C4, C8, CC)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1]!;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
      if (segLen < 2) break;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc &&
        offset + 8 < bytes.byteLength
      ) {
        const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
        if (width > 0 && height > 0) return { width, height, mime: "image/jpeg" };
      }
      offset += 2 + segLen;
    }
  }

  return null;
}

interface ParsedRawImage {
  bytes: Buffer;
  mime: string;
  revisedPrompt?: string;
}

export async function decodeDataUriOrRemoteUrl(
  rawUrl: string,
  defaultFormat: string,
  fetchFn: ImageFetchFn,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mime: string } | null> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const dataMatch = trimmed.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/i);
  if (dataMatch) {
    const bytes = Buffer.from(dataMatch[2]!.replace(/\s+/g, ""), "base64");
    const sniffed = sniffImageDimensions(bytes);
    return {
      bytes,
      mime: sniffed?.mime ?? imageFormatToMime(dataMatch[1] || defaultFormat),
    };
  }
  if (!/^https?:\/\//i.test(trimmed)) return null;
  const dlResp = await fetchFn(trimmed, { timeoutMs: 120_000, signal });
  if (!dlResp.ok) throw new Error(`下载生成图片失败: HTTP ${dlResp.status}`);
  const bytes = Buffer.from(await dlResp.arrayBuffer());
  const sniffed = sniffImageDimensions(bytes);
  const headerMime = dlResp.headers.get("content-type")?.split(";")[0]?.trim();
  return {
    bytes,
    mime: sniffed?.mime ?? (headerMime && headerMime.startsWith("image/") ? headerMime : imageFormatToMime(defaultFormat)),
  };
}

async function parseImageDataItem(
  item: Record<string, JsonValue> | string | undefined,
  defaultFormat: string,
  fetchFn: ImageFetchFn,
  signal?: AbortSignal,
): Promise<ParsedRawImage | null> {
  if (!item) return null;
  if (typeof item === "string") {
    const decoded = await decodeDataUriOrRemoteUrl(item, defaultFormat, fetchFn, signal);
    return decoded ? { ...decoded } : null;
  }
  if (typeof item !== "object") return null;

  const revisedPrompt =
    typeof item.revised_prompt === "string" && item.revised_prompt.trim()
      ? item.revised_prompt.trim()
      : undefined;

  const b64 = String(item.b64_json ?? item.base64 ?? item.image_base64 ?? "").trim();
  if (b64) {
    const decodedFromUri = b64.startsWith("data:")
      ? await decodeDataUriOrRemoteUrl(b64, defaultFormat, fetchFn, signal)
      : null;
    if (decodedFromUri) return { ...decodedFromUri, ...(revisedPrompt ? { revisedPrompt } : {}) };
    const bytes = Buffer.from(b64, "base64");
    const sniffed = sniffImageDimensions(bytes);
    const format =
      typeof item.output_format === "string"
        ? item.output_format
        : typeof item.media_type === "string"
          ? item.media_type
          : defaultFormat;
    return {
      bytes,
      mime: sniffed?.mime ?? imageFormatToMime(format),
      ...(revisedPrompt ? { revisedPrompt } : {}),
    };
  }

  const nestedImageUrl =
    item.image_url && typeof item.image_url === "object"
      ? String((item.image_url as { url?: unknown }).url ?? "")
      : typeof item.image_url === "string"
        ? item.image_url
        : "";
  const url = String(item.url ?? item.image ?? nestedImageUrl ?? "").trim();
  if (!url) return null;
  const decoded = await decodeDataUriOrRemoteUrl(url, defaultFormat, fetchFn, signal);
  return decoded ? { ...decoded, ...(revisedPrompt ? { revisedPrompt } : {}) } : null;
}

/** 删除画室作品(只作用于 state.generatedImages),其独占文件交由单源引用裁决回收。 */
export function deleteGeneratedImagesById(ids: string[]): number {
  const idSet = new Set(ids.map(String));
  const targets = state.generatedImages.filter((image) => idSet.has(image.id));
  if (targets.length === 0) return 0;
  state.generatedImages = state.generatedImages.filter((image) => !idSet.has(image.id));
  const released = releaseUnreferencedFileIds(targets.flatMap(generatedImageFileIds));
  if (released === 0) saveState();
  return targets.length;
}

export function deriveImageSessionTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  const compact = firstLine.replace(/\s+/g, " ");
  if (!compact) return "新建创作";
  const chars = Array.from(compact);
  return chars.length > 28 ? `${chars.slice(0, 28).join("")}…` : compact;
}

export function upsertImageSession(input: {
  id?: string;
  title?: string;
  promptForTitle?: string;
}): ImageCreationSession {
  const now = Date.now();
  const list = Array.isArray(state.imageSessions) ? state.imageSessions : [];
  const targetId = String(input.id ?? "").trim() || id();
  const existingIdx = list.findIndex((item) => item.id === targetId);

  if (existingIdx >= 0) {
    const existing = list[existingIdx]!;
    const explicitTitle = typeof input.title === "string" ? input.title.trim() : "";
    const autoTitle =
      !explicitTitle &&
      input.promptForTitle &&
      (!existing.title || existing.title === "新建创作" || existing.title === "New Creation")
        ? deriveImageSessionTitle(input.promptForTitle)
        : "";
    const updated: ImageCreationSession = {
      ...existing,
      title: explicitTitle || autoTitle || existing.title,
      updatedAt: now,
    };
    const nextList = [updated, ...list.filter((_, idx) => idx !== existingIdx)];
    state.imageSessions = nextList;
    saveState();
    return updated;
  }

  const created: ImageCreationSession = {
    id: targetId,
    title:
      (typeof input.title === "string" && input.title.trim()) ||
      (input.promptForTitle ? deriveImageSessionTitle(input.promptForTitle) : "新建创作"),
    createdAt: now,
    updatedAt: now,
  };
  state.imageSessions = [created, ...list];
  saveState();
  return created;
}

export function deleteImageSession(
  sessionId: string,
  deleteImages = true,
): { deletedSession: boolean; deletedImages: number } {
  const targetId = sessionId.trim();
  if (!targetId) return { deletedSession: false, deletedImages: 0 };
  const list = Array.isArray(state.imageSessions) ? state.imageSessions : [];
  const existed = list.some((s) => s.id === targetId);
  state.imageSessions = list.filter((s) => s.id !== targetId);

  let deletedImages = 0;
  if (deleteImages) {
    const sessionImageIds = state.generatedImages
      .filter((img) => img.sessionId === targetId)
      .map((img) => img.id);
    if (sessionImageIds.length > 0) {
      deletedImages = deleteGeneratedImagesById(sessionImageIds);
    }
  }
  if (existed && deletedImages === 0) {
    saveState();
  }
  return { deletedSession: existed, deletedImages };
}

export interface SaveGeneratedImageMeta {
  provider: Provider;
  model: Model;
  type: GeneratedImage["type"];
  sourceFileIds: number[];
  maskFileId?: number | null;
  parentImageId?: string;
  origin?: GeneratedImageOrigin;
  sessionId?: string;
  batchId?: string;
  params: ImageGenerationParams;
  revisedPrompt?: string;
}

export async function saveGeneratedImageBytes(
  bytes: Buffer,
  rawMime: string,
  prompt: string,
  meta: SaveGeneratedImageMeta,
): Promise<GeneratedImage> {
  mkdirSync(filesDir, { recursive: true });
  const sniffed = sniffImageDimensions(bytes);
  const mime = sniffed?.mime ?? rawMime;
  const fileId = state.nextFileId++;
  const fileName = `generated-${Date.now()}-${fileId}${imageFileExtension(mime)}`;
  const target = join(filesDir, fileName);
  await Bun.write(target, bytes);
  const fileEntry: StoredFile = {
    id: fileId,
    path: target,
    fileName,
    mime,
    size: statSync(target).size,
  };
  state.files.push(fileEntry);
  warmImageCachesAsync(fileEntry);

  const generated: GeneratedImage = {
    id: String(state.nextGeneratedImageId++),
    prompt,
    fileId,
    url: `/api/files/${fileId}/content`,
    fileName,
    mime,
    model: meta.model.displayName || meta.model.modelId,
    modelId: meta.model.id,
    providerId: meta.provider.id,
    providerName: meta.provider.name,
    type: meta.type,
    sourceFileIds: meta.sourceFileIds,
    sourcePaths: meta.sourceFileIds.length ? meta.sourceFileIds.join(",") : "",
    ...(meta.maskFileId ? { maskFileId: meta.maskFileId } : {}),
    ...(meta.parentImageId ? { parentImageId: meta.parentImageId } : {}),
    ...(meta.origin ? { origin: meta.origin } : {}),
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    ...(meta.batchId ? { batchId: meta.batchId } : {}),
    ...(meta.params.aspectRatio ? { aspectRatio: meta.params.aspectRatio } : {}),
    ...(meta.params.resolution ? { resolution: meta.params.resolution } : {}),
    ...(sniffed ? { width: sniffed.width, height: sniffed.height } : {}),
    ...(meta.params.quality ? { quality: meta.params.quality } : {}),
    ...(meta.params.background ? { background: meta.params.background } : {}),
    ...(meta.params.style ? { style: meta.params.style } : {}),
    ...(meta.params.negativePrompt ? { negativePrompt: meta.params.negativePrompt } : {}),
    ...(meta.params.seed !== undefined && meta.params.seed !== null ? { seed: meta.params.seed } : {}),
    ...(meta.revisedPrompt ? { revisedPrompt: meta.revisedPrompt } : {}),
    createdAt: Date.now(),
  };

  state.generatedImages.unshift(generated);
  let released = 0;
  if (state.generatedImages.length > MAX_GENERATED_IMAGES) {
    const evicted = state.generatedImages.slice(MAX_GENERATED_IMAGES);
    state.generatedImages = state.generatedImages.slice(0, MAX_GENERATED_IMAGES);
    released = releaseUnreferencedFileIds(evicted.flatMap(generatedImageFileIds));
  }
  if (released === 0) saveState();
  return generated;
}

function splitBatchChunks(totalCount: number, nativeLimit: number): number[] {
  const limit = Math.max(1, nativeLimit);
  const chunks: number[] = [];
  let remaining = totalCount;
  while (remaining > 0) {
    const take = Math.min(remaining, limit);
    chunks.push(take);
    remaining -= take;
  }
  return chunks;
}

function extractGeminiFinishError(raw: Record<string, any>): string | null {
  const blockReason = raw?.promptFeedback?.blockReason;
  if (blockReason) {
    return `生成请求被安全策略拦截 (${String(blockReason)})，请调整提示词后重试`;
  }
  const candidate = Array.isArray(raw?.candidates) ? raw.candidates[0] : null;
  const finishReason = String(candidate?.finishReason ?? "").toUpperCase();
  const blockedReasons = new Set([
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
    "PROHIBITED_CONTENT",
    "SAFETY",
    "BLOCKLIST",
    "RECITATION",
    "SPII",
  ]);
  if (blockedReasons.has(finishReason)) {
    return `图像生成触发内容安全限制 (${finishReason})，请修改描述后重试`;
  }
  if (finishReason === "NO_IMAGE") {
    return "模型本轮未产出图像 (NO_IMAGE)，建议将提示词描述得更具画面感后重试";
  }
  const textParts = (Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [])
    .filter((p: any) => !p?.thought && typeof p?.text === "string" && p.text.trim())
    .map((p: any) => String(p.text).trim());
  if (textParts.length > 0) {
    return `模型未返回图像，仅返回文本回复：${textParts.join(" ").slice(0, 240)}`;
  }
  return null;
}

async function parseUniversalJsonImages(
  text: string,
  fetchFn: ImageFetchFn,
  signal?: AbortSignal,
): Promise<ParsedRawImage[]> {
  const raw = JSON.parse(text || "{}") as Record<string, any>;
  if (
    raw?.base_resp &&
    typeof raw.base_resp.status_code === "number" &&
    raw.base_resp.status_code !== 0
  ) {
    throw new Error(
      `上游生图接口返回业务错误 (${raw.base_resp.status_code}): ${String(raw.base_resp.status_msg ?? "unknown error")}`,
    );
  }
  const defaultFormat = String(raw.output_format ?? "png");
  const results: ParsedRawImage[] = [];

  // 0. MiniMax Native (/v1/image_generation): raw.data.image_urls[] / raw.data.image_base64[]
  if (raw.data && !Array.isArray(raw.data) && typeof raw.data === "object") {
    const mmUrls = Array.isArray(raw.data.image_urls) ? raw.data.image_urls : [];
    const mmB64s = Array.isArray(raw.data.image_base64) ? raw.data.image_base64 : [];
    for (const u of mmUrls) {
      const parsed = await parseImageDataItem(String(u), defaultFormat, fetchFn, signal);
      if (parsed) results.push(parsed);
    }
    for (const b of mmB64s) {
      const parsed = await parseImageDataItem({ b64_json: String(b) }, defaultFormat, fetchFn, signal);
      if (parsed) results.push(parsed);
    }
    if (results.length > 0) return results;
  }

  // 1. OpenAI / OpenRouter / Volcengine / Zhipu / Grok: raw.data[]
  // 2. SiliconFlow: raw.images[]
  const listCandidates = Array.isArray(raw.data)
    ? raw.data
    : Array.isArray(raw.images)
      ? raw.images
      : Array.isArray(raw.image_result)
        ? raw.image_result
        : null;

  if (listCandidates) {
    for (const item of listCandidates) {
      const parsed = await parseImageDataItem(item, defaultFormat, fetchFn, signal);
      if (parsed) results.push(parsed);
    }
    if (results.length > 0) return results;
  }

  // 3. DashScope Native: output.choices[].message.content[].image or output.results[].url
  const dashChoices = raw?.output?.choices;
  if (Array.isArray(dashChoices)) {
    for (const choice of dashChoices) {
      const contents = choice?.message?.content;
      if (Array.isArray(contents)) {
        for (const part of contents) {
          if (part && typeof part.image === "string") {
            const parsed = await parseImageDataItem({ url: part.image }, defaultFormat, fetchFn, signal);
            if (parsed) results.push(parsed);
          }
        }
      }
    }
    if (results.length > 0) return results;
  }
  if (Array.isArray(raw?.output?.results)) {
    for (const item of raw.output.results) {
      const parsed = await parseImageDataItem(item, defaultFormat, fetchFn, signal);
      if (parsed) results.push(parsed);
    }
    if (results.length > 0) return results;
  }

  // 4. OpenRouter / OpenAI Multimodal Chat Completions: choices[].message.images[] or inline markdown/data URI
  if (Array.isArray(raw.choices)) {
    for (const choice of raw.choices) {
      const msg = choice?.message;
      if (!msg) continue;
      const revisedText = typeof msg.content === "string" ? msg.content.trim() : "";
      if (Array.isArray(msg.images)) {
        for (const imgEntry of msg.images) {
          const parsed = await parseImageDataItem(imgEntry, defaultFormat, fetchFn, signal);
          if (parsed) {
            results.push({
              ...parsed,
              ...(revisedText && !revisedText.startsWith("![") ? { revisedPrompt: revisedText.slice(0, 500) } : {}),
            });
          }
        }
      }
      if (results.length === 0 && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          const parsed = await parseImageDataItem(part, defaultFormat, fetchFn, signal);
          if (parsed) results.push(parsed);
        }
      }
      if (results.length === 0 && typeof msg.content === "string") {
        const mdMatch = msg.content.match(/!\[[^\]]*\]\((data:image\/[^)]+|https?:\/\/[^)\s]+)\)/i);
        const targetUri = mdMatch?.[1] ?? (msg.content.trim().startsWith("data:image/") ? msg.content.trim() : "");
        if (targetUri) {
          const decoded = await decodeDataUriOrRemoteUrl(targetUri, defaultFormat, fetchFn, signal);
          if (decoded) results.push(decoded);
        }
      }
    }
  }

  return results;
}

/** 1×1 透明 PNG 最小合法字节（供设置页连通性测试在测试纯改图模型如 Qwen-Image-Edit 时提供合成参考源）。 */
const EPHEMERAL_TEST_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * 统一修正多协议供应商在聊天格式(如 Anthropic / OpenAI-on-Gemini)与生图 REST 协议之间的 Base URL 及鉴权头错位：
 * 1. Gemini 官方域名若被用户切到 `/v1beta/openai` + `Authorization: Bearer AIza...`，回退到原生 `/v1beta` 并改用 `x-goog-api-key`；
 * 2. MiniMax(默认即为 `claude` `/anthropic/v1`)、智谱(`/api/anthropic`)、火山方舟(`/api/compatible`)、阿里云百炼(`/apps/anthropic`)及多协议网关在 `type === "claude"` 时，自动还原各自官方生图 Base URL 并补齐 `Authorization: Bearer <key>`。
 */
export function resolveImageEndpointBaseAndHeaders(
  providerItem: Provider,
  modelItem: Model,
  resolvedAuth: { headers: Record<string, string>; baseUrl?: string },
  dialect: ImageProtocolDialect,
): { base: string; authHeaders: Record<string, string> } {
  let base = (resolvedAuth.baseUrl ?? providerItem.baseUrl).trim().replace(/\/+$/, "");
  const host = parseProviderHostname(base);
  const rawKey = String(providerItem.apiKey ?? "").trim();
  const cleanKey = rawKey.replace(/^Bearer\s+/i, "").trim();
  const baseHeaders: Record<string, string> = { ...resolvedAuth.headers };

  if (dialect === "google_gemini_content" || dialect === "google_imagen_predict") {
    base = base.replace(/\/openai$/i, "");
    if (providerItem.authMode !== "oauth" && cleanKey && !baseHeaders["x-goog-api-key"]) {
      baseHeaders["x-goog-api-key"] = cleanKey;
      delete baseHeaders.Authorization;
    }
    return {
      base,
      authHeaders: applyModelRequestHeaders(baseHeaders, providerItem, modelItem),
    };
  }

  // 非 Google 原生生图端点统一要求 Bearer 鉴权（修复 type="claude" 时仅发 x-api-key 导致 401）
  if (providerItem.authMode !== "oauth" && cleanKey && !baseHeaders.Authorization) {
    baseHeaders.Authorization = `Bearer ${cleanKey}`;
    delete baseHeaders["x-api-key"];
    delete baseHeaders["anthropic-version"];
  }

  if (host.endsWith("bigmodel.cn")) {
    base = base.replace(/\/api\/anthropic(?:\/v\d+)?$/i, "/api/paas/v4");
  } else if (host.endsWith(".volces.com") || host === "volces.com") {
    base = base.replace(/\/api\/compatible(?:\/v\d+)?$/i, "/api/v3");
  } else if (
    host.endsWith("minimax.cn") ||
    host.endsWith("minimax.io") ||
    host.endsWith("minimaxi.com") ||
    host.endsWith("minimax.chat")
  ) {
    base = base.replace(/\/anthropic(?:\/v\d+)?$/i, "/v1");
  } else if (host.endsWith("aliyuncs.com")) {
    base = base
      .replace(/\/compatible-mode\/v\d+$/i, "")
      .replace(/\/apps\/anthropic(?:\/v\d+)?$/i, "")
      .replace(/\/api\/v\d+$/i, "");
  } else if (/\/anthropic(?:\/v\d+)?$/i.test(base)) {
    base = base.replace(/\/anthropic(?:\/v\d+)?$/i, "/v1");
  }

  return {
    base,
    authHeaders: applyModelRequestHeaders(baseHeaders, providerItem, modelItem),
  };
}

async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ResolvedImageModelTarget {
  modelUuid: string;
  provider: Provider;
  model: Model;
  source: ImageModelPickSource;
}

/**
 * 服务端生图模型解析：口径完全委托浏览器安全的单源 `pickImageGenerationModel`
 * （显式覆盖 → 场景模型 → 具备生图能力的主模型兜底），此处只补齐 findModel 的有效供应商视图。
 */
export function resolveTargetImageModel(options?: {
  overrideModelUuid?: string;
  fallbackChatModelUuid?: string;
}): ResolvedImageModelTarget | null {
  const picked = pickImageGenerationModel(state.settings.providers, {
    overrideModelId: options?.overrideModelUuid,
    sceneModelId: state.settings.imageGenerationModelId,
    fallbackChatModelId: options?.fallbackChatModelUuid?.trim() || state.settings.chatModelId,
  });
  if (!picked) return null;
  return {
    modelUuid: picked.model.id,
    provider: findModel(picked.model.id).provider,
    model: picked.model,
    source: picked.source,
  };
}

export interface ReferenceImagePayload {
  bytes: Buffer;
  mime: string;
  fileName?: string;
}

export interface CallImageGenerationInput {
  prompt: string;
  numberOfImages?: number;
  aspectRatio?: string;
  resolution?: ImageResolutionTier;
  quality?: ImageQualityOption;
  background?: ImageBackgroundOption;
  style?: ImageStyleOption;
  outputFormat?: ImageOutputFormat;
  negativePrompt?: string;
  seed?: number | null;
  referenceFileIds?: number[];
  /** 纯内存只读参考图(如工作区本地图片、内联 data:image/ 或远程图片输入),无需登记 state.files 临时文件。 */
  referencePayloads?: ReferenceImagePayload[];
  maskFileId?: number | null;
  /** 显式指定的直接父作品 ID；若未传且首张参考图来自既有作品，自动回溯关联以串起版本演进链。 */
  parentImageId?: string;
  sessionId?: string;
  sessionTitle?: string;
  batchId?: string;
  /** 显式指定本次生图使用的模型 UUID(生图工作台局部切换或 provider 测试)。 */
  overrideModelUuid?: string;
  /** 对话侧发起调用时传入当前会话生效的聊天模型 UUID，供未配置场景生图模型时按能力兜底。 */
  fallbackChatModelUuid?: string;
  /** 设置页连通性测试模式:仅返回内存 data:URI 预览,不落盘不污染用户作品画廊。 */
  ephemeralTest?: boolean;
  signal?: AbortSignal;
  /** 测试接缝:注入自定义 fetch,避免触碰真实外网。 */
  fetchImpl?: ImageFetchFn;
}

/** 协议层产出:已完成上游请求与解析的原始字节 + 本次实际生效的模型/参数/参考图,尚未决定归属。 */
interface ImageGenerationRun {
  provider: Provider;
  model: Model;
  params: ImageGenerationParams;
  generationType: GeneratedImage["type"];
  references: StoredFile[];
  maskFile: StoredFile | null;
  parsed: ParsedRawImage[];
  batchId: string;
  sessionId?: string;
}

async function runImageGeneration(input: CallImageGenerationInput): Promise<ImageGenerationRun> {
  bumpAnalyticsImgCount();
  const fetchFn: ImageFetchFn =
    input.fetchImpl ?? ((url, opts) => fetchWithTimeout(url, opts));

  const resolvedTarget = resolveTargetImageModel({
    overrideModelUuid: input.overrideModelUuid,
    fallbackChatModelUuid: input.fallbackChatModelUuid,
  });
  if (!resolvedTarget) {
    throw new Error("未配置图像生成模型,请在「设置 → 模型 → 场景模型」或生图工作台左栏中选择一个模型");
  }

  const providerItem = resolvedTarget.provider;
  const modelItem = resolvedTarget.model;
  const capability = resolveImageModelCapability(providerItem, modelItem);

  const capLimit = capability.maxReferenceImages || 16;
  const references = (input.referenceFileIds ?? [])
    .map((fileId) => state.files.find((file) => file.id === fileId))
    .filter((f): f is StoredFile => Boolean(f && existsSync(f.path)))
    .slice(0, capLimit);
  const inlineReferences = (input.referencePayloads ?? []).slice(
    0,
    Math.max(0, capLimit - references.length),
  );
  const totalReferenceCount = references.length + inlineReferences.length;

  if (totalReferenceCount > 0 && !capability.canEdit) {
    throw new Error(`当前模型 (${modelItem.displayName || modelItem.modelId}) 仅支持文生图，不支持参考图编辑`);
  }
  if (capability.requiresReferenceImages && totalReferenceCount === 0 && !input.ephemeralTest) {
    throw new Error(
      `当前模型 (${modelItem.displayName || modelItem.modelId}) 为专用图像编辑模型，请先添加至少 1 张参考图`,
    );
  }

  const maskFile =
    capability.canMask && typeof input.maskFileId === "number"
      ? state.files.find((file) => file.id === input.maskFileId && existsSync(file.path)) ?? null
      : null;

  const params = sanitizeParamsForCapability(
    {
      aspectRatio: input.aspectRatio,
      resolution: input.resolution,
      quality: input.quality,
      background: input.background,
      style: input.style,
      outputFormat: input.outputFormat,
      negativePrompt: input.negativePrompt,
      seed: input.seed,
    },
    capability,
  );

  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal: input.signal });
  const selectedModel = modelItem.modelId === "auto" ? "gpt-image-2" : modelItem.modelId;
  const totalCount = Math.min(capability.maxCount, Math.max(1, Number(input.numberOfImages) || 1));
  const chunks = splitBatchChunks(totalCount, capability.nativeBatchLimit);
  const batchId = input.batchId?.trim() || `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  let activeSessionId = input.ephemeralTest ? undefined : input.sessionId?.trim();
  if (activeSessionId) {
    upsertImageSession({
      id: activeSessionId,
      title: input.sessionTitle,
      promptForTitle: input.prompt,
    });
  }

  const { base, authHeaders } = resolveImageEndpointBaseAndHeaders(
    providerItem,
    modelItem,
    resolvedAuth,
    capability.dialect,
  );
  const refPayloads: Array<{
    file: { fileName: string };
    data: Buffer;
    mime: string;
    dataUri: string;
  }> = [
    ...references.map((file) => {
      const data = readFileSync(file.path);
      const mime = file.mime || "image/png";
      return {
        file,
        data,
        mime,
        dataUri: `data:${mime};base64,${data.toString("base64")}`,
      };
    }),
    ...inlineReferences.map((payload, idx) => {
      const mime = payload.mime || "image/png";
      const ext = imageFileExtension(mime);
      return {
        file: { fileName: payload.fileName || `ref-${idx + 1}${ext}` },
        data: payload.bytes,
        mime,
        dataUri: `data:${mime};base64,${payload.bytes.toString("base64")}`,
      };
    }),
  ];
  if (capability.requiresReferenceImages && refPayloads.length === 0 && input.ephemeralTest) {
    refPayloads.push({
      file: { fileName: "test-ref.png" },
      data: EPHEMERAL_TEST_PNG_BYTES,
      mime: "image/png",
      dataUri: `data:image/png;base64,${EPHEMERAL_TEST_PNG_BYTES.toString("base64")}`,
    });
  }
  const generationType: GeneratedImage["type"] = refPayloads.length > 0 ? "image_edit" : "image_generation";

  const executeChunk = async (chunkCount: number, chunkIndex: number): Promise<ParsedRawImage[]> => {
    const started = Date.now();
    const chunkSeed =
      typeof params.seed === "number" ? params.seed + chunkIndex : undefined;

    // ── 方言 1: Google Gemini Native (:generateContent) ──
    if (capability.dialect === "google_gemini_content") {
      const endpoint = `${base}/models/${selectedModel}:generateContent`;
      const parts: JsonValue[] = [
        ...refPayloads.map((ref) => ({
          inlineData: {
            mimeType: ref.mime,
            data: ref.data.toString("base64"),
          },
        })),
        { text: input.prompt },
      ];
      const imageConfig: Record<string, JsonValue> = {};
      if (params.aspectRatio && params.aspectRatio !== "auto") {
        imageConfig.aspectRatio = params.aspectRatio;
      }
      if (params.resolution) {
        imageConfig.imageSize = params.resolution;
      }
      const body = applyModelCustomBody(
        {
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
          },
        },
        modelItem,
      );
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: applyModelRequestHeaders({ "Content-Type": "application/json" }, providerItem, modelItem),
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`Gemini 图像生成失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      const raw = JSON.parse(text || "{}") as Record<string, any>;
      const rawParts: any[] = Array.isArray(raw?.candidates?.[0]?.content?.parts)
        ? raw.candidates[0].content.parts
        : [];
      const imageParts = rawParts.filter((p) => {
        const inline = p?.inlineData ?? p?.inline_data;
        return inline && typeof inline.data === "string" && inline.data.length > 0;
      });
      // 过滤思考模型中间草稿图(part.thought === true)，仅在无正式图时兜底取最后一张
      const finalImageParts = imageParts.filter((p) => !p?.thought);
      const chosenParts = finalImageParts.length > 0 ? finalImageParts : imageParts.slice(-1);
      const textNote = rawParts
        .filter((p) => !p?.thought && typeof p?.text === "string" && p.text.trim())
        .map((p) => String(p.text).trim())
        .join(" ")
        .slice(0, 500);

      if (chosenParts.length === 0) {
        throw new Error(extractGeminiFinishError(raw) ?? "Gemini 未返回任何图像数据");
      }
      return chosenParts.map((part) => {
        const inline = part.inlineData ?? part.inline_data;
        const mime = String(inline.mimeType ?? inline.mime_type ?? "image/png");
        return {
          bytes: Buffer.from(String(inline.data), "base64"),
          mime,
          ...(textNote ? { revisedPrompt: textNote } : {}),
        };
      });
    }

    // ── 方言 2: Google Imagen (:predict) ──
    if (capability.dialect === "google_imagen_predict") {
      const endpoint = `${base}/models/${selectedModel}:predict`;
      const parameters: Record<string, JsonValue> = {
        sampleCount: chunkCount,
      };
      if (params.aspectRatio && params.aspectRatio !== "auto") {
        parameters.aspectRatio = params.aspectRatio;
      }
      if (params.resolution) {
        parameters.sampleImageSize = params.resolution;
      }
      const body = applyModelCustomBody(
        {
          instances: [{ prompt: input.prompt }],
          parameters,
        },
        modelItem,
      );
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: applyModelRequestHeaders({ "Content-Type": "application/json" }, providerItem, modelItem),
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`Imagen 生图失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      const raw = JSON.parse(text || "{}") as Record<string, any>;
      const predictions = Array.isArray(raw.predictions) ? raw.predictions : [];
      const out: ParsedRawImage[] = [];
      for (const pred of predictions) {
        const b64 = String(pred?.bytesBase64Encoded ?? "").trim();
        if (b64) {
          out.push({
            bytes: Buffer.from(b64, "base64"),
            mime: typeof pred?.mimeType === "string" ? pred.mimeType : "image/png",
          });
        }
      }
      return out;
    }

    // ── 方言 3: OpenRouter Chat Multimodal (/chat/completions + modalities:["image","text"]) ──
    const runOpenRouterChatModalities = async (): Promise<ParsedRawImage[]> => {
      const endpoint = `${base}/chat/completions`;
      const contentParts: JsonValue[] = [
        { type: "text", text: input.prompt },
        ...refPayloads.map((ref) => ({
          type: "image_url",
          image_url: { url: ref.dataUri },
        })),
      ];
      const imageConfig: Record<string, JsonValue> = {};
      if (params.aspectRatio && params.aspectRatio !== "auto") {
        imageConfig.aspect_ratio = params.aspectRatio;
      }
      if (params.resolution) {
        imageConfig.image_size = params.resolution;
      }
      const body = applyModelCustomBody(
        {
          model: selectedModel,
          messages: [{ role: "user", content: contentParts }],
          modalities: ["image", "text"],
          ...(Object.keys(imageConfig).length > 0 ? { image_config: imageConfig } : {}),
        },
        modelItem,
      );
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`OpenRouter 多模态生图失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    };

    if (capability.dialect === "openrouter_chat_modalities") {
      return await runOpenRouterChatModalities();
    }

    // ── 方言 4: OpenRouter /images/generations (对未知新型号 404/405 自动回退 chat/completions) ──
    if (capability.dialect === "openrouter_images") {
      const endpoint = `${base}/images/generations`;
      const pixelSize = resolveDialectPixelSize("openrouter_images", params.aspectRatio, params.resolution);
      const rawBody: Record<string, JsonValue> =
        refPayloads.length > 0
          ? openRouterImageEditBody({
              modelId: selectedModel,
              prompt: input.prompt,
              count: chunkCount,
              size: pixelSize,
              seed: chunkSeed,
              references: refPayloads.map((r) => ({ data: r.data, mime: r.mime })),
            })
          : {
              model: selectedModel,
              prompt: input.prompt,
              n: chunkCount,
              ...(wantsImageSize(pixelSize) ? { size: pixelSize } : {}),
              ...(chunkSeed !== undefined ? { seed: chunkSeed } : {}),
            };
      const body = applyModelCustomBody(rawBody, modelItem);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      if ((response.status === 404 || response.status === 405) && !text.includes("invalid_api_key")) {
        return await runOpenRouterChatModalities();
      }
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`OpenRouter 图像生成失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 4.5: MiniMax 官方原生生图 (POST /v1/image_generation, 兼容默认 Anthropic 配置) ──
    if (capability.dialect === "minimax_native") {
      const endpoint = `${base}/image_generation`;
      const rawBody: Record<string, JsonValue> = {
        model: selectedModel,
        prompt: input.prompt,
        aspect_ratio:
          params.aspectRatio && params.aspectRatio !== "auto" ? params.aspectRatio : "1:1",
        response_format: "url",
        n: chunkCount,
        prompt_optimizer: false,
      };
      if (refPayloads[0]) {
        rawBody.subject_reference = [
          {
            type: "character",
            image_file: refPayloads[0].dataUri,
          },
        ];
      }
      const body = applyModelCustomBody(rawBody, modelItem);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`MiniMax 图像生成失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 5: xAI Grok (禁传 size；grok-imagine 支持 aspect_ratio、小写 resolution 与 JSON /images/edits) ──
    if (capability.dialect === "xai_grok") {
      const isLegacyGrok2 = /grok-2-image/i.test(selectedModel);
      const isEdit = !isLegacyGrok2 && refPayloads.length > 0;
      const endpoint = isEdit ? `${base}/images/edits` : `${base}/images/generations`;
      const rawBody: Record<string, JsonValue> = {
        model: selectedModel,
        prompt: input.prompt,
        n: chunkCount,
      };
      if (!isLegacyGrok2) {
        if (params.aspectRatio && params.aspectRatio !== "auto") {
          rawBody.aspect_ratio = params.aspectRatio;
        }
        if (params.resolution) {
          rawBody.resolution = params.resolution.toLowerCase();
        }
      }
      if (isEdit) {
        if (refPayloads.length === 1) {
          rawBody.image = { type: "image_url", url: refPayloads[0]!.dataUri };
        } else {
          rawBody.images = refPayloads.map((r) => ({ type: "image_url", url: r.dataUri }));
        }
      }
      const body = applyModelCustomBody(rawBody, modelItem);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: isEdit ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`Grok 图像生成失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 6: 硅基流动 SiliconFlow (按模型家族精确传 image_size / batch_size / negative_prompt / seed / images[]) ──
    if (capability.dialect === "siliconflow") {
      const endpoint = `${base}/images/generations`;
      const pixelSize = resolveDialectPixelSize(
        "siliconflow",
        params.aspectRatio,
        params.resolution,
        selectedModel,
      );
      const rawBody: Record<string, JsonValue> = {
        model: selectedModel,
        prompt: input.prompt,
        batch_size: chunkCount,
      };
      if (wantsImageSize(pixelSize)) {
        rawBody.image_size = pixelSize;
      }
      if (params.negativePrompt) rawBody.negative_prompt = params.negativePrompt;
      if (chunkSeed !== undefined) rawBody.seed = chunkSeed;
      if (refPayloads[0]) rawBody.image = refPayloads[0].dataUri;
      if (refPayloads[1]) rawBody.image2 = refPayloads[1].dataUri;
      if (refPayloads[2]) rawBody.image3 = refPayloads[2].dataUri;
      const body = applyModelCustomBody(rawBody, modelItem);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`SiliconFlow 图像生成失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 7: 火山方舟 Volcengine Ark / Seedream (JSON /images/generations + 官方 2K/4K 精确像素表 + image 参考图) ──
    if (capability.dialect === "volcengine_ark") {
      const endpoint = `${base}/images/generations`;
      const pixelSize = resolveDialectPixelSize(
        "volcengine_ark",
        params.aspectRatio,
        params.resolution,
        selectedModel,
      );
      const rawBody: Record<string, JsonValue> = {
        model: selectedModel,
        prompt: input.prompt,
        size: pixelSize,
        watermark: false,
      };
      if (chunkSeed !== undefined) rawBody.seed = chunkSeed;
      if (refPayloads.length === 1) {
        rawBody.image = refPayloads[0]!.dataUri;
      } else if (refPayloads.length > 1) {
        rawBody.image = refPayloads.map((r) => r.dataUri);
      }
      const body = applyModelCustomBody(rawBody, modelItem);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`火山方舟 / Seedream 生图失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 8: 智谱 CogView / GLM-Image (不强传需企业免责备案的 watermark_enabled:false) ──
    if (capability.dialect === "zhipu_cogview") {
      const endpoint = `${base}/images/generations`;
      const pixelSize = resolveDialectPixelSize(
        "zhipu_cogview",
        params.aspectRatio,
        params.resolution,
        selectedModel,
      );
      const rawBody: Record<string, JsonValue> = {
        model: selectedModel,
        prompt: input.prompt,
        size: pixelSize,
      };
      if (params.quality && params.quality !== "auto") {
        rawBody.quality = params.quality;
      }
      const body = applyModelCustomBody(rawBody, modelItem);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`智谱 CogView 生图失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 9: 阿里云百炼 DashScope (自动分流 wanx2.1 异步任务轮询 vs qwen-image/wan2.6 同步及混排 SSE) ──
    if (capability.dialect === "dashscope_native") {
      const originBase = base;
      const pixelSize = resolveDialectPixelSize(
        "dashscope_native",
        params.aspectRatio,
        params.resolution,
        selectedModel,
      );
      const lowerSelected = selectedModel.toLowerCase();
      const isAsyncTaskModel =
        /^(?:wanx|flux)/i.test(lowerSelected) &&
        !/imageedit/i.test(lowerSelected) &&
        refPayloads.length === 0;

      if (isAsyncTaskModel) {
        const endpoint = `${originBase}/api/v1/services/aigc/text2image/image-synthesis`;
        const taskInput: Record<string, JsonValue> = { prompt: input.prompt };
        if (params.negativePrompt) taskInput.negative_prompt = params.negativePrompt;
        const parameters: Record<string, JsonValue> = {
          n: 1,
          size: pixelSize,
        };
        if (chunkSeed !== undefined) parameters.seed = chunkSeed;
        const body = applyModelCustomBody(
          { model: selectedModel, input: taskInput, parameters },
          modelItem,
        );
        const submitHeaders = {
          ...authHeaders,
          "Content-Type": "application/json",
          "X-DashScope-Async": "enable",
        };
        const submitResp = await fetchFn(endpoint, {
          method: "POST",
          headers: submitHeaders,
          body: JSON.stringify(body),
          timeoutMs: 60_000,
          signal: input.signal,
        });
        const submitText = await submitResp.text();
        addLog({
          providerId: providerItem.id,
          providerName: providerItem.name,
          url: endpoint,
          ok: submitResp.ok,
          status: submitResp.status,
          kind: "provider:image:generation",
          durationMs: Date.now() - started,
          method: "POST",
          requestHeaders: submitHeaders,
          responseHeaders: Object.fromEntries(submitResp.headers.entries()),
          requestBody: jsonBody(body),
          responseBody: textBody(submitText),
          error: submitResp.ok ? undefined : textBody(submitText),
        });
        if (!submitResp.ok) {
          throw new Error(`阿里云百炼异步生图提交失败 (${submitResp.status}): ${submitText.slice(0, 400)}`);
        }
        const submitRaw = JSON.parse(submitText || "{}") as Record<string, any>;
        const directParsed = await parseUniversalJsonImages(submitText, fetchFn, input.signal);
        if (directParsed.length > 0) return directParsed;

        const taskId = String(submitRaw?.output?.task_id ?? "").trim();
        if (!taskId) {
          throw new Error(`阿里云百炼未返回异步 task_id: ${submitText.slice(0, 300)}`);
        }
        const pollUrl = `${originBase}/api/v1/tasks/${encodeURIComponent(taskId)}`;
        const deadline = Date.now() + IMAGE_GEN_TIMEOUT_MS;
        while (Date.now() < deadline) {
          await abortableSleep(1500, input.signal);
          const pollResp = await fetchFn(pollUrl, {
            method: "GET",
            headers: authHeaders,
            timeoutMs: 30_000,
            signal: input.signal,
          });
          const pollText = await pollResp.text();
          if (!pollResp.ok) {
            throw new Error(`阿里云百炼任务轮询失败 (${pollResp.status}): ${pollText.slice(0, 300)}`);
          }
          const pollRaw = JSON.parse(pollText || "{}") as Record<string, any>;
          const status = String(pollRaw?.output?.task_status ?? "").toUpperCase();
          if (status === "SUCCEEDED" || status === "COMPLETED") {
            return await parseUniversalJsonImages(pollText, fetchFn, input.signal);
          }
          if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN") {
            throw new Error(
              `阿里云百炼异步生图失败 (${status}): ${String(pollRaw?.output?.message ?? pollRaw?.message ?? pollText.slice(0, 300))}`,
            );
          }
        }
        throw new Error("阿里云百炼异步生图等待超时");
      }

      const endpoint = `${originBase}/api/v1/services/aigc/multimodal-generation/generation`;
      const needsInterleaveSse =
        /wan2\.[56]-image/i.test(lowerSelected) && refPayloads.length === 0;
      const contentItems: JsonValue[] = [
        ...refPayloads.map((r) => ({ image: r.dataUri })),
        { text: input.prompt },
      ];
      const parameters: Record<string, JsonValue> = {
        n: 1,
        size: pixelSize,
        watermark: false,
      };
      if (needsInterleaveSse) {
        parameters.enable_interleave = true;
        parameters.max_images = 1;
      }
      if (params.negativePrompt) parameters.negative_prompt = params.negativePrompt;
      if (chunkSeed !== undefined) parameters.seed = chunkSeed;
      const body = applyModelCustomBody(
        {
          model: selectedModel,
          input: {
            messages: [{ role: "user", content: contentItems }],
          },
          parameters,
        },
        modelItem,
      );
      const reqHeaders: Record<string, string> = {
        ...authHeaders,
        "Content-Type": "application/json",
        ...(needsInterleaveSse ? { "X-DashScope-Sse": "enable" } : {}),
      };
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: generationType === "image_edit" ? "provider:image:edit" : "provider:image:generation",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: reqHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`阿里云百炼生图失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      if (needsInterleaveSse && text.includes("data:")) {
        const sseImages: ParsedRawImage[] = [];
        const seenUrls = new Set<string>();
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const frame = JSON.parse(payload) as Record<string, any>;
            const parts = frame?.output?.choices?.[0]?.message?.content;
            if (Array.isArray(parts)) {
              for (const part of parts) {
                if (typeof part?.image === "string" && part.image && !seenUrls.has(part.image)) {
                  seenUrls.add(part.image);
                  const decoded = await decodeDataUriOrRemoteUrl(part.image, "png", fetchFn, input.signal);
                  if (decoded) sseImages.push(decoded);
                }
              }
            }
          } catch {
            /* 忽略非 JSON SSE 注释帧 */
          }
        }
        return sseImages;
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    // ── 方言 10–13: OpenAI GPT-Image / DALL·E 3 / DALL·E 2 / 通用 OpenAI 兼容网关(含多模态模型自动回退 chat/completions) ──
    const pixelSize = resolveDialectPixelSize(
      capability.dialect,
      params.aspectRatio,
      params.resolution,
      selectedModel,
    );
    const shouldFallbackToChatCompletions = (status: number) =>
      capability.dialect === "openai_compatible" &&
      isMultimodalChatImageModelId(selectedModel) &&
      status !== 401 &&
      status !== 403 &&
      status !== 429 &&
      (status === 400 || status === 404 || status === 405 || status >= 500);

    if (refPayloads.length > 0) {
      const endpoint = `${base}/images/edits`;
      const form = new FormData();
      form.append("model", selectedModel);
      form.append("prompt", input.prompt);
      form.append("n", String(chunkCount));
      if (wantsImageSize(pixelSize) && !isGrokImageHost(base, selectedModel)) {
        form.append("size", pixelSize);
      }
      if (capability.dialect === "openai_gpt_image") {
        if (params.quality && params.quality !== "auto") form.append("quality", params.quality);
        if (params.background && params.background !== "auto") form.append("background", params.background);
        if (params.outputFormat) form.append("output_format", params.outputFormat);
      } else if (capability.dialect === "openai_dalle2") {
        form.append("response_format", "b64_json");
      } else {
        if (params.negativePrompt) form.append("negative_prompt", params.negativePrompt);
        if (chunkSeed !== undefined) form.append("seed", String(chunkSeed));
      }
      const field = refPayloads.length === 1 ? "image" : "image[]";
      for (const ref of refPayloads) {
        form.append(field, new Blob([Buffer.from(ref.data)], { type: ref.mime }), ref.file.fileName);
      }
      if (maskFile) {
        const maskBytes = readFileSync(maskFile.path);
        form.append(
          "mask",
          new Blob([Buffer.from(maskBytes)], { type: "image/png" }),
          maskFile.fileName || "mask.png",
        );
      }
      for (const entry of customBodyEntriesForForm(modelItem)) {
        form.append(entry.key, customFormValue(entry.value));
      }
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: authHeaders,
        body: form,
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      if (!response.ok && shouldFallbackToChatCompletions(response.status)) {
        return await runOpenRouterChatModalities();
      }
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "provider:image:edit",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: authHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: `multipart image edit\nmodel=${selectedModel}\nn=${chunkCount}\nsize=${pixelSize}\nreferences=${refPayloads.map((r) => r.file.fileName).join(", ")}${maskFile ? `\nmask=${maskFile.fileName}` : ""}`,
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) {
        throw new Error(`图像编辑失败 (${response.status}): ${text.slice(0, 400)}`);
      }
      return await parseUniversalJsonImages(text, fetchFn, input.signal);
    }

    const endpoint = `${base}/images/generations`;
    const rawBody: Record<string, JsonValue> = {
      model: selectedModel,
      prompt: input.prompt,
      n: chunkCount,
    };
    if (wantsImageSize(pixelSize) && !isGrokImageHost(base, selectedModel)) {
      rawBody.size = pixelSize;
    }
    if (capability.dialect === "openai_dalle3") {
      rawBody.response_format = "b64_json";
      if (params.quality && params.quality !== "auto") rawBody.quality = params.quality;
      if (params.style) rawBody.style = params.style;
    } else if (capability.dialect === "openai_dalle2") {
      rawBody.response_format = "b64_json";
    } else if (capability.dialect === "openai_gpt_image") {
      if (params.quality && params.quality !== "auto") rawBody.quality = params.quality;
      if (params.background && params.background !== "auto") rawBody.background = params.background;
      if (params.outputFormat) rawBody.output_format = params.outputFormat;
    } else {
      if (params.negativePrompt) rawBody.negative_prompt = params.negativePrompt;
      if (chunkSeed !== undefined) rawBody.seed = chunkSeed;
    }

    const body = applyModelCustomBody(rawBody, modelItem);
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: IMAGE_GEN_TIMEOUT_MS,
      signal: input.signal,
    });
    const text = await response.text();
    if (!response.ok && shouldFallbackToChatCompletions(response.status)) {
      return await runOpenRouterChatModalities();
    }
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url: endpoint,
      ok: response.ok,
      status: response.status,
      kind: "provider:image:generation",
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: authHeaders,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(body),
      responseBody: textBody(text),
      error: response.ok ? undefined : textBody(text),
    });
    if (!response.ok) {
      throw new Error(`图像生成失败 (${response.status}): ${text.slice(0, 400)}`);
    }
    return await parseUniversalJsonImages(text, fetchFn, input.signal);
  };

  const chunkResults = await Promise.all(
    chunks.map((chunkCount, idx) => executeChunk(chunkCount, idx)),
  );
  const allParsed = chunkResults.flat();
  if (allParsed.length === 0) {
    throw new Error("上游服务响应成功但未返回任何有效图像，请检查该模型是否为生图模型");
  }

  return {
    provider: providerItem,
    model: modelItem,
    params,
    generationType,
    references,
    maskFile,
    parsed: allParsed,
    batchId,
    sessionId: activeSessionId,
  };
}

/**
 * 画室域生图(/images 专业画板 + 设置页连通性测试):产物独占写入 state.generatedImages 并受 500 张上限管理。
 * ephemeralTest 时仅返回内存 data:URI,零写盘、零改 state。
 */
export async function callImageGeneration(input: CallImageGenerationInput): Promise<GeneratedImage[]> {
  const run = await runImageGeneration(input);
  const { provider: providerItem, model: modelItem, params, generationType, references, maskFile } = run;
  const allParsed = run.parsed;

  if (input.ephemeralTest) {
    const first = allParsed[0]!;
    const sniffed = sniffImageDimensions(first.bytes);
    const mime = sniffed?.mime ?? first.mime;
    return [
      {
        id: "ephemeral-test",
        prompt: input.prompt,
        fileId: 0,
        url: `data:${mime};base64,${first.bytes.toString("base64")}`,
        fileName: `test${imageFileExtension(mime)}`,
        mime,
        model: modelItem.displayName || modelItem.modelId,
        modelId: modelItem.id,
        providerId: providerItem.id,
        providerName: providerItem.name,
        type: generationType,
        sourceFileIds: [],
        createdAt: Date.now(),
      },
    ];
  }

  const saved: GeneratedImage[] = [];
  const sourceIds = references.map((f) => f.id);
  const resolvedParentImageId =
    input.parentImageId?.trim() ||
    (sourceIds.length > 0
      ? state.generatedImages.find((img) => img.fileId === sourceIds[0])?.id
      : undefined);
  for (let i = 0; i < allParsed.length; i++) {
    const item = allParsed[i]!;
    const itemSeed = typeof params.seed === "number" ? params.seed + i : undefined;
    saved.push(
      await saveGeneratedImageBytes(item.bytes, item.mime, input.prompt, {
        provider: providerItem,
        model: modelItem,
        type: generationType,
        sourceFileIds: sourceIds,
        maskFileId: maskFile?.id ?? null,
        parentImageId: resolvedParentImageId,
        origin: { surface: "studio" },
        sessionId: run.sessionId,
        batchId: run.batchId,
        params: {
          ...params,
          aspectRatio: normalizeImageAspectRatio(params.aspectRatio),
          ...(itemSeed !== undefined ? { seed: itemSeed } : {}),
        },
        revisedPrompt: item.revisedPrompt,
      }),
    );
  }
  return saved;
}

/** 会话域生图产物:只存在于会话消息里,不进画室账本。 */
export interface ConversationGeneratedImage {
  /** 会话内稳定冻结的作品句柄(跨机备份恢复、模式互转均不变),形如 `cimg_<ts36>_<rand>`。 */
  artworkId: string;
  fileId: number;
  url: string;
  fileName: string;
  mime: string;
  width?: number;
  height?: number;
  prompt: string;
  revisedPrompt?: string;
  aspectRatio?: string;
  type: GeneratedImage["type"];
  model: string;
  modelId: string;
  providerId: string;
  providerName: string;
  createdAt: number;
}

export type ConversationImageGenerationInput = Omit<
  CallImageGenerationInput,
  "sessionId" | "sessionTitle" | "batchId" | "parentImageId" | "ephemeralTest"
>;

export function newConversationArtworkId(): string {
  return `cimg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 把一份图像字节落盘为全新独立的 StoredFile(只登记 state.files,不入任何作品账本)。
 * prefix 标注归属域:`convimg`(会话生成图)/ `studioref`(克隆进画室的参考底图)。
 */
export async function writeOwnedImageFile(
  bytes: Buffer,
  rawMime: string,
  prefix: "convimg" | "studioref",
): Promise<{ file: StoredFile; width?: number; height?: number }> {
  mkdirSync(filesDir, { recursive: true });
  const sniffed = sniffImageDimensions(bytes);
  const mime = sniffed?.mime ?? rawMime;
  const fileId = state.nextFileId++;
  const fileName = `${prefix}-${Date.now()}-${fileId}${imageFileExtension(mime)}`;
  const target = join(filesDir, fileName);
  await Bun.write(target, bytes);
  const file: StoredFile = { id: fileId, path: target, fileName, mime, size: statSync(target).size };
  state.files.push(file);
  warmImageCachesAsync(file);
  saveState();
  return { file, ...(sniffed ? { width: sniffed.width, height: sniffed.height } : {}) };
}

/**
 * 会话域生图(generate_image 工具):复用同一套方言协议内核,产物只落盘为独立 StoredFile,
 * 绝不写入 state.generatedImages / state.imageSessions——归属与生命周期完全跟随会话消息。
 */
export async function generateConversationImages(
  input: ConversationImageGenerationInput,
): Promise<ConversationGeneratedImage[]> {
  const run = await runImageGeneration(input);
  if (input.signal?.aborted) {
    throw new DOMException("Generation stopped", "AbortError");
  }
  const aspectRatio = normalizeImageAspectRatio(run.params.aspectRatio);
  const out: ConversationGeneratedImage[] = [];
  for (const item of run.parsed) {
    const { file, width, height } = await writeOwnedImageFile(item.bytes, item.mime, "convimg");
    out.push({
      artworkId: newConversationArtworkId(),
      fileId: file.id,
      url: `/api/files/${file.id}/content`,
      fileName: file.fileName,
      mime: file.mime,
      ...(width && height ? { width, height } : {}),
      prompt: input.prompt,
      ...(item.revisedPrompt ? { revisedPrompt: item.revisedPrompt } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      type: run.generationType,
      model: run.model.displayName || run.model.modelId,
      modelId: run.model.id,
      providerId: run.provider.id,
      providerName: run.provider.name,
      createdAt: Date.now(),
    });
  }
  return out;
}

/**
 * 从外部 https:// 链接或 data:image/ URI 安全读取参考图字节与真实 MIME（内置 DNS 私网/回环 SSRF 拦截与魔数校验，不落盘）。
 */
export async function readReferenceImageFromUrl(
  rawUrl: string,
  signal?: AbortSignal,
  fetchImpl?: ImageFetchFn,
): Promise<ReferenceImagePayload> {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error("请输入图片链接");
  const fetchFn: ImageFetchFn =
    fetchImpl ?? ((url, opts) => fetchWithTimeout(url, opts));

  let bytes: Buffer;
  if (trimmed.startsWith("data:image/")) {
    const decoded = await decodeDataUriOrRemoteUrl(trimmed, "png", fetchFn, signal);
    if (!decoded) throw new Error("无效的 Base64 图片数据");
    bytes = decoded.bytes;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("图片链接格式无效");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("仅支持 HTTP / HTTPS 图片链接");
    }
    const safeDomain = normalizePublicFaviconDomain(parsed.hostname);
    if (!safeDomain) {
      throw new Error("不允许访问本地、内网或保留域名地址");
    }
    if (!fetchImpl) {
      const records = await lookup(parsed.hostname, { all: true, verbatim: true });
      if (!records.length || records.some((rec) => isPrivateOrReservedIp(rec.address))) {
        throw new Error("目标域名解析到私网或受限 IP，已拦截请求");
      }
    }
    const response = await fetchFn(parsed.toString(), {
      method: "GET",
      redirect: "follow",
      timeoutMs: 30_000,
      signal,
    });
    if (!response.ok) {
      throw new Error(`图片下载失败: HTTP ${response.status}`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (contentLength > MAX_IMPORT_IMAGE_BYTES) {
      throw new Error("图片体积超过 20MB 上限");
    }
    const ab = await response.arrayBuffer();
    if (ab.byteLength > MAX_IMPORT_IMAGE_BYTES) {
      throw new Error("图片体积超过 20MB 上限");
    }
    bytes = Buffer.from(ab);
  }

  const sniffed = sniffImageDimensions(bytes);
  if (!sniffed) {
    throw new Error("目标链接内容不是受支持的有效图片格式 (PNG / JPEG / WebP / GIF)");
  }
  return {
    bytes,
    mime: sniffed.mime,
    fileName: `reference${imageFileExtension(sniffed.mime)}`,
  };
}

/**
 * 从外部 https:// 链接或 data:image/ URI 安全导入参考图至 files 账本（供画室持久化草稿引用）。
 */
export async function importReferenceImageFromUrl(
  rawUrl: string,
  signal?: AbortSignal,
  fetchImpl?: ImageFetchFn,
): Promise<StoredFile> {
  const payload = await readReferenceImageFromUrl(rawUrl, signal, fetchImpl);
  mkdirSync(filesDir, { recursive: true });
  const fileId = state.nextFileId++;
  const fileName = `reference-${Date.now()}-${fileId}${imageFileExtension(payload.mime)}`;
  const target = join(filesDir, fileName);
  await Bun.write(target, payload.bytes);
  const stored: StoredFile = {
    id: fileId,
    path: target,
    fileName,
    mime: payload.mime,
    size: statSync(target).size,
  };
  state.files.push(stored);
  warmImageCachesAsync(stored);
  saveState();
  return stored;
}

const IMAGE_PROMPT_OPTIMIZER_INSTRUCTION = `你是一位顶尖的视觉艺术与 AI 绘画提示词导演。请将下方用户输入的绘画想法打磨为高质量、富有画面表现力的生图提示词。

## 核心准则
1. **忠于原意与主体**：严格保留用户指定的主体、动作、场景与情绪，绝不擅自篡改核心题材。
2. **补足视觉与摄影细节**：自然融入构图视角（如特写/广角/微距）、光影氛围（如体积光/柔和晨光/电影级布光）、材质肌理与艺术媒介风格，让画面层次饱满而克制，避免堆砌无意义的陈词滥调。
3. **保持原始语言**：用户写中文则输出优美精准的中文画面描述；用户写英文则输出地道精炼的英文提示词。
4. **若属于参考图编辑指令**：只把修改意图（如局部替换、风格迁移、光影调整、构图延展）表述得清晰无歧义，不要凭空编造未要求重绘的主体。
5. **纯净输出**：只输出最终提示词正文，不要带引号、不要加任何解释或前后缀。`;

export async function optimizeImagePrompt(
  rawPrompt: string,
  hasReferences: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const cleaned = rawPrompt.trim();
  if (!cleaned) throw new Error("请先输入提示词草稿");

  const candidateModelId = modelExists(state.settings.promptOptimizeModelId)
    ? state.settings.promptOptimizeModelId
    : modelExists(state.settings.fastModelId)
      ? state.settings.fastModelId
      : state.settings.chatModelId;

  if (!modelExists(candidateModelId)) {
    throw new Error("未配置可用的对话或提示词优化模型，请先在「设置 → 模型」中配置");
  }

  const modeHint = hasReferences
    ? "【当前模式：参考图编辑（图生图）】用户已附带参考图，请将下方编辑要求润色为清晰精准的图像修改指令："
    : "【当前模式：全新文生图创作】请将下方画面构想润色为细节丰富、光影与构图考究的绘画提示词：";

  const fullPrompt = `${IMAGE_PROMPT_OPTIMIZER_INSTRUCTION}\n\n${modeHint}\n\n<用户输入>\n${cleaned}\n</用户输入>`;
  const result = await fetchAuxiliaryText(candidateModelId, fullPrompt, "prompt_optimize", {
    signal,
  });
  return result.replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").trim() || cleaned;
}
