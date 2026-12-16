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
import { CodeBlock, warmShikiBaseHighlighterOnIdle } from "./code-block";
import {
  hasEmbeddedImageElement,
  MarkdownEntityLink,
  parseEntityLink,
} from "./entity-link";
import { MarkdownTable } from "./table";
import {
  advanceFrozenPrefix,
  advanceLiveTailBlocks,
  createFenceScan,
  EMPTY_FROZEN_PREFIX,
  EMPTY_LIVE_TAIL_BLOCKS,
  isNonFadeHeavyBlock,
  isStreamingTableBlock,
  parseSingleFencedCodeBlock,
  scanUnclosedFence,
  streamTailRenderIntervalMs,
  type FenceScan,
  type FrozenPrefix,
  type LiveTailBlocksState,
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
// (defaultSchema)→ harden,是它专为"渲染不可信 LLM 输出"内置的消毒防线;此前传入
// [rehypeKatex, rehypeRaw] 把整条防线替换掉了——正文里的原始 HTML 解析后既不消毒也不
// 加固,<img onerror>/<iframe>/javascript: 链接直通(消息正文、翻译块、跨端导入/分享
// 的会话都经此渲染)。数学改走官方 plugins.math 口子:remarkPlugin 追加在 remark 链末
// 解析 $..$;rehypePlugin 追加在 sanitize/harden 之后渲染 KaTeX。数学节点以
// <code class="language-math">(defaultSchema 放行 language-* 类)穿过消毒,块级公式由
// pre>code 结构判定 display,KaTeX 产物(span/MathML/内联 style)生成于消毒之后不会被
// 剥。remark 默认已含 gfm,无需再传。
// 对象须为模块级常量:Streamdown 的 memo 按引用比较 plugins,内联字面量会让流式渲染
// 每个 token delta 都重建整棵 Markdown 树。
const STREAMDOWN_PLUGINS: PluginConfig = {
  cjk: {
    ...cjk,
    remarkPluginsAfter: [...cjk.remarkPluginsAfter, remarkPreserveWhitespace],
  },
  math: { name: "katex", type: "math", remarkPlugin: remarkMath, rehypePlugin: rehypeKatex },
};

// controls/linkSafety 会进 Streamdown 的内部 context;内联字面量每次渲染都是新引用,
// context 值恒变会穿透其块级 memo,逼所有 context 消费者(表格包装等)逐帧重渲。
// linkSafety 必须显式传稳定引用:不传时上游用默认参数 {enabled:true},每次渲染同样
// 新建对象,一样击穿 context memo(已核实 dist 实现)。
const STREAMDOWN_CONTROLS = { code: false, mermaid: false } as const;
const STREAMDOWN_LINK_SAFETY = { enabled: true } as const;
// Streamdown 在 mode="static" 下虽不消费分块数组 D，但默认仍会每帧调 Lexer.lex 产出新数组引用，
// 触发其内部 useEffect(() => setBlocks(D)) 造成每次渲染后整棵 unified AST 被静默二次重解析重绘。
// 显式注入恒定空数组引用的分块函数可彻底消除该无效二次渲染与 Lexer 开销。
const STATIC_STREAMDOWN_BLOCKS: string[] = [];
const parseStaticStreamdownBlocks = (): string[] => STATIC_STREAMDOWN_BLOCKS;
// linkMode:"text-only" 避免未闭合链接产出 streamdown:incomplete-link 触发 rehype-harden 变成 [blocked];
// katex:false 让未闭合公式完全由 stabilizeStreamingLatexTail 接管,防止 remend 提前补闭合 $$ 引发 KaTeX 报错。
const STREAMING_REMEND_OPTIONS: RemendOptions = {
  linkMode: "text-only",
  katex: false,
};

// Regex patterns for preprocessing
const INLINE_LATEX_REGEX = /\\\((.+?)\\\)/g;
const BLOCK_LATEX_REGEX = /\\\[(.+?)\\\]/gs;
const CODE_BLOCK_REGEX = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g;
// 块级 LaTeX 内部换行会让 KaTeX 渲染失败。对齐安卓
// commit 95bef6de，把块公式里的换行（含周围空白）压成单个空格。
const LATEX_BLOCK_LINE_BREAK_REGEX = /[ \t]*\r?\n[ \t]*/g;

// Preprocess markdown content
function preProcess(content: string): string {
  // Find all code block positions
  const codeBlocks: { start: number; end: number }[] = [];
  let match;
  const codeBlockRegex = new RegExp(CODE_BLOCK_REGEX.source, "g");
  while ((match = codeBlockRegex.exec(content)) !== null) {
    codeBlocks.push({ start: match.index, end: match.index + match[0].length });
  }

  // Check if position is inside a code block
  const isInCodeBlock = (position: number): boolean => {
    return codeBlocks.some((range) => position >= range.start && position < range.end);
  };

  // Replace inline formulas \( ... \) to $ ... $, skip code blocks
  let result = content.replace(
    new RegExp(INLINE_LATEX_REGEX.source, "g"),
    (match, group1, offset) => {
      if (isInCodeBlock(offset)) {
        return match;
      }
      return `$${group1}$`;
    },
  );

  // Replace block formulas \[ ... \] to $$ ... $$, skip code blocks
  result = result.replace(new RegExp(BLOCK_LATEX_REGEX.source, "gs"), (match, group1, offset) => {
    if (isInCodeBlock(offset)) {
      return match;
    }
    const formula = String(group1).trim().replace(LATEX_BLOCK_LINE_BREAK_REGEX, " ");
    return `$$${formula}$$`;
  });

  result = result.replace(
    /(?<![A-Za-z0-9_])\[?\s*citation\s*[:：]?\s*([A-Za-z]?\d+)\s*\]?/gi,
    (match, id, offset) => {
      if (isInCodeBlock(offset)) return match;
      return `[citation,source](#${String(id).replace(/^s/i, "")})`;
    },
  );

  // 批次二 R7-1:citation 链接统一改写成 fragment 形态(#id)。默认管线末端的
  // rehype-harden 只放行可解析的 URL,citation 的 href 是内部 id(如 "42"/"8905cd"),
  // 裸相对形态会被替换成 "[blocked]" 占位节点,a 组件根本收不到。fragment 是 harden
  // 显式放行的形态。除上面刚生成的以外,还要覆盖 LLM 按搜索提示词直接输出在正文里的
  // [citation,domain](id);(?!#) 保证幂等。
  return result.replace(
    /\[citation,([^\]]*)\]\((?!#)([^)\s]+)\)/g,
    (match, domain, id, offset) =>
      isInCodeBlock(offset) ? match : `[citation,${domain}](#${id})`,
  );
}

// 巨型活动尾部的自适应帧同步节奏：
// - 普通散文/列表(<4KB) 0ms 同步直通返回 tail，零 setState 与 1 帧延迟；
// - 巨型未闭合代码块或超长单块表格(>=4KB/16KB) 经 FrameCoordinator 按 33ms/66ms 帧边界批量提交，
//   闭合或结束同一帧立刻同步直通。
function useAdaptiveTail(tail: string, isAnimating: boolean): string {
  const fenceScanRef = React.useRef<FenceScan | null>(null);
  if (!fenceScanRef.current) fenceScanRef.current = createFenceScan();
  const inUnclosedFence = isAnimating && scanUnclosedFence(fenceScanRef.current, tail);
  const inStreamingTable = isAnimating && !inUnclosedFence && isStreamingTableBlock(tail);
  const isLowFps =
    typeof document !== "undefined" ? getStreamFrameCoordinator().isLowFps : false;
  const intervalMs = isAnimating
    ? streamTailRenderIntervalMs(tail.length, inUnclosedFence, isLowFps, inStreamingTable)
    : 0;

  const [displayed, setDisplayed] = React.useState(tail);
  const tailRef = React.useRef(tail);
  tailRef.current = tail;
  const intervalRef = React.useRef(intervalMs);
  intervalRef.current = intervalMs;
  const lastCommitRef = React.useRef(0);
  const wasThrottledRef = React.useRef(false);
  const dirtyRef = React.useRef(false);
  const unsubRef = React.useRef<(() => void) | null>(null);
  const taskRef = React.useRef<FrameTask | null>(null);

  if (!taskRef.current) {
    taskRef.current = {
      simulate: () => dirtyRef.current && intervalRef.current > 0,
      write: (now) => {
        if (!dirtyRef.current || intervalRef.current === 0) {
          unsubRef.current?.();
          unsubRef.current = null;
          return;
        }
        if (now - lastCommitRef.current >= intervalRef.current) {
          dirtyRef.current = false;
          lastCommitRef.current = now;
          setDisplayed(tailRef.current);
          unsubRef.current?.();
          unsubRef.current = null;
        }
      },
    };
  }

  React.useEffect(() => {
    if (intervalMs === 0) {
      wasThrottledRef.current = false;
      dirtyRef.current = false;
      unsubRef.current?.();
      unsubRef.current = null;
      return;
    }

    const now = typeof performance !== "undefined" ? performance.now() : 0;
    // 刚进入大块节流态的上升沿立即同步，避免闪回旧缓存
    if (!wasThrottledRef.current) {
      wasThrottledRef.current = true;
      lastCommitRef.current = now;
      dirtyRef.current = false;
      setDisplayed(tail);
      return;
    }

    if (now - lastCommitRef.current >= intervalMs) {
      dirtyRef.current = false;
      lastCommitRef.current = now;
      setDisplayed(tail);
      return;
    }

    dirtyRef.current = true;
    if (!unsubRef.current && taskRef.current) {
      unsubRef.current = getStreamFrameCoordinator().subscribe(taskRef.current);
    } else {
      getStreamFrameCoordinator().wake();
    }
  }, [tail, intervalMs]);

  React.useEffect(
    () => () => {
      unsubRef.current?.();
      unsubRef.current = null;
    },
    [],
  );

  if (intervalMs === 0 || !wasThrottledRef.current) {
    return tail;
  }
  return displayed;
}

// 流式前缀冻结:每帧渲染成本从 O(全文) 降到 O(活动尾部)。纯函数核心与保守锚点见
// frozen-prefix.ts,此处只做 ref 载体。渲染期推进 ref 是幂等推导((旧值, content) →
// 新值),StrictMode 双调安全(同 code-block.tsx rawLinesRef 先例)。
function useFrozenPrefix(content: string, isAnimating: boolean): FrozenPrefix {
  const ref = React.useRef<FrozenPrefix>(EMPTY_FROZEN_PREFIX);
  if (!isAnimating) {
    ref.current = EMPTY_FROZEN_PREFIX;
    return EMPTY_FROZEN_PREFIX;
  }
  ref.current = advanceFrozenPrefix(ref.current, content, preProcess);
  return ref.current;
}

// 活动尾部同步块级切分（幂等 ref，StrictMode 双调安全）：
// 把 liveTail 里已闭合的代码块、表格、公式等独立进 React.memo 块，每帧仅解析正在生长的最后一块，
// 彻底消灭"代码块/表格留在 liveTail 里时每帧 60/120Hz 全量重解析"的主线程卡顿。
function useLiveTailBlocks(rawTail: string, isAnimating: boolean): LiveTailBlocksState {
  const ref = React.useRef<LiveTailBlocksState>(EMPTY_LIVE_TAIL_BLOCKS);
  if (!isAnimating) {
    ref.current = EMPTY_LIVE_TAIL_BLOCKS;
    return EMPTY_LIVE_TAIL_BLOCKS;
  }
  ref.current = advanceLiveTailBlocks(ref.current, rawTail);
  return ref.current;
}

// 经 Context 传递当前块是否仍在流式生长，让 components.code 函数身份完全独立于 isAnimating：
// 当某个块从活动块封口为已完成块，或整条消息收官时，CodeBlock 原地保留实例、零重挂载闪烁。
const MarkdownAnimatingContext = React.createContext(false);

type MarkdownProps = {
  content: string;
  className?: string;
  onClickCitation?: (id: string) => void;
  /**
   * Optional map of citation id → 1-based display ordinal. When set, `[citation,domain](id)`
   * badges show the ordinal (e.g. `[1]`) instead of the raw id (e.g. `8905cd`). Built by
   * the message renderer from the message's annotations + search tool outputs.
   */
  citationOrdinalMap?: Map<string, number>;
  /** Optional map of citation id → `${hostname}\t${title}` for hover preview cards. */
  citationInfoMap?: Map<string, string>;
  /** 是否在正文链接旁显示站点/品牌图标；未传时读取 displaySetting.showMessageLinkIcons（默认 true）。 */
  showMessageLinkIcons?: boolean;
  isAnimating?: boolean;
  /** 实时缓释速率引用（chars/s），供尾部墨水晕开动态调节尾部窗口。 */
  streamSpeedCpsRef?: React.MutableRefObject<number>;
  /** 滚动域提词器信令对象，注册后用于字符相位前馈与滞后闭环背压。 */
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
    span: ({ children, node: _node, ...props }) => {
      const rawSpaces = (props as Record<string, unknown>)["data-md-spaces"];
      const cols = rawSpaces !== undefined ? Number(rawSpaces) : 0;
      if (Number.isInteger(cols) && cols > 0) {
        return <span className="whitespace-pre-wrap">{" ".repeat(cols)}</span>;
      }
      return <span {...props}>{children}</span>;
    },
    // 表格覆盖(issue #58):替换 Streamdown 内置表格(其复制走 navigator.clipboard.write,
    // 非安全上下文不可用且无回退)。thead/tbody/tr/th/td 不覆盖,沿用 markdown.css 样式。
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

      // Citation format: [citation,domain](#id) —— preProcess 统一改写成 fragment
      // 形态以穿过 rehype-harden,这里剥掉 # 还原内部 id。
      if (childText.startsWith("citation,")) {
        const domain = childText.substring("citation,".length);
        const id = (href || "").trim().replace(/^#/, "").replace(/^s/i, "");
        // Prefer the ordinal (1-based position) from the message's annotation/tool-output
        // list — that's the user-facing "[1]" / "[2]" label they expect. Falls back to
        // the raw id (e.g. Android's 6-char hex `8905cd`) if no mapping is available.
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

/** 已冻结前缀块：以同步 mode="static" 独立 memo 渲染，晋升当帧 0 闪隐，历史块 0ms 跳过。 */
const FrozenMarkdownChunk = React.memo(function FrozenMarkdownChunk({
  content,
  components,
}: {
  content: string;
  components: StreamdownComponents;
}) {
  return (
    <Streamdown
      className="rk-markdown-chunk"
      plugins={STREAMDOWN_PLUGINS}
      animated={false}
      isAnimating={false}
      mode="static"
      parseMarkdownIntoBlocksFn={parseStaticStreamdownBlocks}
      controls={STREAMDOWN_CONTROLS}
      linkSafety={STREAMDOWN_LINK_SAFETY}
      allowedTags={MARKDOWN_WHITESPACE_ALLOWED_TAGS}
      components={components}
    >
      {content}
    </Streamdown>
  );
});

/** 活动尾部内的同步块级 Memo 单元：已封口块 0ms 跳过，纯代码围栏零 AST 直通，仅末尾复杂块执行预处理与解析。 */
const LiveTailBlock = React.memo(function LiveTailBlock({
  rawBlock,
  isLast,
  components,
  showLineNumbers,
  wrapLines,
}: {
  rawBlock: string;
  isLast: boolean;
  components: StreamdownComponents;
  showLineNumbers: boolean;
  wrapLines: boolean;
}) {
  // 巨型单块（流式长表格 >=1.2KB 或未闭合长代码围栏 >=4KB）自适应帧同步降频；
  // 普通段落及已封口块 0ms 同步直通。
  const activeBlock = useAdaptiveTail(rawBlock, isLast);
  const directCodeBlock = React.useMemo(
    () => parseSingleFencedCodeBlock(activeBlock, isLast),
    [activeBlock, isLast],
  );
  const renderedBlock = React.useMemo(() => {
    if (directCodeBlock !== null) return "";
    const base = preProcess(isLast ? stabilizeStreamingLatexTail(activeBlock) : activeBlock);
    return isLast ? remend(base, STREAMING_REMEND_OPTIONS) : base;
  }, [activeBlock, directCodeBlock, isLast]);

  if (directCodeBlock !== null) {
    return (
      <div className="space-y-4 whitespace-normal *:first:mt-0 *:last:mb-0 rk-markdown-tail-inner">
        <CodeBlock
          language={directCodeBlock.language}
          code={directCodeBlock.code}
          isAnimating={isLast}
          showLineNumbers={showLineNumbers}
          wrapLines={wrapLines}
        />
      </div>
    );
  }

  return (
    <MarkdownAnimatingContext.Provider value={isLast}>
      <Streamdown
        className="rk-markdown-tail-inner"
        plugins={STREAMDOWN_PLUGINS}
        animated={false}
        isAnimating={isLast}
        // 统一走 mode="static" 同步渲染并禁用内部冗余分块：单块已同步 remend 补全并受块级 Memo 隔离，
        // 避免 Streamdown mode="streaming" 的 startTransition 饥饿掉帧及默认分块触发的二次重绘。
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
  streamSpeedCpsRef,
  followSignal,
}: MarkdownProps) {
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const showLineNumbers = displaySetting?.showLineNumbers ?? false;
  const wrapLines = displaySetting?.codeBlockAutoWrap ?? false;
  const showMessageLinkIcons =
    showMessageLinkIconsProp ?? (displaySetting?.showMessageLinkIcons !== false);
  const liveTailRef = React.useRef<HTMLDivElement | null>(null);
  const frozenPrefix = useFrozenPrefix(content, isAnimating);
  const rawTail = frozenPrefix.raw ? content.slice(frozenPrefix.raw.length) : content;
  const tailBlocksState = useLiveTailBlocks(rawTail, isAnimating);
  const inNonProseTail =
    isAnimating &&
    (tailBlocksState.activeFenceState !== null ||
      isNonFadeHeavyBlock(tailBlocksState.activeBlock));
  if (followSignal) {
    followSignal.inNonProseBlock = inNonProseTail;
  }
  const renderedStatic = React.useMemo(
    () => (isAnimating ? "" : preProcess(rawTail)),
    [isAnimating, rawTail],
  );
  // 仅在活动尾部子树启用零 DOM 32 档反向对数跨行墨水晕开（O(尾部) 恒定开销）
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

  // 组件表完全独立于 isAnimating（流式态由 MarkdownAnimatingContext 下发），
  // 保证块封口、流式期间及收官切态时所有组件函数引用零抖动、零重挂载。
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

  return (
    <div className={cn("markdown", className)}>
      {frozenPrefix.chunks.map((chunk, index) => (
        <FrozenMarkdownChunk key={index} content={chunk} components={markdownComponents} />
      ))}
      <div ref={liveTailRef} className="rk-markdown-live-tail">
        {isAnimating ? (
          [
            ...tailBlocksState.settledBlocks.map((block, index) => (
              <LiveTailBlock
                key={frozenPrefix.raw.length + tailBlocksState.settledBlockStarts[index]!}
                rawBlock={block}
                isLast={false}
                components={markdownComponents}
                showLineNumbers={showLineNumbers}
                wrapLines={wrapLines}
              />
            )),
            <LiveTailBlock
              key={frozenPrefix.raw.length + tailBlocksState.lastBlockStart}
              rawBlock={tailBlocksState.activeBlock}
              isLast={true}
              components={markdownComponents}
              showLineNumbers={showLineNumbers}
              wrapLines={wrapLines}
            />,
          ]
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
  );
});

export default Markdown;
