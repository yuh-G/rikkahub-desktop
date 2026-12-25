import * as React from "react";
import type { ComponentProps, CSSProperties, HTMLAttributes } from "react";

import { Check, ChevronDown, Copy, Download, ExternalLink, PanelRightOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  bundledLanguages,
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type HighlighterGeneric,
  type ThemedToken,
} from "shiki";

import { getCodePreviewLanguage } from "~/components/workbench/code-preview-language";
import { useOptionalWorkbench } from "~/components/workbench/workbench-context";
import {
  createStreamingTokenizer,
  type StreamingTokenizer,
  type TokenizedCode,
} from "./incremental-shiki";
import { MermaidDiagram } from "./mermaid-diagram";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { useTimelineActive } from "~/contexts/timeline-activity-context";
import { useClickActivatedScroll } from "~/hooks/use-click-activated-scroll";
import { useSmoothContainerFollow } from "~/hooks/use-smooth-container-follow";
import { copyTextToClipboard } from "~/lib/clipboard";
import { isDesktopShell } from "~/lib/external-link";
import { openCodePreviewFile } from "~/services/api";
import { cn } from "~/lib/utils";

/** 外层整篇 Markdown（思维链步骤或消息正文）是否仍在流式输出中。 */
export const MarkdownDocumentStreamingContext = React.createContext(false);

// 高亮的绝对上限只作为病态输入的保险丝。常规长代码不再"一刀切放弃高亮":静态块走
// 空闲分片渐进高亮(每片 ~8KB,主线程无长任务),流式块走行级增量分词(每帧只重算
// 尾行)——两条路径成本都与总长解耦,任意正常长度都能最终全彩。
const MAX_SHIKI_CODE_LENGTH = 200_000;
const HIGHLIGHT_CHUNK_CHARS = 8_000;
const SHIKI_CACHE_LIMIT = 200;
const SHIKI_THEME_LIGHT = "catppuccin-latte";
const SHIKI_THEME_DARK = "catppuccin-mocha";

type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: string;
  isAnimating?: boolean;
  /** 外层容器（如流式中的思维链草稿）显式要求延后自动预览与启用长代码窗口化；正文默认 false，块封口即刻渲染。 */
  deferAutoPreview?: boolean;
  showLineNumbers?: boolean;
  wrapLines?: boolean;
};

interface CodeBlockContextType {
  /** 通过 getter 读取最新源码，避免流式期间 context 引用每帧变化牵连头部 3 个按钮与 Tooltip 反复重渲。 */
  getCode: () => string;
  language: string;
}

const ITALIC_STYLES = new Set([1, 3, 5, 7]);
const BOLD_STYLES = new Set([2, 3, 6, 7]);
const UNDERLINE_STYLES = new Set([4, 5, 6, 7]);

const CodeBlockContext = React.createContext<CodeBlockContextType>({
  getCode: () => "",
  language: "text",
});

const DEFAULT_DOWNLOAD_FILE_NAME = "code.txt";
const CODE_LANGUAGE_EXTENSION_MAP: Record<string, string> = {
  bash: "sh",
  csharp: "cs",
  javascript: "js",
  js: "js",
  jsx: "jsx",
  kotlin: "kt",
  markdown: "md",
  plaintext: "txt",
  python: "py",
  shell: "sh",
  typescript: "ts",
  tsx: "tsx",
};

function buildInlinePreviewDocument(code: string, language: string): string {
  if (language === "svg") {
    return `<!doctype html><html><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:white;">${code}</body></html>`;
  }
  return code;
}

function toDownloadFileName(language: string): string {
  const normalized = language.trim().toLowerCase();
  if (!normalized) {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }

  const mappedExtension = CODE_LANGUAGE_EXTENSION_MAP[normalized];
  if (mappedExtension) {
    return `code.${mappedExtension}`;
  }

  const safeExtension = normalized.replace(/[^a-z0-9]+/g, "");
  if (!safeExtension) {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }

  return `code.${safeExtension}`;
}

const highlighterCache = new Map<
  BundledLanguage,
  Promise<HighlighterGeneric<BundledLanguage, BundledTheme>>
>();
const resolvedHighlighters = new Map<
  BundledLanguage,
  HighlighterGeneric<BundledLanguage, BundledTheme>
>();
interface HotStreamingSession {
  language: BundledLanguage;
  grammarEpoch: number;
  lastCode: string;
  tokenizer: StreamingTokenizer;
  result: TokenizedCode;
}

const tokensCache = new Map<string, TokenizedCode>();
/**
 * 流式在途分词会话热池（每个挂载中的流式代码块独占 1 个实例槽，上限 16 兜底）：
 * 不仅覆盖精确相等命中，还能在末块收官（StreamRevealEngine 末帧补齐最后数字符并同时切 phase="done"）
 * 或 >=4KB 自适应节流块跨 1800 字直接晋升时，以最长前缀匹配接管既有 StreamingTokenizer 仅增量补算末尾数字符（~0.02ms），
 * 100% 根除收官/晋升时的缓存 miss、1 帧退灰与全量 span 重建，且零污染 200 条 LRU 主缓存。
 */
const hotStreamingSessions = new Map<object, HotStreamingSession>();
const HOT_STREAMING_LIMIT = 16;
/** 每次共享底座动态装载新语言后递增：使持有旧 GrammarState（如 md/mdx embeddedLangsLazy）的增量器无感刷新。 */
let shikiGrammarEpoch = 0;

const SHIKI_LANGUAGE_ALIASES: Record<string, BundledLanguage> = {
  htm: "html",
  svg: "xml",
  golang: "go",
};

const SHIKI_COMPANION_LANGUAGES: Partial<Record<BundledLanguage, readonly BundledLanguage[]>> = {
  html: ["css", "javascript"],
  vue: ["html", "css", "javascript", "typescript"],
  svelte: ["html", "css", "javascript", "typescript"],
  astro: ["html", "css", "javascript", "typescript"],
};

const SHIKI_WARMUP_SNIPPETS: Partial<Record<BundledLanguage, string>> = {
  html: '<!doctype html><html><head><style>.a{transform:translate(1px,2px);color:#123}</style></head><body><svg viewBox="0 0 8 8"><path d="M0 0"/></svg><script>const x=document.querySelector(".a");</script></body></html>',
};

function resolveShikiLanguage(language: string): BundledLanguage | null {
  const normalized = language.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  const mapped = SHIKI_LANGUAGE_ALIASES[normalized] ?? normalized;
  if (!Object.prototype.hasOwnProperty.call(bundledLanguages, mapped)) {
    return null;
  }

  return mapped as BundledLanguage;
}

// NUL 分隔符(语言名/代码文本中都不可能出现)。用 fromCharCode 构造而非 U+0000
// 字面量:后者在部分编辑工具链下会被还原成真实 NUL 字节,把本源文件变成二进制。
const TOKENS_CACHE_KEY_SEPARATOR = String.fromCharCode(0);

function getTokensCacheKey(code: string, language: BundledLanguage): string {
  return `${language}${TOKENS_CACHE_KEY_SEPARATOR}${code}`;
}

function readTokensFromCache(cacheKey: string): TokenizedCode | null {
  const cached = tokensCache.get(cacheKey);
  if (!cached) {
    return null;
  }

  tokensCache.delete(cacheKey);
  tokensCache.set(cacheKey, cached);
  return cached;
}

function recordHotStreamingSession(slot: object, session: HotStreamingSession): void {
  if (!hotStreamingSessions.has(slot) && hotStreamingSessions.size >= HOT_STREAMING_LIMIT) {
    const oldest = hotStreamingSessions.keys().next().value;
    if (oldest) {
      hotStreamingSessions.delete(oldest);
    }
  }
  hotStreamingSessions.set(slot, session);
}

/**
 * 从在途热池接力恢复或增量补齐最后一段流式尾差（仅允许 <=8KB 尾差同步补齐，耗时 ~0.02ms）：
 * 命中后立即提升进 tokensCache 主缓存，并消费掉对应热槽防止跨块误复用已突变的增量器状态。
 */
function claimHotStreamingTokens(
  code: string,
  language: BundledLanguage,
  cacheKey: string,
): TokenizedCode | null {
  let bestSlot: object | null = null;
  let bestSession: HotStreamingSession | null = null;
  for (const [slot, session] of hotStreamingSessions) {
    if (session.language !== language) continue;
    if (session.lastCode === code) {
      hotStreamingSessions.delete(slot);
      writeTokensToCache(cacheKey, session.result);
      return session.result;
    }
    if (
      session.grammarEpoch === shikiGrammarEpoch &&
      session.lastCode.length > 0 &&
      code.startsWith(session.lastCode) &&
      code.length - session.lastCode.length <= HIGHLIGHT_CHUNK_CHARS &&
      (bestSession === null || session.lastCode.length > bestSession.lastCode.length)
    ) {
      bestSlot = slot;
      bestSession = session;
    }
  }
  if (!bestSlot || !bestSession) return null;
  hotStreamingSessions.delete(bestSlot);
  const { result } = bestSession.tokenizer.tokenize(code, { deferIncompleteTail: false });
  writeTokensToCache(cacheKey, result);
  return result;
}

function writeTokensToCache(cacheKey: string, tokenized: TokenizedCode): void {
  if (tokensCache.size >= SHIKI_CACHE_LIMIT) {
    const oldest = tokensCache.keys().next().value;
    if (typeof oldest === "string") {
      tokensCache.delete(oldest);
    }
  }

  tokensCache.set(cacheKey, tokenized);
}

// 空闲期高亮调度:打开会话时若干代码块同帧挂载,同步全量分词会把 ~15-40ms/块的
// Shiki(oniguruma wasm)串成一个数百毫秒的主线程长任务,压在首开关键路径上
// (性能探针实测 ~180-230ms)。改为空闲期逐块执行:一个空闲片只处理一个代码块,
// 高亮完成前按原文渲染(行数/等宽字体不变 → 高度不变,无布局跳动)。
interface HighlightIdleJob {
  cancelled: boolean;
  run: () => void;
}

const pendingHighlightJobs: HighlightIdleJob[] = [];
let highlightDrainScheduled = false;

function discardLeadingCancelledJobs(): void {
  while (pendingHighlightJobs.length > 0 && pendingHighlightJobs[0]!.cancelled) {
    pendingHighlightJobs.shift();
  }
}

function drainOneHighlightJob(): void {
  discardLeadingCancelledJobs();
  const job = pendingHighlightJobs.shift();
  // B1(专题1/2复查):job 抛错也必须重调度/复位,否则 highlightDrainScheduled 永久卡 true,
  // 后续所有代码块只入队不消费,全局高亮静默失效。已取消的中间流式帧在单次空闲片内 O(1) 批量掠过，
  // 杜绝平衡电源模式下逐帧排队消费空任务造成的语法高亮饥饿与块后拖尾。
  try {
    if (job && !job.cancelled) {
      job.run();
    }
  } finally {
    discardLeadingCancelledJobs();
    if (pendingHighlightJobs.length > 0) {
      scheduleHighlightDrain();
    } else {
      highlightDrainScheduled = false;
    }
  }
}

function scheduleHighlightDrain(): void {
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    // 温和空闲超时(1500ms):空闲时 1~16ms 即刻执行,繁忙输入/滚动期绝不每 200ms 强行抢占主线程。
    window.requestIdleCallback(drainOneHighlightJob, { timeout: 1500 });
  } else {
    globalThis.setTimeout(drainOneHighlightJob, 32);
  }
}

function scheduleIdleHighlight(run: () => void): () => void {
  const entry: HighlightIdleJob = { cancelled: false, run };
  pendingHighlightJobs.push(entry);
  if (!highlightDrainScheduled) {
    highlightDrainScheduled = true;
    scheduleHighlightDrain();
  }
  return () => {
    entry.cancelled = true;
  };
}

let sharedBaseHighlighterPromise: Promise<
  HighlighterGeneric<BundledLanguage, BundledTheme>
> | null = null;
let idlePrewarmScheduled = false;

function getSharedBaseHighlighter(): Promise<
  HighlighterGeneric<BundledLanguage, BundledTheme>
> {
  if (sharedBaseHighlighterPromise) {
    return sharedBaseHighlighterPromise;
  }
  sharedBaseHighlighterPromise = createHighlighter({
    langs: [],
    themes: [SHIKI_THEME_LIGHT, SHIKI_THEME_DARK],
  }).catch((error) => {
    sharedBaseHighlighterPromise = null;
    throw error;
  });
  return sharedBaseHighlighterPromise;
}

/**
 * 在流式散文起笔的空闲间隙提前预热 Shiki Oniguruma WASM 与双主题共享底座（零语言包开销）：
 * 首个代码块到达时仅需增量装载对应语言语法（~2.8ms），消除中途创建完整高亮器实例的 ~45-120ms 主线程尖峰。
 */
export function warmShikiBaseHighlighterOnIdle(): void {
  if (
    idlePrewarmScheduled ||
    sharedBaseHighlighterPromise !== null ||
    typeof window === "undefined" ||
    typeof document === "undefined"
  ) {
    return;
  }
  idlePrewarmScheduled = true;
  const start = () => {
    void getSharedBaseHighlighter().catch(() => {
      idlePrewarmScheduled = false;
    });
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(start, { timeout: 1200 });
  } else {
    window.setTimeout(start, 320);
  }
}

function getHighlighter(
  language: BundledLanguage,
): Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> {
  const cached = highlighterCache.get(language);
  if (cached) {
    return cached;
  }

  const highlighterPromise = getSharedBaseHighlighter()
    .then(async (highlighter) => {
      const companions = SHIKI_COMPANION_LANGUAGES[language] ?? [];
      await highlighter.loadLanguage(language, ...companions);
      // 仅含内嵌多语法的复合语言（如 HTML 内嵌 CSS/JS）在下一宏任务切片预热一次 Oniguruma 扫描器，
      // 常规单语法语言（TS/Py/Rust/JSON 等）装载完即刻就绪，杜绝流式 120Hz 期间被 requestIdleCallback 饿死 200~400ms。
      if (companions.length > 0 || SHIKI_WARMUP_SNIPPETS[language] !== undefined) {
        await new Promise<void>((resolve) => {
          globalThis.setTimeout(() => {
            try {
              highlighter.codeToTokens(
                SHIKI_WARMUP_SNIPPETS[language] ?? 'const x = "1";\n',
                {
                  lang: language,
                  themes: { light: SHIKI_THEME_LIGHT, dark: SHIKI_THEME_DARK },
                },
              );
            } catch {
              // ignore warmup errors
            }
            resolve();
          }, 0);
        });
      }
      shikiGrammarEpoch += 1;
      resolvedHighlighters.set(language, highlighter);
      return highlighter;
    })
    .catch((error) => {
      highlighterCache.delete(language);
      throw error;
    });
  highlighterCache.set(language, highlighterPromise);
  return highlighterPromise;
}

function createRawTokens(code: string): TokenizedCode {
  return {
    bg: "transparent",
    fg: "inherit",
    tokens: code.split("\n").map((line) =>
      line === ""
        ? []
        : [
            {
              color: "inherit",
              content: line,
            } as ThemedToken,
          ],
    ),
  };
}

function isItalic(fontStyle: number | undefined): boolean {
  return ITALIC_STYLES.has(fontStyle ?? 0);
}

function isBold(fontStyle: number | undefined): boolean {
  return BOLD_STYLES.has(fontStyle ?? 0);
}

function isUnderline(fontStyle: number | undefined): boolean {
  return UNDERLINE_STYLES.has(fontStyle ?? 0);
}

const LINE_NUMBER_CLASSES = cn(
  "block",
  "before:mr-4",
  "before:inline-block",
  "before:w-8",
  "before:text-right",
  "before:font-mono",
  "before:text-muted-foreground/50",
  "before:select-none",
  "before:content-[counter(line)]",
  "before:[counter-increment:line]",
);

function TokenSpan({ token }: { token: ThemedToken }) {
  return (
    <span
      className="rk-shiki-token"
      style={
        {
          backgroundColor: token.bgColor,
          color: token.color,
          fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
          fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
          textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
          ...token.htmlStyle,
        } as CSSProperties
      }
    >
      {token.content}
    </span>
  );
}

// 1.5.0 内测 bug3(思维链含代码块时流式极卡)根修之一:行级 memo。
// H-a 的增量分词器已让"分词"成本与代码总长解耦(已完成行的 token 数组引用稳定,
// 每帧只新建尾行),但旧渲染层 addKeysToTokens 每帧把所有行/token 重新包装成新对象,
// React 仍要逐帧协调整个代码块的全部 span(几百行 × 每行若干 token)——代码越长
// 每帧越贵,吃掉了增量分词攒下的全部预算。改为直接以行 token 数组为 prop 的 memo
// 组件:引用相等即跳过,每帧真正协调的只有正在生长的尾行。行号用索引作 key 与
// 语义一致(增量路径行只追加;全量重分词时引用全变,自然整体重画)。
const CodeLine = React.memo(function CodeLine({
  line,
  showLineNumbers,
}: {
  line: ThemedToken[];
  showLineNumbers: boolean;
}) {
  return (
    <span className={showLineNumbers ? cn("rk-code-line", LINE_NUMBER_CLASSES) : "rk-code-line block"}>
      {line.length === 0
        ? "\n"
        : line.map((token, tokenIndex) => <TokenSpan key={tokenIndex} token={token} />)}
    </span>
  );
});

const CodeBlockBody = React.memo(
  ({
    className,
    lineNumberOffset = 0,
    showLineNumbers,
    tokenized,
    wrapLines,
  }: {
    className?: string;
    lineNumberOffset?: number;
    showLineNumbers: boolean;
    tokenized: TokenizedCode;
    wrapLines: boolean;
  }) => {
    const preStyle = React.useMemo(
      () => ({
        backgroundColor: "transparent",
        color: tokenized.fg,
      }),
      [tokenized.fg],
    );
    const codeStyle = React.useMemo(
      () =>
        showLineNumbers && lineNumberOffset > 0
          ? ({ counterReset: `line ${lineNumberOffset}` } as CSSProperties)
          : undefined,
      [lineNumberOffset, showLineNumbers],
    );

    return (
      <pre
        className={cn(
          "m-0 p-3 text-sm",
          wrapLines ? "whitespace-pre-wrap" : "whitespace-pre",
          className,
        )}
        style={preStyle}
      >
        <code
          className={cn(
            "font-mono leading-relaxed",
            showLineNumbers && "[counter-increment:line_0] [counter-reset:line]",
          )}
          style={codeStyle}
        >
          {tokenized.tokens.map((line, lineIndex) => (
            <CodeLine
              key={lineNumberOffset + lineIndex}
              line={line}
              showLineNumbers={showLineNumbers}
            />
          ))}
        </code>
      </pre>
    );
  },
  (prevProps, nextProps) =>
    prevProps.className === nextProps.className &&
    prevProps.lineNumberOffset === nextProps.lineNumberOffset &&
    prevProps.showLineNumbers === nextProps.showLineNumbers &&
    prevProps.wrapLines === nextProps.wrapLines &&
    prevProps.tokenized === nextProps.tokenized,
);

CodeBlockBody.displayName = "CodeBlockBody";

const CodeBlockContainer = React.forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { language: string }
>(function CodeBlockContainer({ className, language, style, ...props }, ref) {
  return (
    <div
      ref={ref}
      className={cn("code-block group relative w-full min-w-0 max-w-full overflow-hidden", className)}
      data-language={language}
      style={style}
      {...props}
    />
  );
});

// 无外壳高亮代码体:只渲染 shiki 高亮(字体/配色与正文代码块同源),不带头部
// 语言条/动作钮/卡片外观——整卡 CodeBlock 是正文组件,工具卡/抽屉等紧凑场景
// 复用此体。布局契约双轨:className 给包裹容器(限高/滚动/外距),preClassName
// 给 <pre> 本体(字号/内边距)——markdown.css 的 .code-block-content pre 是
// 非分层 CSS,preClassName 覆盖字号/内边距必须带 ! 前缀才压得过。
type CodeBlockStreamWindowMode = "none" | "tail" | "head";

/** O(windowLines) 截取前 maxLines 行源码前缀（保留末尾换行边界供增量分词器复栈）。 */
function sliceHeadLines(code: string, maxLines: number): { slice: string; complete: boolean } {
  let newlines = 0;
  let idx = code.indexOf("\n");
  while (idx !== -1) {
    newlines += 1;
    if (newlines >= maxLines) {
      return { slice: code.slice(0, idx + 1), complete: false };
    }
    idx = code.indexOf("\n", idx + 1);
  }
  return { slice: code, complete: true };
}

function stripTrailingEmptyLine(tokenized: TokenizedCode, sliceEndsWithNewline: boolean): TokenizedCode {
  if (!sliceEndsWithNewline || tokenized.tokens.length === 0) return tokenized;
  const lastLine = tokenized.tokens[tokenized.tokens.length - 1];
  if (lastLine && lastLine.length === 0) {
    return {
      bg: tokenized.bg,
      fg: tokenized.fg,
      tokens: tokenized.tokens.slice(0, -1),
    };
  }
  return tokenized;
}

function CodeBlockContent({
  code,
  language,
  isAnimating = false,
  showLineNumbers = false,
  wrapLines = false,
  scrollable = true,
  windowMode = "none",
  windowLines = CODE_BLOCK_STREAM_WINDOW_LINES,
  className,
  preClassName,
}: {
  code: string;
  language: BundledLanguage | null;
  isAnimating?: boolean;
  showLineNumbers?: boolean;
  wrapLines?: boolean;
  /** 外层已包裹专用滚动容器（如 CodeBlock 的 .code-block-body）时传 false，消除嵌套双 overflow-auto 布局开销。 */
  scrollable?: boolean;
  /** 外层整篇流式进行中且本块已封口未交互时，仅挂载可见视口窗口行以消除数千离屏 token span 的布局/重绘开销。 */
  windowMode?: CodeBlockStreamWindowMode;
  windowLines?: number;
  className?: string;
  preClassName?: string;
}) {
  const timelineActive = useTimelineActive();
  const shouldHighlight = Boolean(language) && code.length <= MAX_SHIKI_CODE_LENGTH;
  const cacheKey = shouldHighlight && language ? getTokensCacheKey(code, language) : null;
  const windowModeRef = React.useRef(windowMode);
  windowModeRef.current = windowMode;

  // H-a(专题2):行级增量分词器,组件实例级。流式中的代码块每帧增长,全文缓存键
  // (lang+全文)永不命中,旧路径等于每帧全量重分词(12KB tsx 实测 ~40ms,单高亮一项
  // 超掉 33ms 帧预算)。增量器只重算未完成的尾行(实测 ~0.02ms),已完成行只分词一次。
  const tokenizerRef = React.useRef<{
    language: BundledLanguage;
    grammarEpoch: number;
    tokenizer: StreamingTokenizer;
    fromStreaming: boolean;
    lastCode: string;
  } | null>(null);
  const lastResultRef = React.useRef<{
    cacheKey: string;
    deferred: boolean;
    result: TokenizedCode;
  } | null>(null);
  const hotSlotRef = React.useRef<object>({});

  // 同步高亮入口:同帧命中 → 全文缓存 → 增量分词器 → null(该语言高亮器尚未装载,走异步订阅)。
  const highlightSync = React.useCallback(
    (
      codeText: string,
      lang: BundledLanguage,
      fromStreaming = false,
      deferIncompleteTail = false,
    ): TokenizedCode | null => {
      const key = getTokensCacheKey(codeText, lang);
      if (
        lastResultRef.current?.cacheKey === key &&
        lastResultRef.current.deferred === deferIncompleteTail
      ) {
        return lastResultRef.current.result;
      }
      if (!deferIncompleteTail) {
        const cached = readTokensFromCache(key);
        if (cached) {
          // 命中全文缓存(静态块/Virtuoso 重挂载):无需增量器,也无需卸载时回写。
          tokenizerRef.current = null;
          lastResultRef.current = null;
          return cached;
        }
      }
      const resolved = resolvedHighlighters.get(lang);
      if (!resolved) return null;
      let entry = tokenizerRef.current;
      if (!entry || entry.language !== lang || entry.grammarEpoch !== shikiGrammarEpoch) {
        entry = {
          language: lang,
          grammarEpoch: shikiGrammarEpoch,
          tokenizer: createStreamingTokenizer(resolved, lang, {
            light: SHIKI_THEME_LIGHT,
            dark: SHIKI_THEME_DARK,
          }),
          fromStreaming,
          lastCode: "",
        };
        tokenizerRef.current = entry;
      } else if (fromStreaming) {
        entry.fromStreaming = true;
      }
      const { result, wasFullTokenize } = entry.tokenizer.tokenize(codeText, {
        deferIncompleteTail,
      });
      entry.lastCode = codeText;
      if (wasFullTokenize && !deferIncompleteTail) writeTokensToCache(key, result);
      if (fromStreaming) {
        recordHotStreamingSession(hotSlotRef.current, {
          language: lang,
          grammarEpoch: entry.grammarEpoch,
          lastCode: codeText,
          tokenizer: entry.tokenizer,
          result,
        });
      }
      lastResultRef.current = { cacheKey: key, deferred: deferIncompleteTail, result };
      return result;
    },
    [],
  );

  // 单次提交同步路径：
  // 1. 命中全文缓存或同帧 lastResultRef（StrictMode 双调 O(1)）；
  // 2. 流式态（isAnimating=true）仅在换行处增量分词已完成行，尾行 O(1) 直出（零未闭合引号/标签变色闪烁）；
  // 3. 块封口（isAnimating: true→false）当帧立即从热池接力补算最后一行并固化进全文缓存，收官 0 退灰闪烁；
  // 4. 历史静态长块（windowMode="head"）未命中全文缓存但语法已就绪时，同步仅分词前 36 行可视前缀（~0.25ms），
  //    首帧即 100% 全彩呈现 420px 视口，剩余全文由后台纯内存静默预热入 tokensCache（零中间 React 重渲染）。
  const isStreamingContinuation =
    tokenizerRef.current !== null &&
    tokenizerRef.current.fromStreaming &&
    tokenizerRef.current.language === language &&
    code.startsWith(tokenizerRef.current.lastCode);
  let syncTokenized: TokenizedCode | null = null;
  let syncHeadPreview: TokenizedCode | null = null;
  if (cacheKey && language) {
    if (
      lastResultRef.current?.cacheKey === cacheKey &&
      lastResultRef.current.deferred === isAnimating
    ) {
      syncTokenized = lastResultRef.current.result;
    } else {
      const cached = !isAnimating ? readTokensFromCache(cacheKey) : null;
      if (cached) {
        tokenizerRef.current = null;
        lastResultRef.current = null;
        syncTokenized = cached;
      } else if ((isAnimating || isStreamingContinuation) && resolvedHighlighters.has(language)) {
        syncTokenized = highlightSync(
          code,
          language,
          isAnimating || isStreamingContinuation,
          isAnimating,
        );
      } else if (!isAnimating && resolvedHighlighters.has(language)) {
        syncTokenized = claimHotStreamingTokens(code, language, cacheKey);
        if (syncTokenized === null && windowMode === "head") {
          const head = sliceHeadLines(code, windowLines);
          if (head.complete) {
            syncTokenized = highlightSync(code, language);
          } else {
            const headSync = highlightSync(head.slice, language);
            if (headSync) {
              syncHeadPreview = stripTrailingEmptyLine(headSync, head.slice.endsWith("\n"));
            }
          }
        }
      }
    }
    if (!isAnimating && syncTokenized !== null && !tokensCache.has(cacheKey)) {
      writeTokensToCache(cacheKey, syncTokenized);
    }
  }

  // 原文兜底路径：当上方已拿到全文或首屏窗口同步高亮结果时完全跳过全文 split("\n") 分配；
  // 语法尚未装载的首帧在 head 窗口模式下也仅切分前 windowLines 行，杜绝数千行临时数组分配。
  const rawLinesRef = React.useRef<{ source: string[]; lines: ThemedToken[][] }>({
    source: [],
    lines: [],
  });
  const rawTokens = React.useMemo<TokenizedCode | null>(() => {
    if (syncTokenized !== null || syncHeadPreview !== null) return null;
    const rawTarget = windowMode === "head" ? sliceHeadLines(code, windowLines).slice : code;
    const source = rawTarget.split("\n");
    if (windowMode === "head" && rawTarget.endsWith("\n") && source[source.length - 1] === "") {
      source.pop();
    }
    const previous = rawLinesRef.current;
    const lines = source.map((text, index) =>
      previous.source[index] === text
        ? previous.lines[index]!
        : text === ""
          ? []
          : [{ color: "inherit", content: text } as ThemedToken],
    );
    rawLinesRef.current = { source, lines };
    return { bg: "transparent", fg: "inherit", tokens: lines };
  }, [code, syncHeadPreview, syncTokenized, windowLines, windowMode]);

  const [asyncTokenized, setAsyncTokenized] = React.useState<{
    cacheKey: string | null;
    result: TokenizedCode;
    isPartialHead?: boolean;
  } | null>(null);
  const hasSyncHeadRef = React.useRef(false);
  hasSyncHeadRef.current = syncHeadPreview !== null;

  React.useEffect(() => {
    if (!shouldHighlight || !language || !cacheKey) {
      setAsyncTokenized(null);
      return;
    }
    if (syncTokenized !== null) {
      return;
    }
    // 后台隐藏保活时间线暂停全文静默分词预热，切回前台或命中缓存时再按需推进
    if (!timelineActive) {
      return;
    }

    // 若非流式前缀延续且并非刚由同语言 head 预热好的前缀栈，重置旧分词器
    if (
      tokenizerRef.current &&
      (tokenizerRef.current.language !== language || !code.startsWith(tokenizerRef.current.lastCode))
    ) {
      tokenizerRef.current = null;
      lastResultRef.current = null;
    }

    // 语言高亮器尚未装载时立即触发一次共享底座语法加载（内部幂等去重）
    if (!resolvedHighlighters.has(language)) {
      void getHighlighter(language).catch(() => {});
    }

    let cancelled = false;
    let cancelIdleJob: (() => void) | undefined;
    let committedInitialViewport = hasSyncHeadRef.current;

    const feedChunk = (from: number) => {
      cancelIdleJob = scheduleIdleHighlight(() => {
        if (cancelled) return;
        if (!resolvedHighlighters.get(language)) {
          void getHighlighter(language)
            .then(() => {
              if (!cancelled) feedChunk(from);
            })
            .catch(() => {});
          return;
        }

        // 第一阶段：若可视首屏尚未着色，优先做一次最小可视窗口或首片着色，确保用户眼前的代码即刻上色
        if (!committedInitialViewport) {
          committedInitialViewport = true;
          if (windowModeRef.current === "head") {
            const head = sliceHeadLines(code, windowLines);
            if (!head.complete) {
              const headSync = highlightSync(head.slice, language);
              if (headSync) {
                setAsyncTokenized({
                  cacheKey,
                  result: stripTrailingEmptyLine(headSync, head.slice.endsWith("\n")),
                  isPartialHead: true,
                });
                feedChunk(head.slice.length);
                return;
              }
            }
          }
        }

        let end = code.length;
        if (from + HIGHLIGHT_CHUNK_CHARS < code.length) {
          const newline = code.indexOf("\n", from + HIGHLIGHT_CHUNK_CHARS);
          end = newline === -1 ? code.length : newline + 1;
        }
        const sync = highlightSync(code.slice(0, end), language);
        if (!sync) return;

        if (end >= code.length) {
          writeTokensToCache(cacheKey, sync);
          // 若当前仍处于未点击激活的 head 36 行裁切态且首屏已着色，仅静默入库 tokensCache，零 React 重渲染！
          // 用户随后点击代码块切到 windowMode="none" 时，同步路径 readTokensFromCache 将 0ms 瞬时命中完整高亮。
          if (windowModeRef.current !== "head" || !hasSyncHeadRef.current) {
            setAsyncTokenized({ cacheKey, result: sync, isPartialHead: false });
          }
          return;
        }

        // 非窗口全展开模式(如工作台大文件抽屉)仅在第一片(0 → 8KB)提交一次首屏可见彩色，
        // 后续中间分片纯内存静默推进增量器，彻底根除每 8KB 重渲染整棵数千行 React 树的风暴！
        if (from === 0 && windowModeRef.current === "none") {
          const doneLines = Math.max(0, sync.tokens.length - 1);
          const fallbackLines = createRawTokens(code).tokens;
          setAsyncTokenized({
            cacheKey,
            result: {
              bg: sync.bg,
              fg: sync.fg,
              tokens: [...sync.tokens.slice(0, doneLines), ...fallbackLines.slice(doneLines)],
            },
          });
        }
        feedChunk(end);
      });
    };

    const resumeOffset =
      tokenizerRef.current &&
      tokenizerRef.current.language === language &&
      code.startsWith(tokenizerRef.current.lastCode)
        ? tokenizerRef.current.lastCode.length
        : 0;
    feedChunk(resumeOffset);

    return () => {
      cancelled = true;
      cancelIdleJob?.();
    };
  }, [
    cacheKey,
    code,
    highlightSync,
    language,
    shouldHighlight,
    syncTokenized,
    timelineActive,
    windowLines,
  ]);

  // 卸载时仅将完整全文分词结果回写缓存并回收热槽（防止 36 行局部 head 切片误以全文 cacheKey 写入缓存）。
  React.useEffect(
    () => () => {
      const last = lastResultRef.current;
      if (
        last &&
        !last.deferred &&
        tokenizerRef.current &&
        last.cacheKey === getTokensCacheKey(tokenizerRef.current.lastCode, tokenizerRef.current.language)
      ) {
        writeTokensToCache(last.cacheKey, last.result);
      }
      hotStreamingSessions.delete(hotSlotRef.current);
    },
    [],
  );

  const usableAsync =
    asyncTokenized &&
    asyncTokenized.cacheKey === cacheKey &&
    (!asyncTokenized.isPartialHead || windowMode === "head")
      ? asyncTokenized.result
      : null;

  const displayedTokenized =
    syncTokenized ??
    usableAsync ??
    (windowMode === "head" ? syncHeadPreview : null) ??
    rawTokens ??
    createRawTokens(code);

  const totalLines = displayedTokenized.tokens.length;
  const windowed = React.useMemo((): { tokenized: TokenizedCode; lineOffset: number } => {
    if (windowMode === "none" || totalLines <= windowLines) {
      return { tokenized: displayedTokenized, lineOffset: 0 };
    }
    if (windowMode === "tail") {
      const lineOffset = totalLines - windowLines;
      return {
        tokenized: {
          bg: displayedTokenized.bg,
          fg: displayedTokenized.fg,
          tokens: displayedTokenized.tokens.slice(lineOffset),
        },
        lineOffset,
      };
    }
    return {
      tokenized: {
        bg: displayedTokenized.bg,
        fg: displayedTokenized.fg,
        tokens: displayedTokenized.tokens.slice(0, windowLines),
      },
      lineOffset: 0,
    };
  }, [displayedTokenized, totalLines, windowLines, windowMode]);

  return (
    <div
      className={cn(
        "code-block-content relative",
        scrollable && (wrapLines ? "overflow-y-auto overflow-x-hidden" : "overflow-auto"),
        className,
      )}
    >
      <CodeBlockBody
        className={cn("rk-shiki-pre", preClassName)}
        lineNumberOffset={windowed.lineOffset}
        showLineNumbers={showLineNumbers}
        tokenized={windowed.tokenized}
        wrapLines={wrapLines}
      />
    </div>
  );
}

// —— 头部动作按钮:纯图标、无文字(产品稿),悬停出 tooltip(title),操作成功短暂变对勾。——

type CodeBlockActionButtonProps = ComponentProps<typeof Button>;

const CodeBlockCopyButton = React.memo(function CodeBlockCopyButton({
  className,
  ...props
}: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);
  const { getCode } = React.useContext(CodeBlockContext);

  const copyToClipboard = React.useCallback(async () => {
    if (isCopied) {
      return;
    }

    try {
      await copyTextToClipboard(getCode());
      setIsCopied(true);
      timeoutRef.current = window.setTimeout(() => {
        setIsCopied(false);
      }, 2000);
    } catch {
      toast.error(t("code_block.clipboard_not_available"));
    }
  }, [getCode, isCopied, t]);

  React.useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  return (
    <Button
      aria-label={isCopied ? t("code_block.copied") : t("code_block.copy_code")}
      title={isCopied ? t("code_block.copied") : t("code_block.copy_code")}
      className={cn("code-block-icon-button", className)}
      onClick={copyToClipboard}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      {isCopied ? (
        <Check key="done" className="rikkahub-icon-in size-3.5 text-success" />
      ) : (
        <Copy key="idle" className="size-3.5" />
      )}
    </Button>
  );
});

const CodeBlockOpenButton = React.memo(function CodeBlockOpenButton({
  className,
  ...props
}: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const { getCode, language } = React.useContext(CodeBlockContext);
  const [isOpened, setIsOpened] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleOpen = React.useCallback(async () => {
    if (isOpened) return;

    try {
      const code = getCode();
      if (isDesktopShell()) {
        // 桌面壳:WebView2 吞掉 window.open(blob:),blob URL 也只在页面内有效。
        // 由后端把代码落盘为临时文件并用系统默认程序打开(.html → 默认浏览器)。
        await openCodePreviewFile(code, language);
      } else {
        const normalized = language.trim().toLowerCase();
        const mime =
          normalized === "html"
            ? "text/html;charset=utf-8"
            : normalized === "svg"
              ? "image/svg+xml;charset=utf-8"
              : "text/plain;charset=utf-8";
        const blob = new Blob([code], { type: mime });
        const url = window.URL.createObjectURL(blob);
        window.open(url, "_blank", "noopener,noreferrer");
        window.setTimeout(() => window.URL.revokeObjectURL(url), 60_000);
      }
      setIsOpened(true);
      timeoutRef.current = window.setTimeout(() => {
        setIsOpened(false);
      }, 2000);
    } catch {
      toast.error(t("code_block.open_failed"));
    }
  }, [getCode, isOpened, language, t]);

  React.useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  return (
    <Button
      aria-label={t("code_block.open_in_browser")}
      title={t("code_block.open_in_browser")}
      className={cn("code-block-icon-button", className)}
      onClick={handleOpen}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      {isOpened ? (
        <Check key="done" className="rikkahub-icon-in size-3.5 text-success" />
      ) : (
        <ExternalLink key="idle" className="size-3.5" />
      )}
    </Button>
  );
});

const CodeBlockWorkbenchButton = React.memo(function CodeBlockWorkbenchButton({
  className,
  ...props
}: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const workbench = useOptionalWorkbench();
  const { getCode, language } = React.useContext(CodeBlockContext);

  if (!workbench) return null;

  return (
    <Button
      aria-label={t("code_block.open_in_workbench")}
      title={t("code_block.open_in_workbench")}
      className={cn("code-block-icon-button", className)}
      onClick={() => {
        workbench.openPanel({
          type: "code-preview",
          title: language || "code",
          payload: {
            code: getCode(),
            language,
          },
        });
      }}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      <PanelRightOpen className="size-3.5" />
    </Button>
  );
});

const CodeBlockDownloadButton = React.memo(function CodeBlockDownloadButton({
  className,
  ...props
}: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const { getCode, language } = React.useContext(CodeBlockContext);
  const [isDownloaded, setIsDownloaded] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleDownload = React.useCallback(() => {
    if (isDownloaded) return;

    const fileName = toDownloadFileName(language);
    const blob = new Blob([getCode()], { type: "text/plain;charset=utf-8" });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
    setIsDownloaded(true);
    timeoutRef.current = window.setTimeout(() => {
      setIsDownloaded(false);
    }, 2000);
    toast.success(t("code_block.downloaded_toast", { name: fileName }), {
      duration: 5000,
    });
  }, [getCode, isDownloaded, language, t]);

  React.useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  return (
    <Button
      aria-label={t("code_block.download_code")}
      title={t("code_block.download_code")}
      className={cn("code-block-icon-button", className)}
      onClick={handleDownload}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      {isDownloaded ? (
        <Check className="rikkahub-icon-in size-3.5 text-success" />
      ) : (
        <Download className="size-3.5" />
      )}
    </Button>
  );
});

// 预览/源码分段开关(产品稿右上角的胶囊切换)。生成中禁用:流式内容逐字增长,
// iframe 预览会疯狂重载。
const CodeBlockModeSwitch = React.memo(function CodeBlockModeSwitch({
  mode,
  disabled,
  onModeChange,
}: {
  mode: "source" | "preview";
  disabled?: boolean;
  onModeChange: (mode: "source" | "preview") => void;
}) {
  const { t } = useTranslation("markdown");
  const options = [
    { value: "preview" as const, label: t("code_block.preview") },
    { value: "source" as const, label: t("code_block.source") },
  ];
  return (
    <div
      className={cn(
        "ml-1 flex shrink-0 items-center rounded-full bg-muted p-0.5",
        disabled && "pointer-events-none opacity-50",
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          aria-pressed={mode === option.value}
          onClick={() => onModeChange(option.value)}
          className={cn(
            "rounded-full px-2 py-0.5 text-xs transition-colors",
            mode === option.value
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
});

// Markdown 预览渲染器注册槽：由 markdown.tsx 模块初始化时同步注入，彻底破除循环依赖下的
// React.lazy 微任务延迟与 180px Suspense 占位高度跳变；LazyMarkdown 仅保留作独立挂载孤立测试兜底。
export interface EmbeddedMarkdownPreviewProps {
  content: string;
  className?: string;
}
let RegisteredMarkdownPreview: React.ComponentType<EmbeddedMarkdownPreviewProps> | null = null;
export function registerCodeBlockMarkdownRenderer(
  renderer: React.ComponentType<EmbeddedMarkdownPreviewProps>,
): void {
  RegisteredMarkdownPreview = renderer;
}
const LazyMarkdown = React.lazy(() => import("./markdown"));

// 源码/预览共享同一固定块高(产品稿:无论内容多长,块最多这么大,内部滚动)。
// 两个字面量必须保持一致:body 是上限,iframe 撑满它。
const CODE_BLOCK_BODY_MAX_HEIGHT_CLASS = "max-h-[420px]";
const CODE_BLOCK_BODY_STRICT_HEIGHT_CLASS = "h-[420px] [contain:strict]";
const CODE_BLOCK_PREVIEW_IFRAME_HEIGHT_CLASS = "h-[420px]";
const CODE_BLOCK_INNER_FOLLOW_MIN_NEWLINES = 15;
const CODE_BLOCK_INNER_FOLLOW_WRAP_CHARS = 360;
/** 代码块在 0.75x..1.5x 全缩放档位下恒超 420px 的行数门槛：越过即锁定 h-[420px] [contain:strict] 隔离重排与绘制。 */
const CODE_BLOCK_STRICT_HEIGHT_LINES = 25;
/** 流式期间已封口重型代码块的视口保留行数（在 0.75x..1.5x 全缩放档位下均恒大于 420px 视口高度）。 */
const CODE_BLOCK_STREAM_WINDOW_LINES = 36;
const CODE_BLOCK_TRAJECTORY_CONFIG = {
  runwayPx: 28,
  runwayGuardPx: 4,
  minLagFloorPx: 14,
  seedCharsPerLine: 68,
  seedLineHeightPx: 21,
} as const;

/** O(1) 有界探测代码块行数是否超过给定阈值（最多扫描 lineLimit 个换行符）。 */
function hasMoreThanLines(code: string, lineLimit: number): boolean {
  let newlines = 0;
  let idx = code.indexOf("\n");
  while (idx !== -1) {
    newlines += 1;
    if (newlines >= lineLimit) {
      return true;
    }
    idx = code.indexOf("\n", idx + 1);
  }
  return false;
}

/** O(1) 有界探测代码块是否接近 420px 内层滚动上限：短中代码块（<=15 行）完全免挂内层滚动跟随器与双 Observer。 */
function canCodeBlockApproachVerticalOverflow(code: string, wrapLines: boolean): boolean {
  if (wrapLines && code.length >= CODE_BLOCK_INNER_FOLLOW_WRAP_CHARS) {
    return true;
  }
  return hasMoreThanLines(code, CODE_BLOCK_INNER_FOLLOW_MIN_NEWLINES);
}

/** 高亮代码体(无头部/按钮/卡片外壳),供正文之外的紧凑场景(工具卡/抽屉)复用:
 *  字体与配色与正文代码块同源。布局双轨:className→包裹容器(限高/滚动),
 *  preClassName→<pre> 本体(字号/内边距,须 ! 前缀,见 CodeBlockContent 注)。 */
export function HighlightedCode({
  code,
  language,
  wrapLines = false,
  scrollable = true,
  className,
  preClassName,
}: {
  code: string;
  language: string;
  wrapLines?: boolean;
  scrollable?: boolean;
  className?: string;
  preClassName?: string;
}) {
  const shikiLanguage = React.useMemo(() => resolveShikiLanguage(language), [language]);
  return (
    <CodeBlockContent
      code={code}
      language={shikiLanguage}
      wrapLines={wrapLines}
      scrollable={scrollable}
      className={className}
      preClassName={preClassName}
    />
  );
}

/** 正文代码块:卡片外壳+头部语言条+动作钮+高亮体(产品稿形态),消息正文专用。 */
export const CodeBlock = React.memo(function CodeBlock({
  className,
  code,
  language,
  isAnimating = false,
  deferAutoPreview = false,
  showLineNumbers = false,
  wrapLines = false,
  ...props
}: CodeBlockProps) {
  const { t } = useTranslation("markdown");
  const isContextDeferring = React.useContext(MarkdownDocumentStreamingContext);
  const effectiveDeferPreview = deferAutoPreview || isContextDeferring;
  const autoPreviewBlocked = isAnimating || effectiveDeferPreview;
  const displayLanguage = language || "text";
  const previewLanguage = React.useMemo(() => getCodePreviewLanguage(language), [language]);
  const canPreview = Boolean(previewLanguage);
  const shikiLanguage = React.useMemo(() => resolveShikiLanguage(language), [language]);
  const codeRef = React.useRef(code);
  codeRef.current = code;
  const getCode = React.useCallback(() => codeRef.current, []);
  const contextValue = React.useMemo(
    () => ({ getCode, language: displayLanguage }),
    [getCode, displayLanguage],
  );

  // 纯声明式预览态推导（零 prevRef 边沿漏检、零 StrictMode 双调竞态、零封口后额外一帧延迟）：
  // - 正文块（effectiveDeferPreview=false）：自身流式生长中看源码，闭合围栏封口当帧（isAnimating→false）即刻自动渲染预览；
  // - 思维链流式期（effectiveDeferPreview=true）：草稿 HTML/Mermaid 在思考进行中暂保持源码防抢跑闪白，思考/消息收官当帧即刻切预览；
  // - 用户手动点击右上角胶囊切换后以用户选择为准，重新生成（isAnimating→true）时自动复位。
  const [userModeOverride, setUserModeOverride] = React.useState<"source" | "preview" | null>(null);
  React.useEffect(() => {
    if (isAnimating && userModeOverride !== null) {
      setUserModeOverride(null);
    }
  }, [isAnimating, userModeOverride]);

  const mode: "source" | "preview" =
    !canPreview || isAnimating
      ? "source"
      : (userModeOverride ?? (autoPreviewBlocked ? "source" : "preview"));

  const handleModeChange = React.useCallback((nextMode: "source" | "preview") => {
    setUserModeOverride(nextMode);
  }, []);

  const [collapsed, setCollapsed] = React.useState(false);
  const showPreview = mode === "preview" && canPreview;
  const { scrollActive, containerProps, bodyActivateProps } = useClickActivatedScroll({
    enabled: !collapsed,
    resetKey: `${collapsed}:${showPreview}`,
  });

  const sawStreamingRef = React.useRef(false);
  const hadManualScrollActivationRef = React.useRef(false);
  if (isAnimating) {
    sawStreamingRef.current = true;
    hadManualScrollActivationRef.current = false;
  } else if (collapsed) {
    sawStreamingRef.current = false;
    hadManualScrollActivationRef.current = false;
  } else if (scrollActive) {
    hadManualScrollActivationRef.current = true;
  }

  const isTallSourceBlock =
    !showPreview && hasMoreThanLines(code, CODE_BLOCK_STRICT_HEIGHT_LINES);
  const isWindowableSourceBlock =
    isTallSourceBlock && hasMoreThanLines(code, CODE_BLOCK_STREAM_WINDOW_LINES);
  // 所有未点击激活内部滚动的长源码块(外层锁定 h-[420px] [contain:strict] overflow-hidden)统一启用 36 行视口窗口：
  // 第 37 行之后物理上 100% 被裁切不可见且不可滚动；用户点击块内激活滚动(scrollActive=true)当帧无缝展开全文。
  const streamWindowMode: CodeBlockStreamWindowMode =
    isWindowableSourceBlock &&
    !isAnimating &&
    !scrollActive &&
    !hadManualScrollActivationRef.current
      ? sawStreamingRef.current
        ? "tail"
        : "head"
      : "none";

  // 流式代码窗丝滑跟底：仅在代码块自身正在生长且接近 420px 上限时激活内层跟随器；
  // 一旦该块封口即刻卸下内层 ResizeObserver/MutationObserver，并交由 36 行视口窗口与 strict containment 锁定零布局成本。
  const needsInnerFollowRef = React.useRef(false);
  if (isAnimating && canCodeBlockApproachVerticalOverflow(code, wrapLines)) {
    needsInnerFollowRef.current = true;
  }
  const enableInnerFollow = isAnimating && needsInnerFollowRef.current && !showPreview;
  const bodyRef = React.useRef<HTMLDivElement | null>(null);
  const [followBodyEl, setFollowBodyEl] = React.useState<HTMLDivElement | null>(null);
  const attachBodyRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      bodyRef.current = node;
      if (enableInnerFollow) {
        setFollowBodyEl(node);
      }
    },
    [enableInnerFollow],
  );
  useSmoothContainerFollow({
    scrollerEl: enableInnerFollow ? followBodyEl : null,
    active: !collapsed,
    streaming: enableInnerFollow,
    enabled: enableInnerFollow,
    userGestureEnabled: scrollActive,
    seedAtBottomOnMount: true,
    repinTolerancePx: 48,
    settleQuietMs: 320,
    trajectoryConfig: CODE_BLOCK_TRAJECTORY_CONFIG,
  });

  const prevWindowModeRef = React.useRef<CodeBlockStreamWindowMode>(streamWindowMode);
  const savedDistFromBottomRef = React.useRef(0);
  if (prevWindowModeRef.current !== streamWindowMode && bodyRef.current) {
    const el = bodyRef.current;
    savedDistFromBottomRef.current =
      prevWindowModeRef.current === "tail"
        ? Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop)
        : 0;
  }
  React.useLayoutEffect(() => {
    const prevMode = prevWindowModeRef.current;
    prevWindowModeRef.current = streamWindowMode;
    const el = bodyRef.current;
    if (!el || prevMode === streamWindowMode) return;
    if (streamWindowMode === "tail") {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    } else if (prevMode === "tail" && streamWindowMode === "none") {
      el.scrollTop = Math.max(
        0,
        el.scrollHeight - el.clientHeight - savedDistFromBottomRef.current,
      );
    }
  }, [streamWindowMode]);

  const iframeDoc = React.useMemo(() => {
    if (!showPreview || !previewLanguage) return "";
    if (previewLanguage === "html" || previewLanguage === "svg") {
      return buildInlinePreviewDocument(code, previewLanguage);
    }
    return "";
  }, [code, previewLanguage, showPreview]);

  return (
    <CodeBlockContext.Provider value={contextValue}>
      <CodeBlockContainer {...containerProps} className={className} language={displayLanguage} {...props}>
        <div className="code-block-header" data-scroll-gate-ignore="true">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t("code_block.expand_code") : t("code_block.collapse_code")}
            title={collapsed ? t("code_block.expand_code") : t("code_block.collapse_code")}
            onClick={() => setCollapsed((current) => !current)}
            className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <ChevronDown
              data-export-ignore="true"
              className={cn("size-3.5 shrink-0 transition-transform duration-(--ds-duration-base) ease-(--ds-ease-soft)", collapsed && "-rotate-90")}
            />
            <span className="code-block-language truncate">{displayLanguage}</span>
          </button>
          {/* code-block-actions:导出截图过滤器(share-export-dialog)按此类名排除交互按钮 */}
          <div className="code-block-actions flex shrink-0 items-center gap-0.5">
            <CodeBlockCopyButton />
            <CodeBlockWorkbenchButton />
            <CodeBlockOpenButton />
            <CodeBlockDownloadButton />
            {canPreview ? (
              <CodeBlockModeSwitch mode={mode} disabled={isAnimating} onModeChange={handleModeChange} />
            ) : null}
          </div>
        </div>
        {/* 折叠走 1fr↔0fr 高度过渡：动画全程保持内容可见(零闪白)，落至 0px 后自动卸载 DOM 与预览 iframe；
            重新展开时从 tokensCache / Mermaid svgCache 同步 0ms 恢复并平滑展开。 */}
        <Collapse open={!collapsed}>
          <div
            ref={enableInnerFollow || isTallSourceBlock ? attachBodyRef : undefined}
            {...bodyActivateProps}
            className={cn(
              "code-block-body",
              isTallSourceBlock
                ? CODE_BLOCK_BODY_STRICT_HEIGHT_CLASS
                : CODE_BLOCK_BODY_MAX_HEIGHT_CLASS,
              !showPreview && "[scrollbar-gutter:stable]",
              scrollActive ? "styled-scrollbar overflow-auto overscroll-contain" : "overflow-hidden",
            )}
          >
            {showPreview ? (
              previewLanguage === "markdown" ? (
                RegisteredMarkdownPreview ? (
                  <div className="p-4">
                    <RegisteredMarkdownPreview content={code} />
                  </div>
                ) : (
                  <React.Suspense
                    fallback={
                      <div className="flex h-[180px] items-center justify-center text-sm text-muted-foreground">
                        {t("code_block.preview_loading")}
                      </div>
                    }
                  >
                    <div className="p-4">
                      <LazyMarkdown content={code} />
                    </div>
                  </React.Suspense>
                )
              ) : previewLanguage === "mermaid" ? (
                <MermaidDiagram code={code} interactive={scrollActive} />
              ) : (
                <iframe
                  title={`${displayLanguage} preview`}
                  sandbox="allow-scripts"
                  srcDoc={iframeDoc}
                  className={cn(
                    "block w-full border-0",
                    CODE_BLOCK_PREVIEW_IFRAME_HEIGHT_CLASS,
                    !scrollActive && "pointer-events-none",
                  )}
                />
              )
            ) : (
              <CodeBlockContent
                code={code}
                language={shikiLanguage}
                isAnimating={isAnimating}
                showLineNumbers={showLineNumbers}
                wrapLines={wrapLines}
                scrollable={false}
                windowMode={streamWindowMode}
              />
            )}
          </div>
        </Collapse>
      </CodeBlockContainer>
    </CodeBlockContext.Provider>
  );
});
