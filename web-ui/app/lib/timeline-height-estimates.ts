/**
 * 会话虚拟时间线（Virtuoso）的按消息实测高度缓存与 O(N) 结构化冷启动估算器。
 *
 * 设计目标：
 * 1. 取代一刀切 `defaultItemHeight=600`（对 70~150px 用户短消息高估 450px+，对 2000~3200px 助手长回复低估 1500px+），
 *    从源头收敛向上滚动跨过 overscan 边界挂载条目时的 `scrollHeight` 突变与滚动条滑块跳变；
 * 2. 以列宽分桶（`widthBucket`）+ `messageId` 缓存已挂载消息的实测 `offsetHeight`，二次访问与来回滚动误差收敛至 0~1px；
 * 3. 冷启动估算严格遵循代码块/HTML 预览/Markdown 表格的 `420px` 主体封顶约束，单遍零分配扫描。
 */

import type { MessageDto } from "~/types";

const MAX_MEASURED_TIMELINE_HEIGHTS = 2048;
const measuredTimelineHeightCache = new Map<string, number>();

export function quantizeTimelineColumnWidth(scrollerWidthPx: number): {
  effectiveColWidth: number;
  widthBucket: number;
} {
  // MessageRow 样式为 w-full max-w-3xl(768px) px-4(左右共 32px)，正文有效列宽上限为 736px
  const effectiveColWidth =
    scrollerWidthPx > 0 ? Math.min(736, Math.max(240, scrollerWidthPx - 32)) : 736;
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

export function estimateTimelineMessageHeight(
  message: MessageDto,
  effectiveColWidth: number,
): number {
  if (message.role === "USER") {
    const bubbleColWidth = Math.max(200, Math.floor(effectiveColWidth * 0.76));
    let height = 56;
    for (const part of message.parts) {
      if (part.type === "text") {
        height += Math.max(24, estimateMarkdownBlockHeight(part.text, bubbleColWidth));
      } else if (part.type === "image") {
        height += 208;
      } else if (part.type === "document" || part.type === "audio" || part.type === "video") {
        height += 52;
      }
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
  for (const part of message.parts) {
    if (part.type === "text") {
      height += estimateMarkdownBlockHeight(part.text, effectiveColWidth);
    } else if (part.type === "reasoning") {
      // 已完结回复中的思维链默认折叠为单行摘要卡；仅思考中且尚无正文时按展开预览窗高度估算
      height += hasFinalContent ? 44 : 148;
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
