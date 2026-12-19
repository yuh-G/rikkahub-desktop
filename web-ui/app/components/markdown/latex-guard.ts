/**
 * 流式尾部未闭合 LaTeX 词法守卫（仅在 isAnimating === true 时作用于 activeTail）。
 *
 * 目标：
 * 1. 防止模型刚吐出 `$$` / `\[` / `\(` 或尚未闭合的 `\frac{1` 时被 remark-math / Streamdown remend
 *    强行解析成红色 KaTeX 报错或公式/源码反复跳闪；
 * 2. 严格跳过代码围栏（``` / ~~~）、行内反引号与转义 `\$`；
 * 3. 精准排除货币符号 `$100` 与跨空行的孤立 `$`，绝不误伤普通文本；
 * 4. 所有闭合公式与完成态（不调用本函数）100% 逐字节恒等透传。
 */

const MAX_PENDING_FORMULA_LENGTH = 1200;

export interface IncompleteFormulaMatch {
  /** 未闭合定界符在 tail 中的起始下标 */
  readonly start: number;
  readonly displayMode: boolean;
  readonly opener: "$$" | "$" | "\\[" | "\\(";
  readonly formula: string;
}

function findUnescapedToken(text: string, from: number, token: string): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text.startsWith(token, index)) return index;
    index += 1;
  }
  return -1;
}

function isLikelyCurrencyDollar(text: string, dollarIndex: number): boolean {
  const next = text[dollarIndex + 1];
  if (!next) return false;
  // `$100`, `$ 50`, `$9.99` 这类美元货币写法不视作行内数学起手
  if (next === " " || next === "\t" || next === "\n") return true;
  if (next >= "0" && next <= "9") {
    // 若紧跟纯数字且后续遇到闭合 `$`（如 `$10$`）则仍视作公式；仅在无闭合 `$` 时判作货币
    const rest = text.slice(dollarIndex + 1);
    if (!/^\d[\d,.\-]*\$/.test(rest)) return true;
  }
  return false;
}

function isFenceLineAt(text: string, fencePos: number): boolean {
  let cursor = fencePos - 1;
  while (cursor >= 0 && text[cursor] === " ") {
    cursor -= 1;
  }
  return cursor < 0 || text[cursor] === "\n" || text[cursor] === "\r";
}

function skipFencedCodeBlock(
  text: string,
  fencePos: number,
  fenceChar: "`" | "~",
  fenceLen: number,
): number {
  const len = text.length;
  const openLineEnd = text.indexOf("\n", fencePos + fenceLen);
  const info =
    openLineEnd === -1
      ? text.slice(fencePos + fenceLen)
      : text.slice(fencePos + fenceLen, openLineEnd);
  if (fenceChar === "`" && info.includes("`")) {
    return -1;
  }
  if (openLineEnd === -1) {
    return len;
  }
  let lineStart = openLineEnd + 1;
  while (lineStart <= len) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? len : nl;
    let p = lineStart;
    while (p < lineEnd && text[p] === " ") p += 1;
    let count = 0;
    while (p + count < lineEnd && text[p + count] === fenceChar) count += 1;
    if (count >= fenceLen && text.slice(p + count, lineEnd).trim().length === 0) {
      return nl === -1 ? len : nl + 1;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return len;
}

/**
 * 单遍词法扫描尾部未闭合的 LaTeX 公式；若所有公式均已闭合或处于代码块内，返回 null。
 */
export function findIncompleteFormula(text: string): IncompleteFormulaMatch | null {
  if (!text.includes("$") && !text.includes("\\[") && !text.includes("\\(")) {
    return null;
  }

  let index = 0;
  const len = text.length;

  while (index < len) {
    const ch = text[index]!;

    // 跳过顶层与列表缩进的代码围栏（``` / ~~~）及行内反引号
    if (ch === "`" || ch === "~") {
      let run = 0;
      while (index + run < len && text[index + run] === ch) run += 1;
      if (run >= 3 && isFenceLineAt(text, index)) {
        const afterFence = skipFencedCodeBlock(text, index, ch, run);
        if (afterFence !== -1) {
          if (afterFence >= len) return null;
          index = afterFence;
          continue;
        }
      }
      if (ch === "`") {
        const fence = "`".repeat(run);
        const close = text.indexOf(fence, index + run);
        if (close === -1) return null;
        index = close + run;
        continue;
      }
    }

    // 处理反斜杠转义及 \[ / \(
    if (ch === "\\") {
      const next = text[index + 1];
      if (next === "[" || next === "(") {
        const displayMode = next === "[";
        const opener = displayMode ? "\\[" : "\\(";
        const closer = displayMode ? "\\]" : "\\)";
        const close = text.indexOf(closer, index + 2);
        if (close === -1) {
          return {
            start: index,
            displayMode,
            opener,
            formula: text.slice(index + 2),
          };
        }
        index = close + 2;
        continue;
      }
      index += 2;
      continue;
    }

    // 处理 $$ 与 $
    if (ch === "$") {
      const displayMode = text[index + 1] === "$";
      const opener = displayMode ? "$$" : "$";
      const contentStart = index + opener.length;

      if (!displayMode && isLikelyCurrencyDollar(text, index)) {
        index = contentStart;
        continue;
      }

      const close = findUnescapedToken(text, contentStart, opener);
      const pending = text.slice(contentStart, close === -1 ? undefined : close);

      // 单 `$` 跨空行必为孤立货币/散文符号，直接放行不污染后文
      if (!displayMode && /\n[ \t]*\n/.test(pending)) {
        index = contentStart;
        continue;
      }

      if (close === -1) {
        return {
          start: index,
          displayMode,
          opener,
          formula: pending,
        };
      }

      index = close + opener.length;
      continue;
    }

    index += 1;
  }

  return null;
}

/** 为未闭合公式草稿生成安全反引号围栏（避开正文中已有的最长连续反引号）。 */
function wrapAsSafeInlineDraft(rawDraft: string): string {
  // 把多行块级草稿压成单行，防止 inline code 跨越段落分隔线被 CommonMark 截断
  const singleLine = rawDraft.replace(/\r?\n/g, " ");
  let maxBackticks = 0;
  let current = 0;
  for (let i = 0; i < singleLine.length; i += 1) {
    if (singleLine[i] === "`") {
      current += 1;
      if (current > maxBackticks) maxBackticks = current;
    } else {
      current = 0;
    }
  }
  const fence = "`".repeat(maxBackticks + 1);
  const needsSpacePadding =
    singleLine.startsWith("`") || singleLine.endsWith("`") || singleLine.startsWith(" ") || singleLine.endsWith(" ");
  return needsSpacePadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

/**
 * 稳定化流式尾部的未闭合 LaTeX 片段：
 * - 无未闭合公式或超长异常残段 → 原样透传；
 * - 刚吐出裸定界符（如尾部仅 `$$` / `\[` / `\(` 且正文为空）→ 暂隐起手符防高度跳闪；
 * - 生长中的半成品公式 → 暂以安全行内代码草稿呈现，既阻止 remark-math/KaTeX 红色报错，
 *   也阻止 Streamdown remend 把 `\[` / `\left[` 误判为未闭合链接而注入 `](streamdown:incomplete-link)`。
 */
export function stabilizeStreamingLatexTail(tail: string): string {
  const pending = findIncompleteFormula(tail);
  if (!pending) return tail;
  if (pending.formula.length > MAX_PENDING_FORMULA_LENGTH) return tail;

  const prefix = tail.slice(0, pending.start);
  const trimmedFormula = pending.formula.trim();

  // 刚起手还未吐出有效公式体时暂隐起手定界符，避免裸露 $$ / \[ 造成块高闪跳
  if (trimmedFormula.length === 0) {
    return prefix;
  }

  return `${prefix}${wrapAsSafeInlineDraft(`${pending.opener}${pending.formula}`)}`;
}
