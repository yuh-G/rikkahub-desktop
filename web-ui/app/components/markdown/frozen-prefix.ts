// ===== 单树增量块级流式架构（零跨父重挂载 + 水位冻结 O(Δ) 切分 + 流式表格行级稳态）=====
//
// 核心不变式：
// 1. 同一父容器扁平块列表：每个顶层块以其在全文中的绝对字节起点 `start` 作为永久 React key，
//    从首字诞生 → 块封口 → 越过冻结水位晋升 → 流式结束收官全程驻留同一 DOM 树节点，
//    彻底根除代码块 / 表格 / HTML iframe 在晋升或收官时跨组件卸载重挂造成的闪白与重载；
// 2. 数据层冻结水位（frozenRaw）：已封口且越过回看余量的前序块移入 `frozenBlocks`，
//    `parseMarkdownIntoBlocks` 仅扫描 `content.slice(frozenRaw.length)`（常驻 < 2.5KB），
//    100KB 超长流式消息与思维链每帧切块开销恒为 O(Δ)；
// 3. 流式 GFM 表格行级稳态（stabilizeStreamingTableBlock）：在表头与分隔行确立后，
//    扣留尚未补齐列数与尾管道符的半截残行（超 160 字长行放行渐进展示），
//    根除逐字流式期间空白鬼影行闪烁、`table-layout: auto` 列宽横跳及 120Hz 全表 AST 重解析。

import { parseMarkdownIntoBlocks } from "streamdown";
import { findIncompleteFormula } from "./latex-guard";

/** 活动尾部超过该长度才尝试推进冻结水位：保持活动扫描窗轻盈（1~2 段，<0.5ms）。 */
export const STREAM_TAIL_PROMOTE_THRESHOLD = 1800;
/**
 * 推进冻结水位后活动尾部至少保留的散文字符数（对齐 420ms 跨行墨水显影最大在途跨度 380 字素）：
 * 防止新段落刚吐出数字符触发晋升时将上一段仍在淡入中的文字提前移出活动窗口。
 */
export const STREAM_TAIL_MIN_RETAIN_CHARS = 380;
/** 水位推进尝试未满足回看余量后，尾部需再增长这么多才重试（防止巨型单块逐帧重复尝试）。 */
export const STREAM_PROMOTE_RETRY_GROWTH = 1024;
/** 超长单行表格单元格渐进放行阈值（字符数）。 */
const STREAMING_TABLE_LONG_ROW_CHARS = 160;
/** 超长单换行散文段或顶层列表触发块内无损子切分的长度阈值（字符数）。 */
export const STREAM_SUBSPLIT_TRIGGER_CHARS = 960;
/** 块内无损子切分的最小子块跨度（字符数），使活动末块常驻 <1KB（<1.2ms AST 解析）。 */
export const STREAM_SUBSPLIT_MIN_CHUNK_CHARS = 640;

export type BlockSeamKind = "none" | "soft-paragraph" | "list";

/** 按 CommonMark 列表项内容列宽剥除每行至多 cols 个前导空格（cols<=0 时 O(1) 原引用直返）。 */
export function stripLeadingIndentCols(text: string, cols: number): string {
  if (cols <= 0 || !text) return text;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    let k = 0;
    while (k < cols && k < line.length && line[k] === " ") {
      k += 1;
    }
    if (k > 0) {
      lines[i] = line.slice(k);
    }
  }
  return lines.join("\n");
}

interface FenceState {
  inFence: boolean;
  fenceChar: string;
  fenceLen: number;
}

export interface FenceScan extends FenceState {
  source: string;
  consumed: number;
  sawMarker: boolean;
}

function applyFenceLine(
  state: FenceState,
  line: string,
  dedentCols = 0,
  allowDeindentAutoClose = true,
): void {
  let text = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (dedentCols > 0) {
    let k = 0;
    while (k < dedentCols && k < text.length && text[k] === " ") {
      k += 1;
    }
    if (k < dedentCols && text.slice(k).trim().length > 0) {
      if (allowDeindentAutoClose) {
        state.inFence = false;
        state.fenceChar = "";
        state.fenceLen = 0;
      }
      return;
    }
    text = text.slice(k);
  }
  let indent = 0;
  while (indent < text.length && text[indent] === " " && indent < 4) {
    indent += 1;
  }
  if (indent >= 4) return;
  const rest = text.slice(indent);
  const firstChar = rest[0];
  if (firstChar !== "`" && firstChar !== "~") return;
  let count = 0;
  while (count < rest.length && rest[count] === firstChar) {
    count += 1;
  }
  if (count < 3) return;
  const afterFence = rest.slice(count);
  if (!state.inFence) {
    if (firstChar !== "`" || !afterFence.includes("`")) {
      state.inFence = true;
      state.fenceChar = firstChar;
      state.fenceLen = count;
    }
  } else if (firstChar === state.fenceChar && count >= state.fenceLen && afterFence.trim() === "") {
    state.inFence = false;
    state.fenceChar = "";
    state.fenceLen = 0;
  }
}

/**
 * 判定带尾部间隙的块切片是否为已被闭合围栏行（含换行终止符）显式封口的 CommonMark 代码围栏：
 * CommonMark §4.5 中闭合围栏行一旦换行封口，无论下一行是单换行散文还是 `===`/`---`，都绝不可能重新并入该代码块。
 */
export function isSelfSealingClosedFenceSpan(spanWithGap: string, dedentCols = 0): boolean {
  if (!spanWithGap.endsWith("\n")) return false;
  const state: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  let start = 0;
  let sawOpener = false;
  const len = spanWithGap.length;
  while (start < len) {
    const nl = spanWithGap.indexOf("\n", start);
    const end = nl === -1 ? len : nl;
    const line = spanWithGap.slice(start, end);
    start = nl === -1 ? len : nl + 1;
    if (!sawOpener) {
      if (line.trim().length === 0) continue;
      applyFenceLine(state, line, dedentCols, false);
      if (!state.inFence) return false;
      sawOpener = true;
      continue;
    }
    if (state.inFence) {
      applyFenceLine(state, line, dedentCols, false);
    } else if (line.trim().length !== 0) {
      return false;
    }
  }
  return sawOpener && !state.inFence;
}

export function createFenceScan(): FenceScan {
  return { inFence: false, fenceChar: "", fenceLen: 0, source: "", consumed: 0, sawMarker: false };
}

function hasFenceMarkerFrom(text: string, from: number): boolean {
  const start = Math.max(0, from - 2);
  return text.indexOf("```", start) !== -1 || text.indexOf("~~~", start) !== -1;
}

/** 增量 O(Δ) 检测生长中的活动块是否位于未闭合代码围栏内。 */
export function scanUnclosedFence(scan: FenceScan, text: string): boolean {
  if (!text.startsWith(scan.source)) {
    scan.inFence = false;
    scan.fenceChar = "";
    scan.fenceLen = 0;
    scan.consumed = 0;
    scan.sawMarker = false;
  }

  if (!scan.sawMarker) {
    if (!hasFenceMarkerFrom(text, scan.consumed)) {
      scan.consumed = text.lastIndexOf("\n") + 1;
      scan.source = text;
      return false;
    }
    scan.sawMarker = true;
  }

  let start = scan.consumed;
  const len = text.length;
  while (start < len) {
    const end = text.indexOf("\n", start);
    if (end === -1) break;
    applyFenceLine(scan, text.slice(start, end));
    start = end + 1;
  }
  scan.consumed = start;
  scan.source = text;

  const tailState: FenceState = {
    inFence: scan.inFence,
    fenceChar: scan.fenceChar,
    fenceLen: scan.fenceLen,
  };
  applyFenceLine(tailState, text.slice(start));
  return tailState.inFence;
}

const GFM_TABLE_SEPARATOR_RE =
  /^\s*\|?[\s:-]*-{1,}[\s:-]*(?:\|[\s:-]*-{1,}[\s:-]*)+\|?\s*$|^\s*\|[\s:-]*-{1,}[\s:-]*\|\s*$/;

/** 快速 O(前两行) 判定顶层块是否为 GFM 表格（无需跑完整 marked/remark 解析）。 */
export function isStreamingTableBlock(block: string): boolean {
  if (!block.includes("|")) return false;
  let pos = 0;
  const len = block.length;
  let firstLine: string | null = null;
  let secondLine: string | null = null;
  while (pos < len && secondLine === null) {
    const nl = block.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    const rawLine =
      end > pos && block[end - 1] === "\r" ? block.slice(pos, end - 1) : block.slice(pos, end);
    pos = nl === -1 ? len : nl + 1;
    if (rawLine.trim() === "") continue;
    if (firstLine === null) {
      firstLine = rawLine;
      if (!firstLine.includes("|")) return false;
    } else {
      secondLine = rawLine;
    }
  }
  return secondLine !== null && GFM_TABLE_SEPARATOR_RE.test(secondLine);
}

/** 统计单行 GFM 表格（剥除首尾非转义管道符后）按非转义 `|` 分隔的列数。 */
function countGfmRowColumns(line: string): number {
  let trimmed = line.trim();
  if (!trimmed) return 0;
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }
  let cols = 1;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
      i += 1;
      continue;
    }
    if (trimmed[i] === "|") cols += 1;
  }
  return cols;
}

/**
 * 流式生长中的 GFM 表格行级稳态净化：
 * - 当表头 + 分隔行已确立后，若末尾未换行残行仅为空管道符 `|` 或列数尚未对齐（且不足超长行阈值），
 *   暂时回退至上一完整换行处，避免产生空白 `<tr>` 鬼影行、避免首列吞并半截文本引发表格列宽剧烈横跳，
 *   并将 `Streamdown` 全表 AST 解析次数从逐字符百余次压降至每行封口 1 次。
 */
export function stabilizeStreamingTableBlock(rawBlock: string): string {
  const lastNl = rawBlock.lastIndexOf("\n");
  if (lastNl === -1) return rawBlock;

  const completed = rawBlock.slice(0, lastNl).trimEnd();
  const incompleteLine = rawBlock.slice(lastNl + 1);
  const trimmedIncomplete = incompleteLine.trim();
  if (trimmedIncomplete.length === 0) {
    return completed;
  }
  if (!isStreamingTableBlock(completed)) {
    return rawBlock;
  }
  // 刚换行吐出孤立 `|` 时绝不渲染空白占位行
  if (/^\|+\s*$/.test(trimmedIncomplete)) {
    return completed;
  }
  if (incompleteLine.length >= STREAMING_TABLE_LONG_ROW_CHARS) {
    return rawBlock;
  }

  // 读取表头行期望列数与是否采用标准管道封尾格式
  let pos = 0;
  let headerLine = "";
  while (pos < completed.length) {
    const nl = completed.indexOf("\n", pos);
    const end = nl === -1 ? completed.length : nl;
    const candidate = completed.slice(pos, end).trim();
    pos = nl === -1 ? completed.length : nl + 1;
    if (candidate.length > 0) {
      headerLine = candidate;
      break;
    }
  }
  const expectedCols = countGfmRowColumns(headerLine);
  const usesClosingPipe = headerLine.endsWith("|") && !headerLine.endsWith("\\|");
  if (usesClosingPipe) {
    const closed =
      trimmedIncomplete.endsWith("|") &&
      !trimmedIncomplete.endsWith("\\|") &&
      countGfmRowColumns(trimmedIncomplete) >= expectedCols;
    return closed ? rawBlock : completed;
  }
  return completed;
}

/** 判定顶层块是否为不参与墨水淡入与散文折行相位预测的重组件块（围栏代码块或 GFM 表格）。 */
export function isNonFadeHeavyBlock(block: string): boolean {
  const trimmed = block.trimStart();
  if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
    return true;
  }
  return isStreamingTableBlock(trimmed);
}

export interface SingleFencedCodeBlock {
  readonly language: string;
  readonly code: string;
}

const SIMPLE_FENCE_LANG_RE = /^[A-Za-z0-9_-]*$/;

/**
 * O(行数) 判定并提取纯顶层围栏代码块（支持流式未闭合与已封口围栏）：
 * - 仅匹配 0 缩进标准围栏且不含 `\r`；
 * - info-string 首词仅含 `[A-Za-z0-9_-]*` 且排除 `math`（交由 Streamdown KaTeX 插件渲染）；
 * - 无语言且单行无换行的围栏返回 `null`，保持与 `MarkdownCode` 退化为 inline-code 的既有行为一致；
 * - 命中时直接渲染 `<CodeBlock>`，彻底绕过每帧 `remend` 与 `Streamdown` 全套 `unified` AST 管线。
 */
export function parseSingleFencedCodeBlock(
  rawBlock: string,
  allowUnclosed: boolean,
): SingleFencedCodeBlock | null {
  if (!rawBlock || rawBlock.includes("\r")) return null;

  let pos = 0;
  const len = rawBlock.length;
  while (pos < len) {
    const nl = rawBlock.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    let onlyWs = true;
    for (let i = pos; i < lineEnd; i += 1) {
      const ch = rawBlock[i];
      if (ch !== " " && ch !== "\t") {
        onlyWs = false;
        break;
      }
    }
    if (!onlyWs) break;
    if (nl === -1) return null;
    pos = nl + 1;
  }

  let openIndent = 0;
  while (pos + openIndent < len && rawBlock[pos + openIndent] === " " && openIndent < 4) {
    openIndent += 1;
  }
  if (openIndent >= 4) return null;
  pos += openIndent;

  const fenceChar = rawBlock[pos];
  if (fenceChar !== "`" && fenceChar !== "~") return null;

  let fenceLen = 0;
  while (pos + fenceLen < len && rawBlock[pos + fenceLen] === fenceChar) {
    fenceLen += 1;
  }
  if (fenceLen < 3) return null;

  const openLineNl = rawBlock.indexOf("\n", pos + fenceLen);
  const infoRaw =
    openLineNl === -1
      ? rawBlock.slice(pos + fenceLen)
      : rawBlock.slice(pos + fenceLen, openLineNl);
  if (fenceChar === "`" && infoRaw.includes("`")) return null;

  const trimmedInfo = infoRaw.trim();
  const firstTokenEnd = trimmedInfo.search(/[ \t]/);
  const language = firstTokenEnd === -1 ? trimmedInfo : trimmedInfo.slice(0, firstTokenEnd);
  if (!SIMPLE_FENCE_LANG_RE.test(language)) return null;
  if (language.toLowerCase() === "math") return null;

  if (openLineNl === -1) {
    if (!allowUnclosed || !language) return null;
    return { language, code: "" };
  }

  const bodyStart = openLineNl + 1;
  let lineStart = bodyStart;
  while (lineStart <= len) {
    const nl = rawBlock.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? len : nl;
    const line = rawBlock.slice(lineStart, lineEnd);

    let indent = 0;
    while (indent < line.length && line[indent] === " " && indent < 4) {
      indent += 1;
    }
    if (indent < 4 && line[indent] === fenceChar) {
      let count = 0;
      while (indent + count < line.length && line[indent + count] === fenceChar) {
        count += 1;
      }
      if (count >= fenceLen && line.slice(indent + count).trim() === "") {
        const afterCloser = nl === -1 ? "" : rawBlock.slice(nl + 1);
        if (afterCloser.trim().length !== 0) return null;
        const code = rawBlock.slice(bodyStart, lineStart).replace(/\n$/, "");
        if (!language && !code.includes("\n")) return null;
        return { language, code };
      }
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  if (!allowUnclosed) return null;
  const code = rawBlock.slice(bodyStart).replace(/\n$/, "");
  if (!language && !code.includes("\n")) return null;
  return { language, code };
}

/**
 * 流式活动末块的重渲节流间隔：
 * - 普通散文与已块内子切分的长思维链/长列表全程保持 0ms (60/120/144Hz) 满帧同步直通；
 * - 极罕见不可切分超长单块（如 >=8KB 巨型单块引用）才启用温和帧预算保护；
 * - 生长中的单块 GFM 表格已由 stabilizeStreamingTableBlock 按完整行稳态更新，
 *   >=1.2KB 时叠加 50ms / 80ms 帧预算保护；
 * - 巨型未闭合代码围栏（>=6KB）切入 33ms / 66ms 帧同步降频。
 */
export function streamTailRenderIntervalMs(
  tailLength: number,
  inUnclosedFence: boolean,
  isLowFps = false,
  inStreamingTable = false,
): number {
  if (inStreamingTable) {
    if (tailLength >= 8 * 1024) return 80;
    if (isLowFps && tailLength >= 1024) return 80;
    if (tailLength >= 3 * 1024) return 66;
    if (tailLength >= 1200) return 50;
    return 0;
  }
  if (inUnclosedFence) {
    if (tailLength >= 16 * 1024) return 66;
    if (isLowFps && tailLength >= 3 * 1024) return 66;
    if (tailLength >= 6 * 1024) return 33;
    return 0;
  }
  if (tailLength >= 16 * 1024) return 66;
  if (isLowFps && tailLength >= 8 * 1024) return 50;
  if (tailLength >= 8 * 1024) return 33;
  return 0;
}

const THEMATIC_BREAK_LINE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const PARAGRAPH_INTERRUPTER_RE =
  /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|[-*+][ \t]|\d{1,9}[.)][ \t]|\||<|\$\$|\\\[)/;
const UNORDERED_ROOT_ITEM_RE = /^([-*+])[ \t]+\S/;
const ORDERED_ROOT_ITEM_RE = /^(\d{1,9})([.)])[ \t]+\S/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/;

interface InlineBalanceTracker {
  inBacktickLen: number;
  starCount: number;
  tildeCount: number;
  underscoreCount: number;
  bracketDepth: number;
  inLinkParenDepth: number;
  awaitingLinkParen: boolean;
  hasRawAngleOpen: boolean;
}

function createInlineBalanceTracker(): InlineBalanceTracker {
  return {
    inBacktickLen: 0,
    starCount: 0,
    tildeCount: 0,
    underscoreCount: 0,
    bracketDepth: 0,
    inLinkParenDepth: 0,
    awaitingLinkParen: false,
    hasRawAngleOpen: false,
  };
}

function isInlineBalanceClean(tracker: InlineBalanceTracker): boolean {
  return (
    tracker.inBacktickLen === 0 &&
    tracker.starCount % 2 === 0 &&
    tracker.tildeCount % 2 === 0 &&
    tracker.underscoreCount % 2 === 0 &&
    tracker.bracketDepth === 0 &&
    tracker.inLinkParenDepth === 0 &&
    !tracker.awaitingLinkParen &&
    !tracker.hasRawAngleOpen
  );
}

function feedInlineBalanceLine(
  tracker: InlineBalanceTracker,
  line: string,
  contentStartCol = 0,
): boolean {
  let i = contentStartCol;
  const len = line.length;
  while (i < len) {
    const ch = line[i]!;
    if (tracker.inBacktickLen > 0) {
      if (ch === "`") {
        let run = 0;
        while (i + run < len && line[i + run] === "`") run += 1;
        if (run === tracker.inBacktickLen) {
          tracker.inBacktickLen = 0;
        }
        i += run;
        continue;
      }
      i += 1;
      continue;
    }

    if (tracker.awaitingLinkParen) {
      tracker.awaitingLinkParen = false;
      if (ch === "(") {
        tracker.inLinkParenDepth = 1;
        i += 1;
        continue;
      }
    }

    if (tracker.inLinkParenDepth > 0) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "(") tracker.inLinkParenDepth += 1;
      else if (ch === ")") tracker.inLinkParenDepth -= 1;
      i += 1;
      continue;
    }

    if (ch === "\\") {
      // 行尾孤立反斜杠构成 CommonMark 硬换行转义，该换行点不可作为独立段落切点
      if (i + 1 >= len) return false;
      i += 2;
      continue;
    }

    if (ch === "`") {
      let run = 0;
      while (i + run < len && line[i + run] === "`") run += 1;
      tracker.inBacktickLen = run;
      i += run;
      continue;
    }

    if (ch === "*") {
      tracker.starCount += 1;
      i += 1;
      continue;
    }

    if (ch === "~") {
      tracker.tildeCount += 1;
      i += 1;
      continue;
    }

    if (ch === "_") {
      const prev = i > 0 ? line[i - 1]! : "";
      const next = i + 1 < len ? line[i + 1]! : "";
      const intraword = ASCII_WORD_CHAR_RE.test(prev) && ASCII_WORD_CHAR_RE.test(next);
      if (!intraword) tracker.underscoreCount += 1;
      i += 1;
      continue;
    }

    if (ch === "[") {
      tracker.bracketDepth += 1;
      i += 1;
      continue;
    }

    if (ch === "]" && tracker.bracketDepth > 0) {
      tracker.bracketDepth -= 1;
      if (tracker.bracketDepth === 0) {
        tracker.awaitingLinkParen = true;
      }
      i += 1;
      continue;
    }

    if (ch === "<") {
      const next = line[i + 1] ?? "";
      if (/[A-Za-z/!]/.test(next)) {
        const closeIdx = line.indexOf(">", i + 1);
        if (closeIdx === -1) {
          tracker.hasRawAngleOpen = true;
        } else {
          i = closeIdx + 1;
          continue;
        }
      }
    } else if (ch === ">" && tracker.hasRawAngleOpen) {
      tracker.hasRawAngleOpen = false;
    }

    i += 1;
  }
  return true;
}

function isPlainParagraphContinuationLine(line: string): boolean {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (clean.trim().length === 0) return false;
  let indent = 0;
  while (indent < clean.length && clean[indent] === " ") indent += 1;
  if (indent >= 4 || clean[0] === "\t") return false;
  if (SETEXT_UNDERLINE_RE.test(clean) || THEMATIC_BREAK_LINE_RE.test(clean)) return false;
  if (PARAGRAPH_INTERRUPTER_RE.test(clean)) return false;
  return true;
}

function applyAnyIndentFenceLine(state: FenceState, rawLine: string): void {
  const trimmed = rawLine.trimStart();
  const firstChar = trimmed[0];
  if (firstChar !== "`" && firstChar !== "~") return;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === firstChar) count += 1;
  if (count < 3) return;
  const after = trimmed.slice(count);
  if (!state.inFence) {
    if (firstChar !== "`" || !after.includes("`")) {
      state.inFence = true;
      state.fenceChar = firstChar;
      state.fenceLen = count;
    }
  } else if (firstChar === state.fenceChar && count >= state.fenceLen && after.trim() === "") {
    state.inFence = false;
    state.fenceChar = "";
    state.fenceLen = 0;
  }
}

function countLeadingSpaces(line: string): number {
  let s = 0;
  while (s < line.length && line[s] === " ") {
    s += 1;
  }
  return s;
}

function isOpeningFenceAfterIndent(lineAfterIndent: string): boolean {
  const firstChar = lineAfterIndent[0];
  if (firstChar !== "`" && firstChar !== "~") return false;
  let count = 0;
  while (count < lineAfterIndent.length && lineAfterIndent[count] === firstChar) {
    count += 1;
  }
  if (count < 3) return false;
  const info = lineAfterIndent.slice(count);
  return firstChar !== "`" || !info.includes("`");
}

function isIndentedPlainParagraphContinuationLine(line: string, itemIndentCols: number): boolean {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (clean.trim().length === 0) return false;
  const s = countLeadingSpaces(clean);
  if (s < itemIndentCols || s >= itemIndentCols + 4) return false;
  return isPlainParagraphContinuationLine(clean.slice(itemIndentCols));
}

function findNextNonEmptyLineStart(
  text: string,
  from: number,
): { start: number; leadingSpaces: number } | null {
  let scan = from;
  while (scan < text.length) {
    const nextNl = text.indexOf("\n", scan);
    const nextEnd = nextNl === -1 ? text.length : nextNl;
    const nextRaw = text.slice(scan, nextEnd);
    if (nextRaw.trim().length > 0) {
      return { start: scan, leadingSpaces: countLeadingSpaces(nextRaw) };
    }
    if (nextNl === -1) break;
    scan = nextNl + 1;
  }
  return null;
}

function hasTwoPlainContinuationLinesAhead(
  text: string,
  cutOffset: number,
  itemIndentCols = 0,
): boolean {
  const nextNl1 = text.indexOf("\n", cutOffset);
  if (nextNl1 === -1) return false;
  const nextNl2 = text.indexOf("\n", nextNl1 + 1);
  if (nextNl2 === -1) return false;
  const nextLine1 = text.slice(cutOffset, nextNl1);
  const nextLine2 = text.slice(nextNl1 + 1, nextNl2);
  return itemIndentCols > 0
    ? isIndentedPlainParagraphContinuationLine(nextLine1, itemIndentCols) &&
        isIndentedPlainParagraphContinuationLine(nextLine2, itemIndentCols)
    : isPlainParagraphContinuationLine(nextLine1) &&
        isPlainParagraphContinuationLine(nextLine2);
}

/**
 * 切分列表项内部的缩进延续区（支持 `frozenRaw` 晋升后以 `leadingDedentCols > 0` 接续的活动尾部）：
 * - 在缩进开围栏行（换行封口后）前落刀，使缩进代码块剥除 `itemIndentCols` 后直通 `<CodeBlock>` 零 AST 快路径；
 * - 在缩进闭围栏行（换行封口且后继首个非空字符到达）后立即落刀，使已闭合代码块 0 延迟封口并冻结；
 * - 对列表项内超长缩进连续散文按 >=640 字 + 双行前瞻无损子切分。
 */
function subSplitIndentedContinuation(
  rawText: string,
  itemIndentCols: number,
  initialSeamFromPrev: BlockSeamKind,
  hasTrailingExitBlock: boolean,
): StreamingDocumentBlock[] {
  const segments: StreamingDocumentBlock[] = [];
  let chunkStart = 0;
  let currentSeamFromPrev: BlockSeamKind = initialSeamFromPrev;
  let tracker = createInlineBalanceTracker();
  const fenceState: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  let justClosedFenceEnd = -1;
  let lineStart = 0;

  while (lineStart < rawText.length) {
    if (justClosedFenceEnd !== -1) {
      const nextLine = findNextNonEmptyLineStart(rawText, justClosedFenceEnd);
      if (!nextLine) break;
      segments.push({
        start: chunkStart,
        raw: rawText.slice(chunkStart, nextLine.start),
        seamFromPrev: currentSeamFromPrev,
        seamToNext: "list",
        dedentCols: itemIndentCols,
      });
      chunkStart = nextLine.start;
      currentSeamFromPrev = "list";
      tracker = createInlineBalanceTracker();
      justClosedFenceEnd = -1;
      lineStart = nextLine.start;
      continue;
    }

    const nl = rawText.indexOf("\n", lineStart);
    if (nl === -1) break;
    const rawLine = rawText.slice(lineStart, nl);
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const leadingSpaces = countLeadingSpaces(cleanLine);

    if (
      !fenceState.inFence &&
      lineStart > chunkStart &&
      leadingSpaces >= itemIndentCols &&
      leadingSpaces < itemIndentCols + 4 &&
      isOpeningFenceAfterIndent(cleanLine.slice(leadingSpaces)) &&
      isInlineBalanceClean(tracker) &&
      findIncompleteFormula(rawText.slice(chunkStart, lineStart)) === null
    ) {
      segments.push({
        start: chunkStart,
        raw: rawText.slice(chunkStart, lineStart),
        seamFromPrev: currentSeamFromPrev,
        seamToNext: "list",
        dedentCols: itemIndentCols,
      });
      chunkStart = lineStart;
      currentSeamFromPrev = "list";
      tracker = createInlineBalanceTracker();
    }

    const wasInFence = fenceState.inFence;
    applyFenceLine(fenceState, cleanLine, itemIndentCols, false);
    if (wasInFence && !fenceState.inFence) {
      justClosedFenceEnd = nl + 1;
      lineStart = nl + 1;
      continue;
    }

    if (!wasInFence && !fenceState.inFence) {
      const skip = Math.min(itemIndentCols, cleanLine.length);
      const noTrailingEscape = feedInlineBalanceLine(tracker, cleanLine, skip);
      const candidateCut = nl + 1;
      if (
        noTrailingEscape &&
        candidateCut - chunkStart >= STREAM_SUBSPLIT_MIN_CHUNK_CHARS &&
        isInlineBalanceClean(tracker) &&
        hasTwoPlainContinuationLinesAhead(rawText, candidateCut, itemIndentCols) &&
        findIncompleteFormula(rawText.slice(chunkStart, candidateCut)) === null
      ) {
        segments.push({
          start: chunkStart,
          raw: rawText.slice(chunkStart, candidateCut),
          seamFromPrev: currentSeamFromPrev,
          seamToNext: "soft-paragraph",
          dedentCols: itemIndentCols,
        });
        chunkStart = candidateCut;
        currentSeamFromPrev = "soft-paragraph";
        tracker = createInlineBalanceTracker();
      }
    }

    lineStart = nl + 1;
  }

  if (chunkStart < rawText.length || segments.length === 0) {
    segments.push({
      start: chunkStart,
      raw: rawText.slice(chunkStart),
      seamFromPrev: currentSeamFromPrev,
      seamToNext: hasTrailingExitBlock ? "list" : "none",
      dedentCols: itemIndentCols,
    });
  }
  return segments;
}

/**
 * 前缀不变的巨型散文段/顶层列表（含列表项内嵌代码围栏）无损子块切分器：
 * - 解决思维链高频出现的「数千字单换行连续意识流」、「数十项一镜到底列表」以及
 *   「列表项 `1. ...` 内嵌数百行代码块后再跟缩进散文」在 CommonMark 顶层切分中粘连为 1 块无法冻结的问题；
 * - 所有切点均满足严格前缀不变（零 key 漂移、零重挂载、零 `frozenRaw` 字节偏移失真）。
 */
function subSplitOversizedBlock(
  rawBlock: string,
  baseStart: number,
  initialSeamFromPrev: BlockSeamKind,
  allowShortListFenceSplit = false,
): StreamingDocumentBlock[] | null {
  if (
    (!allowShortListFenceSplit && rawBlock.length < STREAM_SUBSPLIT_TRIGGER_CHARS) ||
    rawBlock.includes("[^")
  ) {
    return null;
  }

  let firstNonEmptyStart = 0;
  let firstLineEnd = -1;
  while (firstNonEmptyStart < rawBlock.length) {
    const nl = rawBlock.indexOf("\n", firstNonEmptyStart);
    if (nl === -1) return null;
    const rawLine = rawBlock.slice(firstNonEmptyStart, nl);
    if (rawLine.trim().length > 0) {
      firstLineEnd = nl;
      break;
    }
    firstNonEmptyStart = nl + 1;
  }
  if (firstLineEnd === -1) return null;

  const firstLineRaw = rawBlock.slice(firstNonEmptyStart, firstLineEnd);
  const firstLine = firstLineRaw.endsWith("\r") ? firstLineRaw.slice(0, -1) : firstLineRaw;

  let mode: "soft-paragraph" | "unordered-list" | "ordered-list" | null = null;
  let listMarkerChar = "";
  let orderedDelimChar = "";
  let expectedNextOrderedNum = 0;

  const unorderedMatch =
    !THEMATIC_BREAK_LINE_RE.test(firstLine) ? UNORDERED_ROOT_ITEM_RE.exec(firstLine) : null;
  const orderedMatch = !unorderedMatch ? ORDERED_ROOT_ITEM_RE.exec(firstLine) : null;

  if (unorderedMatch) {
    mode = "unordered-list";
    listMarkerChar = unorderedMatch[1]!;
  } else if (orderedMatch) {
    mode = "ordered-list";
    expectedNextOrderedNum = Number(orderedMatch[1]!) + 1;
    orderedDelimChar = orderedMatch[2]!;
  } else if (
    rawBlock.length >= STREAM_SUBSPLIT_TRIGGER_CHARS &&
    isPlainParagraphContinuationLine(firstLine) &&
    !isStreamingTableBlock(rawBlock)
  ) {
    mode = "soft-paragraph";
  }

  if (mode === null) return null;

  const seamKind: BlockSeamKind = mode === "soft-paragraph" ? "soft-paragraph" : "list";
  const segments: StreamingDocumentBlock[] = [];
  let chunkStart = 0;
  let currentSeamFromPrev: BlockSeamKind = initialSeamFromPrev;
  let finalDedentCols = 0;

  if (mode === "soft-paragraph") {
    let tracker = createInlineBalanceTracker();
    let lineStart = firstNonEmptyStart;
    while (lineStart < rawBlock.length) {
      const nl = rawBlock.indexOf("\n", lineStart);
      if (nl === -1) break;
      const rawLine = rawBlock.slice(lineStart, nl);
      const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const noTrailingEscape = feedInlineBalanceLine(tracker, cleanLine, 0);
      const candidateCut = nl + 1;

      if (
        noTrailingEscape &&
        candidateCut - chunkStart >= STREAM_SUBSPLIT_MIN_CHUNK_CHARS &&
        isInlineBalanceClean(tracker) &&
        hasTwoPlainContinuationLinesAhead(rawBlock, candidateCut, 0) &&
        findIncompleteFormula(rawBlock.slice(chunkStart, candidateCut)) === null
      ) {
        segments.push({
          start: baseStart + chunkStart,
          raw: rawBlock.slice(chunkStart, candidateCut),
          seamFromPrev: currentSeamFromPrev,
          seamToNext: seamKind,
          dedentCols: 0,
        });
        chunkStart = candidateCut;
        currentSeamFromPrev = seamKind;
        tracker = createInlineBalanceTracker();
      }
      lineStart = nl + 1;
    }
  } else {
    const rootIndentMatch = /^(?:[-*+]|\d{1,9}[.)])( {1,4})(?=\S)/.exec(firstLine);
    const itemIndentCols = rootIndentMatch ? rootIndentMatch[0].length : 0;
    let currentDedentCols = 0;
    let justClosedIndentedFenceEnd = -1;
    let tracker = createInlineBalanceTracker();
    const fenceState: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
    let lineStart = firstNonEmptyStart;
    let isFirstItemLine = true;

    while (lineStart < rawBlock.length) {
      if (justClosedIndentedFenceEnd !== -1) {
        const nextLine = findNextNonEmptyLineStart(rawBlock, justClosedIndentedFenceEnd);
        if (!nextLine) break;
        segments.push({
          start: baseStart + chunkStart,
          raw: rawBlock.slice(chunkStart, nextLine.start),
          seamFromPrev: currentSeamFromPrev,
          seamToNext: seamKind,
          dedentCols: currentDedentCols,
        });
        chunkStart = nextLine.start;
        currentSeamFromPrev = seamKind;
        currentDedentCols =
          itemIndentCols > 0 && nextLine.leadingSpaces >= itemIndentCols ? itemIndentCols : 0;
        tracker = createInlineBalanceTracker();
        justClosedIndentedFenceEnd = -1;
        lineStart = nextLine.start;
        isFirstItemLine = currentDedentCols === 0;
        continue;
      }

      const nl = rawBlock.indexOf("\n", lineStart);
      if (nl === -1) break;
      const rawLine = rawBlock.slice(lineStart, nl);
      const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const leadingSpaces = countLeadingSpaces(cleanLine);

      let isMatchingRootItem = false;
      let itemMarkerSkip = 0;
      let itemNum = 0;
      if (!fenceState.inFence && !THEMATIC_BREAK_LINE_RE.test(cleanLine)) {
        if (mode === "unordered-list") {
          const m = UNORDERED_ROOT_ITEM_RE.exec(cleanLine);
          if (m && m[1] === listMarkerChar) {
            isMatchingRootItem = true;
            const indentM = /^[-*+]( {1,4})(?=\S)/.exec(cleanLine);
            itemMarkerSkip = indentM ? indentM[0].length : 2;
          }
        } else {
          const m = ORDERED_ROOT_ITEM_RE.exec(cleanLine);
          if (m && m[2] === orderedDelimChar) {
            isMatchingRootItem = true;
            itemNum = Number(m[1]!);
            const indentM = /^\d{1,9}[.)]( {1,4})(?=\S)/.exec(cleanLine);
            itemMarkerSkip = indentM ? indentM[0].length : m[1]!.length + 2;
          }
        }
      }

      if (!isFirstItemLine && isMatchingRootItem) {
        const numberMatches = mode === "unordered-list" || itemNum === expectedNextOrderedNum;
        if (
          numberMatches &&
          (currentDedentCols > 0 || lineStart - chunkStart >= STREAM_SUBSPLIT_MIN_CHUNK_CHARS) &&
          isInlineBalanceClean(tracker) &&
          findIncompleteFormula(rawBlock.slice(chunkStart, lineStart)) === null
        ) {
          segments.push({
            start: baseStart + chunkStart,
            raw: rawBlock.slice(chunkStart, lineStart),
            seamFromPrev: currentSeamFromPrev,
            seamToNext: seamKind,
            dedentCols: currentDedentCols,
          });
          chunkStart = lineStart;
          currentSeamFromPrev = seamKind;
          currentDedentCols = 0;
          tracker = createInlineBalanceTracker();
        }
        if (mode === "ordered-list") {
          expectedNextOrderedNum = itemNum + 1;
        }
      } else if (
        !fenceState.inFence &&
        itemIndentCols > 0 &&
        lineStart > chunkStart &&
        leadingSpaces >= itemIndentCols &&
        leadingSpaces < itemIndentCols + 4 &&
        isOpeningFenceAfterIndent(cleanLine.slice(leadingSpaces)) &&
        isInlineBalanceClean(tracker) &&
        findIncompleteFormula(rawBlock.slice(chunkStart, lineStart)) === null
      ) {
        segments.push({
          start: baseStart + chunkStart,
          raw: rawBlock.slice(chunkStart, lineStart),
          seamFromPrev: currentSeamFromPrev,
          seamToNext: seamKind,
          dedentCols: currentDedentCols,
        });
        chunkStart = lineStart;
        currentSeamFromPrev = seamKind;
        currentDedentCols = itemIndentCols;
        tracker = createInlineBalanceTracker();
      }

      isFirstItemLine = false;
      const wasInFence = fenceState.inFence;
      if (itemIndentCols > 0 && currentDedentCols === itemIndentCols) {
        applyFenceLine(fenceState, cleanLine, itemIndentCols, false);
        if (wasInFence && !fenceState.inFence) {
          justClosedIndentedFenceEnd = nl + 1;
          lineStart = nl + 1;
          continue;
        }
      } else {
        applyAnyIndentFenceLine(fenceState, cleanLine);
      }

      if (!wasInFence && !fenceState.inFence) {
        const skip =
          currentDedentCols > 0 ? Math.min(currentDedentCols, cleanLine.length) : itemMarkerSkip;
        const noTrailingEscape = feedInlineBalanceLine(tracker, cleanLine, skip);
        const candidateCut = nl + 1;
        if (
          currentDedentCols > 0 &&
          noTrailingEscape &&
          candidateCut - chunkStart >= STREAM_SUBSPLIT_MIN_CHUNK_CHARS &&
          isInlineBalanceClean(tracker) &&
          hasTwoPlainContinuationLinesAhead(rawBlock, candidateCut, itemIndentCols) &&
          findIncompleteFormula(rawBlock.slice(chunkStart, candidateCut)) === null
        ) {
          segments.push({
            start: baseStart + chunkStart,
            raw: rawBlock.slice(chunkStart, candidateCut),
            seamFromPrev: currentSeamFromPrev,
            seamToNext: "soft-paragraph",
            dedentCols: currentDedentCols,
          });
          chunkStart = candidateCut;
          currentSeamFromPrev = "soft-paragraph";
          tracker = createInlineBalanceTracker();
        }
      }
      lineStart = nl + 1;
    }
    finalDedentCols = currentDedentCols;
  }

  if (segments.length === 0) return null;

  segments.push({
    start: baseStart + chunkStart,
    raw: rawBlock.slice(chunkStart),
    seamFromPrev: currentSeamFromPrev,
    seamToNext: "none",
    dedentCols: finalDedentCols,
  });
  return segments;
}

export interface StreamingDocumentBlock {
  /** 冻结块为全文绝对起始偏移量（永久 React key），活动尾块为相对于 rawTail 的局部偏移量。 */
  readonly start: number;
  readonly raw: string;
  readonly seamFromPrev?: BlockSeamKind;
  readonly seamToNext?: BlockSeamKind;
  readonly dedentCols?: number;
}

export interface LiveTailBlocksState {
  readonly rawTail: string;
  readonly leadingSeam: BlockSeamKind;
  readonly leadingDedentCols: number;
  readonly settled: readonly StreamingDocumentBlock[];
  readonly active: StreamingDocumentBlock;
  readonly activeFenceState: FenceState | null;
}

const EMPTY_ACTIVE_BLOCK: StreamingDocumentBlock = {
  start: 0,
  raw: "",
  seamFromPrev: "none",
  seamToNext: "none",
  dedentCols: 0,
};

export const EMPTY_LIVE_TAIL_BLOCKS: LiveTailBlocksState = {
  rawTail: "",
  leadingSeam: "none",
  leadingDedentCols: 0,
  settled: [],
  active: EMPTY_ACTIVE_BLOCK,
  activeFenceState: null,
};

function computeLeadingUnclosedFenceState(block: string, dedentCols = 0): FenceState | null {
  const trimmedStart = block.trimStart();
  if (!trimmedStart.startsWith("```") && !trimmedStart.startsWith("~~~")) {
    return null;
  }
  const state: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  let start = 0;
  let sawOpener = false;
  const len = block.length;
  while (start < len) {
    const nl = block.indexOf("\n", start);
    const end = nl === -1 ? len : nl;
    const line = block.slice(start, end);
    if (!sawOpener && line.trim().length === 0) {
      if (nl === -1) break;
      start = nl + 1;
      continue;
    }
    applyFenceLine(state, line, dedentCols);
    if (!sawOpener) {
      if (!state.inFence) return null;
      sawOpener = true;
    } else if (!state.inFence) {
      return null;
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return sawOpener && state.inFence ? state : null;
}

function advanceUnclosedFenceDelta(
  prevState: FenceState,
  prevTail: string,
  delta: string,
  dedentCols = 0,
): FenceState | null {
  const state: FenceState = { ...prevState };
  const incompleteLineStart = prevTail.lastIndexOf("\n") + 1;
  const affected = prevTail.slice(incompleteLineStart) + delta;
  let start = 0;
  const len = affected.length;
  while (start < len) {
    const nl = affected.indexOf("\n", start);
    if (nl === -1) {
      const probe: FenceState = { ...state };
      applyFenceLine(probe, affected.slice(start), dedentCols);
      return probe.inFence ? state : null;
    }
    applyFenceLine(state, affected.slice(start, nl), dedentCols);
    if (!state.inFence) return null;
    start = nl + 1;
  }
  return state.inFence ? state : null;
}

const TABLE_INTERRUPT_PREFIX_RE = /^\s*(?:#{1,6}(?:\s|$)|>|[-+*]\s|\d+[.)]\s|```|~~~)/;

function isTableContinuationDelta(prevTail: string, delta: string): boolean {
  const seam = prevTail.slice(-8) + delta;
  if (/\r?\n[ \t]*\r?\n/.test(seam)) return false;
  if (delta.includes("```") || delta.includes("~~~")) return false;
  const lineStart = prevTail.lastIndexOf("\n") + 1;
  const affected = prevTail.slice(lineStart) + delta;
  const lines = affected.split("\n");
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0 || !line.includes("|") || TABLE_INTERRUPT_PREFIX_RE.test(line)) {
      return false;
    }
  }
  const lastLine = lines[lines.length - 1] ?? "";
  if (lastLine.length > 0) {
    if (TABLE_INTERRUPT_PREFIX_RE.test(lastLine)) return false;
    if (prevTail.endsWith("\n") && !lastLine.includes("|")) return false;
  }
  return true;
}

export function splitLiveTailBlocks(rawTail: string): string[] {
  const state = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, rawTail);
  if (!state.active.raw && state.settled.length === 0) return [];
  return [...state.settled.map((b) => b.raw), state.active.raw];
}

/** 扫描以 `leadingDedentCols` 缩进接续的列表项尾部在何处退出列表项（首个非空白且缩进不足的行起点）。 */
function findIndentedContinuationExitOffset(rawTail: string, leadingDedentCols: number): number {
  const fenceState: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  let lineStart = 0;
  while (lineStart < rawTail.length) {
    const nl = rawTail.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? rawTail.length : nl;
    const rawLine = rawTail.slice(lineStart, lineEnd);
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (cleanLine.trim().length > 0) {
      const s = countLeadingSpaces(cleanLine);
      if (s < leadingDedentCols) {
        return lineStart;
      }
      if (nl !== -1) {
        applyFenceLine(fenceState, cleanLine, leadingDedentCols, false);
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return rawTail.length;
}

const LIST_ROOT_MARKER_START_RE = /^(?:[-*+][ \t]|\d{1,9}[.)][ \t])/;

export function advanceLiveTailBlocks(
  previous: LiveTailBlocksState,
  rawTail: string,
  leadingSeam: BlockSeamKind = "none",
  leadingDedentCols = 0,
): LiveTailBlocksState {
  if (
    rawTail === previous.rawTail &&
    leadingSeam === previous.leadingSeam &&
    leadingDedentCols === previous.leadingDedentCols
  ) {
    return previous;
  }
  if (!rawTail) {
    return leadingSeam === "none" && leadingDedentCols === 0
      ? EMPTY_LIVE_TAIL_BLOCKS
      : {
          rawTail: "",
          leadingSeam,
          leadingDedentCols,
          settled: [],
          active: {
            start: 0,
            raw: "",
            seamFromPrev: leadingSeam,
            seamToNext: "none",
            dedentCols: leadingDedentCols,
          },
          activeFenceState: null,
        };
  }

  if (
    leadingSeam === previous.leadingSeam &&
    leadingDedentCols === previous.leadingDedentCols &&
    previous.rawTail.length > 0 &&
    previous.active.raw.trim().length > 0 &&
    rawTail.startsWith(previous.rawTail)
  ) {
    const delta = rawTail.slice(previous.rawTail.length);
    const hasFootnote = previous.rawTail.includes("[^") || delta.includes("[^");
    const tailContiguous =
      previous.active.start + previous.active.raw.length === previous.rawTail.length;
    if (!hasFootnote && tailContiguous) {
      const candidateActiveRaw = rawTail.slice(previous.active.start);
      const activeDedent = previous.active.dedentCols ?? 0;
      const buildFastTail = (nextFenceState: FenceState | null): LiveTailBlocksState => ({
        rawTail,
        leadingSeam,
        leadingDedentCols,
        settled: previous.settled,
        active: {
          ...previous.active,
          raw: candidateActiveRaw,
        },
        activeFenceState: nextFenceState,
      });

      if (!previous.rawTail.endsWith("\n") && !delta.includes("\n")) {
        const nextFenceState = previous.activeFenceState
          ? advanceUnclosedFenceDelta(
              previous.activeFenceState,
              previous.rawTail,
              delta,
              activeDedent,
            )
          : null;
        if (!previous.activeFenceState || nextFenceState !== null) {
          return buildFastTail(nextFenceState);
        }
      }
      if (previous.activeFenceState !== null) {
        const nextFenceState = advanceUnclosedFenceDelta(
          previous.activeFenceState,
          previous.rawTail,
          delta,
          activeDedent,
        );
        if (nextFenceState !== null) {
          return buildFastTail(nextFenceState);
        }
      }
      if (
        activeDedent === 0 &&
        isStreamingTableBlock(previous.active.raw) &&
        isTableContinuationDelta(previous.rawTail, delta)
      ) {
        return buildFastTail(null);
      }
    }
  }

  const blocks: StreamingDocumentBlock[] = [];
  const hasFootnote = rawTail.includes("[^");

  let topLevelParseStart = 0;
  let topLevelLeadingSeam: BlockSeamKind = leadingSeam;
  if (leadingDedentCols > 0 && !hasFootnote) {
    if (rawTail.trim().length === 0) {
      return {
        rawTail,
        leadingSeam,
        leadingDedentCols,
        settled: [],
        active: {
          start: 0,
          raw: rawTail,
          seamFromPrev: leadingSeam,
          seamToNext: "none",
          dedentCols: leadingDedentCols,
        },
        activeFenceState: null,
      };
    }
    const exitOffset = findIndentedContinuationExitOffset(rawTail, leadingDedentCols);
    if (exitOffset > 0) {
      const hasTrailingExit = exitOffset < rawTail.length;
      const contSegments = subSplitIndentedContinuation(
        rawTail.slice(0, exitOffset),
        leadingDedentCols,
        leadingSeam,
        hasTrailingExit,
      );
      blocks.push(...contSegments);
      topLevelLeadingSeam = hasTrailingExit ? "list" : "none";
    }
    topLevelParseStart = exitOffset;
  }

  const remainingForTopLevel =
    topLevelParseStart === 0 ? rawTail : rawTail.slice(topLevelParseStart);

  if (remainingForTopLevel.length > 0) {
    if (!remainingForTopLevel.includes("\n") && blocks.length === 0) {
      const activeDedent = leadingDedentCols > 0 && topLevelParseStart === 0 ? leadingDedentCols : 0;
      return {
        rawTail,
        leadingSeam,
        leadingDedentCols,
        settled: [],
        active: {
          start: 0,
          raw: rawTail,
          seamFromPrev: leadingSeam,
          seamToNext: "none",
          dedentCols: activeDedent,
        },
        activeFenceState: computeLeadingUnclosedFenceState(rawTail, activeDedent),
      };
    }

    const rawBlocks = parseMarkdownIntoBlocks(remainingForTopLevel);
    const topBlocks: string[] = [];
    const topStarts: number[] = [];
    if (rawBlocks.length <= 1) {
      topBlocks.push(rawBlocks[0] ?? remainingForTopLevel);
      topStarts.push(topLevelParseStart);
    } else {
      let cursor = topLevelParseStart;
      let pendingBracketMath = false;
      for (const rawBlock of rawBlocks) {
        const blockStart = cursor;
        cursor += rawBlock.length;
        if (pendingBracketMath && topBlocks.length > 0) {
          const merged = topBlocks[topBlocks.length - 1]! + rawBlock;
          topBlocks[topBlocks.length - 1] = merged;
          pendingBracketMath = findIncompleteFormula(merged)?.opener === "\\[";
          continue;
        }
        if (rawBlock.trim().length === 0) continue;
        topBlocks.push(rawBlock);
        topStarts.push(blockStart);
        pendingBracketMath =
          rawBlock.includes("\\[") && findIncompleteFormula(rawBlock)?.opener === "\\[";
      }
    }

    for (let i = 0; i < topBlocks.length; i += 1) {
      const blk = topBlocks[i]!;
      const blkStart = topStarts[i]!;
      const initialPrev: BlockSeamKind = i === 0 ? topLevelLeadingSeam : "none";
      const allowShortListFenceSplit =
        !hasFootnote &&
        (blk.includes("```") || blk.includes("~~~")) &&
        LIST_ROOT_MARKER_START_RE.test(blk.trimStart());
      const subSegments =
        !hasFootnote &&
        (blk.length >= STREAM_SUBSPLIT_TRIGGER_CHARS || allowShortListFenceSplit)
          ? subSplitOversizedBlock(blk, blkStart, initialPrev, allowShortListFenceSplit)
          : null;
      if (subSegments && subSegments.length > 1) {
        blocks.push(...subSegments);
      } else {
        blocks.push({
          start: blkStart,
          raw: blk,
          seamFromPrev: initialPrev,
          seamToNext: "none",
          dedentCols: 0,
        });
      }
    }
  }

  if (blocks.length === 0) {
    return {
      rawTail,
      leadingSeam,
      leadingDedentCols,
      settled: [],
      active: {
        start: 0,
        raw: rawTail,
        seamFromPrev: leadingSeam,
        seamToNext: "none",
        dedentCols: leadingDedentCols,
      },
      activeFenceState: null,
    };
  }

  const lastIndex = blocks.length - 1;
  const active = blocks[lastIndex]!;
  return {
    rawTail,
    leadingSeam,
    leadingDedentCols,
    settled: blocks.slice(0, lastIndex),
    active,
    activeFenceState: computeLeadingUnclosedFenceState(active.raw, active.dedentCols ?? 0),
  };
}

export interface StreamingDocumentState {
  readonly content: string;
  readonly frozenRaw: string;
  readonly frozenBlocks: readonly StreamingDocumentBlock[];
  readonly tailLeadingSeam: BlockSeamKind;
  readonly tailLeadingDedentCols: number;
  readonly attemptedTailLength: number;
  readonly liveTail: LiveTailBlocksState;
}

export const EMPTY_STREAMING_DOCUMENT: StreamingDocumentState = {
  content: "",
  frozenRaw: "",
  frozenBlocks: [],
  tailLeadingSeam: "none",
  tailLeadingDedentCols: 0,
  attemptedTailLength: 0,
  liveTail: EMPTY_LIVE_TAIL_BLOCKS,
};

/**
 * 推进单树增量流式文档状态（严格幂等，StrictMode 双调安全）：
 * - 直接复用 `liveTail.settledBlocks` 推进冻结水位，零二次 `parseMarkdownIntoBlocks` 调用；
 * - 块跨水位晋升前后 `start`（绝对偏移 key）与 `raw` 逐字恒等，React.memo 100% O(1) 原地命中。
 */
export function advanceStreamingDocument(
  previous: StreamingDocumentState,
  content: string,
): StreamingDocumentState {
  if (content === previous.content) return previous;
  if (!content) return EMPTY_STREAMING_DOCUMENT;

  const hasFootnotes = content.includes("[^");
  const base =
    !hasFootnotes && previous.content.length > 0 && content.startsWith(previous.frozenRaw)
      ? previous
      : EMPTY_STREAMING_DOCUMENT;

  const rawTail = base.frozenRaw.length > 0 ? content.slice(base.frozenRaw.length) : content;
  const nextLive = advanceLiveTailBlocks(
    base.liveTail,
    rawTail,
    base.tailLeadingSeam,
    base.tailLeadingDedentCols,
  );
  // 任意尺寸已封口重组件块（代码围栏/表格）零门槛即刻尝试晋升，杜绝 <512 字代码块滞留活动区引发重复切块开销
  const hasPromotableHeavyBlock = nextLive.settled.some((blk) => isNonFadeHeavyBlock(blk.raw));

  if (
    hasFootnotes ||
    (!hasPromotableHeavyBlock && rawTail.length <= STREAM_TAIL_PROMOTE_THRESHOLD)
  ) {
    return {
      content,
      frozenRaw: base.frozenRaw,
      frozenBlocks: base.frozenBlocks,
      tailLeadingSeam: base.tailLeadingSeam,
      tailLeadingDedentCols: base.tailLeadingDedentCols,
      attemptedTailLength: hasFootnotes ? rawTail.length : base.attemptedTailLength,
      liveTail: nextLive,
    };
  }

  const newlySealedBlock = nextLive.settled.length > base.liveTail.settled.length;
  if (
    !newlySealedBlock &&
    base.attemptedTailLength > 0 &&
    rawTail.length - base.attemptedTailLength < STREAM_PROMOTE_RETRY_GROWTH
  ) {
    return {
      content,
      frozenRaw: base.frozenRaw,
      frozenBlocks: base.frozenBlocks,
      tailLeadingSeam: base.tailLeadingSeam,
      tailLeadingDedentCols: base.tailLeadingDedentCols,
      attemptedTailLength: base.attemptedTailLength,
      liveTail: nextLive,
    };
  }

  const settledCount = nextLive.settled.length;
  if (settledCount === 0) {
    return {
      content,
      frozenRaw: base.frozenRaw,
      frozenBlocks: base.frozenBlocks,
      tailLeadingSeam: base.tailLeadingSeam,
      tailLeadingDedentCols: base.tailLeadingDedentCols,
      attemptedTailLength: rawTail.length,
      liveTail: nextLive,
    };
  }

  let promoteCount = settledCount;
  while (promoteCount > 0) {
    const idx = promoteCount - 1;
    const item = nextLive.settled[idx]!;
    const blockDedentCols = item.dedentCols ?? 0;
    const nextStart =
      idx + 1 < settledCount ? nextLive.settled[idx + 1]!.start : nextLive.active.start;
    const spanWithGap = rawTail.slice(item.start, nextStart);
    const remainingCharsAfterPromote = rawTail.length - nextStart;
    const settledSeamNext = item.seamToNext ?? "none";

    // 紧邻活动末块且无空行分隔的常规块（例如单换行起手的标题/setext/惰性延续）须留在活动区观察；
    // 已通过前瞻校验的无损子切分块（soft-paragraph / list）以及已闭合代码围栏无需空行即可安全晋升冻结
    if (
      idx === settledCount - 1 &&
      settledSeamNext === "none" &&
      !/\r?\n[ \t]*\r?\n$/.test(spanWithGap) &&
      !isSelfSealingClosedFenceSpan(spanWithGap, blockDedentCols)
    ) {
      promoteCount -= 1;
      continue;
    }
    // 普通散文块保护 380 字在途墨水淡入窗口；代码块与表格不参与淡入，封口即刻冻结降载
    if (
      remainingCharsAfterPromote < STREAM_TAIL_MIN_RETAIN_CHARS &&
      !isNonFadeHeavyBlock(item.raw)
    ) {
      promoteCount -= 1;
      continue;
    }
    break;
  }

  if (promoteCount <= 0) {
    return {
      content,
      frozenRaw: base.frozenRaw,
      frozenBlocks: base.frozenBlocks,
      tailLeadingSeam: base.tailLeadingSeam,
      tailLeadingDedentCols: base.tailLeadingDedentCols,
      attemptedTailLength: rawTail.length,
      liveTail: nextLive,
    };
  }

  const cutOffset =
    promoteCount < settledCount ? nextLive.settled[promoteCount]!.start : nextLive.active.start;
  const promotedRaw = rawTail.slice(0, cutOffset);
  if (!rawTail.startsWith(promotedRaw)) {
    return {
      content,
      frozenRaw: base.frozenRaw,
      frozenBlocks: base.frozenBlocks,
      tailLeadingSeam: base.tailLeadingSeam,
      tailLeadingDedentCols: base.tailLeadingDedentCols,
      attemptedTailLength: rawTail.length,
      liveTail: nextLive,
    };
  }

  const newlyFrozen: StreamingDocumentBlock[] = [];
  for (let i = 0; i < promoteCount; i += 1) {
    const item = nextLive.settled[i]!;
    newlyFrozen.push({
      start: base.frozenRaw.length + item.start,
      raw: item.raw,
      seamFromPrev: item.seamFromPrev ?? "none",
      seamToNext: item.seamToNext ?? "none",
      dedentCols: item.dedentCols ?? 0,
    });
  }

  const nextTailLeadingSeam: BlockSeamKind =
    nextLive.settled[promoteCount - 1]!.seamToNext ?? "none";
  const nextTailLeadingDedentCols =
    promoteCount < settledCount
      ? (nextLive.settled[promoteCount]!.dedentCols ?? 0)
      : (nextLive.active.dedentCols ?? 0);
  const remainingTail = rawTail.slice(cutOffset);
  const rebasedSettled: StreamingDocumentBlock[] = nextLive.settled
    .slice(promoteCount)
    .map((item) => ({
      ...item,
      start: item.start - cutOffset,
    }));
  const rebasedLiveTail: LiveTailBlocksState = {
    rawTail: remainingTail,
    leadingSeam: nextTailLeadingSeam,
    leadingDedentCols: nextTailLeadingDedentCols,
    settled: rebasedSettled,
    active: {
      ...nextLive.active,
      start: nextLive.active.start - cutOffset,
      seamFromPrev:
        rebasedSettled.length === 0
          ? nextTailLeadingSeam
          : (nextLive.active.seamFromPrev ?? "none"),
    },
    activeFenceState: nextLive.activeFenceState,
  };

  return {
    content,
    frozenRaw: base.frozenRaw + promotedRaw,
    frozenBlocks: [...base.frozenBlocks, ...newlyFrozen],
    tailLeadingSeam: nextTailLeadingSeam,
    tailLeadingDedentCols: nextTailLeadingDedentCols,
    attemptedTailLength:
      remainingTail.length > STREAM_TAIL_PROMOTE_THRESHOLD ? remainingTail.length : 0,
    liveTail: rebasedLiveTail,
  };
}
