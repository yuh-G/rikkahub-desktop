/**
 * 会话虚拟时间线（Virtuoso）的按消息实测高度缓存与 O(N) 结构化冷启动估算器。
 *
 * 设计目标：
 * 1. 取代一刀切 `defaultItemHeight=600`（对 70~150px 用户短消息高估 450px+，对 2000~3200px 助手长回复低估 1500px+），
 *    从源头收敛向上滚动跨过 overscan 边界挂载条目时的 `scrollHeight` 突变与滚动条滑块跳变；
 * 2. 以列宽分桶（`widthBucket`）+ `messageId` 缓存已挂载消息的实测 `offsetHeight`，二次访问与来回滚动误差收敛至 0~1px；
 * 3. 冷启动估算严格遵循代码块/HTML 预览/Markdown 表格的 `420px` 主体封顶约束，单遍零分配扫描。
 */

import {
  CHAT_COLUMN_INLINE_PADDING_PX,
  DEFAULT_CHAT_COLUMN_MAX_REM,
  resolveChatColumnBoxWidthPx,
  type ChatColumnWidthOptions,
} from "@server/foundation/chat-layout";
import type { MessageDto } from "~/types";
import { groupMessageParts, thinkingBlockKey } from "./message-grouping";

const MAX_MEASURED_TIMELINE_HEIGHTS = 2048;
const measuredTimelineHeightCache = new Map<string, number>();

export function quantizeTimelineColumnWidth(
  scrollerWidthPx: number,
  options?: ChatColumnWidthOptions,
): {
  effectiveColWidth: number;
  widthBucket: number;
} {
  const rootFontPx =
    options?.rootFontSizePx && Number.isFinite(options.rootFontSizePx) && options.rootFontSizePx > 0
      ? options.rootFontSizePx
      : 16;
  // MessageRow 样式为 .rk-chat-column px-4(左右共 32px)：默认上限 768-32=736px，宽布局按单侧边距动态伸展
  const boxWidth =
    scrollerWidthPx > 0
      ? resolveChatColumnBoxWidthPx(scrollerWidthPx, options)
      : DEFAULT_CHAT_COLUMN_MAX_REM * rootFontPx;
  const effectiveColWidth = Math.max(240, Math.round(boxWidth - CHAT_COLUMN_INLINE_PADDING_PX));
  return {
    effectiveColWidth,
    widthBucket: Math.round(effectiveColWidth / 32),
  };
}

export function readMeasuredTimelineHeight(
  widthBucket: number,
  messageId: string,
): number | undefined {
  const key = `${widthBucket}:${messageId}`;
  const hit = measuredTimelineHeightCache.get(key);
  if (hit === undefined) return undefined;
  measuredTimelineHeightCache.delete(key);
  measuredTimelineHeightCache.set(key, hit);
  return hit;
}

export function recordMeasuredTimelineHeight(
  widthBucket: number,
  messageId: string,
  heightPx: number,
): void {
  if (!messageId || !(heightPx > 0)) return;
  const rounded = Math.round(heightPx);
  const key = `${widthBucket}:${messageId}`;
  if (measuredTimelineHeightCache.has(key)) {
    measuredTimelineHeightCache.delete(key);
  } else if (measuredTimelineHeightCache.size >= MAX_MEASURED_TIMELINE_HEIGHTS) {
    const oldest = measuredTimelineHeightCache.keys().next().value;
    if (typeof oldest === "string") {
      measuredTimelineHeightCache.delete(oldest);
    }
  }
  measuredTimelineHeightCache.set(key, rounded);
}

export function clearMeasuredTimelineHeightsForTests(): void {
  measuredTimelineHeightCache.clear();
}

export function estimateMarkdownBlockHeight(text: string, effectiveColWidth: number): number {
  const len = text.length;
  if (len === 0) return 0;
  const asciiColsPerLine = Math.max(28, Math.floor(effectiveColWidth / 8.6));
  let totalPx = 0;
  let inFence = false;
  let fenceLang = "";
  let fenceLines = 0;
  let tableRows = 0;

  const flushTable = () => {
    if (tableRows > 0) {
      // MarkdownTable 受 max-h-[420px] 封顶
      totalPx += Math.min(420, tableRows * 38 + 10) + 24;
      tableRows = 0;
    }
  };

  let lineStart = 0;
  while (lineStart <= len) {
    const nlIdx = text.indexOf("\n", lineStart);
    const lineEnd = nlIdx === -1 ? len : nlIdx;
    let firstNonWs = lineStart;
    while (
      firstNonWs < lineEnd &&
      (text.charCodeAt(firstNonWs) === 32 || text.charCodeAt(firstNonWs) === 9)
    ) {
      firstNonWs += 1;
    }
    const trimmedLen = lineEnd - firstNonWs;

    const c0 = firstNonWs < lineEnd ? text.charCodeAt(firstNonWs) : 0;
    const isFenceDelimiter =
      trimmedLen >= 3 &&
      ((c0 === 96 &&
        text.charCodeAt(firstNonWs + 1) === 96 &&
        text.charCodeAt(firstNonWs + 2) === 96) ||
        (c0 === 126 &&
          text.charCodeAt(firstNonWs + 1) === 126 &&
          text.charCodeAt(firstNonWs + 2) === 126));

    if (isFenceDelimiter) {
      flushTable();
      if (!inFence) {
        inFence = true;
        fenceLines = 0;
        fenceLang = text
          .slice(firstNonWs + 3, Math.min(lineEnd, firstNonWs + 24))
          .trim()
          .toLowerCase();
      } else {
        inFence = false;
        if (fenceLang === "html" || fenceLang === "svg") {
          totalPx += 484;
        } else if (fenceLang === "mermaid") {
          totalPx += 360;
        } else {
          // CodeBlock 主体受 max-h-[420px] 封顶，外加标题栏与上下外边距
          totalPx += Math.min(420, Math.max(56, fenceLines * 20 + 24)) + 64;
        }
        fenceLang = "";
        fenceLines = 0;
      }
    } else if (inFence) {
      fenceLines += 1;
    } else if (trimmedLen === 0) {
      flushTable();
      totalPx += 8;
    } else if (c0 === 124 /* '|' */) {
      tableRows += 1;
    } else {
      flushTable();
      const isHeading = c0 === 35 /* '#' */;
      let visualCols = 0;
      for (let i = firstNonWs; i < lineEnd; i += 1) {
        visualCols += text.charCodeAt(i) > 0x2e80 ? 1.85 : 1;
      }
      const wrapped = Math.max(1, Math.ceil(visualCols / asciiColsPerLine));
      totalPx += isHeading ? wrapped * 28 + 14 : Math.round(wrapped * 22.5 + 2);
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  flushTable();
  if (inFence) {
    totalPx += Math.min(420, Math.max(56, fenceLines * 20 + 24)) + 64;
  }
  return totalPx;
}

export interface TimelineMessageHeightEstimateOptions {
  /** 是否在回复完成后自动折叠思维链（默认 true）。为 false 时历史思维链按展开态真实高度估算。 */
  autoCloseThinking?: boolean;
  /** 用户显式展开/折叠过的思维链键表（来自 useChainExpandStore）。 */
  expandedByKey?: Record<string, boolean>;
}

export function estimateTimelineMessageHeight(
  message: MessageDto,
  effectiveColWidth: number,
  options?: TimelineMessageHeightEstimateOptions,
): number {
  if (message.role === "USER") {
    const bubbleColWidth = Math.max(200, Math.floor(effectiveColWidth * 0.76));
    const attachMaxWidth = Math.max(180, Math.floor(effectiveColWidth * 0.85));
    let height = 36;
    let chipCount = 0;
    let textHeight = 0;
    let hasText = false;
    let mediaHeight = 0;

    for (const part of message.parts) {
      if (part.type === "text" && /\S/.test(part.text)) {
        hasText = true;
        textHeight += Math.max(24, estimateMarkdownBlockHeight(part.text, bubbleColWidth));
      } else if (part.type === "image") {
        if (/\S/.test(part.url)) chipCount += 1;
      } else if (part.type === "document") {
        if (/\S/.test(part.url) || /\S/.test(part.fileName)) chipCount += 1;
      } else if (part.type === "video") {
        if (/\S/.test(part.url)) mediaHeight += 220;
      } else if (part.type === "audio") {
        if (/\S/.test(part.url)) mediaHeight += 84;
      }
    }

    if (chipCount > 0) {
      const chipsPerRow = Math.max(1, Math.floor(attachMaxWidth / 176));
      const rows = Math.ceil(chipCount / chipsPerRow);
      height += rows * 44 + (rows - 1) * 6;
    }
    if (mediaHeight > 0) {
      if (chipCount > 0) height += 8;
      height += mediaHeight;
    }
    if (hasText) {
      if (chipCount > 0 || mediaHeight > 0) height += 8;
      height += 20 + textHeight;
    }
    return Math.min(2400, Math.max(72, Math.round(height)));
  }

  let height = 96;
  let hasFinalContent = false;
  for (const part of message.parts) {
    if (part.type === "text" && part.text.trim().length > 0) {
      hasFinalContent = true;
      break;
    }
  }

  const autoCloseThinking = options?.autoCloseThinking !== false;
  const expandedByKey = options?.expandedByKey;
  let expandedReasoningIndices: Set<number> | null = null;
  if (!autoCloseThinking || (expandedByKey && Object.keys(expandedByKey).length > 0)) {
    const grouped = groupMessageParts(message.parts);
    const msgPrefix = message.id || "msg";
    for (const block of grouped) {
      if (block.type !== "thinking") continue;
      const blockKey = thinkingBlockKey(block);
      for (const step of block.steps) {
        if (step.type !== "reasoning") continue;
        const expandKey = `${msgPrefix}:${blockKey}:reasoning-${step.partIndex}`;
        const persisted = expandedByKey?.[expandKey];
        const isExpanded = persisted !== undefined ? persisted : !autoCloseThinking;
        if (isExpanded) {
          expandedReasoningIndices ??= new Set<number>();
          expandedReasoningIndices.add(step.partIndex);
        }
      }
    }
  }

  for (let idx = 0; idx < message.parts.length; idx += 1) {
    const part = message.parts[idx]!;
    if (part.type === "text") {
      height += estimateMarkdownBlockHeight(part.text, effectiveColWidth);
    } else if (part.type === "reasoning") {
      if (expandedReasoningIndices?.has(idx)) {
        // 展开态思维链使用 text-xs 紧凑排版（行高约为正文的 0.78 倍），外加步骤头部 44px
        const reasoningColWidth = Math.max(240, effectiveColWidth - 36);
        height += 44 + Math.round(estimateMarkdownBlockHeight(part.reasoning, reasoningColWidth) * 0.78);
      } else {
        // 已完结回复中的折叠态思维链为单行摘要卡；仅思考中且尚无正文时按展开预览窗高度估算
        height += hasFinalContent ? 44 : 148;
      }
    } else if (part.type === "tool") {
      height += part.toolName === "generate_image" ? 380 : 48;
    } else if (part.type === "image") {
      height += 320;
    } else if (part.type === "document" || part.type === "audio" || part.type === "video") {
      height += 64;
    }
  }
  return Math.max(112, Math.round(height));
}
