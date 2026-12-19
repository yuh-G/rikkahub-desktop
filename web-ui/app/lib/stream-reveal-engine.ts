/**
 * StreamRevealEngine — 零 React 依赖的 PLL 恒速巡航流式缓释与 remend 感知原子边界引擎。
 *
 * 融合要点：
 * 1. PLL 恒速巡航控制器：250ms 抖动吸收水库 + 0.45s 温和比例校正 + 非对称飞轮惯性（加速 260ms / 减速 340ms）
 *    + 低水位柔性垫层 + 静默宽限平滑排空（270ms 宽限 / 260ms 排空），消除上游突发造成的“骤快→死停”抖动
 * 2. 双档滞回追赶（>max(320, 1.2s) 入档、0.45s 平滑排空、250ms 进出防抖）+ 2400 字后台洪峰快进兜底
 * 3. 收尾精确斜坡积分排空 (90~260ms) + 单帧 360 字硬顶防主线程 Long Task
 * 4. UAX #29 窗口化字素簇安全切分 (绝不切裂代理对/Emoji ZWJ/组合变音符)
 * 5. remend 感知增量 O(1) 原子边界扫描器：加粗/行内代码/表格逐字直出不憋段，仅原子保护围栏语言头、引用徽章、短公式与定界符
 */

export type StreamRevealPhase = "idle" | "streaming" | "settling" | "done";

interface StreamRevealSnapshot {
  readonly text: string;
  readonly cursor: number;
  readonly phase: StreamRevealPhase;
  readonly isAnimating: boolean;
  readonly speedCps: number;
  readonly changed: boolean;
}

const MIN_LIVE_SPEED_CPS = 18;
const DEFAULT_SEED_CPS = 68;
export const MAX_LIVE_SPEED_CPS = 3200;
const MAX_SEED_CPS = 720;
const TARGET_HORIZON_SECONDS = 0.25;
const CORRECTION_TAU_SECONDS = 0.45;
const ADAPT_UP_TAU_MS = 260;
const ADAPT_DOWN_TAU_MS = 340;
const IDLE_GRACE_MS = 270;
const IDLE_DECAY_MS = 260;
const ARRIVAL_WINDOW_MIN_MS = 64;
const ARRIVAL_MAX_DT_MS = 900;
const ARRIVAL_EMA_ALPHA = 0.2;
const ARRIVAL_FAST_UPSHIFT_ALPHA = 0.42;
const ARRIVAL_FAST_UPSHIFT_MIN_CHARS = 32;

const CATCHUP_ENTER_MIN_UNITS = 320;
const CATCHUP_SEVERE_UNITS = 900;
const CATCHUP_DRAIN_SECONDS = 0.45;
const CATCHUP_EXIT_HOLD_MS = 250;
const CATCHUP_REENTER_HOLD_MS = 250;
const CATCHUP_ADAPT_TAU_MS = 120;

export const LIVE_LAG_UNIT_HARD_CEILING = 2400;
const LIVE_LAG_FAST_FORWARD_TARGET = 1600;

const SETTLE_MIN_MS = 90;
const SETTLE_MAX_MS = 260;
const SETTLE_RAMP_TAU_MS = 70;
const MAX_SETTLE_UNITS_PER_FRAME = 360;

const HOLD_SILENCE_MS = 260;
const HOLD_MAX_UNITS = 56;
const URL_HOLD_MAX_UNITS = 240;
const PLAIN_BRACKET_MAX_UNITS = 24;
const SHORT_MATH_MAX_UNITS = 18;
const FENCE_HEADER_MAX_UNITS = 28;
const SYNTAX_SCAN_BOOST = 3.0;
const SYNTAX_SCAN_MIN_CPS = 240;
const RECENT_CLEAN_CAP = 256;

const RUN_CHARS = new Set(["*", "_", "~", "`"]);
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export type GraphemeSegmenterLike = {
  segment(input: string): Iterable<{ index: number; segment: string }> & {
    containing?(index: number): { index: number; segment: string } | undefined;
  };
};

let cachedSegmenter: GraphemeSegmenterLike | null | undefined;

export function getGraphemeSegmenter(): GraphemeSegmenterLike | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter;
  if (typeof Intl !== "undefined" && typeof (Intl as { Segmenter?: unknown }).Segmenter === "function") {
    try {
      cachedSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      return cachedSegmenter;
    } catch {
      cachedSegmenter = null;
      return null;
    }
  }
  cachedSegmenter = null;
  return null;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isCombiningOrModifier(cp: number): boolean {
  return (
    cp === 0x200d || // ZWJ
    cp === 0xfe0f || // VS16
    cp === 0xfe0e || // VS15
    (cp >= 0x0300 && cp <= 0x036f) || // Combining Diacritical Marks
    (cp >= 0x1f3fb && cp <= 0x1f3ff) || // Emoji skin tone modifiers
    (cp >= 0xe0020 && cp <= 0xe007f) // Tag characters
  );
}

/** 回退版字素簇安全切点（无 Intl.Segmenter 时保护代理对、ZWJ、肤色修饰符与国旗）。 */
function fallbackGraphemeClamp(source: string, desired: number, isClosed: boolean): number {
  let idx = Math.max(0, Math.min(desired, source.length));
  if (idx === 0) return 0;

  // 若恰好落在低代理项上，退回高代理项起点。
  if (idx < source.length && isLowSurrogate(source.charCodeAt(idx)) && isHighSurrogate(source.charCodeAt(idx - 1))) {
    idx -= 1;
  }

  // 未闭合流末尾出现孤立高代理项或悬挂 ZWJ 时，退回不展示残缺半字。
  if (!isClosed && idx === source.length) {
    while (idx > 0) {
      const lastCode = source.charCodeAt(idx - 1);
      if (isHighSurrogate(lastCode)) {
        idx -= 1;
        continue;
      }
      if (lastCode === 0x200d) {
        idx -= 1;
        continue;
      }
      break;
    }
  }

  // 若下一个码点是 ZWJ / 变体选择符 / 修饰符，则退回整个字素簇之前。
  if (idx < source.length && idx > 0) {
    const nextCp = source.codePointAt(idx);
    if (nextCp !== undefined && isCombiningOrModifier(nextCp)) {
      let back = idx;
      while (back > 0) {
        const prevCode = source.charCodeAt(back - 1);
        const step = back >= 2 && isLowSurrogate(prevCode) && isHighSurrogate(source.charCodeAt(back - 2)) ? 2 : 1;
        const prevCp = source.codePointAt(back - step) ?? 0;
        back -= step;
        if (!isCombiningOrModifier(prevCp)) {
          if (back > 0 && source.charCodeAt(back - 1) === 0x200d) {
            back -= 1;
            continue;
          }
          break;
        }
      }
      idx = back;
    } else if (nextCp !== undefined && isRegionalIndicator(nextCp)) {
      // 国旗成对出现：若前面连续奇数个区域指示符，退回一个。
      let riCount = 0;
      let scan = idx;
      while (scan >= 2) {
        const cp = source.codePointAt(scan - 2) ?? 0;
        if (!isRegionalIndicator(cp)) break;
        riCount += 1;
        scan -= 2;
      }
      if (riCount % 2 === 1) idx -= 2;
    }
  }

  return Math.max(0, idx);
}

/**
 * UAX #29 窗口化字素簇安全切分：保证返回位置 `<= desired` 且绝不劈开代理对/Emoji ZWJ/组合字符。
 */
export function clampToGraphemeBoundary(source: string, desired: number, isClosed: boolean): number {
  const clamped = Math.max(0, Math.min(Math.floor(desired), source.length));
  if (clamped === 0) return 0;
  if (isClosed && clamped >= source.length) return source.length;

  const segmenter = getGraphemeSegmenter();
  if (!segmenter) {
    return fallbackGraphemeClamp(source, clamped, isClosed);
  }

  // 在未闭合流尾部先保护孤立高代理项或悬挂 ZWJ（可能马上到达下一段 Emoji）。
  let target = clamped;
  if (!isClosed && target === source.length) {
    const tailCode = source.charCodeAt(target - 1);
    if (isHighSurrogate(tailCode) || tailCode === 0x200d) {
      target -= 1;
      if (target === 0) return 0;
    }
  }

  // 局部窗口化分割（最多回看 64、前看 16 code units），严格保持 O(1) 耗时。
  let winStart = Math.max(0, target - 64);
  if (winStart > 0 && isLowSurrogate(source.charCodeAt(winStart))) {
    winStart -= 1;
  }
  let winEnd = Math.min(source.length, target + 16);
  if (winEnd < source.length && isLowSurrogate(source.charCodeAt(winEnd))) {
    winEnd += 1;
  }

  const slice = source.slice(winStart, winEnd);
  const localTarget = target - winStart;

  // 若 localTarget 恰好落在某字素簇内部（不是该簇起点），退回该簇起点。
  const segments = segmenter.segment(slice);
  if (typeof segments.containing === "function") {
    if (localTarget < slice.length) {
      const seg = segments.containing(localTarget);
      if (seg && seg.index < localTarget) {
        return winStart + seg.index;
      }
    }
    // 未闭合流且落在尾部：若尾字素以 ZWJ 或孤立区域指示符结尾，退回该簇起点。
    if (!isClosed && target === source.length && localTarget > 0) {
      const lastSeg = segments.containing(localTarget - 1);
      if (lastSeg) {
        const s = lastSeg.segment;
        const lastChar = s.charCodeAt(s.length - 1);
        const firstCp = s.codePointAt(0) ?? 0;
        if (lastChar === 0x200d || (s.length === 2 && isRegionalIndicator(firstCp))) {
          return winStart + lastSeg.index;
        }
      }
    }
    return target;
  }

  let safeLocal = 0;
  for (const seg of segments) {
    const segEnd = seg.index + seg.segment.length;
    if (segEnd <= localTarget) {
      safeLocal = segEnd;
    } else {
      break;
    }
  }
  return winStart + safeLocal;
}

/** 返回包含 cursor 的字素簇终点，避免扣留上限比单个复杂 Emoji 更短时死锁。 */
function clusterEndAt(source: string, cursor: number): number {
  if (cursor >= source.length) return source.length;
  const segmenter = getGraphemeSegmenter();
  if (!segmenter) {
    const code = source.charCodeAt(cursor);
    return isHighSurrogate(code) && cursor + 1 < source.length ? cursor + 2 : cursor + 1;
  }
  const winEnd = Math.min(source.length, cursor + 32);
  const segs = segmenter.segment(source.slice(cursor, winEnd));
  if (typeof segs.containing === "function") {
    const seg = segs.containing(0);
    if (seg) return cursor + seg.segment.length;
  }
  for (const seg of segs) {
    return cursor + seg.segment.length;
  }
  return cursor + 1;
}

type MarkerKind = "hash" | "bullet" | "quote" | "ordered" | null;

interface StreamBoundaryScanner {
  cleanUpTo(source: string, desired: number): number;
  firstCleanAfter(afterIndex: number, maxDesired: number): number | null;
  currentHoldLimit(): number;
  reset(): void;
}

/**
 * remend 感知增量 O(1) 均摊原子边界扫描器。
 *
 * `<Markdown>` 启用 `remend` 实时补全加粗、斜体、删除线、行内代码与表格，因此不再整段扣留这些行内语法；
 * 仅原子保护不可半截呈现的语法：定界符连续串、块首标记、围栏语言头、转义对、`[citation/link](...)`、短行内公式。
 */
function createStreamBoundaryScanner(): StreamBoundaryScanner {
  let pos = 0;
  let lastClean = 0;
  let recent: number[] = [];
  let forgotten = false;

  // 块级状态（跨行）
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let lineStart = 0;

  // 行级状态（遇 \n 清空）
  let atLineStart = true;
  let leadingSpaces = 0;
  let marker: MarkerKind = null;
  let markerPending = false;
  let fenceHeaderPending = false;
  let fenceHeaderChar = "";
  let escape = false;
  let backtick = 0;
  let starOpen = 0;
  let underscoreOpen = 0;
  let tildeOpen = 0;
  let inlineOpenPending = false;
  let bracket = 0;
  let bracketStart = -1;
  let isCitationBracket = false;
  let awaitingParen = false;
  let inUrl = false;
  let urlDepth = 0;
  let runChar = "";
  let runLen = 0;
  let runAtLineStart = false;
  let runLeadingSpaces = 0;
  let runPrevChar = "";
  let dollarPending = false;
  let dollarCount = 0;
  let dollarRunStart = -1;
  let inlineDollarStart = -1;
  let inlineParenMathStart = -1;
  let inlineBracketMathStart = -1;

  function resetLine(nextLineStart: number): void {
    atLineStart = true;
    leadingSpaces = 0;
    marker = null;
    markerPending = false;
    fenceHeaderPending = false;
    fenceHeaderChar = "";
    escape = false;
    backtick = 0;
    starOpen = 0;
    underscoreOpen = 0;
    tildeOpen = 0;
    inlineOpenPending = false;
    bracket = 0;
    bracketStart = -1;
    isCitationBracket = false;
    awaitingParen = false;
    inUrl = false;
    urlDepth = 0;
    runChar = "";
    runLen = 0;
    runAtLineStart = false;
    runLeadingSpaces = 0;
    runPrevChar = "";
    dollarPending = false;
    dollarCount = 0;
    dollarRunStart = -1;
    inlineDollarStart = -1;
    inlineParenMathStart = -1;
    inlineBracketMathStart = -1;
    lineStart = nextLineStart;
  }

  function finalizeDollar(nextCh: string): void {
    if (!dollarPending) return;
    const count = dollarCount;
    const start = dollarRunStart;
    dollarPending = false;
    dollarCount = 0;
    dollarRunStart = -1;
    if (count !== 1) {
      // `$$` 或更长块级公式定界符：不进入单 `$` 行内数学状态
      inlineDollarStart = -1;
      return;
    }
    if (inlineDollarStart >= 0) {
      inlineDollarStart = -1;
    } else if (
      nextCh !== "" &&
      nextCh !== "\n" &&
      !/\s/.test(nextCh) &&
      !(nextCh >= "0" && nextCh <= "9")
    ) {
      inlineDollarStart = start;
    }
  }

  function finalizeRun(next: string): void {
    if (runLen === 0) return;
    const ch = runChar;
    const len = runLen;
    const wasAtLineStart = runAtLineStart;
    const wasLeadingSpaces = runLeadingSpaces;
    const prevCh = runPrevChar;
    runChar = "";
    runLen = 0;
    runAtLineStart = false;
    runLeadingSpaces = 0;
    runPrevChar = "";

    if (inFence) return;

    // 围栏代码起手行（```javascript / ~~~python）：原子扣留至换行，防止逐字流出 ```java 触发错误 Shiki 语法加载与闪烁
    if (wasAtLineStart && wasLeadingSpaces < 4 && (ch === "`" || ch === "~") && len >= 3) {
      if (next !== "\n") {
        fenceHeaderPending = true;
        fenceHeaderChar = ch;
      }
      return;
    }

    if (ch === "`") {
      if (backtick === 0) {
        backtick = len;
        // 起手反引号（`code` / ``code``）必须携带至少 1 个载荷字符一道上屏：
        // remend("这是`") 会原样吐出裸反引号，下一帧 remend("这是`c") 又缩成 <code>c</code>，
        // 在行尾折行临界点会触发“先折行(+24px) → 下一帧回缩退行(-24px) → 再折行(+24px)”的滚动急刹。
        inlineOpenPending = next !== "" && next !== "\n";
      } else if (backtick === len) {
        backtick = 0;
        inlineOpenPending = false;
      } else {
        inlineOpenPending = false;
      }
      return;
    }

    if (backtick > 0) {
      inlineOpenPending = false;
      return;
    }

    const prevIsSpace = prevCh === "" || /\s/.test(prevCh);
    const nextIsSpace = next === "" || /\s/.test(next);

    if (ch === "*") {
      if (wasAtLineStart && len === 1 && nextIsSpace) {
        return;
      }
      if (len <= 3) {
        if (starOpen === 0) {
          if (!nextIsSpace) {
            starOpen = len;
            inlineOpenPending = true;
            return;
          }
        } else if (prevIsSpace && !nextIsSpace) {
          starOpen += len;
          inlineOpenPending = true;
          return;
        } else {
          starOpen = Math.max(0, starOpen - len);
        }
      }
      inlineOpenPending = false;
      return;
    }

    if (ch === "_") {
      const prevIsAsciiWord = /[A-Za-z0-9]/.test(prevCh);
      const nextIsAsciiWord = /[A-Za-z0-9]/.test(next);
      if (len <= 3 && !(prevIsAsciiWord && nextIsAsciiWord)) {
        if (underscoreOpen === 0) {
          if (!nextIsSpace && !prevIsAsciiWord) {
            underscoreOpen = len;
            inlineOpenPending = true;
            return;
          }
        } else if (prevIsSpace && !nextIsSpace) {
          underscoreOpen += len;
          inlineOpenPending = true;
          return;
        } else if (!nextIsAsciiWord) {
          underscoreOpen = Math.max(0, underscoreOpen - len);
        }
      }
      inlineOpenPending = false;
      return;
    }

    if (ch === "~") {
      if (len === 2) {
        if (tildeOpen === 0) {
          if (!nextIsSpace) {
            tildeOpen = 2;
            inlineOpenPending = true;
            return;
          }
        } else if (prevIsSpace && !nextIsSpace) {
          tildeOpen = 2;
          inlineOpenPending = true;
          return;
        } else {
          tildeOpen = 0;
        }
      }
      inlineOpenPending = false;
    }
  }

  function toggleFence(source: string, lineEnd: number): void {
    const match = FENCE_LINE_RE.exec(source.slice(lineStart, lineEnd));
    if (!match) return;
    const [, run, rest] = match;
    if (!inFence) {
      if (run[0] !== "`" || !rest.includes("`")) {
        inFence = true;
        fenceChar = run[0]!;
        fenceLen = run.length;
      }
    } else if (run[0] === fenceChar && run.length >= fenceLen && rest.trim() === "") {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
    }
  }

  function stepMarker(ch: string): void {
    if (!markerPending) return;
    const space = ch === " " || ch === "\t";
    switch (marker) {
      case "hash":
        if (ch !== "#" && !space) markerPending = false;
        return;
      case "ordered":
        if (ch === "." || ch === ")") marker = "bullet";
        else if (!/\d/.test(ch)) markerPending = false;
        return;
      default:
        if (!space) markerPending = false;
    }
  }

  function step(source: string, p: number): void {
    const ch = source[p]!;

    if (dollarPending && ch !== "$") {
      finalizeDollar(ch);
    }

    if (ch === "\n") {
      finalizeRun(ch);
      toggleFence(source, p);
      resetLine(p + 1);
      return;
    }

    if (fenceHeaderPending) {
      // 反引号围栏 info-string 不允许再出现反引号（CommonMark）：若出现则说明是单行行内代码，立即解除围栏头扣留
      if (fenceHeaderChar === "`" && ch === "`") {
        fenceHeaderPending = false;
        fenceHeaderChar = "";
      }
      return;
    }

    if (awaitingParen) {
      awaitingParen = false;
      bracket = Math.max(0, bracket - 1);
      if (bracket === 0) {
        bracketStart = -1;
        isCitationBracket = false;
      }
      if (ch === "(") {
        inUrl = true;
        urlDepth = 0;
        return;
      }
    }

    if (escape) {
      escape = false;
      inlineOpenPending = false;
      if (!inFence && backtick === 0) {
        if (ch === "(" && inlineParenMathStart < 0) inlineParenMathStart = p - 1;
        else if (ch === ")" && inlineParenMathStart >= 0) inlineParenMathStart = -1;
        else if (ch === "[" && inlineBracketMathStart < 0) inlineBracketMathStart = p - 1;
        else if (ch === "]" && inlineBracketMathStart >= 0) inlineBracketMathStart = -1;
      }
      stepMarker(ch);
      atLineStart = false;
      return;
    }

    if (inUrl) {
      if (ch === "(") urlDepth += 1;
      else if (ch === ")") {
        if (urlDepth > 0) urlDepth -= 1;
        else inUrl = false;
      }
      return;
    }

    if (!inFence && backtick === 0 && ch === "\\") {
      finalizeRun(ch);
      escape = true;
      atLineStart = false;
      return;
    }

    if (RUN_CHARS.has(ch) && (inFence || backtick === 0 || ch === "`")) {
      if (runLen > 0 && runChar === ch) {
        runLen += 1;
      } else {
        finalizeRun(ch);
        runChar = ch;
        runLen = 1;
        runAtLineStart = atLineStart;
        runLeadingSpaces = leadingSpaces;
        runPrevChar = p > lineStart ? source[p - 1]! : "";
      }
      if (atLineStart && !inFence && ch === "*") {
        marker = "bullet";
        markerPending = true;
      } else {
        stepMarker(ch);
      }
      atLineStart = false;
      return;
    }

    finalizeRun(ch);
    inlineOpenPending = false;

    if (atLineStart) {
      if (ch === " ") {
        leadingSpaces += 1;
        return;
      }
      if (ch === "\t") {
        leadingSpaces += 4;
        return;
      }
      atLineStart = false;
      if (!inFence) {
        const kind: MarkerKind =
          ch === "#"
            ? "hash"
            : ch === ">"
              ? "quote"
              : ch === "-" || ch === "+"
                ? "bullet"
                : /\d/.test(ch)
                  ? "ordered"
                  : null;
        if (kind) {
          marker = kind;
          markerPending = true;
          return;
        }
      }
    }

    stepMarker(ch);
    if (bracket === 1 && bracketStart >= 0 && isCitationBracket && p > bracketStart && p <= bracketStart + 10) {
      const inner = source.slice(bracketStart + 1, p + 1).trimStart().toLowerCase();
      if (
        inner.length > 0 &&
        !inner.startsWith("^") &&
        !inner.startsWith("citation") &&
        !"citation".startsWith(inner)
      ) {
        isCitationBracket = false;
      }
    }
    if (inFence) return;
    if (backtick > 0) {
      // 处理 `[``]` 等方括号内出现未配对双反引号后紧接 `]` 的情形：允许 `]` 正常闭合外层方括号并释放孤立反引号，
      // 杜绝 `backtick` 吞掉 `]` 导致整行后续文本一直挂着悬空 `bracket=1 / backtick=2` 状态。
      if (ch === "]" && bracket > 0) {
        backtick = 0;
        awaitingParen = true;
      }
      return;
    }

    // 因果式短行内数学定界符保护：分块末尾落于 `$` 时暂扣等待下一字符定性（避免裸露 `$` 闪烁或将闭合 `$` 误判为新起点）
    if (ch === "$") {
      if (dollarPending) {
        dollarCount += 1;
      } else {
        dollarPending = true;
        dollarCount = 1;
        dollarRunStart = p;
      }
      return;
    }

    if (ch === "[") {
      if (bracket === 0) {
        bracketStart = p;
        const lookahead = source.slice(p + 1, p + 10).trimStart().toLowerCase();
        isCitationBracket =
          lookahead === "" ||
          "citation".startsWith(lookahead.slice(0, Math.min(8, lookahead.length))) ||
          lookahead.startsWith("^");
      }
      bracket += 1;
      return;
    }
    if (ch === "]" && bracket > 0) {
      awaitingParen = true;
    }
  }

  function isClean(k: number): boolean {
    if (
      escape ||
      runLen > 0 ||
      dollarPending ||
      markerPending ||
      awaitingParen ||
      inlineOpenPending
    ) {
      return false;
    }
    if (fenceHeaderPending && k - lineStart <= FENCE_HEADER_MAX_UNITS) return false;
    if (inFence) return true;
    if (inUrl) return false;
    if (bracket !== 0) {
      // `[citation,...]` 保持 56 字完整原子扣留；普通 `[说明]` 或 `[`code`]` 仅做 <=18 字短锚点原子保护，
      // 且不再被内部 `backtick > 0` 提前击穿，彻底消除 `[``]` 先挂空代码胶囊再回缩及长方括号憋段爆冲。
      const maxBracketHold = isCitationBracket ? HOLD_MAX_UNITS : PLAIN_BRACKET_MAX_UNITS;
      if (bracketStart < 0 || k - bracketStart <= maxBracketHold) return false;
    }
    if (backtick === 0) {
      if (inlineDollarStart >= 0 && k - inlineDollarStart <= SHORT_MATH_MAX_UNITS) return false;
      if (inlineParenMathStart >= 0 && k - inlineParenMathStart <= SHORT_MATH_MAX_UNITS) return false;
      if (inlineBracketMathStart >= 0 && k - inlineBracketMathStart <= SHORT_MATH_MAX_UNITS) return false;
    }
    return true;
  }

  function recentCleanUpTo(desired: number): number | null {
    let lo = 0;
    let hi = recent.length - 1;
    let found: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (recent[mid]! <= desired) {
        found = recent[mid]!;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found ?? (forgotten ? null : 0);
  }

  function reset(): void {
    pos = 0;
    lastClean = 0;
    recent = [];
    forgotten = false;
    inFence = false;
    fenceChar = "";
    fenceLen = 0;
    resetLine(0);
  }

  function cleanUpTo(source: string, desired: number): number {
    if (source.length < pos) reset();
    const limit = Math.min(desired, source.length);
    for (let p = pos; p < limit; p += 1) {
      step(source, p);
      const k = p + 1;
      if (runLen > 0 && k < source.length && source[k] !== runChar) {
        finalizeRun(source[k]!);
      }
      if (dollarPending && k < source.length && source[k] !== "$") {
        finalizeDollar(source[k]!);
      }
      if (isClean(k)) {
        lastClean = k;
        recent.push(k);
        if (recent.length > RECENT_CLEAN_CAP * 2) {
          recent = recent.slice(-RECENT_CLEAN_CAP);
          forgotten = true;
        }
      }
    }
    if (limit > pos) pos = limit;
    if (lastClean <= desired) return lastClean;

    const known = recentCleanUpTo(desired);
    if (known !== null) return known;
    reset();
    return cleanUpTo(source, desired);
  }

  function firstCleanAfter(afterIndex: number, maxDesired: number): number | null {
    let lo = 0;
    let hi = recent.length - 1;
    let found: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const val = recent[mid]!;
      if (val > afterIndex) {
        if (val <= maxDesired) found = val;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return found;
  }

  function currentHoldLimit(): number {
    return inUrl ? URL_HOLD_MAX_UNITS : HOLD_MAX_UNITS;
  }

  return { cleanUpTo, firstCleanAfter, currentHoldLimit, reset };
}

/**
 * 计算收尾阶段精确稳态目标速度（计入指数爬坡起步面积，确保在 deadlineMs 内既平滑加速又准点落地）。
 */
function computeCompletionDrainRate(
  backlog: number,
  initialCps: number,
  deadlineMs: number,
): number {
  if (backlog <= 0) return 0;
  const deadlineS = Math.max(0.01, deadlineMs / 1000);
  const tauS = SETTLE_RAMP_TAU_MS / 1000;
  const rampAreaS = tauS * (1 - Math.exp(-deadlineS / tauS));
  const denom = Math.max(0.001, deadlineS - rampAreaS);
  const required = (backlog - Math.max(0, initialCps) * rampAreaS) / denom;
  return Math.max(initialCps, backlog / deadlineS, required);
}

export class StreamRevealEngine {
  private source: string;
  private streaming: boolean;
  private cursor: number;
  private exact: number;
  private phase: StreamRevealPhase;
  private arrivalCpsEma = DEFAULT_SEED_CPS;
  private currentCps = DEFAULT_SEED_CPS;
  private lastEffectiveCps = DEFAULT_SEED_CPS;
  private primed = false;
  private hasMeasuredArrival = false;
  private firstStepRevealed = false;
  private holdingSyntax = false;
  private revealScale = 1;
  private catchUpActive = false;
  private catchUpExitReadyMs = 0;
  private catchUpReenterHoldMs = 0;
  private arrivalWindowChars = 0;
  private arrivalWindowStartAt: number;
  private lastInputAt: number;
  private settledAt: number | null = null;
  private settleDeadlineMs = SETTLE_MIN_MS;
  private settleTargetCps = DEFAULT_SEED_CPS;
  private readonly scanner = createStreamBoundaryScanner();

  constructor(initialSource: string, initialStreaming: boolean, now = 0) {
    this.source = initialSource;
    this.streaming = initialStreaming;
    this.lastInputAt = now;
    this.arrivalWindowStartAt = now;
    if (initialStreaming) {
      // 新流首帧从 0 起步，让 33ms 后端首批攒字也能丝滑铺出。
      this.cursor = 0;
      this.exact = 0;
      this.phase = initialSource.length > 0 ? "streaming" : "idle";
      if (initialSource.length > 0) {
        this.primed = true;
        const seeded = Math.min(MAX_SEED_CPS, Math.max(48, initialSource.length / TARGET_HORIZON_SECONDS));
        this.currentCps = seeded;
        this.arrivalCpsEma = seeded;
        this.lastEffectiveCps = seeded;
      }
    } else {
      // 历史消息首帧 0ms 直通完整静态文本。
      this.cursor = initialSource.length;
      this.exact = initialSource.length;
      this.phase = "done";
      this.firstStepRevealed = initialSource.length > 0;
    }
  }

  /** 当前是否处于双档滞回追赶档。 */
  isCatchingUp(): boolean {
    return this.catchUpActive;
  }

  /** 设置滚动跟随层回传的闭环背压倍率（[0.55, 1]），仅作用于在线 PLL 流速。 */
  setRevealScale(scale: number): void {
    if (!Number.isFinite(scale)) {
      this.revealScale = 1;
      return;
    }
    this.revealScale = Math.min(1, Math.max(0.55, scale));
  }

  /** 同步最新权威文本与流式标志，返回是否需要立即重绘（例如非前缀重置）。 */
  sync(nextSource: string, nextStreaming: boolean, now: number): boolean {
    const prevSource = this.source;
    const prevStreaming = this.streaming;
    let changed = false;

    const isPrefixGrowth = nextSource.startsWith(prevSource);
    if (!isPrefixGrowth) {
      // 正则改写前文、缩短或复用节点重新生成：无痛重锚定并重置增量扫描器（保护字素簇边界）。
      this.scanner.reset();
      this.source = nextSource;
      this.streaming = nextStreaming;
      this.cursor = nextStreaming
        ? clampToGraphemeBoundary(nextSource, Math.min(this.cursor, nextSource.length), false)
        : nextSource.length;
      this.exact = this.cursor;
      this.lastInputAt = now;
      this.arrivalWindowChars = 0;
      this.arrivalWindowStartAt = now;
      this.firstStepRevealed = this.cursor > 0;
      this.holdingSyntax = false;
      this.revealScale = 1;
      this.catchUpActive = false;
      this.catchUpExitReadyMs = 0;
      this.catchUpReenterHoldMs = 0;
      this.primed = nextStreaming && nextSource.length > 0;
      this.hasMeasuredArrival = false;
      this.settledAt = null;
      this.phase = nextStreaming ? (nextSource.length > 0 ? "streaming" : "idle") : "done";
      return true;
    }

    const deltaLen = nextSource.length - prevSource.length;
    if (deltaLen > 0) {
      if (!this.primed) {
        this.primed = true;
        const seeded = Math.min(MAX_SEED_CPS, Math.max(48, nextSource.length / TARGET_HORIZON_SECONDS));
        this.currentCps = seeded;
        this.arrivalCpsEma = seeded;
        this.lastEffectiveCps = seeded;
        this.arrivalWindowChars = 0;
        this.arrivalWindowStartAt = now;
      } else {
        this.arrivalWindowChars += deltaLen;
        const winDt = now - this.arrivalWindowStartAt;
        if (winDt >= ARRIVAL_WINDOW_MIN_MS) {
          if (winDt <= ARRIVAL_MAX_DT_MS) {
            const instantCps = Math.min(
              MAX_LIVE_SPEED_CPS * 1.2,
              Math.max(MIN_LIVE_SPEED_CPS, (this.arrivalWindowChars * 1000) / winDt),
            );
            // 首个真实分块窗口与 >200 tokens/s 持续大流量涌入时快速锁定真实吞吐，普通稳态抖动保持 0.2 强滤波
            let emaAlpha = ARRIVAL_EMA_ALPHA;
            if (!this.hasMeasuredArrival) {
              this.hasMeasuredArrival = true;
              emaAlpha = instantCps > this.arrivalCpsEma * 1.5 ? 0.72 : ARRIVAL_FAST_UPSHIFT_ALPHA;
            } else if (
              this.arrivalWindowChars >= ARRIVAL_FAST_UPSHIFT_MIN_CHARS &&
              instantCps > this.arrivalCpsEma * 1.8
            ) {
              emaAlpha = ARRIVAL_FAST_UPSHIFT_ALPHA;
            }
            this.arrivalCpsEma =
              this.arrivalCpsEma * (1 - emaAlpha) + instantCps * emaAlpha;
          }
          this.arrivalWindowChars = 0;
          this.arrivalWindowStartAt = now;
        }
      }
      this.source = nextSource;
      this.lastInputAt = now;
    }

    this.streaming = nextStreaming;

    if (nextStreaming) {
      this.settledAt = null;
      this.phase = nextSource.length > 0 ? "streaming" : "idle";
      if (!prevStreaming && deltaLen === 0 && this.cursor >= nextSource.length) {
        // 刚刚重新开始流式且暂无新字，保持现状即可。
      }
    } else if (this.cursor < this.source.length) {
      if (prevStreaming || this.phase === "streaming" || this.phase === "idle") {
        const remaining = this.source.length - this.cursor;
        this.settledAt = now;
        this.settleDeadlineMs = Math.max(
          SETTLE_MIN_MS,
          Math.min(SETTLE_MAX_MS, 90 + 0.85 * remaining),
        );
        this.settleTargetCps = computeCompletionDrainRate(
          remaining,
          this.currentCps,
          this.settleDeadlineMs,
        );
        this.phase = "settling";
        changed = true;
      } else if (this.phase === "done") {
        // 已处于静态完成态但收到前缀追加（如原位编辑追加或迟到快照补齐）：立即同步展示不丢字
        this.cursor = this.source.length;
        this.exact = this.cursor;
        this.holdingSyntax = false;
        this.settledAt = null;
        changed = true;
      }
    } else if (this.phase !== "done") {
      this.phase = "done";
      this.settledAt = null;
      changed = true;
    }

    return changed;
  }

  /** 是否还有待推进工作（决定是否占用 FrameCoordinator rAF 席位）。 */
  hasWork(): boolean {
    if (this.phase === "done") return false;
    if (this.cursor < this.source.length) return true;
    return this.phase === "settling";
  }

  /** 推进一帧，返回最新展示快照。 */
  step(growthDtMs: number, now: number): StreamRevealSnapshot {
    const prevCursor = this.cursor;
    const prevPhase = this.phase;
    const dtMs = Math.max(0, growthDtMs);
    const backlog = this.source.length - this.cursor;

    if (backlog <= 0) {
      if (!this.streaming) {
        this.phase = "done";
        this.settledAt = null;
        this.holdingSyntax = false;
        this.catchUpActive = false;
        this.catchUpExitReadyMs = 0;
        this.catchUpReenterHoldMs = 0;
      }
      return this.snapshot(this.cursor !== prevCursor || this.phase !== prevPhase);
    }

    const isClosed = !this.streaming;

    if (isClosed) {
      this.holdingSyntax = false;
      this.catchUpActive = false;
      this.catchUpExitReadyMs = 0;
      this.catchUpReenterHoldMs = 0;
      // 收尾阶段：若已超过 2 倍期限则立刻兜底落位。
      if (this.settledAt !== null && now - this.settledAt > this.settleDeadlineMs * 2) {
        this.cursor = this.source.length;
        this.exact = this.cursor;
        this.phase = "done";
        this.settledAt = null;
        return this.snapshot(true);
      }

      const alpha = 1 - Math.exp(-dtMs / SETTLE_RAMP_TAU_MS);
      this.currentCps = this.currentCps + (this.settleTargetCps - this.currentCps) * alpha;
      this.lastEffectiveCps = this.currentCps;
      const stepUnits = Math.min(MAX_SETTLE_UNITS_PER_FRAME, (this.currentCps * dtMs) / 1000);
      this.exact = Math.min(this.source.length, Math.max(this.exact, this.cursor) + stepUnits);

      const desired = Math.min(this.source.length, Math.floor(this.exact));
      if (desired >= this.source.length) {
        this.cursor = this.source.length;
        this.exact = this.cursor;
        this.phase = "done";
        this.settledAt = null;
      } else {
        const graphemeSafe = clampToGraphemeBoundary(this.source, desired, true);
        let clean = this.scanner.cleanUpTo(this.source, graphemeSafe);
        // 收尾排空期同样保护未闭合链接 URL / 引用 / 围栏语言头 / 短公式，超扣留上限则安全放行防卡滞
        const holdLimit = this.scanner.currentHoldLimit();
        if (clean < graphemeSafe && graphemeSafe - clean > holdLimit) {
          clean = graphemeSafe;
        }
        if (clean > this.cursor) this.cursor = clean;
        this.phase = this.cursor >= this.source.length ? "done" : "settling";
      }
      return this.snapshot(this.cursor !== prevCursor || this.phase !== prevPhase);
    }

    // 在线流式态：极端后台唤醒洪峰快进硬顶保护（>2400 字时兜底快进至 1600 字积压）。
    if (backlog > LIVE_LAG_UNIT_HARD_CEILING) {
      const jumpTarget = Math.max(this.cursor, this.source.length - LIVE_LAG_FAST_FORWARD_TARGET);
      const safeJump = clampToGraphemeBoundary(this.source, jumpTarget, false);
      if (safeJump > this.cursor) {
        this.cursor = safeJump;
        this.exact = Math.max(this.exact, safeJump);
      }
    }

    const effectiveBacklog = Math.max(
      0,
      this.source.length - Math.min(this.source.length, Math.max(this.exact, this.cursor)),
    );
    const silenceMs = Math.max(0, now - this.lastInputAt);

    let liveCps: number;
    if (silenceMs > IDLE_GRACE_MS) {
      // 流中静默宽限衰减：上游停顿超 270ms 后平滑排空水库余量，绝不把半句话憋在缓冲区
      const remainWindowS = Math.max(0.035, (IDLE_DECAY_MS - (silenceMs - IDLE_GRACE_MS)) / 1000);
      const drainDesired = Math.min(
        MAX_LIVE_SPEED_CPS,
        Math.max(this.currentCps, this.arrivalCpsEma * 0.9, effectiveBacklog / remainWindowS),
      );
      const alpha = 1 - Math.exp(-dtMs / 95);
      this.currentCps = Math.min(
        MAX_LIVE_SPEED_CPS,
        this.currentCps + (drainDesired - this.currentCps) * alpha,
      );
      liveCps = this.currentCps;
    } else {
      // PLL 恒速巡航 + 双档滞回追赶（取代 420 字硬跳，高速爆发平滑追平且防档位抖动）
      const targetLag = this.arrivalCpsEma * TARGET_HORIZON_SECONDS;
      const catchUpEnterUnits = Math.max(CATCHUP_ENTER_MIN_UNITS, this.arrivalCpsEma * 1.2);
      const catchUpSevereUnits = Math.max(
        CATCHUP_SEVERE_UNITS,
        Math.round(catchUpEnterUnits * 1.45),
      );

      if (this.catchUpActive) {
        if (effectiveBacklog <= targetLag * 1.5) {
          this.catchUpExitReadyMs += dtMs;
          if (this.catchUpExitReadyMs >= CATCHUP_EXIT_HOLD_MS) {
            this.catchUpActive = false;
            this.catchUpExitReadyMs = 0;
            this.catchUpReenterHoldMs = CATCHUP_REENTER_HOLD_MS;
          }
        } else {
          this.catchUpExitReadyMs = 0;
        }
      } else {
        if (this.catchUpReenterHoldMs > 0) {
          this.catchUpReenterHoldMs = Math.max(0, this.catchUpReenterHoldMs - dtMs);
        }
        if (
          effectiveBacklog > catchUpSevereUnits ||
          (effectiveBacklog > catchUpEnterUnits && this.catchUpReenterHoldMs <= 0)
        ) {
          this.catchUpActive = true;
          this.catchUpExitReadyMs = 0;
        }
      }

      const lagError = effectiveBacklog - targetLag;
      let desiredCps = Math.min(
        MAX_LIVE_SPEED_CPS,
        Math.max(MIN_LIVE_SPEED_CPS, this.arrivalCpsEma + lagError / CORRECTION_TAU_SECONDS),
      );
      let adaptTau: number;
      if (this.catchUpActive) {
        desiredCps = Math.min(
          MAX_LIVE_SPEED_CPS,
          Math.max(desiredCps, effectiveBacklog / CATCHUP_DRAIN_SECONDS),
        );
        adaptTau = CATCHUP_ADAPT_TAU_MS;
      } else {
        const overdrive =
          targetLag > 8 && effectiveBacklog > targetLag * 2.2
            ? Math.max(0.32, 1 - (effectiveBacklog - targetLag * 2.2) / (targetLag * 3))
            : 1;
        const baseUpTau =
          desiredCps >= 400 && desiredCps > this.currentCps * 1.8 ? 115 : ADAPT_UP_TAU_MS;
        adaptTau = (desiredCps >= this.currentCps ? baseUpTau : ADAPT_DOWN_TAU_MS) * overdrive;
      }
      const alpha = 1 - Math.exp(-dtMs / adaptTau);
      this.currentCps = this.currentCps + (desiredCps - this.currentCps) * alpha;

      // 低水位柔性垫层：仅在累计流长已建立完整水库（source.length > targetLag）后启用，
      // 避免回复最开头寥寥数字符被误降速，同时在后续块间空隙轻缓收速不撞 0 cps 死墙
      const cushion =
        this.source.length > targetLag && targetLag > 2 && effectiveBacklog < targetLag * 0.45
          ? Math.max(0.38, effectiveBacklog / (targetLag * 0.45))
          : 1;
      const unscaledLiveCps = Math.max(
        MIN_LIVE_SPEED_CPS,
        Math.min(MAX_LIVE_SPEED_CPS, this.currentCps * cushion),
      );
      if (this.catchUpActive) {
        // 追赶档防死锁：当积压已跨过追赶水位时，禁止滚动背压把流速压到上游到达率之下导致涨破 2400 硬跳
        const severity = Math.min(
          1,
          Math.max(
            0,
            (effectiveBacklog - catchUpEnterUnits) /
              Math.max(1, catchUpSevereUnits - catchUpEnterUnits),
          ),
        );
        const catchUpScale =
          Math.max(0.85, this.revealScale) + (1 - Math.max(0.85, this.revealScale)) * severity;
        liveCps = Math.min(
          MAX_LIVE_SPEED_CPS,
          Math.max(MIN_LIVE_SPEED_CPS, this.arrivalCpsEma, unscaledLiveCps * catchUpScale),
        );
      } else {
        liveCps = Math.max(MIN_LIVE_SPEED_CPS, unscaledLiveCps * this.revealScale);
      }
    }
    this.lastEffectiveCps = liveCps;

    // 推进连续浮点游标（不突破已到达源码末尾）；扣留不可见原子语法（如引用徽章、围栏语言头）期间快速扫过语法开销
    const wasHoldingSyntax = this.holdingSyntax;
    const exactCps = wasHoldingSyntax
      ? Math.min(MAX_LIVE_SPEED_CPS, Math.max(SYNTAX_SCAN_MIN_CPS, liveCps * SYNTAX_SCAN_BOOST))
      : liveCps;
    this.exact = Math.min(this.source.length, Math.max(this.exact, this.cursor) + (exactCps * dtMs) / 1000);

    // 首字零等待起跑：新流首帧至少推进至首个完整字素（仍经过原子边界扫描器保护起手语法）
    if (!this.firstStepRevealed && this.cursor === 0 && this.source.length > 0 && dtMs > 0) {
      this.firstStepRevealed = true;
      this.exact = Math.max(this.exact, clusterEndAt(this.source, 0));
    }

    const desired = Math.min(this.source.length, Math.floor(this.exact));
    let activeHoldLimit = HOLD_MAX_UNITS;

    if (desired > this.cursor) {
      const graphemeSafe = clampToGraphemeBoundary(this.source, desired, false);
      let next = this.scanner.cleanUpTo(this.source, graphemeSafe);
      activeHoldLimit = this.scanner.currentHoldLimit();

      if (next < graphemeSafe) {
        // 双保险安全阀：超时按距上次来新字的静默时间计算，或单次扣留超语法专属上限（普通语法 56 字、不可见链接 URL 240 字）即安全放行。
        const silenceExceeded = silenceMs > HOLD_SILENCE_MS;
        const heldTooMuch = graphemeSafe - next > activeHoldLimit;
        if (silenceExceeded || heldTooMuch) {
          next = graphemeSafe;
          this.holdingSyntax = false;
        } else {
          this.holdingSyntax = true;
        }
      } else {
        if (wasHoldingSyntax && next > this.cursor) {
          const firstClean = this.scanner.firstCleanAfter(this.cursor, graphemeSafe);
          if (firstClean !== null) {
            const safeFirst = clampToGraphemeBoundary(this.source, firstClean, false);
            if (safeFirst > this.cursor) {
              next = safeFirst;
              this.exact = Math.max(next, Math.min(this.exact, next + (liveCps * dtMs) / 1000));
            }
          }
        }
        this.holdingSyntax = false;
      }

      if (next > this.cursor) {
        this.cursor = next;
      }
    }

    // 扣留期浮点游标解耦上限：允许 exact 继续前进探测闭合定界符，同时限制单次释放幅度。
    const exactCeiling = Math.max(
      this.cursor + activeHoldLimit + 1,
      clusterEndAt(this.source, this.cursor),
    );
    if (this.exact > exactCeiling) {
      this.exact = exactCeiling;
    }

    return this.snapshot(this.cursor !== prevCursor || this.phase !== prevPhase);
  }

  /** 立刻对齐至最新完整文本（用于页面隐藏、reduced-motion 或强制同步）。 */
  flush(): StreamRevealSnapshot {
    const prevCursor = this.cursor;
    const prevPhase = this.phase;
    this.cursor = this.source.length;
    this.exact = this.cursor;
    this.holdingSyntax = false;
    this.revealScale = 1;
    this.catchUpActive = false;
    this.catchUpExitReadyMs = 0;
    this.catchUpReenterHoldMs = 0;
    this.settledAt = null;
    this.phase = this.streaming ? (this.source.length > 0 ? "streaming" : "idle") : "done";
    return this.snapshot(this.cursor !== prevCursor || this.phase !== prevPhase);
  }

  getSnapshot(): StreamRevealSnapshot {
    return this.snapshot(false);
  }

  private snapshot(changed: boolean): StreamRevealSnapshot {
    const text = this.cursor >= this.source.length ? this.source : this.source.slice(0, this.cursor);
    return {
      text,
      cursor: this.cursor,
      phase: this.phase,
      isAnimating: this.phase === "streaming" || this.phase === "settling",
      speedCps: this.lastEffectiveCps,
      changed,
    };
  }
}
