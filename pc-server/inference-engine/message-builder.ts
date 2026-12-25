// inference-engine/message-builder.ts — API 消息格式转换
// 纪律：把 UI Message / Conversation 转成 OpenAI / Claude / Google / Response API 请求体。
// 不处理网络请求、不读写 state.json、不广播 SSE。

import { existsSync } from "node:fs";
import type { ApiMessage, Assistant, JsonValue, Message, MessagePart, Model, Provider, ToolOutputEntry } from "../foundation/types";
import { formatLongImageSliceNote } from "../foundation/image-wire";
import { id, isRecord, parseDataUrl, textFromParts } from "../foundation/utils";
import {
  ensureModelImageFileReady,
  estimateModelWireBase64BytesFromFile,
  readModelWirePreparedFromFile,
  type ModelWirePreparedReadResult,
} from "../files/image-cache";
import {
  applyReasoningToBody,
  applySamplingToBody,
  encodeReasoningPayload,
  hostOfProvider,
  isSamplingAllowedForSpec,
  resolveModelSpec,
  supportsOpenAiResponsesReasoningSummary,
} from "../model-providers/model-spec";
export { hostOfProvider };
import { claudePromptCachingEnabled } from "../model-providers/prompt-cache-defaults";
import { fallbackDocumentText, readExtractedTextSync, safeDataFilePath } from "../files/index";
import { ensureExtractedTextAsync } from "../files/extraction";
import { UNRESOLVED_TOOL_RESULT_TEXT, parseToolInput, toolArgumentsJson, toolResultTextForApi } from "../tools/format";
import { state } from "../persistence/json-store";

export function fileEntryFromApiUrl(url: string) {
  const match = url.match(/^\/api\/files\/(\d+)\/content(?:\?.*)?$/) ?? url.match(/^\/files\/(\d+)\/content(?:\?.*)?$/);
  if (!match) return null;
  return (state?.files ?? []).find((file) => file.id === Number(match[1])) ?? null;
}

export function resolveLocalFileForMessageUrl(url: string): { path: string; mime: string; size?: number } | null {
  if (!url || url.startsWith("data:") || /^https?:\/\//i.test(url)) return null;
  const entry = fileEntryFromApiUrl(url);
  if (entry && existsSync(entry.path)) {
    return { path: entry.path, mime: entry.mime || "application/octet-stream", size: entry.size };
  }
  const pathMatch = url.match(/^(?:\/api)?\/files\/path\/([^?#]+)/i);
  if (pathMatch) {
    const resolvedPath = safeDataFilePath(pathMatch[1]!);
    if (resolvedPath) {
      const ext = resolvedPath.split(".").pop()?.toLowerCase() ?? "";
      const mime =
        ext === "jpg" || ext === "jpeg"
          ? "image/jpeg"
          : ext === "webp"
            ? "image/webp"
            : ext === "gif"
              ? "image/gif"
              : "image/png";
      return { path: resolvedPath, mime };
    }
  }
  return null;
}

export async function ensureMessageImageUrlReady(url: string, signal?: AbortSignal): Promise<void> {
  const local = resolveLocalFileForMessageUrl(url);
  if (local) {
    await ensureModelImageFileReady(local.path, local.mime, signal);
  }
}

function collectMessageModelImageFiles(
  messages: readonly Message[],
  targetModel?: Model,
): Map<string, string> {
  const seenPaths = new Map<string, string>();
  if (targetModel && !supportsInputModality(targetModel, "IMAGE")) return seenPaths;
  for (const msg of messages) {
    if (!msg || msg.role === "SYSTEM") continue;
    for (const part of msg.parts ?? []) {
      if (!isRecord(part)) continue;
      if (part.type === "image") {
        const local = resolveLocalFileForMessageUrl(String(part.url ?? ""));
        if (local && !seenPaths.has(local.path)) seenPaths.set(local.path, local.mime);
      } else if (part.type === "tool" && Array.isArray(part.output)) {
        for (const out of part.output) {
          if (!isRecord(out) || out.type !== "image") continue;
          if (isRecord(out.metadata) && out.metadata.uiOnlyImage === true) continue;
          const local = resolveLocalFileForMessageUrl(String(out.url ?? ""));
          if (local && !seenPaths.has(local.path)) seenPaths.set(local.path, local.mime);
        }
      }
    }
  }
  return seenPaths;
}

/** 同步快检消息历史中是否含待送模型的本地图像（覆盖顶层 image 与工具输出 image，纯文本轮零微任务开销）。 */
export function hasModelVisibleLocalImages(
  messages: readonly Message[],
  targetModel?: Model,
): boolean {
  return collectMessageModelImageFiles(messages, targetModel).size > 0;
}

export async function ensureMessagesModelImagesReady(
  messages: readonly Message[],
  targetModel?: Model,
  signal?: AbortSignal,
): Promise<void> {
  const seenPaths = collectMessageModelImageFiles(messages, targetModel);
  if (seenPaths.size === 0) return;
  await Promise.all(
    [...seenPaths.entries()].map(([filePath, mime]) => ensureModelImageFileReady(filePath, mime, signal)),
  );
}

/**
 * 将单张消息图片 URL 物化为 1..N 条合规出站 data: URL：
 *   - 常规图片返回 1 项；
 *   - 超限极长图（>7680px & 长宽比>=3.2）命中旁车分片时返回 2..6 项连续重叠分片。
 */
export function preparedImagesForMessageUrl(url: string): ModelWirePreparedReadResult {
  if (!url) return { urls: [] };
  if (url.startsWith("data:") || /^https?:\/\//i.test(url)) return { urls: [url] };
  const local = resolveLocalFileForMessageUrl(url);
  if (local) {
    const prepared = readModelWirePreparedFromFile(local.path, local.mime);
    if (prepared.urls.length > 0) return prepared;
  }
  return { urls: [url] };
}

export function dataUrlsForMessageUrl(url: string): string[] {
  return preparedImagesForMessageUrl(url).urls;
}

export function dataUrlForMessageUrl(url: string) {
  if (!url) return "";
  return dataUrlsForMessageUrl(url)[0] ?? url;
}

/** 单次上游模型请求允许携带的历史图片累计最大 Base64 字节水位（24 MiB，稳留 32 MiB 网关请求上限余量）。 */
export const MAX_REQUEST_IMAGE_BASE64_BYTES = 24 * 1024 * 1024;
export const HISTORICAL_IMAGE_OMITTED_PLACEHOLDER =
  "[Historical image omitted to stay within request payload limit]";

function estimateImageUrlBase64Bytes(rawUrl: string): number {
  if (!rawUrl || /^https?:\/\//i.test(rawUrl)) return 0;
  if (rawUrl.startsWith("data:")) {
    const comma = rawUrl.indexOf(",");
    return comma >= 0 ? Math.max(0, rawUrl.length - comma - 1) : 0;
  }
  const local = resolveLocalFileForMessageUrl(rawUrl);
  return local ? estimateModelWireBase64BytesFromFile(local.path, local.size) : 0;
}

/**
 * 多轮长会话图片总载荷预算门卫（全协议共用）：
 *   - 从最新一条消息向更早历史回溯累计 Base64 字节数；
 *   - 最新一轮 USER 消息内的全部图片无条件完整保留；
 *   - 仅当跨轮累计超过 24 MiB 时，把更早历史轮次超预算的旧图片优雅降级为确定性占位文本（若有 OCR 文本则一并保留）。
 *   - 未超预算（99.9% 常态）时零对象分配、直接返回原数组引用。
 */
export function selectHistoryMessagesWithinImageBudget(
  messages: Message[],
  targetModel?: Model,
  maxBase64Bytes: number = MAX_REQUEST_IMAGE_BASE64_BYTES,
): Message[] {
  if (messages.length === 0) return messages;
  if (targetModel && !supportsInputModality(targetModel, "IMAGE")) return messages;

  let latestUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "USER") {
      latestUserIdx = i;
      break;
    }
  }

  let usedBase64Bytes = 0;
  let mutated: Message[] | null = null;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "SYSTEM" || !Array.isArray(msg.parts) || msg.parts.length === 0) continue;
    const isLatestUser = i === latestUserIdx;

    let nextParts: MessagePart[] | null = null;
    for (let pIdx = 0; pIdx < msg.parts.length; pIdx++) {
      const part = msg.parts[pIdx];
      if (!isRecord(part)) continue;

      if (part.type === "image") {
        const b64Bytes = estimateImageUrlBase64Bytes(String(part.url ?? ""));
        if (b64Bytes <= 0) continue;
        if (isLatestUser || usedBase64Bytes + b64Bytes <= maxBase64Bytes) {
          usedBase64Bytes += b64Bytes;
          continue;
        }
        const meta = isRecord(part.metadata) ? part.metadata : {};
        const ocrText = String(meta.ocrText ?? "").trim();
        const replacementText = ocrText
          ? `${HISTORICAL_IMAGE_OMITTED_PLACEHOLDER}\n<image_file_ocr>\n${ocrText}\n</image_file_ocr>`
          : HISTORICAL_IMAGE_OMITTED_PLACEHOLDER;
        if (!nextParts) nextParts = [...msg.parts];
        nextParts[pIdx] = { type: "text", text: replacementText };
      } else if (part.type === "tool" && Array.isArray(part.output)) {
        let nextOutput: ToolOutputEntry[] | null = null;
        for (let oIdx = 0; oIdx < part.output.length; oIdx++) {
          const entry = part.output[oIdx];
          if (!isRecord(entry) || entry.type !== "image") continue;
          if (isRecord(entry.metadata) && entry.metadata.uiOnlyImage === true) continue;
          const b64Bytes = estimateImageUrlBase64Bytes(String(entry.url ?? ""));
          if (b64Bytes <= 0) continue;
          if (isLatestUser || usedBase64Bytes + b64Bytes <= maxBase64Bytes) {
            usedBase64Bytes += b64Bytes;
            continue;
          }
          if (!nextOutput) nextOutput = [...(part.output as ToolOutputEntry[])];
          nextOutput[oIdx] = { type: "text", text: HISTORICAL_IMAGE_OMITTED_PLACEHOLDER } as ToolOutputEntry;
        }
        if (nextOutput) {
          if (!nextParts) nextParts = [...msg.parts];
          nextParts[pIdx] = { ...part, output: nextOutput } as MessagePart;
        }
      }
    }

    if (nextParts) {
      if (!mutated) mutated = [...messages];
      mutated[i] = { ...msg, parts: nextParts };
    }
  }

  return mutated ?? messages;
}


export function documentPromptText(fileName: string, content: string) {
  return `## user sent a file: ${fileName}
<content>
\`\`\`
${content}
\`\`\`
</content>`;
}


// issue6:对齐安卓 DocumentAsPromptTransformer(add(0, prompt))——文档全文排在消息
// parts 最前、用户问题在后。Gemini 等长上下文模型对"长内容在前、指令在后"敏感
// (Google 官方长上下文指引),问题在前会显著降低模型对长文档中后段的利用率,
// 表现为"上传长文只有前几千行被用到"。仅在请求构建时重排,存储与 UI 展示不变。
export function documentPartsFirst<T>(parts: T[]): T[] {
  const isDoc = (p: T) => isRecord(p) && (p as Record<string, unknown>).type === "document";
  if (!parts.some(isDoc)) return parts;
  return [...parts.filter(isDoc), ...parts.filter((p) => !isDoc(p))];
}

export type MaterializedPart =
  | { kind: "text"; text: string }
  | { kind: "image"; url: string; parsed: { mime: string; data: string } | null };

/** 跨协议单源附件物化层:统一收敛文档前置、旁车文本缓存、非视觉模型 OCR 替换、
 *  视觉模型 <image_file_ocr> 附注、本地文件 data: URL 物化与音视频占位。
 *  恒返回强类型判别数组(绝不在此层折叠为裸 string),对未知/运行时脏块显式忽略,
 *  严禁 JSON.stringify 兜底把多模态载荷泄漏为提示词文本。 */
export const NON_VISION_ATTACHED_IMAGE_PLACEHOLDER =
  "<attached_image note=\"The user attached an image to this message (no OCR text available). Your current chat model cannot inspect raw image pixels directly, but image tools such as generate_image (with source_image='latest_user_image') can directly read and edit the attached image.\" />";

export function materializeMessageParts(parts: MessagePart[], targetModel?: Model): MaterializedPart[] {
  const stripImageForOcr = Boolean(targetModel && !supportsInputModality(targetModel, "IMAGE"));
  const result: MaterializedPart[] = [];
  for (const part of documentPartsFirst(parts)) {
    if (!isRecord(part)) continue;
    if (part.type === "text" || part.type === "notice") {
      // 只有 notice 的用户消息(空闲时收到运行时通知开的那一轮):发 text,title 只给界面。
      // 聊天引擎在此前已由 expandNotices 拆开,工作区引擎输入与未拆消息同走此分支。
      const text = String(part.text ?? "");
      if (text) result.push({ kind: "text", text });
    } else if (part.type === "image") {
      const metadata = isRecord(part.metadata) ? part.metadata : {};
      const ocrText = String(metadata.ocrText ?? "").trim();
      // 对齐 Android OcrTransformer 并堵死纯文本模型 400 漏洞:
      // 目标模型无 IMAGE 输入能力时一律不得下发原始 image_url / base64 图块(包括未配置 OCR、
      // 纯图像无文字导致 ocrText 为空、或历史轮由视觉模型发图后热切到纯文本模型的跨轮场景)。
      if (stripImageForOcr) {
        result.push({
          kind: "text",
          text: ocrText
            ? `<image_file_ocr>\n${ocrText}\n</image_file_ocr>`
            : NON_VISION_ATTACHED_IMAGE_PLACEHOLDER,
        });
        continue;
      }
      const prepared = preparedImagesForMessageUrl(String(part.url ?? ""));
      const urls = prepared.urls;
      if (urls.length > 1) {
        result.push({
          kind: "text",
          text: formatLongImageSliceNote(urls.length, {
            originalWidth: prepared.originalWidth,
            originalHeight: prepared.originalHeight,
          }),
        });
      }
      for (const url of urls) {
        if (url) {
          result.push({ kind: "image", url, parsed: parseDataUrl(url) });
        }
      }
      if (ocrText) {
        result.push({
          kind: "text",
          text: `<image_file_ocr>\n${ocrText}\n</image_file_ocr>`,
        });
      }
    } else if (part.type === "document") {
      const fileName = String(part.fileName ?? "document");
      const url = String(part.url ?? "");
      const entry = fileEntryFromApiUrl(url);
      // 3-4:只读旁车缓存,未命中降级 fallback 并后台补抽(防同步解析大 PDF 阻塞流式)。
      const extractedText = entry ? readExtractedTextSync(entry).trim() : "";
      if (!extractedText && entry) ensureExtractedTextAsync(entry);
      result.push({
        kind: "text",
        text: extractedText
          ? documentPromptText(fileName, extractedText)
          : fallbackDocumentText({ fileName, url, entry: entry ?? null }),
      });
    } else if (part.type === "audio" || part.type === "video") {
      const url = String(part.url ?? "");
      if (url) result.push({ kind: "text", text: `[${part.type}: ${url}]` });
    }
  }
  return result;
}

export function contentPartsForApi(parts: MessagePart[], targetModel?: Model) {
  return materializeMessageParts(parts, targetModel).map((part) =>
    part.kind === "text"
      ? { type: "text", text: part.text }
      : { type: "image_url", image_url: { url: part.url } },
  );
}


export function apiContentFromParts(parts: MessagePart[], fallbackText = "", targetModel?: Model) {
  const contentParts = contentPartsForApi(parts, targetModel);
  if (contentParts.length === 0) return fallbackText;
  if (contentParts.length === 1 && contentParts[0]!.type === "text") return contentParts[0]!.text;
  return contentParts;
}

export type ClaudeCacheControl = { type: "ephemeral"; ttl?: "1h" };

export type ClaudeTextBlock = {
  type: "text";
  text: string;
  cache_control?: ClaudeCacheControl;
};

export type ClaudeImageBlock = {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
  cache_control?: ClaudeCacheControl;
};

export type ClaudeThinkingBlock = {
  type: "thinking";
  thinking: string;
  signature: string;
};

export type ClaudeRedactedThinkingBlock = {
  type: "redacted_thinking";
  data: string;
};

export type ClaudeToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, JsonValue>;
  cache_control?: ClaudeCacheControl;
};

export type ClaudeToolResultContentBlock = ClaudeTextBlock | ClaudeImageBlock;

export type ClaudeToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: ClaudeToolResultContentBlock[];
  cache_control?: ClaudeCacheControl;
};

export type ClaudeContentBlock =
  | ClaudeTextBlock
  | ClaudeImageBlock
  | ClaudeThinkingBlock
  | ClaudeRedactedThinkingBlock
  | ClaudeToolUseBlock
  | ClaudeToolResultBlock;

export interface ClaudeWireMessage {
  role: "user" | "assistant";
  content: ClaudeContentBlock[];
}

const CLAUDE_TOOL_USE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Anthropic 要求 tool_use.id 与 tool_result.tool_use_id 严格匹配 ^[a-zA-Z0-9_-]{1,64}$。
 *  原生 ID 走零开销原样直通;跨供应商历史(如 Responses 的长管道符 ID)确定性清洗+哈希收口,
 *  确保调用与结果两侧恒 1:1 配对且无碰撞。 */
export function normalizeClaudeToolUseId(rawId: string): string {
  const trimmed = String(rawId ?? "").trim();
  if (!trimmed) return `toolu_${id().replace(/[^a-zA-Z0-9_-]/g, "_")}`.slice(0, 64);
  if (CLAUDE_TOOL_USE_ID_RE.test(trimmed)) return trimmed;
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 47);
  const hashHex = BigInt(Bun.hash(trimmed)).toString(16).padStart(16, "0").slice(0, 16);
  return `${sanitized || "toolu"}_${hashHex}`;
}


export function claudeCacheControlEphemeral(providerItem: Provider): ClaudeCacheControl {
  return {
    type: "ephemeral",
    ...(providerItem.promptCacheTtl === "1h" ? { ttl: "1h" } : {}),
  };
}


export function claudeTextBlock(text: string): ClaudeTextBlock {
  return { type: "text", text };
}


export function claudeBlocksFromUiParts(
  parts: ToolOutputEntry[],
  targetModel?: Model,
): ClaudeToolResultContentBlock[] {
  const blocks: ClaudeToolResultContentBlock[] = [];
  for (const part of parts as unknown as Array<Record<string, JsonValue>>) {
    if (!isRecord(part)) continue;
    if (part.type === "text") {
      const text = String(part.text ?? "");
      if (text.trim().length > 0) blocks.push({ type: "text", text });
    } else if (part.type === "image") {
      // generate_image 等工具产出的高清 UI 展示图已由首条结构化 JSON text 承载语义，
      // 跳过向模型重复回传数 MB 的 Base64 图像块（既防多图撑爆 32MB 请求体，也免烧视觉输入 Token）。
      if (isRecord(part.metadata) && part.metadata.uiOnlyImage === true) {
        continue;
      }
      const url = String(part.url ?? "");
      if (targetModel && !supportsInputModality(targetModel, "IMAGE")) {
        if (url) blocks.push({ type: "text", text: `[Image: ${url}]` });
        continue;
      }
      const prepared = preparedImagesForMessageUrl(url);
      const dataUrls = prepared.urls;
      if (dataUrls.length > 1) {
        blocks.push({
          type: "text",
          text: formatLongImageSliceNote(dataUrls.length, {
            originalWidth: prepared.originalWidth,
            originalHeight: prepared.originalHeight,
          }),
        });
      }
      let pushed = false;
      for (const itemUrl of dataUrls) {
        const parsed = parseDataUrl(itemUrl);
        if (parsed) {
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: parsed.mime, data: parsed.data },
          });
          pushed = true;
        }
      }
      if (!pushed && url) {
        blocks.push({ type: "text", text: `[Image: ${url}]` });
      }
    } else if (part.type === "document") {
      const fileName = String(part.fileName ?? "document");
      const url = String(part.url ?? "");
      const entry = fileEntryFromApiUrl(url);
      // 3-4:同上,只读缓存+后台补抽。
      const extractedText = entry ? readExtractedTextSync(entry).trim() : "";
      if (!extractedText && entry) ensureExtractedTextAsync(entry);
      blocks.push({
        type: "text",
        text: extractedText
          ? documentPromptText(fileName, extractedText)
          : fallbackDocumentText({ fileName, url, entry: entry ?? null }),
      });
    }
  }
  // 无可投影内容时给确定性占位而非空 text block:Anthropic 明确拒空文本块(400
  // "text content blocks must be non-empty"),空 tool_result 正是触发形态。占位与
  // OpenAI 系的 toolResultTextForApi 同一常量,三家 provider 对"有调用无结果"表述统一。
  return blocks.length ? blocks : [claudeTextBlock(UNRESOLVED_TOOL_RESULT_TEXT)];
}


export function claudeToolResultBlockFromToolPart(
  part: Record<string, unknown>,
  targetModel?: Model,
): ClaudeToolResultBlock {
  const output = Array.isArray(part.output) ? (part.output as ToolOutputEntry[]) : [];
  return {
    type: "tool_result",
    tool_use_id: normalizeClaudeToolUseId(String(part.toolCallId ?? "")),
    content: claudeBlocksFromUiParts(output, targetModel),
  };
}


/** Stage 2 纯出线装饰器:只接收已定稿的 ClaudeContentBlock[],在末尾可缓存块挂载 cache_control,
 *  绝不调用任何内容编码/转换函数(彻底根治 Issue #74 图片块被二次编码为 base64 JSON 文本)。 */
export function attachClaudeCacheOnLastBlock<T extends ClaudeContentBlock>(
  blocks: readonly T[],
  providerItem: Provider,
): T[] {
  if (blocks.length === 0) return [];
  return blocks.map((block, index) => {
    if (index !== blocks.length - 1) return block;
    if (block.type === "thinking" || block.type === "redacted_thinking") return block;
    return { ...block, cache_control: claudeCacheControlEphemeral(providerItem) };
  });
}


export function applyClaudeMessagesCacheControl(
  messages: ClaudeWireMessage[],
  providerItem: Provider,
): ClaudeWireMessage[] {
  if (!claudePromptCachingEnabled(providerItem)) return messages;
  const realUserIndices = messages
    .map((item, index) => {
      const hasToolResult = item.content.some((block) => block.type === "tool_result");
      return item.role === "user" && !hasToolResult ? index : -1;
    })
    .filter((index) => index >= 0);
  const targetIndex = realUserIndices.length >= 2 ? realUserIndices[realUserIndices.length - 2] : -1;
  if (targetIndex < 0) return messages;
  return messages.map((item, index) =>
    index === targetIndex
      ? { ...item, content: attachClaudeCacheOnLastBlock(item.content, providerItem) }
      : item,
  );
}


export function claudeSystemContent(system: unknown, providerItem: Provider): ClaudeTextBlock[] | undefined {
  const text = String(system ?? "").trim();
  if (!text) return undefined;
  // 对齐安卓 ClaudeProvider.buildMessageRequest：system 始终以 text block 数组发送
  // （无缓存时也用数组，避免部分第三方代理只认数组格式）；开启 promptCaching 时
  // 在最后一个 block 上加 cache_control。
  const blocks: ClaudeTextBlock[] = [claudeTextBlock(text)];
  return claudePromptCachingEnabled(providerItem)
    ? attachClaudeCacheOnLastBlock(blocks, providerItem)
    : blocks;
}


function claudeUserBlocksFromParts(
  parts: MessagePart[],
  targetModel?: Model,
): Array<ClaudeTextBlock | ClaudeImageBlock> {
  const blocks: Array<ClaudeTextBlock | ClaudeImageBlock> = [];
  for (const item of materializeMessageParts(parts, targetModel)) {
    if (item.kind === "text") {
      if (item.text.trim().length > 0) {
        blocks.push({ type: "text", text: item.text });
      }
    } else if (item.parsed) {
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: item.parsed.mime,
          data: item.parsed.data,
        },
      });
    } else if (item.url.trim().length > 0) {
      blocks.push({ type: "text", text: `[Image: ${item.url}]` });
    }
  }
  return blocks;
}


/** Stage 1(一跳直出编码)+ Stage 2(纯装饰):从富化后的 Message[] 直接编码 Claude 协议消息。
 *  - 并行工具调用经 groupAssistantPartsByToolBoundary 天然聚入单条 user(tool_result) 消息;
 *  - 历史 ReasoningPart 执行三条件门控(当前请求启用思考 + 同模型生成 + 非空 signature);
 *  - 跨供应商历史 toolCallId 经 normalizeClaudeToolUseId 确定性收口至合法字符集与 64 长度内。 */
export function claudeMessagesFromUiMessages(
  messages: Message[],
  providerItem: Provider,
  targetModel?: Model,
  reasoningActive = false,
): ClaudeWireMessage[] {
  const budgetedMessages = selectHistoryMessagesWithinImageBudget(messages, targetModel);
  const wireMessages: ClaudeWireMessage[] = [];

  for (const msg of budgetedMessages) {
    if (msg.role === "SYSTEM") continue;

    if (msg.role === "ASSISTANT") {
      const sameModel = Boolean(msg.modelId && targetModel && msg.modelId === targetModel.id);
      const allowSignedThinking = reasoningActive && sameModel;
      const groups = groupAssistantPartsByToolBoundary(msg.parts);
      const contentBuffer: ClaudeContentBlock[] = [];

      for (const group of groups) {
        if (group.kind === "content") {
          for (const part of group.parts) {
            if (!isRecord(part)) continue;
            if (part.type === "reasoning") {
              const reasoning = String(part.reasoning ?? "");
              const metadata = isRecord(part.metadata) ? part.metadata : {};
              const signature = typeof metadata.signature === "string" ? metadata.signature.trim() : "";
              if (allowSignedThinking && signature.length > 0) {
                contentBuffer.push({ type: "thinking", thinking: reasoning, signature });
              }
              continue;
            }
            if (part.type === "text") {
              const text = String(part.text ?? "");
              if (text.trim().length > 0) {
                contentBuffer.push({ type: "text", text });
              }
              continue;
            }
            if (part.type === "image" || part.type === "document" || part.type === "audio" || part.type === "video") {
              const url = String(part.url ?? "");
              const name = String(part.fileName ?? part.type);
              if (url) contentBuffer.push({ type: "text", text: `[${name}] ${url}` });
              continue;
            }
          }
          continue;
        }

        const validTools = group.tools.filter(
          (tool): tool is Record<string, JsonValue> => isRecord(tool) && String(tool.toolName ?? "").trim().length > 0,
        );
        for (const tool of validTools) {
          contentBuffer.push({
            type: "tool_use",
            id: normalizeClaudeToolUseId(String(tool.toolCallId ?? "")),
            name: String(tool.toolName ?? "").trim(),
            input: parseToolInput(toolArgumentsJson(tool.input)),
          });
        }
        if (contentBuffer.length > 0) {
          wireMessages.push({ role: "assistant", content: [...contentBuffer] });
          contentBuffer.length = 0;
        }
        if (validTools.length > 0) {
          wireMessages.push({
            role: "user",
            content: validTools.map((tool) => claudeToolResultBlockFromToolPart(tool, targetModel)),
          });
        }
      }

      if (contentBuffer.length > 0) {
        wireMessages.push({ role: "assistant", content: [...contentBuffer] });
      }
      continue;
    }

    const userBlocks = claudeUserBlocksFromParts(msg.parts, targetModel);
    if (userBlocks.length > 0) {
      wireMessages.push({ role: "user", content: userBlocks });
    }
  }

  return applyClaudeMessagesCacheControl(wireMessages, providerItem);
}


export function claudeToolsFromOpenAiTools(tools: any[], providerItem: Provider) {
  return tools
    .map((tool, index) => {
      const fn = tool?.function ?? {};
      const name = String(fn.name ?? "");
      if (!name) return null;
      return {
        name,
        description: String(fn.description ?? ""),
        input_schema: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} },
        ...(claudePromptCachingEnabled(providerItem) && index === tools.length - 1
          ? { cache_control: claudeCacheControlEphemeral(providerItem) }
          : {}),
      };
    })
    .filter(Boolean);
}

// 递归剔除 Google Gemini 不支持的 JSON Schema 关键字。镜像安卓
// me/rerere/ai/util/Request.kt 的 removeElements + GoogleProvider 中对
// functionDeclarations.parameters 的清理（const/format/additionalProperties/enum 等）。

export const GOOGLE_SCHEMA_STRIP_KEYS = new Set([
  "const",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "additionalProperties",
  // propertyNames(安卓 4391d5a5,#1935):开源 MCP 工具 schema 常用的键名模式校验,
  // Gemini functionDeclarations 不认——发出即 400 拒整条请求。
  "propertyNames",
  "enum",
]);


export function googleStripSchemaKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => googleStripSchemaKeys(item));
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, val] of Object.entries(value)) {
      if (GOOGLE_SCHEMA_STRIP_KEYS.has(key)) continue;
      out[key] = googleStripSchemaKeys(val as JsonValue);
    }
    return out;
  }
  return value;
}

// 把 OpenAI 格式的 function tools 转成 Gemini functionDeclarations，镜像安卓
// GoogleProvider.buildCompletionRequestBody:418-445。

export function googleFunctionDeclarations(tools: any[]) {
  return tools
    .map((tool) => {
      const fn = tool?.function ?? {};
      const name = String(fn.name ?? "");
      if (!name) return null;
      return {
        name,
        description: String(fn.description ?? ""),
        parameters: googleStripSchemaKeys(isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} }),
      };
    })
    .filter(Boolean);
}

/** Gemini generateContent 一跳直出编码器(镜像 Android GoogleProvider.buildContents):
 *  - USER / TOOL 消息经 materializeMessageParts 直转 text / inlineData;
 *  - ASSISTANT 消息按工具边界分组:同一工具组的并行 functionCall 合入单条 model 消息,
 *    对应的所有并行 functionResponse 合入紧随的单条 user 消息(避免多条独立 user 消息 400);
 *  - thoughtSignature 仅在同模型(msg.modelId === targetModel.id)时回传,跨模型切换自动剥离。 */
export function googleContentsFromUiMessages(
  messages: Message[],
  targetModel?: Model,
): Record<string, JsonValue>[] {
  const budgetedMessages = selectHistoryMessagesWithinImageBudget(messages, targetModel);
  const contents: Record<string, JsonValue>[] = [];

  for (const msg of budgetedMessages) {
    if (msg.role === "SYSTEM") continue;

    if (msg.role === "ASSISTANT") {
      const sameModel = Boolean(msg.modelId && targetModel && msg.modelId === targetModel.id);
      const groups = groupAssistantPartsByToolBoundary(msg.parts);
      const modelPartsBuffer: Record<string, JsonValue>[] = [];

      for (const group of groups) {
        if (group.kind === "content") {
          for (const part of group.parts) {
            if (!isRecord(part)) continue;
            if (part.type === "text") {
              const text = String(part.text ?? "").trim();
              if (text) modelPartsBuffer.push({ text });
              continue;
            }
            if (part.type === "image") {
              const rawUrl = String(part.url ?? "");
              const canReplayImage = !targetModel || supportsInputModality(targetModel, "IMAGE");
              const url = canReplayImage ? dataUrlForMessageUrl(rawUrl) : rawUrl;
              const parsed = canReplayImage ? parseDataUrl(url) : null;
              if (parsed) {
                const metadata = isRecord(part.metadata) ? part.metadata : {};
                const thoughtSignature =
                  sameModel && typeof metadata.thoughtSignature === "string" && metadata.thoughtSignature.trim().length > 0
                    ? metadata.thoughtSignature.trim()
                    : undefined;
                modelPartsBuffer.push({
                  inlineData: { mimeType: parsed.mime, data: parsed.data },
                  ...(thoughtSignature ? { thoughtSignature } : {}),
                });
              } else if (rawUrl) {
                modelPartsBuffer.push({ text: `[image] ${rawUrl}` });
              }
              continue;
            }
            if (part.type === "document" || part.type === "audio" || part.type === "video") {
              const url = String(part.url ?? "");
              const name = String(part.fileName ?? part.type);
              if (url) modelPartsBuffer.push({ text: `[${name}] ${url}` });
              continue;
            }
          }
          continue;
        }

        const validTools = group.tools.filter(
          (tool): tool is Record<string, JsonValue> => isRecord(tool) && String(tool.toolName ?? "").trim().length > 0,
        );
        for (const tool of validTools) {
          const metadata = isRecord(tool.metadata) ? tool.metadata : {};
          const thoughtSignature =
            sameModel && typeof metadata.thoughtSignature === "string" && metadata.thoughtSignature.trim().length > 0
              ? metadata.thoughtSignature.trim()
              : undefined;
          modelPartsBuffer.push({
            functionCall: {
              name: String(tool.toolName ?? "").trim(),
              args: parseToolInput(toolArgumentsJson(tool.input)),
            },
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        }
        if (modelPartsBuffer.length > 0) {
          contents.push({ role: "model", parts: [...modelPartsBuffer] });
          modelPartsBuffer.length = 0;
        }
        if (validTools.length > 0) {
          contents.push({
            role: "user",
            parts: validTools.map((tool) => ({
              functionResponse: {
                name: String(tool.toolName ?? "").trim(),
                response: { result: toolResultTextForApi(tool) },
              },
            })),
          });
        }
      }

      if (modelPartsBuffer.length > 0) {
        contents.push({ role: "model", parts: [...modelPartsBuffer] });
      }
      continue;
    }

    const parts: Record<string, JsonValue>[] = [];
    for (const item of materializeMessageParts(msg.parts, targetModel)) {
      if (item.kind === "text") {
        if (item.text) parts.push({ text: item.text });
      } else if (item.parsed) {
        parts.push({ inlineData: { mimeType: item.parsed.mime, data: item.parsed.data } });
      } else if (item.url) {
        parts.push({ text: `[Image: ${item.url}]` });
      }
    }
    if (parts.length > 0) contents.push({ role: "user", parts });
  }

  return contents;
}

// 构建 Gemini 的 generationConfig（含 thinkingConfig）。镜像安卓
// GoogleProvider.buildCompletionRequestBody:366-409。

export function googleGenerationConfig(modelItem: Model, assistant: Assistant, providerItem?: Provider) {
  const config: Record<string, JsonValue> = {};
  if (assistant.temperature != null) config.temperature = assistant.temperature;
  if (assistant.topP != null) config.topP = assistant.topP;
  if (assistant.maxTokens != null) config.maxOutputTokens = assistant.maxTokens;
  if (supportsOutputModality(modelItem, "IMAGE")) {
    config.responseModalities = ["TEXT", "IMAGE"];
  }
  const effectiveProvider =
    providerItem && providerItem.type === "google"
      ? { ...providerItem, useInteractionsApi: false }
      : {
          id: providerItem?.id ?? "",
          name: providerItem?.name ?? "Google",
          type: "google" as const,
          baseUrl: providerItem?.baseUrl || "https://generativelanguage.googleapis.com/v1beta",
        };
  const spec = resolveModelSpec(undefined, effectiveProvider, modelItem);
  const holder: Record<string, unknown> = { generationConfig: config };
  const encoded = applyReasoningToBody(holder, spec, assistant.reasoningLevel);
  applySamplingToBody(holder, spec, encoded.effectiveReasoningOff);
  return (holder.generationConfig as Record<string, JsonValue>) ?? config;
}


export const GOOGLE_SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "OFF" },
];

// 构建 Gemini 的完整请求体。镜像安卓 GoogleProvider.buildCompletionRequestBody。

export function groupAssistantPartsByToolBoundary(parts: MessagePart[]): Array<
  { kind: "content"; parts: JsonValue[] } | { kind: "tools"; tools: JsonValue[] }
> {
  const groups: Array<{ kind: "content"; parts: JsonValue[] } | { kind: "tools"; tools: JsonValue[] }> = [];
  let pendingContent: JsonValue[] = [];
  let pendingTools: JsonValue[] = [];
  const flushContent = () => {
    if (pendingContent.length) {
      groups.push({ kind: "content", parts: pendingContent });
      pendingContent = [];
    }
  };
  const flushTools = () => {
    if (pendingTools.length) {
      groups.push({ kind: "tools", tools: pendingTools });
      pendingTools = [];
    }
  };
  for (const part of parts) {
    if (isRecord(part) && part.type === "tool") {
      flushContent();
      pendingTools.push(part);
    } else {
      flushTools();
      pendingContent.push(part);
    }
  }
  flushContent();
  flushTools();
  return groups;
}


/** OpenAI Chat Completions 一跳直出编码器:直接产出干净线上 messages,
 *  role:"tool" 消息仅携带标准 { role, tool_call_id, content },无需偷塞私有字段与出线洗白。 */
export function openAiChatMessagesFromUiMessages(
  systemText: string,
  messages: Message[],
  targetModel?: Model,
  includeHistoryReasoning = true,
  requireEmptyReasoningOnToolCall = false,
): ApiMessage[] {
  const budgetedMessages = selectHistoryMessagesWithinImageBudget(messages, targetModel);
  const items: ApiMessage[] = [];
  if (systemText) {
    items.push({ role: "system", content: systemText });
  }
  for (const selected of budgetedMessages) {
    if (selected.role === "SYSTEM") continue;
    if (selected.role === "ASSISTANT") {
      appendOpenAiAssistantWireMessages(items, selected, includeHistoryReasoning, requireEmptyReasoningOnToolCall);
      continue;
    }
    const role = selected.role === "TOOL" ? "tool" : "user";
    const rawContent = textFromParts(selected.parts);
    const content = apiContentFromParts(selected.parts, rawContent, targetModel);
    if (!content) continue;
    items.push({ role, content });
  }
  return items;
}

export function appendOpenAiAssistantWireMessages(
  items: ApiMessage[],
  message: Message,
  includeReasoning: boolean,
  requireEmptyReasoningOnToolCall = false,
) {
  const groups = groupAssistantPartsByToolBoundary(message.parts);
  const contentBuffer: string[] = [];
  let reasoningBuffer = "";

  const flushAssistant = (tools: JsonValue[] = []) => {
    const content = contentBuffer.join("\n").trim();
    const reasoning = reasoningBuffer.trim();
    if (!content && !reasoning && tools.length === 0) return;
    const payload: ApiMessage = {
      role: "assistant",
      content,
    };
    if (includeReasoning && (reasoning || (requireEmptyReasoningOnToolCall && tools.length > 0))) {
      payload.reasoning_content = reasoning;
    }
    if (tools.length) {
      payload.tool_calls = tools.map((tool) => {
        const record = isRecord(tool) ? tool : {};
        return {
          id: String(record.toolCallId ?? id()),
          type: "function",
          function: {
            name: String(record.toolName ?? ""),
            arguments: toolArgumentsJson(record.input),
          },
        };
      });
    }
    items.push(payload);
    contentBuffer.length = 0;
    reasoningBuffer = "";
  };

  for (const group of groups) {
    if (group.kind === "content") {
      for (const part of group.parts) {
        if (!isRecord(part)) continue;
        if (part.type === "reasoning") {
          const reasoning = String(part.reasoning ?? "").trim();
          if (reasoning) reasoningBuffer += `${reasoningBuffer ? "\n" : ""}${reasoning}`;
          continue;
        }
        if (part.type === "text") {
          const text = String(part.text ?? "").trim();
          if (text) contentBuffer.push(text);
          continue;
        }
        if (part.type === "image" || part.type === "document" || part.type === "audio" || part.type === "video") {
          const url = String(part.url ?? "");
          const name = String(part.fileName ?? part.type);
          if (url) contentBuffer.push(`[${name}] ${url}`);
          continue;
        }
      }
      continue;
    }
    flushAssistant(group.tools);
    for (const part of group.tools) {
      if (!isRecord(part)) continue;
      items.push({
        role: "tool",
        tool_call_id: String(part.toolCallId ?? ""),
        content: toolResultTextForApi(part),
      });
    }
  }
  flushAssistant();
}


// reasoningLevelNormalized 上提至 model-providers/request-dialect(方言单源,工作区引擎同用)。

// budgetTokensFor 上提至 model-providers/request-dialect(方言单源,工作区引擎同用)。

// DeepSeek 系列模型的特色是展示原始思维链。当 DeepSeek 走 Anthropic(Claude) 格式时，
// 用 display:"raw" 而非 "summarized"，让用户看到完整的思维链而非摘要。其它模型保持
// "summarized"。匹配 deepseek-r1 / deepseek-reasoner / deepseek-v4 等当前与未来命名。

export function isDeepSeekModel(modelItem: Model) {
  return /deepseek/i.test(String(modelItem.modelId ?? ""));
}

// 构建 Claude(Anthropic) 的 thinking + output_config 负载，主路径与辅助路径共用，
// 对齐安卓 ClaudeProvider.buildMessageRequest:308-331。

export function claudeThinkingPayload(
  modelItem: Model,
  level: string | null | undefined,
  providerItem?: Provider,
  maxTokens?: number | null,
): Record<string, JsonValue> {
  const effectiveProvider =
    providerItem && providerItem.type === "claude"
      ? providerItem
      : {
          id: providerItem?.id ?? "",
          name: providerItem?.name ?? "Claude",
          type: "claude" as const,
          baseUrl: providerItem?.baseUrl || "https://api.anthropic.com/v1",
        };
  const spec = resolveModelSpec(undefined, effectiveProvider, modelItem);
  return encodeReasoningPayload(spec, level, { maxTokens }).payload;
}


export function supportsAbility(modelItem: Model, ability: string) {
  return (modelItem.abilities ?? []).map((item) => String(item).toUpperCase()).includes(ability.toUpperCase());
}


export function supportsInputModality(modelItem: Model, modality: string) {
  return (modelItem.inputModalities ?? []).map((item) => String(item).toUpperCase()).includes(modality.toUpperCase());
}


export function supportsOutputModality(modelItem: Model, modality: string) {
  return (modelItem.outputModalities ?? []).map((item) => String(item).toUpperCase()).includes(modality.toUpperCase());
}


export function hasBuiltInTool(modelItem: Model, toolType: string) {
  return (Array.isArray(modelItem.tools) ? modelItem.tools : []).some((tool) => {
    if (typeof tool === "string") return tool.toLowerCase() === toolType.toLowerCase();
    if (tool && typeof tool === "object" && !Array.isArray(tool)) return String(tool.type ?? "").toLowerCase() === toolType.toLowerCase();
    return false;
  });
}


/** 防双搜唯一裁决(对齐安卓 ChatToolFactory.kt:21 shouldUseExternalWebSearch):
 *  全局外挂搜索开关开 **且** 模型未声明内置 search 时,才允许注入外挂 search_web。
 *  模型自带内置搜索(Google googleSearch / OpenAI Responses web_search)时,外挂必须
 *  让位——否则同一轮模型手里同时攥着"服务端内置搜索"和"外挂 search_web"两套,可能
 *  重复调用、结果打架。Google 路在 conversation-encoding 已天然互斥(内置优先整组
 *  functionDeclarations 不发);本谓词补的是 OpenAI Responses 路(orchestrator 把
 *  functionTools 与 responseApiBuiltInTools 并列发出)与一切未来引擎。
 *
 *  单源纪律:外挂 search_web 的唯一注入源 openAiSearchTools(tools/bound)经本谓词门控,
 *  聊天引擎(conversationFunctionTools)与工作区引擎的应用工具面(engines/app-tools)同口消费——
 *  未来新引擎只要从同一注入源取外挂搜索,天然继承本闸,无需各自复刻判定。 */
export function shouldUseExternalWebSearch(enableWebSearch: boolean, modelItem: Model | null | undefined) {
  return enableWebSearch && !(modelItem && hasBuiltInTool(modelItem, "search"));
}


export function responseApiBuiltInTools(modelItem: Model) {
  const tools: Record<string, JsonValue>[] = [];
  if (hasBuiltInTool(modelItem, "search")) tools.push({ type: "web_search" });
  return tools;
}


/** Responses 函数工具声明（orchestrator 流式/非流式两出口的单源投影）。
 *  strict:false 必须显式发（安卓 a6dbb8cd 同步,#1990）:Responses 对 function 工具
 *  不带 strict 时按严格模式处理,schema 里的可选字段全部被视作必填,模型只能给本应
 *  省略的字段硬填默认值(0/""/[]),下游按 schema 校验参数即失败。关掉 strict 让
 *  schema 的 optional 语义如实生效。 */
export function responseApiFunctionTool(tool: { function: { name?: unknown; description?: unknown; parameters?: unknown } }) {
  return {
    type: "function" as const,
    name: String(tool.function.name ?? ""),
    description: String(tool.function.description ?? ""),
    parameters: tool.function.parameters ?? { type: "object", properties: {} },
    strict: false as const,
  };
}


export function openAiChatCompletionsModalities(modelItem: Model, providerItem: Provider) {
  if (hostOfProvider(providerItem) === "openrouter.ai" && supportsOutputModality(modelItem, "IMAGE")) {
    return ["image", "text"];
  }
  return undefined;
}


export function responseProviderCapabilities(providerItem: Provider, modelId = "") {
  const supported = supportsOpenAiResponsesReasoningSummary(hostOfProvider(providerItem), modelId);
  return { supportsReasoningSummary: supported, supportsEncryptedContent: supported };
}


export function responseApiReasoningForProvider(providerItem: Provider, modelItem: Model, level: string | null | undefined) {
  const effectiveProvider: Provider = { ...providerItem, type: "openai", useResponseApi: true };
  const spec = resolveModelSpec(undefined, effectiveProvider, modelItem);
  const encoded = encodeReasoningPayload(spec, level);
  const reasoning = encoded.payload.reasoning;
  return isRecord(reasoning) ? (reasoning as Record<string, JsonValue>) : undefined;
}


export function responseApiIncludeForProvider(providerItem: Provider, modelItem: Model, level?: string | null) {
  const effectiveProvider: Provider = { ...providerItem, type: "openai", useResponseApi: true };
  const spec = resolveModelSpec(undefined, effectiveProvider, modelItem);
  return encodeReasoningPayload(spec, level).responsesInclude;
}


export function responseApiContentFromUiParts(parts: JsonValue[], role: string) {
  const content = documentPartsFirst(parts)
    .flatMap((part) => {
      if (!isRecord(part)) return [];
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        return [{
          type: role === "assistant" ? "output_text" : "input_text",
          text: String(part.text ?? ""),
        }];
      }
      if (part.type === "image") {
        return responseApiImageParts(part, role);
      }
      if (part.type === "image_url" || part.type === "input_image" || part.type === "output_image") {
        const rawImageUrl = isRecord(part.image_url) ? part.image_url.url : part.image_url;
        const url = String(rawImageUrl ?? part.url ?? "");
        return [{
          type: role === "assistant" ? "output_image" : "input_image",
          image_url: url,
        }];
      }
      if (part.type === "document") return [responseApiDocumentPart(part)];
      if (part.type === "audio" || part.type === "video") return [responseApiTextPart(`[${part.type}: ${String(part.url ?? "")}]`, role)];
      return [];
    })
    .filter(Boolean);
  const singlePart = content.length === 1 ? content[0] : undefined;
  if (isRecord(singlePart) && (singlePart.type === "input_text" || singlePart.type === "output_text") && "text" in singlePart) {
    return String(singlePart.text ?? "");
  }
  return content;
}


export function responseApiReasoningItem(part: Record<string, JsonValue>) {
  const reasoning = String(part.reasoning ?? "").trim();
  if (!reasoning) return null;
  const metadata = isRecord(part.metadata) ? part.metadata : {};
  const payload: Record<string, JsonValue> = {
    type: "reasoning",
    summary: [{ type: "summary_text", text: reasoning }],
  };
  const reasoningId = String(metadata.reasoning_id ?? "").trim();
  if (reasoningId) payload.id = reasoningId;
  const encryptedContent = String(metadata.encrypted_content ?? "").trim();
  if (encryptedContent) payload.encrypted_content = encryptedContent;
  return payload;
}


export function responseApiTextPart(text: string, role: string) {
  return { type: role === "assistant" ? "output_text" : "input_text", text };
}


function responseApiImageParts(part: Record<string, JsonValue>, role: string) {
  const rawUrl = String(part.url ?? "");
  if (!rawUrl) return [];
  if (role === "assistant") {
    return [responseApiTextPart(rawUrl.startsWith("data:") ? "[image]" : `[image] ${rawUrl}`, "assistant")];
  }
  const prepared = preparedImagesForMessageUrl(rawUrl);
  const urls = prepared.urls.filter(Boolean);
  if (urls.length === 0) return [];
  const items: Array<Record<string, string>> = [];
  if (urls.length > 1) {
    items.push(
      responseApiTextPart(
        formatLongImageSliceNote(urls.length, {
          originalWidth: prepared.originalWidth,
          originalHeight: prepared.originalHeight,
        }),
        role,
      ),
    );
  }
  for (const url of urls) {
    items.push({ type: "input_image", image_url: url });
  }
  return items;
}


export function responseApiDocumentPart(part: Record<string, JsonValue>) {
  const fileName = String(part.fileName ?? "document");
  const url = String(part.url ?? "");
  const entry = fileEntryFromApiUrl(url);
  // 3-4:同上,只读缓存+后台补抽。
  const extractedText = entry ? readExtractedTextSync(entry).trim() : "";
  if (!extractedText && entry) ensureExtractedTextAsync(entry);
  return responseApiTextPart(
    extractedText ? documentPromptText(fileName, extractedText) : fallbackDocumentText({ fileName, url, entry: entry ?? null }),
    "user",
  );
}


/** UI 消息 → Responses API input 项数组。includeReasoningItems 控制历史 reasoning
 *  项（{type:"reasoning", summary:[…]}）是否回传：OpenAI 私有形态，仅官方主机接受，
 *  第三方端点（火山等）解析不了直接 400——判定在调用方（conversationResponseApiInput）
 *  按主机方言 + provider 开关决定，本函数默认 true 跟随 OpenAI 官方语义。 */
export function responseApiMessagesFromUiMessages(messages: Message[], targetModel?: Model, includeReasoningItems = true) {
  const budgetedMessages = selectHistoryMessagesWithinImageBudget(messages, targetModel);
  const items: ApiMessage[] = [];
  for (const messageValue of budgetedMessages) {
    if (messageValue.role === "SYSTEM") continue;
    if (messageValue.role === "ASSISTANT") {
      const contentBuffer: JsonValue[] = [];
      const flushContent = () => {
        const content = responseApiContentFromUiParts(contentBuffer, "assistant");
        const hasContent = typeof content === "string"
          ? content.trim().length > 0
          : Array.isArray(content) && content.length > 0;
        if (hasContent) items.push({ role: "assistant", content });
        contentBuffer.length = 0;
      };
      for (const part of messageValue.parts) {
        if (!isRecord(part)) continue;
        if (part.type === "reasoning") {
          flushContent();
          if (includeReasoningItems) {
            const reasoningItem = responseApiReasoningItem(part);
            if (reasoningItem) items.push(reasoningItem);
          }
          continue;
        }
        if (part.type === "image") {
          contentBuffer.push(part);
          continue;
        }
        if (part.type === "text" || part.type === "document" || part.type === "audio" || part.type === "video") {
          if (part.type === "document") contentBuffer.push(responseApiDocumentPart(part));
          else if (part.type === "audio" || part.type === "video") contentBuffer.push(responseApiTextPart(`[${part.type}: ${String(part.url ?? "")}]`, "assistant"));
          else contentBuffer.push(part);
          continue;
        }
        if (part.type === "tool") {
          flushContent();
          items.push({
            type: "function_call",
            call_id: String(part.toolCallId ?? ""),
            name: String(part.toolName ?? ""),
            arguments: toolArgumentsJson(part.input),
          });
          items.push({
            type: "function_call_output",
            call_id: String(part.toolCallId ?? ""),
            output: toolResultTextForApi(part),
          });
        }
      }
      flushContent();
      continue;
    }
    const role = messageValue.role === "TOOL" ? "tool" : "user";
    const materialized = materializeMessageParts(messageValue.parts, targetModel);
    if (materialized.length === 0) continue;
    if (materialized.length === 1 && materialized[0]!.kind === "text") {
      if (materialized[0]!.text.trim().length > 0) {
        items.push({ role, content: materialized[0]!.text });
      }
      continue;
    }
    const content = materialized.map((part) =>
      part.kind === "text"
        ? responseApiTextPart(part.text, role)
        : { type: "input_image", image_url: part.url },
    );
    if (content.length > 0) items.push({ role, content });
  }
  return items;
}


export function isModelAllowTemperature(
  modelItem: Model,
  providerItem?: Provider,
  reasoningLevel?: string | null,
) {
  const effectiveProvider = providerItem ?? {
    id: "",
    name: "OpenAI",
    type: "openai" as const,
    baseUrl: "https://api.openai.com/v1",
  };
  const spec = resolveModelSpec(undefined, effectiveProvider, modelItem);
  return isSamplingAllowedForSpec(spec, reasoningLevel);
}


export function reasoningPayloadForProvider(providerItem: Provider, modelItem: Model, level: string | null | undefined) {
  const effectiveProvider: Provider = { ...providerItem, type: "openai", useResponseApi: false };
  const spec = resolveModelSpec(undefined, effectiveProvider, modelItem);
  return encodeReasoningPayload(spec, level).payload;
}


export function auxiliaryReasoningPayloadForProvider(providerItem: Provider, modelItem: Model, level: string | null | undefined) {
  if (!level || !supportsAbility(modelItem, "REASONING")) return {};
  return reasoningPayloadForProvider(providerItem, modelItem, level);
}


