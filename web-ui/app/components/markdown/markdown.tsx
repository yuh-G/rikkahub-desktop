import * as React from "react";
import { Streamdown, type PluginConfig } from "streamdown";
import remend, { type RemendOptions } from "remend";
import { cjk } from "@streamdown/cjk";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { SiteFavicon } from "~/components/ui/site-favicon";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores";
import {
  CodeBlock,
  MarkdownDocumentStreamingContext,
  registerCodeBlockMarkdownRenderer,
  warmShikiBaseHighlighterOnIdle,
} from "./code-block";
import {
  hasEmbeddedImageElement,
  MarkdownEntityLink,
  parseEntityLink,
} from "./entity-link";
import { MarkdownTable } from "./table";
import {
  advanceStreamingDocument,
  createFenceScan,
  EMPTY_STREAMING_DOCUMENT,
  isNonFadeHeavyBlock,
  isSelfSealingClosedFenceSpan,
  isStreamingTableBlock,
  parseSingleFencedCodeBlock,
  scanUnclosedFence,
  stabilizeStreamingTableBlock,
  streamTailRenderIntervalMs,
  stripLeadingIndentCols,
  type BlockSeamKind,
  type FenceScan,
  type StreamingDocumentBlock,
  type StreamingDocumentState,
} from "./frozen-prefix";
import { getStreamFrameCoordinator, type FrameTask } from "~/lib/stream-frame-coordinator";
import { registerStreamFollowSource, type StreamFollowSignal } from "~/lib/stream-follow-signal";
import { useStreamLogarithmicFade } from "~/lib/stream-logarithmic-fade";
import { stabilizeStreamingLatexTail } from "./latex-guard";
import {
  MARKDOWN_WHITESPACE_ALLOWED_TAGS,
  remarkPreserveWhitespace,
} from "./remark-preserve-whitespace";
import "katex/dist/katex.min.css";
import "./markdown.css";
import "streamdown/styles.css";

// 批次二 R7-1(P1):不再覆盖 rehypePlugins。Streamdown 默认管线 = raw → sanitize
// (defaultSchema)→ harden,是它专为"渲染不可信 LLM 输出"内置的消毒防线。数学改走官方
// plugins.math 口子:remarkPlugin 追加在 remark 链末解析 $..$;rehypePlugin 追加在
// sanitize/harden 之后渲染 KaTeX。对象须为模块级常量以命中 Streamdown memo。
const STREAMDOWN_PLUGINS: PluginConfig = {
  cjk: {
    ...cjk,
    remarkPluginsAfter: [...cjk.remarkPluginsAfter, remarkPreserveWhitespace],
  },
  math: { name: "katex", type: "math", remarkPlugin: remarkMath, rehypePlugin: rehypeKatex },
};

const STREAMDOWN_CONTROLS = { code: false, mermaid: false } as const;
const STREAMDOWN_LINK_SAFETY = { enabled: true } as const;
// Streamdown 在 mode="static" 下虽不消费分块数组，但默认仍会每帧调 Lexer.lex 产出新数组引用触发内部二次重绘；
// 显式注入恒定空数组引用的分块函数可彻底消除该无效二次渲染与 Lexer 开销。
const STATIC_STREAMDOWN_BLOCKS: string[] = [];
const parseStaticStreamdownBlocks = (): string[] => STATIC_STREAMDOWN_BLOCKS;
// 禁用 remend 内置的未闭合 `[` 剥离（其 linkMode:"text-only" 会把任何普通方括号 `[说明` 的 `[` 先剥掉，
// 等 `]` 到达时 `[` 再突然弹回行首造成整行文字横跳）；仅在尾部真正命中未闭合 `](url` 时剥除半截 URL。
const STREAMING_REMEND_OPTIONS: RemendOptions = {
  links: false,
  images: false,
  katex: false,
};

function stripTrailingIncompleteLinkUrl(text: string): string {
  // 1. 剥除末尾尚未闭合的半截图片起手 `![alt`（防裸露语法）
  const lastImgOpen = text.lastIndexOf("![");
  if (lastImgOpen !== -1) {
    const afterImg = text.slice(lastImgOpen + 2);
    if (!afterImg.includes("]") && !afterImg.includes("\n")) {
      return text.slice(0, lastImgOpen);
    }
  }
  // 2. 仅在尾部真正命中未闭合 `](url` 时剥除半截 URL，普通未闭合 `[说明` 原样保留 `[` 绝不回跳
  const linkSep = text.lastIndexOf("](");
  if (linkSep === -1) return text;
  const afterSep = text.slice(linkSep + 2);
  if (afterSep.includes(")") || afterSep.includes("\n")) return text;
  // 向前寻找匹配的未转义 `[`
  let depth = 1;
  let openIdx = -1;
  for (let i = linkSep - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch === "\n") break;
    let slashes = 0;
    for (let s = i - 1; s >= 0 && text[s] === "\\"; s -= 1) slashes += 1;
    if (slashes % 2 === 1) continue;
    if (ch === "]") depth += 1;
    else if (ch === "[") {
      depth -= 1;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx === -1) return text;
  if (openIdx > 0 && text[openIdx - 1] === "!") {
    return text.slice(0, openIdx - 1);
  }
  return `${text.slice(0, openIdx)}${text.slice(openIdx + 1, linkSep)}`;
}

const INLINE_LATEX_REGEX = /\\\((.+?)\\\)/g;
const BLOCK_LATEX_REGEX = /\\\[(.+?)\\\]/gs;
const CODE_BLOCK_REGEX = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g;
const LATEX_BLOCK_LINE_BREAK_REGEX = /[ \t]*\r?\n[ \t]*/g;

const CITATION_HINT_REGEX = /citation/i;
const CITATION_BARE_REGEX =
  /(?<![A-Za-z0-9_])\[?\s*citation\s*[:：]?\s*([A-Za-z]?\d+)\s*\]?/gi;
const CITATION_ANCHOR_REGEX = /\[citation,([^\]]*)\]\((?!#)([^)\s]+)\)/g;

function preProcess(content: string): string {
  if (!content) return content;
  const hasInlineLatex = content.includes("\\(");
  const hasBlockLatex = content.includes("\\[");
  const hasCitation = CITATION_HINT_REGEX.test(content);
  if (!hasInlineLatex && !hasBlockLatex && !hasCitation) {
    return content;
  }

  const codeBlocks: { start: number; end: number }[] = [];
  let match: RegExpExecArray | null;
  const codeBlockRegex = new RegExp(CODE_BLOCK_REGEX.source, "g");
  while ((match = codeBlockRegex.exec(content)) !== null) {
    codeBlocks.push({ start: match.index, end: match.index + match[0].length });
  }

  const isInCodeBlock = (position: number): boolean => {
    for (let i = 0; i < codeBlocks.length; i += 1) {
      const range = codeBlocks[i]!;
      if (position < range.start) return false;
      if (position < range.end) return true;
    }
    return false;
  };

  let result = content;
  if (hasInlineLatex) {
    result = result.replace(INLINE_LATEX_REGEX, (full, group1, offset) => {
      if (isInCodeBlock(offset)) return full;
      return `$${group1}$`;
    });
  }

  if (hasBlockLatex) {
    result = result.replace(BLOCK_LATEX_REGEX, (full, group1, offset) => {
      if (isInCodeBlock(offset)) return full;
      const formula = String(group1).trim().replace(LATEX_BLOCK_LINE_BREAK_REGEX, " ");
      return `$$${formula}$$`;
    });
  }

  if (hasCitation) {
    result = result.replace(CITATION_BARE_REGEX, (full, id, offset) => {
      if (isInCodeBlock(offset)) return full;
      return `[citation,source](#${String(id).replace(/^s/i, "")})`;
    });
    result = result.replace(CITATION_ANCHOR_REGEX, (full, domain, id, offset) =>
      isInCodeBlock(offset) ? full : `[citation,${domain}](#${id})`,
    );
  }

  return result;
}

/**
 * 渲染期同步节流推进器（零 useEffect 双次重渲、零陈旧初值回闪）：
 * - 普通散文/短代码（intervalMs=0）或块封口当帧 0ms 直通；
 * - 巨型未闭合代码围栏（>=6KB）与长表格（>=1.2KB）在节流窗口到点当帧于渲染期一次到位提交，
 *   窗口内积压由单一尾随 FrameTask 在窗口期满时精准唤醒补齐。
 */
function usePacedActiveBlock(rawBlock: string, isBlockAnimating: boolean): string {
  const fenceScanRef = React.useRef<FenceScan | null>(null);
  if (!fenceScanRef.current) fenceScanRef.current = createFenceScan();
  const inUnclosedFence = isBlockAnimating && scanUnclosedFence(fenceScanRef.current, rawBlock);
  const inStreamingTable = isBlockAnimating && !inUnclosedFence && isStreamingTableBlock(rawBlock);
  const isLowFps =
    typeof document !== "undefined" ? getStreamFrameCoordinator().isLowFps : false;
  const intervalMs = isBlockAnimating
    ? streamTailRenderIntervalMs(rawBlock.length, inUnclosedFence, isLowFps, inStreamingTable)
    : 0;

  const [, forceTick] = React.useReducer((n: number) => n + 1, 0);
  const committedRef = React.useRef<{ text: string; at: number }>({ text: rawBlock, at: 0 });
  const latestRawRef = React.useRef(rawBlock);
  latestRawRef.current = rawBlock;
  const intervalRef = React.useRef(intervalMs);
  intervalRef.current = intervalMs;
  const unsubRef = React.useRef<(() => void) | null>(null);
  const taskRef = React.useRef<FrameTask | null>(null);

  if (!taskRef.current) {
    taskRef.current = {
      order: -5,
      simulate: () =>
        intervalRef.current > 0 && committedRef.current.text !== latestRawRef.current,
      write: (now) => {
        if (intervalRef.current === 0 || committedRef.current.text === latestRawRef.current) {
          unsubRef.current?.();
          unsubRef.current = null;
          return;
        }
        if (now - committedRef.current.at >= intervalRef.current) {
          committedRef.current = { text: latestRawRef.current, at: now };
          unsubRef.current?.();
          unsubRef.current = null;
          forceTick();
        }
      },
    };
  }

  if (intervalMs === 0) {
    committedRef.current = { text: rawBlock, at: 0 };
  } else if (committedRef.current.text !== rawBlock) {
    const now = typeof performance !== "undefined" ? performance.now() : 0;
    if (committedRef.current.at === 0 || now - committedRef.current.at >= intervalMs) {
      committedRef.current = { text: rawBlock, at: now };
    }
  }

  const hasPendingTail = intervalMs > 0 && committedRef.current.text !== rawBlock;

  React.useEffect(() => {
    if (!hasPendingTail) {
      unsubRef.current?.();
      unsubRef.current = null;
      return;
    }
    if (!unsubRef.current && taskRef.current) {
      unsubRef.current = getStreamFrameCoordinator().subscribe(taskRef.current);
    } else {
      getStreamFrameCoordinator().wake();
    }
  }, [hasPendingTail, rawBlock, intervalMs]);

  React.useEffect(
    () => () => {
      unsubRef.current?.();
      unsubRef.current = null;
    },
    [],
  );

  return committedRef.current.text;
}

/**
 * 单树增量流式文档生命周期：
 * - 历史静态消息首次挂载（isAnimating=false）：返回 null，走单实例静态快路径（零切块开销）；
 * - 正在流式的消息（isAnimating=true）：增量维护扁平顶层块数组（跨水位晋升 key 恒定）；
 * - 流式刚结束收官（isAnimating: true → false）：只要不含跨块脚注 `[^`，原地保留同一组扁平块实例
 *   仅将末块切为非动画态，使全篇代码块 / 表格 / HTML iframe 零重挂、零闪白、收官 0ms 完成。
 */
function useStreamingDocument(
  content: string,
  isAnimating: boolean,
): StreamingDocumentState | null {
  const sessionRef = React.useRef<StreamingDocumentState | null>(null);
  if (isAnimating) {
    sessionRef.current = advanceStreamingDocument(
      sessionRef.current ?? EMPTY_STREAMING_DOCUMENT,
      content,
    );
    return sessionRef.current;
  }
  if (sessionRef.current !== null) {
    if (
      !content ||
      content.includes("[^") ||
      (sessionRef.current.frozenRaw.length > 0 &&
        !content.startsWith(sessionRef.current.frozenRaw))
    ) {
      sessionRef.current = null;
      return null;
    }
    sessionRef.current = advanceStreamingDocument(sessionRef.current, content);
    return sessionRef.current;
  }
  return null;
}

const MarkdownAnimatingContext = React.createContext(false);

type MarkdownProps = {
  content: string;
  className?: string;
  onClickCitation?: (id: string) => void;
  citationOrdinalMap?: Map<string, number>;
  citationInfoMap?: Map<string, string>;
  showMessageLinkIcons?: boolean;
  isAnimating?: boolean;
  /**
   * 是否在整段容器流式期间延后已闭合块的自动预览并启用超长代码块 36 行视口窗口化（仅思维链流式期传 true；
   * 消息正文默认 false，使代码块 / Mermaid 块 / HTML 块 / Markdown 块一旦自身围栏闭合即刻渲染）。
   */
  documentStreaming?: boolean;
  streamSpeedCpsRef?: React.MutableRefObject<number>;
  followSignal?: StreamFollowSignal;
};

function getNodeText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(getNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return getNodeText(node.props.children);
  }
  return "";
}

type StreamdownComponents = NonNullable<Parameters<typeof Streamdown>[0]["components"]>;

function parseCitationPreview(
  encoded: string | undefined,
  fallbackDomain: string,
): { domain: string; title: string } {
  if (!encoded) {
    return { domain: fallbackDomain, title: "" };
  }
  const tabIdx = encoded.indexOf("\t");
  if (tabIdx === -1) {
    return { domain: encoded || fallbackDomain, title: "" };
  }
  return {
    domain: encoded.slice(0, tabIdx) || fallbackDomain,
    title: encoded.slice(tabIdx + 1),
  };
}

function createMarkdownComponents({
  displaySetting,
  showMessageLinkIcons,
  citationOrdinalMap,
  citationInfoMap,
  onClickCitation,
}: {
  displaySetting:
    | {
        showLineNumbers?: boolean;
        codeBlockAutoWrap?: boolean;
        showMessageLinkIcons?: boolean;
      }
    | undefined;
  showMessageLinkIcons: boolean;
  citationOrdinalMap?: Map<string, number>;
  citationInfoMap?: Map<string, string>;
  onClickCitation?: (id: string) => void;
}): StreamdownComponents {
  return {
    pre: ({ children }) => <>{children}</>,
    li: ({ children, className, node: _node, ...props }) => {
      // 剔除松散列表（1. 项一\n\n2. 项二）在 <li> 首尾与内联 <p> 之间生成的格式化纯换行文本节点，
      // 防止紧凑列表流式转为松散列表时在 list-inside 标号后多渲染一个行内空格导致整行右跳 ~4px
      const normalizedChildren = Array.isArray(children)
        ? children.filter(
            (child, idx) =>
              !(
                typeof child === "string" &&
                child === "\n" &&
                (idx === 0 || idx === children.length - 1)
              ),
          )
        : children;
      return (
        <li
          className={cn("py-1 [&>p]:inline", className)}
          data-streamdown="list-item"
          {...props}
        >
          {normalizedChildren}
        </li>
      );
    },
    span: ({ children, node: _node, ...props }) => {
      const rawSpaces = (props as Record<string, unknown>)["data-md-spaces"];
      const cols = rawSpaces !== undefined ? Number(rawSpaces) : 0;
      if (Number.isInteger(cols) && cols > 0) {
        return <span className="whitespace-pre-wrap">{" ".repeat(cols)}</span>;
      }
      return <span {...props}>{children}</span>;
    },
    table: ({ children, className }) => <MarkdownTable className={className}>{children}</MarkdownTable>,
    code: function MarkdownCode({ className, children, ...props }) {
      const isAnimating = React.useContext(MarkdownAnimatingContext);
      const match = /language-([A-Za-z0-9_-]+)/.exec(className || "");
      const code = String(children ?? "").replace(/\n$/, "");
      const isBlock = code.includes("\n");

      if (match || isBlock) {
        const language = match?.[1] || "";
        return (
          <CodeBlock
            language={language}
            code={code}
            isAnimating={isAnimating}
            showLineNumbers={displaySetting?.showLineNumbers ?? false}
            wrapLines={displaySetting?.codeBlockAutoWrap ?? false}
          />
        );
      }

      return (
        <code className="inline-code" {...props}>
          {children}
        </code>
      );
    },
    a: function MarkdownAnchor({ href, children, node: _node, ...props }) {
      const isAnimating = React.useContext(MarkdownAnimatingContext);
      const childText = getNodeText(children).trim();

      if (childText.startsWith("citation,")) {
        const domain = childText.substring("citation,".length);
        const id = (href || "").trim().replace(/^#/, "").replace(/^s/i, "");
        const ordinal = citationOrdinalMap?.get(id);
        const displayId = ordinal !== undefined ? String(ordinal) : id.replace(/^s/i, "");
        const label = displayId || domain.replace(/^s/i, "");
        const preview = parseCitationPreview(
          citationInfoMap?.get(id) ?? (displayId ? citationInfoMap?.get(displayId) : undefined),
          domain.replace(/^www\./, ""),
        );
        const previewContent = (preview.domain || preview.title) ? (
          <TooltipContent side="top" sideOffset={6} className="max-w-[280px] space-y-1 text-left">
            <div className="flex items-center justify-between gap-2 text-mini font-normal text-[var(--ds-text-tertiary)]">
              <span className="flex min-w-0 items-center gap-1.5">
                <SiteFavicon urlOrDomain={preview.domain || domain} className="size-3.5" />
                <span className="truncate">{preview.domain || domain}</span>
              </span>
              {displayId ? <span className="shrink-0 tabular-nums">[{displayId}]</span> : null}
            </div>
            {preview.title ? (
              <div className="line-clamp-2 text-xs font-medium text-[var(--ds-text-primary)]">
                {preview.title}
              </div>
            ) : null}
          </TooltipContent>
        ) : null;

        if (id && onClickCitation) {
          const badgeButton = (
            <button
              type="button"
              className="citation-badge"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onClickCitation?.(id);
              }}
              aria-label={preview.title || preview.domain || label}
            >
              {label}
            </button>
          );
          if (!previewContent) return badgeButton;
          return (
            <Tooltip>
              <TooltipTrigger asChild>{badgeButton}</TooltipTrigger>
              {previewContent}
            </Tooltip>
          );
        }

        if (href) {
          const badgeLink = (
            <a
              className="citation-badge"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={preview.title || preview.domain || label}
              {...props}
            >
              {displayId || domain}
            </a>
          );
          if (!previewContent) return badgeLink;
          return (
            <Tooltip>
              <TooltipTrigger asChild>{badgeLink}</TooltipTrigger>
              {previewContent}
            </Tooltip>
          );
        }
      }

      if (!hasEmbeddedImageElement(children)) {
        const parsedEntity = parseEntityLink(href);
        if (parsedEntity) {
          return (
            <MarkdownEntityLink
              href={href}
              parsed={parsedEntity}
              childText={childText}
              showIcon={showMessageLinkIcons}
              isAnimating={isAnimating}
              {...props}
            >
              {children}
            </MarkdownEntityLink>
          );
        }
      }

      return (
        <a
          href={href}
          target={href?.startsWith("#") ? undefined : "_blank"}
          rel={href?.startsWith("#") ? undefined : "noopener noreferrer"}
          {...props}
        >
          {children}
        </a>
      );
    },
  };
}

/** 单树扁平块级 Memo 单元：已封口块（含冻结水位之前与之后）0ms 原地跳过，纯代码围栏零 AST 直通。 */
const MarkdownStreamBlock = React.memo(function MarkdownStreamBlock({
  rawBlock,
  isBlockAnimating,
  deferAutoPreview = false,
  seamFromPrev = "none",
  seamToNext = "none",
  dedentCols = 0,
  components,
  showLineNumbers,
  wrapLines,
}: {
  rawBlock: string;
  isBlockAnimating: boolean;
  deferAutoPreview?: boolean;
  seamFromPrev?: BlockSeamKind;
  seamToNext?: BlockSeamKind;
  dedentCols?: number;
  components: StreamdownComponents;
  showLineNumbers: boolean;
  wrapLines: boolean;
}) {
  const normalizedRawBlock = React.useMemo(
    () => (dedentCols > 0 ? stripLeadingIndentCols(rawBlock, dedentCols) : rawBlock),
    [dedentCols, rawBlock],
  );
  const activeBlock = usePacedActiveBlock(normalizedRawBlock, isBlockAnimating);
  const directCodeBlock = React.useMemo(
    () => parseSingleFencedCodeBlock(activeBlock, isBlockAnimating),
    [activeBlock, isBlockAnimating],
  );
  const stabilizedBlock = React.useMemo(() => {
    if (directCodeBlock !== null) return "";
    return isBlockAnimating && isStreamingTableBlock(activeBlock)
      ? stabilizeStreamingTableBlock(activeBlock)
      : activeBlock;
  }, [activeBlock, directCodeBlock, isBlockAnimating]);
  const renderedBlock = React.useMemo(() => {
    if (!stabilizedBlock) return "";
    const base = preProcess(
      isBlockAnimating ? stabilizeStreamingLatexTail(stabilizedBlock) : stabilizedBlock,
    );
    return isBlockAnimating
      ? remend(stripTrailingIncompleteLinkUrl(base), STREAMING_REMEND_OPTIONS)
      : base;
  }, [isBlockAnimating, stabilizedBlock]);

  const seamClassName = cn(
    "rk-markdown-tail-inner",
    dedentCols > 0 && "pl-6",
    seamFromPrev === "soft-paragraph" && "rk-seam-prev-soft",
    seamFromPrev === "list" && "rk-seam-prev-list",
    seamToNext === "soft-paragraph" && "rk-seam-next-soft",
    seamToNext === "list" && "rk-seam-next-list",
  );

  if (directCodeBlock !== null) {
    return (
      <div className={cn("space-y-4 whitespace-normal *:first:mt-0 *:last:mb-0", seamClassName)}>
        <CodeBlock
          language={directCodeBlock.language}
          code={directCodeBlock.code}
          isAnimating={isBlockAnimating}
          deferAutoPreview={deferAutoPreview}
          showLineNumbers={showLineNumbers}
          wrapLines={wrapLines}
        />
      </div>
    );
  }

  return (
    <MarkdownAnimatingContext.Provider value={isBlockAnimating}>
      <Streamdown
        className={seamClassName}
        plugins={STREAMDOWN_PLUGINS}
        animated={false}
        isAnimating={isBlockAnimating}
        mode="static"
        parseMarkdownIntoBlocksFn={parseStaticStreamdownBlocks}
        controls={STREAMDOWN_CONTROLS}
        linkSafety={STREAMDOWN_LINK_SAFETY}
        allowedTags={MARKDOWN_WHITESPACE_ALLOWED_TAGS}
        components={components}
      >
        {renderedBlock}
      </Streamdown>
    </MarkdownAnimatingContext.Provider>
  );
});

const Markdown = React.memo(function Markdown({
  content,
  className,
  onClickCitation,
  citationOrdinalMap,
  citationInfoMap,
  showMessageLinkIcons: showMessageLinkIconsProp,
  isAnimating = false,
  documentStreaming,
  streamSpeedCpsRef,
  followSignal,
}: MarkdownProps) {
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const showLineNumbers = displaySetting?.showLineNumbers ?? false;
  const wrapLines = displaySetting?.codeBlockAutoWrap ?? false;
  const showMessageLinkIcons =
    showMessageLinkIconsProp ?? (displaySetting?.showMessageLinkIcons !== false);
  const liveTailRef = React.useRef<HTMLDivElement | null>(null);
  const streamingDoc = useStreamingDocument(content, isAnimating);
  const inNonProseTail =
    isAnimating &&
    streamingDoc !== null &&
    (streamingDoc.liveTail.activeFenceState !== null ||
      isNonFadeHeavyBlock(streamingDoc.liveTail.active.raw));
  if (followSignal) {
    followSignal.inNonProseBlock = inNonProseTail;
  }
  const renderedStatic = React.useMemo(
    () => (streamingDoc !== null ? "" : preProcess(content)),
    [content, streamingDoc],
  );
  // 零 DOM 32 档反向对数跨行墨水晕开（控制器内部自动仅扫描末尾窗口块，O(1) 恒定开销）
  useStreamLogarithmicFade(liveTailRef, isAnimating, streamSpeedCpsRef);

  React.useEffect(() => {
    if (isAnimating) {
      warmShikiBaseHighlighterOnIdle();
    }
  }, [isAnimating]);

  React.useEffect(() => {
    if (!followSignal || !isAnimating || !liveTailRef.current) return;
    const unregister = registerStreamFollowSource(liveTailRef.current, followSignal);
    return () => {
      followSignal.inNonProseBlock = false;
      unregister();
    };
  }, [followSignal, isAnimating]);

  const markdownComponents = React.useMemo(
    () =>
      createMarkdownComponents({
        displaySetting,
        showMessageLinkIcons,
        citationOrdinalMap,
        citationInfoMap,
        onClickCitation,
      }),
    [displaySetting, showMessageLinkIcons, citationOrdinalMap, citationInfoMap, onClickCitation],
  );

  const deferBlockPreview = Boolean(documentStreaming);

  // 为已冻结块缓存恒定 ReactElement 引用：流式期间 deferBlockPreview 恒定，命中 oldElement === newElement 短路；
  // 思维链流式收官（deferBlockPreview: true → false）时缓存自动同步刷新一次，显式驱动已冻结草稿块即时切入预览。
  const frozenElementCache = React.useMemo(
    () => new WeakMap<StreamingDocumentBlock, React.ReactElement>(),
    [deferBlockPreview, markdownComponents, showLineNumbers, wrapLines],
  );

  const renderSettledBlock = (block: StreamingDocumentBlock, baseOffset: number) => {
    let el = frozenElementCache.get(block);
    if (!el) {
      el = (
        <MarkdownStreamBlock
          key={baseOffset + block.start}
          rawBlock={block.raw}
          isBlockAnimating={false}
          deferAutoPreview={deferBlockPreview}
          seamFromPrev={block.seamFromPrev ?? "none"}
          seamToNext={block.seamToNext ?? "none"}
          dedentCols={block.dedentCols ?? 0}
          components={markdownComponents}
          showLineNumbers={showLineNumbers}
          wrapLines={wrapLines}
        />
      );
      frozenElementCache.set(block, el);
    }
    return el;
  };

  const streamingChildren =
    streamingDoc !== null
      ? [
          ...streamingDoc.frozenBlocks.map((block) => renderSettledBlock(block, 0)),
          ...streamingDoc.liveTail.settled.map((block) =>
            renderSettledBlock(block, streamingDoc.frozenRaw.length),
          ),
          <MarkdownStreamBlock
            key={streamingDoc.frozenRaw.length + streamingDoc.liveTail.active.start}
            rawBlock={streamingDoc.liveTail.active.raw}
            isBlockAnimating={
              isAnimating &&
              !isSelfSealingClosedFenceSpan(
                streamingDoc.liveTail.active.raw,
                streamingDoc.liveTail.active.dedentCols ?? 0,
              )
            }
            deferAutoPreview={deferBlockPreview}
            seamFromPrev={streamingDoc.liveTail.active.seamFromPrev ?? "none"}
            seamToNext="none"
            dedentCols={streamingDoc.liveTail.active.dedentCols ?? 0}
            components={markdownComponents}
            showLineNumbers={showLineNumbers}
            wrapLines={wrapLines}
          />,
        ]
      : null;

  return (
    <MarkdownDocumentStreamingContext.Provider value={deferBlockPreview}>
      <div className={cn("markdown", className)}>
        <div ref={liveTailRef} className="rk-markdown-live-tail">
          {streamingChildren !== null ? (
            streamingChildren
          ) : (
            <Streamdown
              className="rk-markdown-tail-inner"
              plugins={STREAMDOWN_PLUGINS}
              animated={false}
              isAnimating={false}
              mode="static"
              parseMarkdownIntoBlocksFn={parseStaticStreamdownBlocks}
              controls={STREAMDOWN_CONTROLS}
              linkSafety={STREAMDOWN_LINK_SAFETY}
              allowedTags={MARKDOWN_WHITESPACE_ALLOWED_TAGS}
              components={markdownComponents}
            >
              {renderedStatic}
            </Streamdown>
          )}
        </div>
      </div>
    </MarkdownDocumentStreamingContext.Provider>
  );
});

registerCodeBlockMarkdownRenderer(Markdown);

export default Markdown;
