// components/markdown/remark-preserve-whitespace.ts — 对话流软换行与缩进空白无损还原插件
// 根因（Issue #48）：
// 1. 标准 CommonMark 将段落内单换行 `\n` 视作软折行，进入 HTML <p> 后被折叠为单空格，
//    导致用户按 Shift+Enter 发送的多行文本与大模型生成的分行列表/诗歌/树形说明全部挤成一行；
// 2. remark-parse 解析段落时在词法阶段即剥离了第 2..N 行的所有前导空格及首行的 1..3 个空格，
//    且 mdast-util-to-hast 的 break/trimLines 处理器会再次裁掉换行两侧的空白。
//
// 解法：
// - 在不改动代码块、行内代码、KaTeX 数学公式与表格的前提下，遍历段落（含引用块与列表续行）；
// - 将段落内单换行 `\n` 转为标准 `{ type: "break" }`（`<br />`）；
// - 依据 VFile 原始行偏移反查并扣除列表项/引用块的基准列宽，将用户真实书写的前导缩进空格及行内连续空格
//   编码为受白名单放行的 `<span data-md-spaces="N">`，由 React 侧渲染为局部 `whitespace-pre-wrap` 的
//   真实 ASCII 空格（U+0020），既避免全局 pre-wrap 在列表嵌套处产生幽灵空行，又保证选中复制零 `\u00A0` 污染。

import type { AllowedTags } from "streamdown";

const MAX_PRESERVED_SPACE_COLS = 64;

export const MARKDOWN_WHITESPACE_ALLOWED_TAGS: AllowedTags = {
  span: ["dataMdSpaces", "data-md-spaces"],
};

interface PositionPoint {
  readonly line?: number;
  readonly column?: number;
  readonly offset?: number;
}

interface AstNode {
  type: string;
  value?: string;
  children?: AstNode[];
  position?: {
    readonly start?: PositionPoint;
    readonly end?: PositionPoint;
  };
  data?: Record<string, unknown>;
}

const SKIP_INLINE_TYPES = new Set([
  "code",
  "inlineCode",
  "math",
  "inlineMath",
  "html",
  "mdSpaceRun",
]);

const SKIP_BLOCK_TYPES = new Set(["code", "math", "html", "table"]);

function makeSpaceRunNode(cols: number): AstNode {
  const clamped = Math.min(MAX_PRESERVED_SPACE_COLS, Math.max(1, Math.trunc(cols)));
  return {
    type: "mdSpaceRun",
    data: {
      hName: "span",
      hProperties: { "data-md-spaces": String(clamped) },
    },
    children: [],
  };
}

function expandTabsLength(ws: string): number {
  let cols = 0;
  for (let i = 0; i < ws.length; i++) {
    cols += ws.charCodeAt(i) === 9 ? 4 : 1;
  }
  return cols;
}

function splitConsecutiveSpaces(text: string): AstNode[] {
  if (!text.includes("  ") && !text.includes("\t")) {
    return text.length > 0 ? [{ type: "text", value: text }] : [];
  }
  const nodes: AstNode[] = [];
  const regex = /[ \t]{2,}|\t/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push({ type: "text", value: text.slice(lastIdx, match.index) });
    }
    nodes.push(makeSpaceRunNode(expandTabsLength(match[0])));
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    nodes.push({ type: "text", value: text.slice(lastIdx) });
  }
  return nodes;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export function remarkPreserveWhitespace() {
  return (tree: AstNode, file?: { readonly value?: unknown }) => {
    const source = typeof file?.value === "string" ? file.value : "";
    const lineStarts: number[] = [0];
    for (let i = 0; i < source.length; i++) {
      if (source.charCodeAt(i) === 10) {
        lineStarts.push(i + 1);
      }
    }

    function rawLeadingColsForLine(
      line1Based: number,
      baseCol1Based: number,
      inBlockquote: boolean,
    ): number {
      const lineIdx = line1Based - 1;
      if (lineIdx < 0 || lineIdx >= lineStarts.length) return 0;
      const start = lineStarts[lineIdx]!;
      let end = source.indexOf("\n", start);
      if (end === -1) end = source.length;
      if (end > start && source.charCodeAt(end - 1) === 13) end -= 1;
      const rawLine = source.slice(start, end);

      let cursor = 0;
      if (inBlockquote) {
        while (cursor < rawLine.length) {
          const quoteMatch = rawLine.slice(cursor).match(/^[ \t]{0,3}>[ \t]?/);
          if (!quoteMatch) break;
          cursor += quoteMatch[0].length;
        }
      }
      const afterPrefix = rawLine.slice(cursor);
      const wsMatch = afterPrefix.match(/^[ \t]+/);
      if (!wsMatch) return 0;
      const expandedCols = expandTabsLength(wsMatch[0]);
      const baseIndent = inBlockquote ? 0 : Math.max(0, baseCol1Based - 1);
      return Math.max(0, expandedCols - baseIndent);
    }

    function transformParagraph(
      paragraph: AstNode,
      parentType: string,
      inBlockquote: boolean,
    ): void {
      const pStart = paragraph.position?.start;
      const baseCol = parentType === "root" ? 1 : (pStart?.column ?? 1);
      let currentLine = pStart?.line ?? 1;

      const firstCols =
        (parentType === "root" || inBlockquote) && pStart?.line && (pStart.column ?? 1) > 1
          ? rawLeadingColsForLine(pStart.line, 1, inBlockquote)
          : 0;

      function walkInline(parent: AstNode): void {
        if (!Array.isArray(parent.children)) return;
        const nextChildren: AstNode[] = [];

        for (const child of parent.children) {
          if (child.position?.start?.line) {
            currentLine = child.position.start.line;
          }

          if (SKIP_INLINE_TYPES.has(child.type)) {
            if (typeof child.value === "string") {
              currentLine += countNewlines(child.value);
            }
            nextChildren.push(child);
            if (child.position?.end?.line) {
              currentLine = child.position.end.line;
            }
            continue;
          }

          if (child.type === "break") {
            currentLine = child.position?.end?.line ?? currentLine + 1;
            nextChildren.push(child);
            const cols = rawLeadingColsForLine(currentLine, baseCol, inBlockquote);
            if (cols > 0) nextChildren.push(makeSpaceRunNode(cols));
            continue;
          }

          if (child.type === "text" && typeof child.value === "string") {
            if (
              !child.value.includes("\n") &&
              !child.value.includes("  ") &&
              !child.value.includes("\t")
            ) {
              nextChildren.push(child);
              continue;
            }

            const lines = child.value.split(/\r?\n/);
            const nodeStartLine = child.position?.start?.line ?? currentLine;
            for (let i = 0; i < lines.length; i++) {
              if (i > 0) {
                nextChildren.push({ type: "break" });
                const cols = rawLeadingColsForLine(nodeStartLine + i, baseCol, inBlockquote);
                if (cols > 0) nextChildren.push(makeSpaceRunNode(cols));
              }
              nextChildren.push(...splitConsecutiveSpaces(lines[i]!));
            }
            currentLine = nodeStartLine + lines.length - 1;
            continue;
          }

          walkInline(child);
          nextChildren.push(child);
          if (child.position?.end?.line) {
            currentLine = child.position.end.line;
          }
        }

        parent.children = nextChildren;
      }

      walkInline(paragraph);
      if (firstCols > 0 && Array.isArray(paragraph.children)) {
        paragraph.children.unshift(makeSpaceRunNode(firstCols));
      }
    }

    function walkBlocks(node: AstNode, inBlockquote: boolean): void {
      if (!node || !Array.isArray(node.children)) return;
      const nextInQuote = inBlockquote || node.type === "blockquote";
      for (const child of node.children) {
        if (child.type === "paragraph") {
          transformParagraph(child, node.type, nextInQuote);
        } else if (!SKIP_BLOCK_TYPES.has(child.type)) {
          walkBlocks(child, nextInQuote);
        }
      }
    }

    walkBlocks(tree, false);
  };
}
