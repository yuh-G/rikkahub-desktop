// ===== 流式前缀冻结(2026-08-01,"长会话流式表格/大块时滚动掉到十几帧"的单价根治)=====
//
// 成本模型:流式中每帧都对**全文**跑三趟 O(n)——preProcess 正则、Streamdown remend
// (流式截断修补)、marked 块切分;消息越长每帧越贵,这是掉帧的单价来源(节奏层已由
// conversation-stream 的注意力攒批治理,本模块治单价,两者正交)。
//
// 方案:已完成的顶层块晋升进"冻结前缀"——前缀字符串稳定,前缀 Streamdown 实例被其
// 自身 memo 整树跳过;每帧真正重算的只有活动尾部(最后几块)。块边界用 Streamdown
// 自己导出的 parseMarkdownIntoBlocks 判定,与其内部切分语义完全一致。
//
// 保守锚点(正确性优先于性能):
// - 末 HOLDBACK 块永不晋升:setext 标题、列表/引用惰性延续等"后一行改写前一块"的
//   语法只影响紧邻块,回看 2 块全覆盖。注意 marked 把空行当独立 space token(也计一
//   块),回看 2 块通常=「空行分隔符 + 生长中的末块」——被晋升的最后一个内容块必然
//   已被空行/后继块封口,不可能再被后续输出改写
// - 含脚注时 parseMarkdownIntoBlocks 返回整文单块 → 自然不晋升,退化为旧行为
// - content 不再以已冻结前缀开头(重新生成/编辑消息)→ 清零重来,只损性能不损正确
// - 晋升段的 preProcess 独立执行:围栏代码是单块永不被切开,行内正则不跨块;唯一
//   例外(跨空行的 \[..\] 公式被块边界切开)本就被 Streamdown 的逐块独立渲染破坏,
//   非新增回归。生成结束(isAnimating=false)回归单实例整文渲染,最终呈现与旧实现
//   逐字节一致。
import { parseMarkdownIntoBlocks } from "streamdown";
import { findIncompleteFormula } from "./latex-guard";

export interface FrozenPrefix {
  /** 已冻结的原文前缀(content 的字面前缀,块边界对齐)。 */
  raw: string;
  /** 按每次晋升切分的只读预处理块数组，供同步静态分块渲染实现零 transition 闪隐与 O(1) 晋升。 */
  readonly chunks: readonly string[];
  /**
   * 上次晋升尝试失败时的尾部长度(0 = 无失败记录)。生长中的巨型单块(流式表格/
   * 长代码围栏)尾部超阈值却永远切不出可晋升块,若每帧都重试,等于每帧对整个尾部
   * 白跑一次 marked lex——1.5.0 内测实测反而加剧了流式表格时的滚动卡顿。记录失败
   * 水位,尾部再涨 RETRY_GROWTH 才重试,把探测成本从 O(尾部)/帧摊薄到 O(尾部)/KB。
   */
  attemptedTailLength: number;
}

export const EMPTY_FROZEN_PREFIX: FrozenPrefix = {
  raw: "",
  chunks: [],
  attemptedTailLength: 0,
};

/** 活动尾部超过该长度才尝试晋升:保持 liveTail 轻盈(1~2 段, <0.6ms 同步解析),同时避免晋升过频。 */
export const STREAM_TAIL_PROMOTE_THRESHOLD = 1800;
/** 永不晋升的尾部块数(见文件头"保守锚点")。 */
const STREAM_PROMOTE_HOLDBACK_BLOCKS = 2;
/**
 * 晋升后活动尾部至少保留的字符数(对齐 420ms 跨行墨水显影最大在途跨度 380 字素):
 * 防止新段落刚吐出寥寥数字符触发晋升时,将上一段末尾仍在淡入阴影中的文字切出 liveTail 导致瞬时跳黑。
 */
export const STREAM_TAIL_MIN_RETAIN_CHARS = 380;
/** 晋升尝试失败后,尾部需再增长这么多才重试(见 attemptedTailLength)。 */
export const STREAM_PROMOTE_RETRY_GROWTH = 1024;

// ===== 巨型活动尾部的自适应重渲节奏(单价治理第二层)=====
// 前缀冻结把每帧成本压到 O(活动尾部),但"生长中的巨型单块"(大表格/长围栏)没有
// 增量渲染通道,整块 remark 解析 + 元素构建随块体积线性涨:实测 150 行表格单次
// ~54ms、400 行 ~210ms(bench,2026-08-01),逐帧重渲必然超 33ms 帧预算。按内容规模与
// 未闭合代码围栏态走帧同步降频(33ms/66ms),把恒定超支变成有界的低频开销。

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

function applyFenceLine(state: FenceState, line: string): void {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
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

export function createFenceScan(): FenceScan {
  return { inFence: false, fenceChar: "", fenceLen: 0, source: "", consumed: 0, sawMarker: false };
}

function hasFenceMarkerFrom(text: string, from: number): boolean {
  const start = Math.max(0, from - 2);
  return text.indexOf("```", start) !== -1 || text.indexOf("~~~", start) !== -1;
}

/** 增量 O(Δ) 检测生长中的活动尾部是否位于未闭合代码围栏内。 */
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
    const rawLine = end > pos && block[end - 1] === "\r" ? block.slice(pos, end - 1) : block.slice(pos, end);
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
 * - 仅匹配 0 缩进标准围栏（免除 CommonMark 1~3 空格缩进剥离分支，正文零拷贝直出）且不含 `\r`；
 * - info-string 首词仅含 `[A-Za-z0-9_-]*` 且排除 `math`（交由 Streamdown KaTeX 插件渲染）；
 * - 无语言且单行无换行的围栏返回 `null`，保持与 `MarkdownCode` 退化为 inline-code 的既有行为一致；
 * - 命中时 `LiveTailBlock` 直接渲染 `<CodeBlock>`，彻底绕过每帧 `remend`（避免 `~~~python` 误补 `~~`）与 `Streamdown` 全套 `unified` AST 管线。
 */
export function parseSingleFencedCodeBlock(
  rawBlock: string,
  allowUnclosed: boolean,
): SingleFencedCodeBlock | null {
  if (!rawBlock || rawBlock.includes("\r")) return null;

  let pos = 0;
  const len = rawBlock.length;
  // 跳过前导纯空白行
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
  // CommonMark §4.5: 反引号围栏 info-string 不得再含反引号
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
        // 闭合围栏之后仅允许尾随空白行；若紧跟其它块内容则交回 Streamdown 完整解析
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
 * 流式活动尾部的细粒度重渲间隔：
 * - 普通散文每满 1.8KB 即自动分块晋升，活动尾部常驻 < 4KB，全程保持 0ms (60/120Hz) 满帧同步直通；
 * - 生长中的单块 GFM 表格（>=1.2KB，约 20+ 行）无增量通道且触发整表 remark-gfm 与浏览器自动列宽重排，
 *   按 33ms / 50ms / 66ms 温和帧同步提交，兼顾 30fps 流畅长行与主线程帧预算；
 * - 无法分块晋升的巨型未闭合代码围栏（>=4KB）切入 33ms/66ms 帧同步降频，
 *   保护 >200 tokens/s 高速流在 120Hz 屏幕上的主线程满帧预算。
 */
export function streamTailRenderIntervalMs(
  tailLength: number,
  inUnclosedFence: boolean,
  isLowFps = false,
  inStreamingTable = false,
): number {
  if (inStreamingTable) {
    if (tailLength >= 12 * 1024) return 66;
    if (isLowFps && tailLength >= 1024) return 66;
    if (tailLength >= 4 * 1024) return 50;
    if (tailLength >= 1200) return 33;
    return 0;
  }
  if (inUnclosedFence) {
    if (tailLength >= 16 * 1024) return 66;
    if (isLowFps && tailLength >= 3 * 1024) return 66;
    if (tailLength >= 4 * 1024) return 33;
    return 0;
  }
  if (tailLength >= 16 * 1024) return 66;
  if (isLowFps && tailLength >= 4 * 1024) return 66;
  if (tailLength >= 4 * 1024) return 33;
  return 0;
}

export interface LiveTailBlocksState {
  readonly rawTail: string;
  /** 除最后一块外的所有已封口顶层块（内容稳定，供 React.memo 0ms 跳过）。 */
  readonly settledBlocks: readonly string[];
  /** 每个已封口块在 rawTail 中的起始偏移量，配合 frozenPrefix.raw.length 构成绝对文档 key，晋升零重挂。 */
  readonly settledBlockStarts: readonly number[];
  /** 最后一块在 rawTail 中的起始偏移量。 */
  readonly lastBlockStart: number;
  /** 正在生长的最后一个活动块。 */
  readonly activeBlock: string;
  /** 当且仅当 activeBlock 起始于代码围栏且全程尚未闭合时记录行末围栏状态（O(Δ) 增量推进）。 */
  readonly activeFenceState: FenceState | null;
}

export const EMPTY_LIVE_TAIL_BLOCKS: LiveTailBlocksState = {
  rawTail: "",
  settledBlocks: [],
  settledBlockStarts: [],
  lastBlockStart: 0,
  activeBlock: "",
  activeFenceState: null,
};

/** 对刚切出的顶层块计算初始围栏态：仅当块起始于围栏且扫完全块全程未闭合时返回非空状态。 */
function computeLeadingUnclosedFenceState(block: string): FenceState | null {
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
    applyFenceLine(state, line);
    if (!sawOpener) {
      if (!state.inFence) return null;
      sawOpener = true;
    } else if (!state.inFence) {
      // 围栏已闭合，不再视为未闭合单块
      return null;
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return sawOpener && state.inFence ? state : null;
}

/** O(Δ) 增量检测新增增量是否全程保持在同一未闭合代码围栏内（绝不跨闭合边界粘连下一块）。 */
function advanceUnclosedFenceDelta(
  prevState: FenceState,
  prevTail: string,
  delta: string,
): FenceState | null {
  // prevState 仅反映已以 \n 结束的完整行；若 prevTail 末行尚未换行，需把该残行与 delta 拼回一起重扫
  const state: FenceState = { ...prevState };
  const incompleteLineStart = prevTail.lastIndexOf("\n") + 1;
  const affected = prevTail.slice(incompleteLineStart) + delta;
  let start = 0;
  const len = affected.length;
  while (start < len) {
    const nl = affected.indexOf("\n", start);
    if (nl === -1) {
      // 尚未换行的末行：检查试探态（防止末行刚写完闭合 ``` 且后续可能紧跟其他内容）
      const probe: FenceState = { ...state };
      applyFenceLine(probe, affected.slice(start));
      return probe.inFence ? state : null;
    }
    applyFenceLine(state, affected.slice(start, nl));
    if (!state.inFence) return null;
    start = nl + 1;
  }
  return state.inFence ? state : null;
}

const TABLE_INTERRUPT_PREFIX_RE = /^\s*(?:#{1,6}(?:\s|$)|>|[-+*]\s|\d+[.)]\s|```|~~~)/;

/** 判定增量文本是否完全由合法 GFM 表格行构成且不含空白行、块级打断前缀或表外新段起手。 */
function isTableContinuationDelta(prevTail: string, delta: string): boolean {
  const seam = prevTail.slice(-8) + delta;
  if (/\r?\n[ \t]*\r?\n/.test(seam)) return false;
  if (delta.includes("```") || delta.includes("~~~")) return false;
  const lineStart = prevTail.lastIndexOf("\n") + 1;
  const affected = prevTail.slice(lineStart) + delta;
  const lines = affected.split("\n");
  // 所有已以 \n 结束的完整行必须非空、包含 `|` 且不能是标题/引用/列表/围栏起手
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0 || !line.includes("|") || TABLE_INTERRUPT_PREFIX_RE.test(line)) {
      return false;
    }
  }
  const lastLine = lines[lines.length - 1] ?? "";
  if (lastLine.length > 0) {
    if (TABLE_INTERRUPT_PREFIX_RE.test(lastLine)) return false;
    // 若刚刚换行进入新行（prevTail 以 \n 结尾）且新行尚未出现 `|`，立刻交回 Lexer 判定，
    // 防止紧跟表格之后的普通段落/标题首行被误困在表格块内反复重解析与节流。
    if (prevTail.endsWith("\n") && !lastLine.includes("|")) return false;
  }
  return true;
}

/**
 * 将流式活动尾部同步切分为顶层非空渲染块（复用 Streamdown 同源 parseMarkdownIntoBlocks，
 * 同时合并跨越空行的未闭合 `\[ ... \]` 块级公式），供 liveTail 做零延迟块级 Memo 隔离。
 */
export function splitLiveTailBlocks(rawTail: string): string[] {
  const state = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, rawTail);
  if (!state.activeBlock && state.settledBlocks.length === 0) return [];
  return [...state.settledBlocks, state.activeBlock];
}

/**
 * 增量推进活动尾部块切分（幂等，StrictMode 双调安全）：
 * - 行内追加（无换行且尾部无被跳过空白）、未闭合代码围栏内增量追加、GFM 表格连续增行：O(Δ) 跳过 marked Lexer；
 * - 仅在换行可能产生新块时跑一次 parseMarkdownIntoBlocks，已完成块进入 settledBlocks 永久 memo 跳过。
 */
export function advanceLiveTailBlocks(
  previous: LiveTailBlocksState,
  rawTail: string,
): LiveTailBlocksState {
  if (rawTail === previous.rawTail) return previous;
  if (!rawTail) return EMPTY_LIVE_TAIL_BLOCKS;

  if (previous.rawTail.length > 0 && rawTail.startsWith(previous.rawTail)) {
    const delta = rawTail.slice(previous.rawTail.length);
    const hasFootnote = previous.rawTail.includes("[^") || delta.includes("[^");
    const tailContiguous =
      previous.lastBlockStart + previous.activeBlock.length === previous.rawTail.length;
    if (!hasFootnote && tailContiguous) {
      const candidateActive = rawTail.slice(previous.lastBlockStart);
      // 快速路径 1：行内单字/词追加（绝大多数 60/120Hz 帧），不可能分裂或新增顶层块
      if (!previous.rawTail.endsWith("\n") && !delta.includes("\n")) {
        const nextFenceState = previous.activeFenceState
          ? advanceUnclosedFenceDelta(previous.activeFenceState, previous.rawTail, delta)
          : null;
        if (!previous.activeFenceState || nextFenceState !== null) {
          return {
            rawTail,
            settledBlocks: previous.settledBlocks,
            settledBlockStarts: previous.settledBlockStarts,
            lastBlockStart: previous.lastBlockStart,
            activeBlock: candidateActive,
            activeFenceState: nextFenceState,
          };
        }
      }
      // 快速路径 2：仍在同一未闭合代码围栏内部 O(Δ) 追加（全程未闭合绝不会裂出新块）
      if (previous.activeFenceState !== null) {
        const nextFenceState = advanceUnclosedFenceDelta(
          previous.activeFenceState,
          previous.rawTail,
          delta,
        );
        if (nextFenceState !== null) {
          return {
            rawTail,
            settledBlocks: previous.settledBlocks,
            settledBlockStarts: previous.settledBlockStarts,
            lastBlockStart: previous.lastBlockStart,
            activeBlock: candidateActive,
            activeFenceState: nextFenceState,
          };
        }
      }
      // 快速路径 3：仍在同一张 GFM 表格内连续增行（无空行/块级打断/表外新段）
      if (
        isStreamingTableBlock(previous.activeBlock) &&
        isTableContinuationDelta(previous.rawTail, delta)
      ) {
        return {
          rawTail,
          settledBlocks: previous.settledBlocks,
          settledBlockStarts: previous.settledBlockStarts,
          lastBlockStart: previous.lastBlockStart,
          activeBlock: candidateActive,
          activeFenceState: null,
        };
      }
    }
  }

  if (!rawTail.includes("\n")) {
    return {
      rawTail,
      settledBlocks: [],
      settledBlockStarts: [],
      lastBlockStart: 0,
      activeBlock: rawTail,
      activeFenceState: computeLeadingUnclosedFenceState(rawTail),
    };
  }

  const rawBlocks = parseMarkdownIntoBlocks(rawTail);
  if (rawBlocks.length <= 1) {
    const single = rawBlocks[0] ?? rawTail;
    return {
      rawTail,
      settledBlocks: [],
      settledBlockStarts: [],
      lastBlockStart: 0,
      activeBlock: single,
      activeFenceState: computeLeadingUnclosedFenceState(single),
    };
  }

  // 合并跨越空行的未闭合 `\[ ... \]` 块级公式（复用 latex-guard 词法扫描，自动跳过围栏与行内反引号），
  // 并追踪每块在 rawTail 中的真实起始偏移供绝对 key 稳定挂载。
  const blocks: string[] = [];
  const starts: number[] = [];
  let cursor = 0;
  let pendingBracketMath = false;
  for (const rawBlock of rawBlocks) {
    const blockStart = cursor;
    cursor += rawBlock.length;
    if (pendingBracketMath && blocks.length > 0) {
      const merged = blocks[blocks.length - 1]! + rawBlock;
      blocks[blocks.length - 1] = merged;
      pendingBracketMath = findIncompleteFormula(merged)?.opener === "\\[";
      continue;
    }
    if (rawBlock.trim().length === 0) continue;
    blocks.push(rawBlock);
    starts.push(blockStart);
    pendingBracketMath =
      rawBlock.includes("\\[") && findIncompleteFormula(rawBlock)?.opener === "\\[";
  }

  if (blocks.length === 0) {
    return {
      rawTail,
      settledBlocks: [],
      settledBlockStarts: [],
      lastBlockStart: 0,
      activeBlock: rawTail,
      activeFenceState: null,
    };
  }

  const lastIndex = blocks.length - 1;
  const activeBlock = blocks[lastIndex]!;
  return {
    rawTail,
    settledBlocks: blocks.slice(0, lastIndex),
    settledBlockStarts: starts.slice(0, lastIndex),
    lastBlockStart: starts[lastIndex]!,
    activeBlock,
    activeFenceState: computeLeadingUnclosedFenceState(activeBlock),
  };
}

/**
 * 纯函数推进:(旧前缀, 最新全文, 预处理器) → 新前缀。
 * 幂等——同一 content 重复推进得到相同结果,渲染期双调(StrictMode)安全。
 */
export function advanceFrozenPrefix(
  previous: FrozenPrefix,
  content: string,
  preProcess: (segment: string) => string,
): FrozenPrefix {
  const base = content.startsWith(previous.raw) ? previous : EMPTY_FROZEN_PREFIX;
  const tail = content.slice(base.raw.length);
  if (tail.length <= STREAM_TAIL_PROMOTE_THRESHOLD) return base;
  // 失败水位闸门:距上次失败尝试增长不足 RETRY_GROWTH 则不重试(不重复白 lex)
  if (
    base.attemptedTailLength > 0 &&
    tail.length - base.attemptedTailLength < STREAM_PROMOTE_RETRY_GROWTH
  ) {
    return base;
  }
  const blocks = parseMarkdownIntoBlocks(tail);
  // marked 的 table token 会把尾随空行直接吞进自身 raw，导致「已封口表格 + 新段落」仅产 2 块
  // （普通段落之间空行是独立 space token，故产 3 块）。若倒数第二块已是带尾随空行封口的
  // 非淡入重组件块（表格/围栏代码），只需保留末块即可安全晋升，不必等第 3 块才释放整张大表。
  const penultimate = blocks.length >= 2 ? blocks[blocks.length - 2]! : "";
  const holdback =
    blocks.length >= 2 &&
    isNonFadeHeavyBlock(penultimate) &&
    /\r?\n[ \t]*\r?\n$/.test(penultimate)
      ? 1
      : STREAM_PROMOTE_HOLDBACK_BLOCKS;
  if (blocks.length <= holdback) {
    return { ...base, attemptedTailLength: tail.length };
  }
  let cutIndex = blocks.length - holdback;
  let retainedChars = 0;
  for (let i = cutIndex; i < blocks.length; i += 1) {
    retainedChars += blocks[i]!.length;
  }
  // 确保晋升后留在 liveTail 的末尾字数覆盖在途墨水淡入窗口，且切分点紧接空行分隔符（封口前一块）；
  // 若前一块已是闭合代码块或表格（不参与墨水淡入），不将其拉回 liveTail，立刻晋升冻结降载。
  while (
    cutIndex > 0 &&
    retainedChars < STREAM_TAIL_MIN_RETAIN_CHARS &&
    !isNonFadeHeavyBlock(blocks[cutIndex - 1]!)
  ) {
    cutIndex -= 1;
    retainedChars += blocks[cutIndex]!.length;
  }
  while (cutIndex > 0 && blocks[cutIndex - 1]!.trim() === "") {
    cutIndex -= 1;
    retainedChars += blocks[cutIndex]!.length;
  }
  if (cutIndex <= 0) {
    return { ...base, attemptedTailLength: tail.length };
  }
  const promoted = blocks.slice(0, cutIndex).join("");
  // 防御:块切分保拼接(token.raw 串接)是 marked 的既有行为;若上游漂移导致拼不回
  // 原文,放弃本次晋升——"前缀是 content 字面前缀"的不变式优先于性能。
  if (!tail.startsWith(promoted)) {
    return { ...base, attemptedTailLength: tail.length };
  }
  const promotedProcessed = preProcess(promoted);
  const remainingTailLength = tail.length - promoted.length;
  return {
    raw: base.raw + promoted,
    chunks: [...base.chunks, promotedProcessed],
    // 若为保护在途淡入而保留了超阈值大段，记录当前剩余水位，保证 StrictMode 双调严格幂等且不重复白 lex
    attemptedTailLength:
      remainingTailLength > STREAM_TAIL_PROMOTE_THRESHOLD ? remainingTailLength : 0,
  };
}
