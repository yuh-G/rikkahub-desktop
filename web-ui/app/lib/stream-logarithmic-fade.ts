/**
 * Layer 3A: 零 DOM 32 档跨行舒缓墨水晕开（基于 W3C CSS Custom Highlight API）。
 *
 * 核心架构与数学不变式：
 * 1. 块级局部坐标隔离（Per-Block Local Coordinates）：
 *    真实 DOM 下每个顶层块容器（.rk-markdown-tail-inner）在 WeakMap 中维护各自独立的局部文本与在途字素，
 *    MutationObserver 仅标脏发生变更的 1~2 个尾块；无论前序已冻结 10 块还是 1000 块（100KB+ 超长思维链），
 *    每帧扫描与重调和恒为严格 O(1)，彻底根除全局拼接滑窗偏移失步与误清空；
 * 2. 诞生时刻严格不可变（Immutable `born`）+ 控制器统一平滑时长（Shared Smooth `currentDurationMs`）：
 *    字素一旦诞生，`born` 永不后推，100% 保证在 <=420ms 内自然落墨退出高亮（绝不滞留浅灰态）；
 *    所有在途字素共享同一平滑时长 `D`，由 `born_left <= born_right` 严格推出任意时刻 `progress_left >= progress_right`，
 *    从数学根源上杜绝加速期后字反超前字变黑或段首首字偏浅；
 * 3. 局部语法收敛尾对齐（LCP + 短尾 LCS）：
 *    行内 Markdown 定界符（`*`、`` ` ``、`[`、`$`）闭合或剥离改写尾部时，既有未落墨字素原样保持 `born`，
 *    已落墨旧字素保持 100% 实墨，真正新揭示字素按帧内单调亚帧插值平滑起墨；
 * 4. 精确块级伪元素作用域：
 *    仅在当前确实持有活跃 Range 的散文块元素上挂载 `.rk-stream-fade-scope` 与 `--rk-stream-ink`，
 *    已封口代码块（数千 Shiki token span）、表格与历史段落零样式失效。
 */

import * as React from "react";
import { useTimelineActive } from "~/contexts/timeline-activity-context";
import { prefersReducedMotion } from "~/lib/motion";
import {
  getStreamFrameCoordinator,
  type FrameTask,
  type StreamFrameCoordinator,
} from "~/lib/stream-frame-coordinator";
import { getGraphemeSegmenter } from "~/lib/stream-reveal-engine";

export const FADE_DURATION_MS = 420;
export const FADE_MIN_DURATION_MS = 220;
export const FADE_MAX_SPAN_CHARS = 380;
export const FADE_COMPACT_MAX_SPAN_CHARS = 150;
export const FADE_MIN_NARROW_SPAN_CHARS = 110;
const FADE_REFERENCE_COLUMN_WIDTH_PX = 720;
export const FADE_STEPS = 32;
const FADE_LOG_K = 5;
const FADE_MIN_TAIL_SIZE = 32;
export const FADE_MAX_TAIL_SIZE = 640;
const FADE_HARD_RETENTION_LIMIT = 800;
const INTERFRAME_SPREAD_CAP_MS = 16;
const TAIL_REWRITE_OLD_MAX_CHARS = 320;
const TAIL_REWRITE_NEW_MAX_CHARS = 480;
const MIN_HEAD_SHIFT_OVERLAP_CHARS = 12;
const HIGHLIGHT_PREFIX = "rk-stream-fade-";
const SCOPE_CLASS = "rk-stream-fade-scope";
const INK_PROPERTY = "--rk-stream-ink";
const EXCLUDED_SUBTREE_SENTINEL = "\uFFFC";

const EXCLUDED_SELECTOR =
  'pre,code,.inline-code,.code-block,math,.katex,.katex-display,mjx-container,svg,script,style,textarea,input,button,select,[role="button"],.citation-badge,table,[contenteditable],[hidden],[aria-hidden="true"],[aria-live]';

// 严禁观测 "style"：避免本控制器写 --rk-stream-ink 触发自我重入死循环
const EXCLUDED_ATTRIBUTES = [
  "hidden",
  "aria-hidden",
  "aria-live",
  "role",
  "contenteditable",
  "class",
];
const APPEARANCE_ATTRIBUTES = [
  "class",
  "style",
  "data-theme",
  "data-color-scheme",
  "data-appearance",
];

/**
 * 反向对数凸型归一化显影曲线：
 * 1 - log1p(k * (1 - p)) / log1p(k)
 * 前半程保持通透浅灰（p=0.5 时约 30.1%），后半程沉稳落墨至 1。
 */
export function reverseLogFadeProgress(progress: number): number {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 1;
  return 1 - Math.log1p(FADE_LOG_K * (1 - p)) / Math.log1p(FADE_LOG_K);
}

/** 按容器实测列宽与紧凑预览态解析最大在途显影字素跨度。 */
export function resolveFadeMaxSpanChars(columnWidthPx?: number, compact = false): number {
  const baseCap = compact ? FADE_COMPACT_MAX_SPAN_CHARS : FADE_MAX_SPAN_CHARS;
  const floorCap = compact ? 72 : FADE_MIN_NARROW_SPAN_CHARS;
  if (
    columnWidthPx === undefined ||
    !Number.isFinite(columnWidthPx) ||
    columnWidthPx <= 0
  ) {
    return baseCap;
  }
  const ratio = Math.min(1, Math.max(0.25, columnWidthPx / FADE_REFERENCE_COLUMN_WIDTH_PX));
  return Math.max(floorCap, Math.round(baseCap * ratio));
}

/** 速度与列宽双重自适应显影时长（常规流 420ms，超高速流平滑收束至 >=220ms）。 */
export function computeFadeDurationMs(
  speedCps: number,
  maxSpanChars = FADE_MAX_SPAN_CHARS,
): number {
  const speed = Number.isFinite(speedCps) ? Math.max(0, speedCps) : 0;
  if (speed <= 0) return FADE_DURATION_MS;
  const safeSpan =
    Number.isFinite(maxSpanChars) && maxSpanChars > 0 ? maxSpanChars : FADE_MAX_SPAN_CHARS;
  const spanBoundedMs = (safeSpan * 1000) / speed;
  return Math.round(
    Math.min(FADE_DURATION_MS, Math.max(FADE_MIN_DURATION_MS, spanBoundedMs)),
  );
}

/** 速度自适应尾部窗：按自适应显影时长完整覆盖在途字素，低速保底 32 字素，高速上限 640 字素。 */
export function computeFadeTailSize(
  speedCps: number,
  maxSpanChars = FADE_MAX_SPAN_CHARS,
): number {
  const speed = Number.isFinite(speedCps) ? Math.max(0, speedCps) : 0;
  const durationMs = computeFadeDurationMs(speed, maxSpanChars);
  return Math.min(
    FADE_MAX_TAIL_SIZE,
    Math.max(FADE_MIN_TAIL_SIZE, Math.ceil((speed * durationMs) / 1000)),
  );
}

interface FadeCharacter {
  start: number;
  end: number;
  /** 严格只读诞生时间戳：创建后永不改写，从根源保证单调老化与按期落墨。 */
  readonly born: number;
  readonly range: Range;
  bucket: number;
}

interface TextNodeEntry {
  node: Text | null;
  start: number;
  end: number;
  eligible: boolean;
}

interface BlockUnitState {
  readonly container: Node;
  previous: string;
  characters: FadeCharacter[];
  nodes: TextNodeEntry[];
  ineligiblePrefix: number[];
  structureRevision: number;
  scannedRevision: number;
}

interface SplitCarryOver {
  readonly suffix: string;
  readonly characters: Array<{ offsetStart: number; offsetEnd: number; born: number; range: Range; bucket: number }>;
}

interface PreservedStyle {
  value: string;
  priority: string;
}

interface GraphemeSpan {
  start: number;
  end: number;
  segment: string;
}

interface DocumentHighlightScheduler {
  highlights: Highlight[];
  clients: Set<StreamFadeController>;
  pending: Set<StreamFadeController>;
  unsubscribeTask: (() => void) | null;
  registry: HighlightRegistry;
  window: Window & typeof globalThis;
  coordinator: StreamFrameCoordinator;
  unwatchAppearance: () => void;
}

const documentSchedulers = new WeakMap<Document, DocumentHighlightScheduler>();

function stripFadeScopeToken(classAttr: string | null): string {
  if (!classAttr) return "";
  return classAttr.replace(/\brk-stream-fade-scope\b/g, "").replace(/\s+/g, " ").trim();
}

function attributeActuallyChanged(record: MutationRecord): boolean {
  const attr = record.attributeName;
  if (attr === null) return true;
  const current = (record.target as Element).getAttribute?.(attr) ?? null;
  if (record.oldValue === current) return false;
  if (attr === "class" && stripFadeScopeToken(record.oldValue) === stripFadeScopeToken(current)) {
    return false;
  }
  return true;
}

function canElementHostFadeScope(node: Node): node is HTMLElement {
  return (
    (node as { nodeType?: number }).nodeType === 1 &&
    typeof (node as HTMLElement).classList?.add === "function" &&
    typeof (node as HTMLElement).style?.setProperty === "function"
  );
}

function segmentSliceGraphemes(
  sliceText: string,
  baseOffset: number,
  segmenter: ReturnType<typeof getGraphemeSegmenter>,
): GraphemeSpan[] {
  const out: GraphemeSpan[] = [];
  if (!sliceText) return out;
  if (segmenter) {
    for (const seg of segmenter.segment(sliceText)) {
      const start = baseOffset + seg.index;
      out.push({ start, end: start + seg.segment.length, segment: seg.segment });
    }
    return out;
  }
  for (let i = 0; i < sliceText.length; i += 1) {
    out.push({ start: baseOffset + i, end: baseOffset + i + 1, segment: sliceText[i]! });
  }
  return out;
}

function isIgnorableSegment(segment: string): boolean {
  return segment === EXCLUDED_SUBTREE_SENTINEL || segment.trim() === "";
}

/** 尾部局部 Markdown 语法收敛区字素对齐：先 O(N) 剥离公共后缀，再对短中段执行精确 DP 或有界前瞻匹配。 */
function alignRewrittenTailSpans(
  oldSpans: readonly GraphemeSpan[],
  newSpans: readonly GraphemeSpan[],
): Map<string, string> {
  const matchedNewToOldKey = new Map<string, string>();
  let m = oldSpans.length;
  let n = newSpans.length;
  if (m === 0 || n === 0) return matchedNewToOldKey;

  while (m > 0 && n > 0 && oldSpans[m - 1]!.segment === newSpans[n - 1]!.segment) {
    const oldItem = oldSpans[m - 1]!;
    const newItem = newSpans[n - 1]!;
    matchedNewToOldKey.set(`${newItem.start}:${newItem.end}`, `${oldItem.start}:${oldItem.end}`);
    m -= 1;
    n -= 1;
  }
  if (m === 0 || n === 0) return matchedNewToOldKey;

  if (m * n <= 4096) {
    const stride = n + 1;
    const dp = new Uint16Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const oldSeg = oldSpans[i]!.segment;
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[row + j] =
          oldSeg === newSpans[j]!.segment
            ? dp[nextRow + j + 1]! + 1
            : Math.max(dp[nextRow + j]!, dp[row + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldSpans[i]!.segment === newSpans[j]!.segment) {
        const oldItem = oldSpans[i]!;
        const newItem = newSpans[j]!;
        matchedNewToOldKey.set(`${newItem.start}:${newItem.end}`, `${oldItem.start}:${oldItem.end}`);
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        i += 1;
      } else {
        j += 1;
      }
    }
    return matchedNewToOldKey;
  }

  let cursor = 0;
  for (let j = 0; j < n && cursor < m; j += 1) {
    const target = newSpans[j]!.segment;
    const searchLimit = Math.min(m, cursor + 12);
    for (let i = cursor; i < searchLimit; i += 1) {
      if (oldSpans[i]!.segment === target) {
        const oldItem = oldSpans[i]!;
        const newItem = newSpans[j]!;
        matchedNewToOldKey.set(`${newItem.start}:${newItem.end}`, `${oldItem.start}:${oldItem.end}`);
        cursor = i + 1;
        break;
      }
    }
  }
  return matchedNewToOldKey;
}

function firstNodeEndingAfter(nodes: readonly TextNodeEntry[], offset: number): number {
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (nodes[mid]!.end > offset) high = mid;
    else low = mid + 1;
  }
  return low;
}

function lastNodeStartingBefore(nodes: readonly TextNodeEntry[], offset: number): number {
  let low = -1;
  let high = nodes.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (nodes[mid]!.start < offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function collectTailGraphemeSpans(
  text: string,
  tailBudget: number,
  oldestLiveStart: number,
  segmenter: ReturnType<typeof getGraphemeSegmenter>,
): GraphemeSpan[] {
  const spans: GraphemeSpan[] = [];
  if (!text || (tailBudget <= 0 && !(oldestLiveStart < text.length))) return spans;
  const windowStart = Math.max(
    0,
    Math.min(
      text.length - FADE_HARD_RETENTION_LIMIT * 2,
      oldestLiveStart < Infinity ? oldestLiveStart : text.length,
    ),
  );
  const tailText = windowStart > 0 ? text.slice(windowStart) : text;
  let end = text.length;

  if (segmenter) {
    const segments = segmenter.segment(tailText);
    if (typeof segments.containing === "function") {
      for (
        let count = 0;
        end > 0 &&
        ((count < tailBudget && count < FADE_MAX_TAIL_SIZE) ||
          (end > oldestLiveStart && count < FADE_HARD_RETENTION_LIMIT));
        count += 1
      ) {
        const localEnd = end - windowStart;
        if (localEnd <= 0) break;
        const seg = segments.containing(localEnd - 1);
        if (!seg) break;
        const start = seg.index + windowStart;
        spans.push({ start, end, segment: seg.segment });
        end = start;
      }
    } else {
      const all = [...segments];
      for (let idx = all.length - 1; idx >= 0 && spans.length < FADE_HARD_RETENTION_LIMIT; idx -= 1) {
        const seg = all[idx]!;
        const start = seg.index + windowStart;
        const segEnd = start + seg.segment.length;
        const withinNewWindow = spans.length < tailBudget && spans.length < FADE_MAX_TAIL_SIZE;
        if (!withinNewWindow && segEnd <= oldestLiveStart) break;
        spans.push({ start, end: segEnd, segment: seg.segment });
      }
    }
  } else {
    for (
      let count = 0;
      end > 0 &&
      ((count < tailBudget && count < FADE_MAX_TAIL_SIZE) ||
        (end > oldestLiveStart && count < FADE_HARD_RETENTION_LIMIT));
      count += 1
    ) {
      const start = end - 1;
      spans.push({ start, end, segment: text[start]! });
      end = start;
    }
  }
  return spans;
}

function detectExternalHeadShift(previous: string, text: string, lcp: number): { headShift: number; prefix: number } | null {
  if (lcp >= MIN_HEAD_SHIFT_OVERLAP_CHARS) return null;

  const anchorLen = Math.min(48, previous.length - 1, text.length);
  if (anchorLen >= MIN_HEAD_SHIFT_OVERLAP_CHARS) {
    const anchor = previous.slice(previous.length - anchorLen);
    let searchFrom = Math.min(text.length - anchorLen, previous.length - anchorLen - 1);
    while (searchFrom >= 0) {
      const anchorPos = text.lastIndexOf(anchor, searchFrom);
      if (anchorPos < 0) break;
      const candidateShift = previous.length - anchorLen - anchorPos;
      if (candidateShift > 0 && text.startsWith(previous.slice(candidateShift))) {
        return { headShift: candidateShift, prefix: previous.length - candidateShift };
      }
      searchFrom = anchorPos - 1;
    }
  }

  const lastSentinel = previous.lastIndexOf(EXCLUDED_SUBTREE_SENTINEL);
  if (lastSentinel >= 0 && lastSentinel + 1 < previous.length) {
    const afterSentinel = previous.slice(lastSentinel + 1);
    if (text.startsWith(afterSentinel)) {
      return { headShift: lastSentinel + 1, prefix: afterSentinel.length };
    }
  }

  const maxShortOverlap = Math.min(47, previous.length - 1, text.length);
  for (let overlap = maxShortOverlap; overlap >= MIN_HEAD_SHIFT_OVERLAP_CHARS; overlap -= 1) {
    const candidateShift = previous.length - overlap;
    if (text.startsWith(previous.slice(candidateShift))) {
      return { headShift: candidateShift, prefix: overlap };
    }
  }
  return null;
}

function watchDocumentAppearance(scheduler: DocumentHighlightScheduler): () => void {
  const win = scheduler.window;
  const doc = win.document;
  const invalidate = () => {
    for (const client of scheduler.clients) client.invalidateInkColor();
  };
  const observer = new win.MutationObserver((records) => {
    if (records.some(attributeActuallyChanged)) invalidate();
  });
  const targets = doc.body ? [doc.documentElement, doc.body] : [doc.documentElement];
  for (const el of targets) {
    observer.observe(el, {
      attributes: true,
      attributeFilter: APPEARANCE_ATTRIBUTES,
      attributeOldValue: true,
    });
  }
  const mq =
    typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
  mq?.addEventListener("change", invalidate);
  return () => {
    observer.disconnect();
    mq?.removeEventListener("change", invalidate);
  };
}

function getOrCreateScheduler(root: HTMLElement): DocumentHighlightScheduler | null {
  const doc = root.ownerDocument;
  const win = doc.defaultView as (Window & typeof globalThis) | null;
  if (!win) return null;
  if (
    typeof win.Highlight !== "function" ||
    !win.CSS?.highlights ||
    typeof win.CSS.supports !== "function" ||
    !win.CSS.supports("color", "color-mix(in srgb, currentColor 18%, transparent)")
  ) {
    return null;
  }

  let scheduler = documentSchedulers.get(doc);
  if (!scheduler) {
    const highlights = Array.from({ length: FADE_STEPS }, () => new win.Highlight());
    for (let i = 0; i < highlights.length; i += 1) {
      win.CSS.highlights.set(`${HIGHLIGHT_PREFIX}${i}`, highlights[i]!);
    }
    scheduler = {
      highlights,
      clients: new Set(),
      pending: new Set(),
      unsubscribeTask: null,
      registry: win.CSS.highlights,
      window: win,
      coordinator: getStreamFrameCoordinator(doc),
      unwatchAppearance: () => {},
    };
    scheduler.unwatchAppearance = watchDocumentAppearance(scheduler);
    documentSchedulers.set(doc, scheduler);
  }
  return scheduler;
}

function armScheduler(scheduler: DocumentHighlightScheduler): void {
  if (scheduler.unsubscribeTask !== null || scheduler.pending.size === 0) return;
  const task: FrameTask = {
    simulate: () => scheduler.pending.size > 0,
    write: (now) => {
      for (const client of [...scheduler.pending]) {
        if (!client.paint(now)) {
          scheduler.pending.delete(client);
        }
      }
      if (scheduler.pending.size === 0 && scheduler.unsubscribeTask) {
        const unsub = scheduler.unsubscribeTask;
        scheduler.unsubscribeTask = null;
        unsub();
      }
    },
    onVisibilityHidden: () => {
      for (const client of [...scheduler.pending]) {
        client.clearActiveFade();
        scheduler.pending.delete(client);
      }
      if (scheduler.unsubscribeTask) {
        const unsub = scheduler.unsubscribeTask;
        scheduler.unsubscribeTask = null;
        unsub();
      }
    },
  };
  scheduler.unsubscribeTask = scheduler.coordinator.subscribe(task);
}

export class StreamFadeController {
  private readonly usesBlockUnits: boolean;
  private readonly blockUnits = new WeakMap<Node, BlockUnitState>();
  private readonly knownChildren = new WeakSet<Node>();
  private readonly dirtyUnits = new Set<Node>();
  private readonly liveUnits = new Set<BlockUnitState>();
  private rootFallbackUnit: BlockUnitState | null = null;
  private initialSeedDone = false;

  private enabled = false;
  private active = false;
  private speedCps = 100;
  private currentDurationMs = FADE_DURATION_MS;
  private lastAppendAt: number | null = null;
  private disposed = false;
  private readonly observer: MutationObserver;
  private resizeObserver: ResizeObserver | null = null;
  private cachedColumnWidthPx: number | undefined;
  private excludedElements = new WeakMap<Element, { parent: Element | null; excluded: boolean }>();
  private ownExcluded = new WeakMap<Element, boolean>();
  private domRevision = 0;
  private reconciledRevision = -1;
  private reconciledEnabled = false;
  private reconciledActive = false;
  private reconciledTailSize = 0;
  private sampledInkColor: string | null = null;
  private activeScopeTargets = new Map<HTMLElement, PreservedStyle | null>();
  private idleNotified = false;
  private needsReseedAfterHide = false;
  private readonly onVisibilityChange: (() => void) | null = null;

  private constructor(
    private readonly root: HTMLElement,
    private readonly scheduler: DocumentHighlightScheduler,
    private readonly onIdleDispose?: () => void,
  ) {
    this.usesBlockUnits = "firstChild" in (root as unknown as Record<string, unknown>);
    scheduler.clients.add(this);

    const initialWidth = (root as { clientWidth?: unknown }).clientWidth;
    this.cachedColumnWidthPx =
      typeof initialWidth === "number" && Number.isFinite(initialWidth) && initialWidth > 0
        ? initialWidth
        : undefined;
    if (typeof scheduler.window.ResizeObserver === "function") {
      try {
        this.resizeObserver = new scheduler.window.ResizeObserver((entries) => {
          const last = entries[entries.length - 1];
          const width = last?.contentRect?.width;
          if (typeof width === "number" && Number.isFinite(width) && width > 0) {
            this.cachedColumnWidthPx = width;
          }
        });
        this.resizeObserver.observe(root);
      } catch {
        this.resizeObserver = null;
      }
    }

    this.observer = new scheduler.window.MutationObserver((records) => {
      this.onDomMutation(records);
    });
    this.observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: EXCLUDED_ATTRIBUTES,
      attributeOldValue: true,
    });

    const doc = root.ownerDocument;
    if (doc && typeof doc.addEventListener === "function") {
      this.onVisibilityChange = () => {
        if (this.disposed) return;
        this.domRevision += 1;
        this.reconcile();
      };
      doc.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  static create(root: HTMLElement, onIdleDispose?: () => void): StreamFadeController | null {
    const scheduler = getOrCreateScheduler(root);
    return scheduler ? new StreamFadeController(root, scheduler, onIdleDispose) : null;
  }

  update(enabled: boolean, active: boolean, speedCps = 100): void {
    this.enabled = enabled;
    this.active = active;
    this.speedCps = speedCps;
    this.reconcile();
  }

  invalidateInkColor(): void {
    if (this.disposed) return;
    this.sampledInkColor = null;
    if (this.activeScopeTargets.size === 0) return;
    this.clearFadeScope(true);
    this.syncFadeScopeTargets();
  }

  private notifyIdleDispose(): void {
    if (this.idleNotified) return;
    this.idleNotified = true;
    this.onIdleDispose?.();
  }

  clearActiveFade(): void {
    this.clearAllRanges();
    this.clearFadeScope(true);
    if (!this.active) {
      this.dispose();
      this.notifyIdleDispose();
    }
  }

  private hasAnyLiveCharacters(): boolean {
    return this.liveUnits.size > 0;
  }

  private getOrCreateUnit(container: Node): BlockUnitState {
    if (!this.usesBlockUnits) {
      if (!this.rootFallbackUnit) {
        this.rootFallbackUnit = {
          container: this.root,
          previous: "",
          characters: [],
          nodes: [],
          ineligiblePrefix: [0],
          structureRevision: 0,
          scannedRevision: -1,
        };
      }
      return this.rootFallbackUnit;
    }
    let unit = this.blockUnits.get(container);
    if (!unit) {
      unit = {
        container,
        previous: "",
        characters: [],
        nodes: [],
        ineligiblePrefix: [0],
        structureRevision: 0,
        scannedRevision: -1,
      };
      this.blockUnits.set(container, unit);
    }
    return unit;
  }

  private resolveTopChildOfRoot(node: Node | null): Node | null {
    let cur: Node | null = node;
    while (cur !== null && cur !== this.root) {
      const parent =
        (cur as { parentElement?: Node | null; parentNode?: Node | null }).parentElement ??
        (cur as { parentNode?: Node | null }).parentNode ??
        null;
      if (parent === this.root) return cur;
      cur = parent;
    }
    return null;
  }

  private isElementOwnExcluded(element: Element): boolean {
    let own = this.ownExcluded.get(element);
    if (own === undefined) {
      own = typeof element.matches === "function" && element.matches(EXCLUDED_SELECTOR);
      this.ownExcluded.set(element, own);
    }
    return own;
  }

  private isElementExcluded(element: Element): boolean {
    const cached = this.excludedElements.get(element);
    if (cached !== undefined && cached.parent === element.parentElement) return cached.excluded;
    const parent = element.parentElement;
    const inherited = parent && parent !== this.root ? this.isElementExcluded(parent) : false;
    const own = inherited ? false : this.isElementOwnExcluded(element);
    const excluded = inherited || own;
    this.excludedElements.set(element, { parent, excluded });
    return excluded;
  }

  private isInsideExcludedContainer(node: Node | null): boolean {
    if (!node || node === this.root) return false;
    const el =
      (node as { nodeType?: number }).nodeType === 1
        ? (node as Element)
        : ((node as { parentElement?: Element | null }).parentElement ?? null);
    if (!el || el === this.root) return false;
    return this.isElementExcluded(el);
  }

  private markTargetDirty(target: Node, structural: boolean): void {
    if (!this.usesBlockUnits) {
      const unit = this.getOrCreateUnit(this.root);
      if (structural) unit.structureRevision += 1;
      this.dirtyUnits.add(this.root);
      return;
    }
    if (target === this.root) return;
    const topChild = this.resolveTopChildOfRoot(target);
    if (!topChild) return;
    const unit = this.getOrCreateUnit(topChild);
    if (structural) unit.structureRevision += 1;
    this.dirtyUnits.add(topChild);
  }

  private ingestMutationRecords(records: MutationRecord[]): boolean {
    let changed = false;
    let exclusionMoved = false;

    for (const record of records) {
      if (record.type === "childList") {
        if (!exclusionMoved && this.isInsideExcludedContainer(record.target)) {
          continue;
        }
        if (this.usesBlockUnits && record.target === this.root) {
          for (let i = 0; i < (record.addedNodes?.length ?? 0); i += 1) {
            const added = record.addedNodes[i]!;
            this.dirtyUnits.add(added);
          }
          for (let i = 0; i < (record.removedNodes?.length ?? 0); i += 1) {
            const removed = record.removedNodes[i]!;
            const staleUnit = this.blockUnits.get(removed);
            if (staleUnit) {
              this.clearUnitRanges(staleUnit);
            }
            this.dirtyUnits.delete(removed);
          }
        } else {
          this.markTargetDirty(record.target, true);
        }
        changed = true;
        continue;
      }

      if (record.type === "characterData") {
        if (!exclusionMoved && this.isInsideExcludedContainer(record.target)) {
          continue;
        }
        this.markTargetDirty(record.target, false);
        changed = true;
        continue;
      }

      if (record.target === this.root) continue;
      if (!attributeActuallyChanged(record)) continue;
      const parentEl = (record.target as { parentElement?: Element | null }).parentElement ?? null;
      if (
        !exclusionMoved &&
        parentEl !== null &&
        parentEl !== this.root &&
        this.isElementExcluded(parentEl)
      ) {
        continue;
      }
      exclusionMoved = true;
      this.excludedElements = new WeakMap();
      this.ownExcluded = new WeakMap();
      this.markTargetDirty(record.target, true);
      changed = true;
    }

    if (changed) {
      this.domRevision += 1;
    }
    return changed;
  }

  private flushPendingMutations(): void {
    if (typeof this.observer.takeRecords !== "function") return;
    const pending = this.observer.takeRecords();
    if (pending.length > 0) {
      this.ingestMutationRecords(pending);
    }
  }

  private onDomMutation(records: MutationRecord[]): void {
    if (!this.ingestMutationRecords(records)) return;
    this.reconcile();
  }

  private walkNodeEntry(node: Node, out: TextNodeEntry[]): void {
    const nodeType = (node as { nodeType?: number }).nodeType;
    if (nodeType === 3) {
      out.push({ node: node as Text, start: 0, end: 0, eligible: true });
      return;
    }
    if (nodeType === 1) {
      const el = node as Element;
      if (this.isElementOwnExcluded(el)) {
        this.excludedElements.set(el, { parent: el.parentElement, excluded: true });
        out.push({ node: null, start: 0, end: 0, eligible: false });
        return;
      }
      this.excludedElements.set(el, { parent: el.parentElement, excluded: false });
      for (let child = el.firstChild; child !== null; child = child.nextSibling) {
        this.walkNodeEntry(child, out);
      }
    }
  }

  private scanUnitNodes(unit: BlockUnitState): void {
    const nodes: TextNodeEntry[] = [];
    if (this.usesBlockUnits) {
      this.walkNodeEntry(unit.container, nodes);
    } else {
      const walker = this.root.ownerDocument.createTreeWalker(this.root, 4);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node as Text;
        const parent = text.parentElement;
        const eligible = parent !== null && !this.isElementExcluded(parent);
        nodes.push({ node: text, start: 0, end: 0, eligible });
      }
    }
    unit.nodes = nodes;
    unit.scannedRevision = unit.structureRevision;
  }

  private readUnitText(unit: BlockUnitState): string {
    if (unit.scannedRevision !== unit.structureRevision) {
      this.scanUnitNodes(unit);
    } else {
      for (const entry of unit.nodes) {
        if (entry.node !== null && !this.root.contains(entry.node)) {
          this.scanUnitNodes(unit);
          break;
        }
      }
    }

    const nodes = unit.nodes;
    const prefix = unit.ineligiblePrefix;
    if (prefix.length < nodes.length + 1) prefix.length = nodes.length + 1;
    prefix[0] = 0;
    let text = "";
    let offset = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const entry = nodes[i]!;
      const data = entry.node !== null ? entry.node.data : EXCLUDED_SUBTREE_SENTINEL;
      entry.start = offset;
      offset += data.length;
      entry.end = offset;
      text += data;
      prefix[i + 1] = prefix[i]! + (entry.eligible ? 0 : 1);
    }
    prefix.length = nodes.length + 1;
    return text;
  }

  private clearUnitRanges(unit: BlockUnitState): void {
    for (const ch of unit.characters) {
      if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
    }
    unit.characters = [];
    this.liveUnits.delete(unit);
  }

  private clearAllRanges(): void {
    for (const unit of [...this.liveUnits]) {
      this.clearUnitRanges(unit);
    }
    if (this.rootFallbackUnit) {
      this.clearUnitRanges(this.rootFallbackUnit);
    }
  }

  private resolveSampledInkColor(): string {
    if (this.sampledInkColor !== null) return this.sampledInkColor;
    const colorTarget = this.root.parentElement ?? this.root;
    this.sampledInkColor =
      this.scheduler.window.getComputedStyle(colorTarget).color || "currentColor";
    return this.sampledInkColor;
  }

  private restoreTargetInk(target: HTMLElement, preserved: PreservedStyle | null): void {
    if (preserved && preserved.value !== "") {
      target.style.setProperty(INK_PROPERTY, preserved.value, preserved.priority);
    } else {
      target.style.removeProperty(INK_PROPERTY);
    }
  }

  private syncFadeScopeTargets(): void {
    if (this.liveUnits.size === 0) {
      this.clearFadeScope(!this.active);
      return;
    }

    const desired = new Set<HTMLElement>();
    for (const unit of this.liveUnits) {
      if (unit.characters.length === 0) continue;
      if (unit.container !== this.root && canElementHostFadeScope(unit.container)) {
        desired.add(unit.container);
      } else {
        desired.add(this.root);
      }
    }

    for (const [el, preserved] of [...this.activeScopeTargets.entries()]) {
      if (!desired.has(el)) {
        el.classList.remove(SCOPE_CLASS);
        this.restoreTargetInk(el, preserved);
        this.activeScopeTargets.delete(el);
      }
    }

    const inkColor = this.resolveSampledInkColor();
    for (const el of desired) {
      if (!this.activeScopeTargets.has(el)) {
        const preserved: PreservedStyle = {
          value: el.style.getPropertyValue(INK_PROPERTY),
          priority: el.style.getPropertyPriority(INK_PROPERTY),
        };
        el.style.setProperty(INK_PROPERTY, inkColor);
        this.activeScopeTargets.set(el, preserved);
      }
      el.classList.add(SCOPE_CLASS);
    }
  }

  private clearFadeScope(releaseInk: boolean): void {
    this.root.classList.remove(SCOPE_CLASS);
    for (const [el, preserved] of [...this.activeScopeTargets.entries()]) {
      el.classList.remove(SCOPE_CLASS);
      if (releaseInk) {
        this.restoreTargetInk(el, preserved);
        this.activeScopeTargets.delete(el);
      }
    }
  }

  private resolveRootMaxSpanChars(): number {
    const columnWidthPx = this.cachedColumnWidthPx;
    const parentClassList = (
      this.root.parentElement as { classList?: { contains?: (cls: string) => boolean } } | null
    )?.classList;
    const compact = Boolean(parentClassList?.contains?.("reasoning-markdown-preview"));
    const baseSpan = resolveFadeMaxSpanChars(columnWidthPx, compact);
    if (this.scheduler.coordinator.isLowFps) {
      return Math.max(72, Math.round(baseSpan * 0.72));
    }
    return baseSpan;
  }

  private updateSmoothDuration(maxSpanChars: number): void {
    const targetDuration = computeFadeDurationMs(this.speedCps, maxSpanChars);
    if (this.liveUnits.size === 0) {
      this.currentDurationMs = targetDuration;
      return;
    }
    // 平滑过滤控制器级共享显影时长，既避免超高速切换瞬间硬跳，又保持所有在途字素左深右浅的严格单调性
    this.currentDurationMs = Math.round(
      this.currentDurationMs + (targetDuration - this.currentDurationMs) * 0.3,
    );
  }

  private collectBlocksToReconcile(): BlockUnitState[] {
    if (!this.usesBlockUnits) {
      this.dirtyUnits.clear();
      return [this.getOrCreateUnit(this.root)];
    }

    const topChildren: Node[] = [];
    for (let child = this.root.firstChild; child !== null; child = child.nextSibling) {
      topChildren.push(child);
    }
    if (topChildren.length === 0) {
      this.dirtyUnits.clear();
      this.initialSeedDone = true;
      return [];
    }

    const selected = new Set<Node>();
    if (!this.initialSeedDone) {
      this.initialSeedDone = true;
      // 首次挂载仅逆向采集尾部覆盖近期窗口的最后数块，前序远古块仅标记已知（零读取、零扫描）
      let tailChars = 0;
      let tailCount = 0;
      let cutoff = topChildren.length;
      for (let i = topChildren.length - 1; i >= 0; i -= 1) {
        const child = topChildren[i]!;
        const unit = this.getOrCreateUnit(child);
        const text = this.readUnitText(unit);
        selected.add(child);
        this.knownChildren.add(child);
        tailChars += text.length;
        tailCount += 1;
        cutoff = i;
        if (tailCount >= 2 && tailChars >= FADE_HARD_RETENTION_LIMIT) {
          break;
        }
      }
      for (let i = 0; i < cutoff; i += 1) {
        this.knownChildren.add(topChildren[i]!);
      }
    } else {
      let sawNewChild = false;
      for (let i = 0; i < topChildren.length; i += 1) {
        const child = topChildren[i]!;
        if (!this.knownChildren.has(child)) {
          this.knownChildren.add(child);
          selected.add(child);
          sawNewChild = true;
          // 新块刚从前一块切分或换行诞生时，前紧邻块可能在同一提交内收缩或补齐末字（早于 MutationObserver 微任务）
          if (i > 0) selected.add(topChildren[i - 1]!);
        }
      }
      for (const dirty of this.dirtyUnits) {
        if (dirty !== this.root) selected.add(dirty);
      }
      selected.add(topChildren[topChildren.length - 1]!);
      if (sawNewChild && topChildren.length >= 2) {
        selected.add(topChildren[topChildren.length - 2]!);
      }
    }
    this.dirtyUnits.clear();

    const ordered: BlockUnitState[] = [];
    for (const child of topChildren) {
      if (selected.has(child)) {
        ordered.push(this.getOrCreateUnit(child));
      }
    }
    return ordered;
  }

  private prepareUnitDiff(
    unit: BlockUnitState,
    now: number,
    tailBudget: number,
    allowNewFade: boolean,
    incomingCarry: SplitCarryOver | null,
  ): {
    carryOut: SplitCarryOver | null;
    apply: (frameWindowMs: number, ordinalState: { index: number; total: number }) => void;
    newVisibleCount: number;
  } {
    const text = this.readUnitText(unit);
    let previous = unit.previous;
    let old = unit.characters;

    // 承接前紧邻块无损子切分（subSplitOversizedBlock）移交的后缀与在途字素，零重播淡入、零断墨
    if (
      incomingCarry !== null &&
      previous === "" &&
      old.length === 0 &&
      incomingCarry.suffix.length > 0 &&
      text.startsWith(incomingCarry.suffix)
    ) {
      previous = incomingCarry.suffix;
      old = incomingCarry.characters.map((item) => ({
        start: item.offsetStart,
        end: item.offsetEnd,
        born: item.born,
        range: item.range,
        bucket: item.bucket,
      }));
    }

    unit.previous = text;
    unit.characters = [];

    // 当前块发生前缀收缩（块内无损子切分剥离尾部成为下一兄弟块）：提取被剥离后缀与在途高亮移交下一块
    let carryOut: SplitCarryOver | null = null;
    if (
      this.usesBlockUnits &&
      previous.length > text.length &&
      text.length > 0 &&
      previous.startsWith(text)
    ) {
      const cut = text.length;
      const moved: SplitCarryOver["characters"] = [];
      const stayed: FadeCharacter[] = [];
      for (const ch of old) {
        if (ch.start >= cut) {
          moved.push({
            offsetStart: ch.start - cut,
            offsetEnd: ch.end - cut,
            born: ch.born,
            range: ch.range,
            bucket: ch.bucket,
          });
        } else if (ch.end <= cut) {
          stayed.push(ch);
        } else {
          if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
        }
      }
      carryOut = { suffix: previous.slice(cut), characters: moved };
      previous = text;
      old = stayed;
    }

    const segmenter = getGraphemeSegmenter();
    let appended = text.startsWith(previous);
    let prefix = appended ? previous.length : 0;
    let headShift = 0;
    let tailRewriteMap: Map<string, string> | null = null;

    if (!appended && previous.length > 0 && text.length > 0) {
      let lcp = 0;
      const minLen = Math.min(previous.length, text.length);
      while (lcp < minLen && previous[lcp] === text[lcp]) {
        lcp += 1;
      }

      if (!this.usesBlockUnits) {
        const shifted = detectExternalHeadShift(previous, text, lcp);
        if (shifted) {
          headShift = shifted.headShift;
          prefix = shifted.prefix;
          appended = true;
        }
      }

      if (!appended) {
        prefix = lcp;
        const oldTailLen = previous.length - lcp;
        const newTailLen = text.length - lcp;
        if (
          oldTailLen <= TAIL_REWRITE_OLD_MAX_CHARS &&
          newTailLen <= TAIL_REWRITE_NEW_MAX_CHARS
        ) {
          const oldTailSpans = segmentSliceGraphemes(previous.slice(lcp), lcp, segmenter);
          const newTailSpans = segmentSliceGraphemes(text.slice(lcp), lcp, segmenter);
          tailRewriteMap = alignRewrittenTailSpans(oldTailSpans, newTailSpans);
          appended = true;
        }
      }
    }

    const durationMs = this.currentDurationMs;
    const retainedBySpan = new Map<string, FadeCharacter>();
    const tailOldBySpan = new Map<string, FadeCharacter>();
    let oldestLiveStart = Infinity;

    for (const ch of old) {
      const remappedStart = ch.start - headShift;
      const remappedEnd = ch.end - headShift;
      if (remappedEnd <= 0 || remappedStart < 0) {
        if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
        continue;
      }
      if (headShift > 0) {
        ch.start = remappedStart;
        ch.end = remappedEnd;
      }
      const key = `${ch.start}:${ch.end}`;
      if (ch.end <= prefix) {
        if (now - ch.born < durationMs) {
          oldestLiveStart = Math.min(oldestLiveStart, ch.start);
        }
        retainedBySpan.set(key, ch);
      } else if (headShift === 0 && tailRewriteMap !== null) {
        if (now - ch.born < durationMs) {
          oldestLiveStart = Math.min(oldestLiveStart, prefix);
        }
        tailOldBySpan.set(key, ch);
      } else {
        if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
      }
    }

    const spans = collectTailGraphemeSpans(text, tailBudget, oldestLiveStart, segmenter);
    let newVisibleCount = 0;
    if (allowNewFade && appended) {
      for (let i = spans.length - 1; i >= 0; i -= 1) {
        const s = spans[i]!;
        if (s.start >= prefix && !isIgnorableSegment(s.segment)) {
          if (tailRewriteMap !== null && tailRewriteMap.has(`${s.start}:${s.end}`)) {
            continue;
          }
          newVisibleCount += 1;
        }
      }
    }

    const apply = (frameWindowMs: number, ordinalState: { index: number; total: number }): void => {
      const nodes = unit.nodes;
      const ineligible = unit.ineligiblePrefix;

      for (let i = spans.length - 1; i >= 0; i -= 1) {
        const { start, end: segEnd, segment } = spans[i]!;
        if (isIgnorableSegment(segment)) continue;
        const spanKey = `${start}:${segEnd}`;
        let existingChar: FadeCharacter | undefined;
        let matchedOldAlreadySettled = false;

        if (segEnd <= prefix) {
          existingChar = retainedBySpan.get(spanKey);
          if (existingChar) {
            retainedBySpan.delete(spanKey);
          }
        } else if (tailRewriteMap !== null) {
          const mappedOldKey = tailRewriteMap.get(spanKey);
          if (mappedOldKey !== undefined) {
            existingChar = tailOldBySpan.get(mappedOldKey);
            if (existingChar) {
              tailOldBySpan.delete(mappedOldKey);
            } else {
              matchedOldAlreadySettled = true;
            }
          }
        }

        let born: number | null = null;
        if (existingChar) {
          // 核心铁律：既有字素诞生时间戳严格不可变，绝不向后推移重置
          born = existingChar.born;
        } else if (!matchedOldAlreadySettled && allowNewFade && appended && start >= prefix) {
          const total = Math.max(1, ordinalState.total);
          const offsetFromTip = Math.max(0, total - 1 - ordinalState.index);
          born = total > 1 ? now - (frameWindowMs * offsetFromTip) / total : now;
          ordinalState.index += 1;
        }

        if (born === null || now - born >= durationMs) {
          if (existingChar && existingChar.bucket >= 0) {
            this.scheduler.highlights[existingChar.bucket]?.delete(existingChar.range);
          }
          continue;
        }

        const first = firstNodeEndingAfter(nodes, start);
        const last = lastNodeStartingBefore(nodes, segEnd);
        if (
          last >= first &&
          first < nodes.length &&
          nodes[last]!.end > start &&
          ineligible[last + 1] === ineligible[first]
        ) {
          const firstPart = nodes[first]!;
          const lastPart = nodes[last]!;
          if (firstPart.node && lastPart.node) {
            const range = existingChar?.range ?? this.root.ownerDocument.createRange();
            const startOffset = start - firstPart.start;
            const endOffset = segEnd - lastPart.start;
            let rangeMutated = false;
            if (range.startContainer !== firstPart.node || range.startOffset !== startOffset) {
              range.setStart(firstPart.node, startOffset);
              rangeMutated = true;
            }
            if (range.endContainer !== lastPart.node || range.endOffset !== endOffset) {
              range.setEnd(lastPart.node, endOffset);
              rangeMutated = true;
            }
            if (existingChar) {
              existingChar.start = start;
              existingChar.end = segEnd;
              if (rangeMutated && existingChar.bucket >= 0) {
                this.scheduler.highlights[existingChar.bucket]?.delete(range);
                existingChar.bucket = -1;
              }
              unit.characters.push(existingChar);
            } else {
              unit.characters.push({ start, end: segEnd, born, range, bucket: -1 });
            }
          } else if (existingChar && existingChar.bucket >= 0) {
            this.scheduler.highlights[existingChar.bucket]?.delete(existingChar.range);
          }
        } else if (existingChar && existingChar.bucket >= 0) {
          this.scheduler.highlights[existingChar.bucket]?.delete(existingChar.range);
        }
      }

      for (const stale of retainedBySpan.values()) {
        if (stale.bucket >= 0) this.scheduler.highlights[stale.bucket]?.delete(stale.range);
      }
      for (const stale of tailOldBySpan.values()) {
        if (stale.bucket >= 0) this.scheduler.highlights[stale.bucket]?.delete(stale.range);
      }

      if (unit.characters.length > 0) {
        this.liveUnits.add(unit);
      } else {
        this.liveUnits.delete(unit);
      }
    };

    return { carryOut, apply, newVisibleCount };
  }

  private seedAllCurrentUnitsAsSettled(): void {
    if (!this.usesBlockUnits) {
      const unit = this.getOrCreateUnit(this.root);
      unit.previous = this.readUnitText(unit);
      this.clearUnitRanges(unit);
      return;
    }
    this.initialSeedDone = true;
    this.dirtyUnits.clear();
    const topChildren: Node[] = [];
    for (let child = this.root.firstChild; child !== null; child = child.nextSibling) {
      topChildren.push(child);
      this.knownChildren.add(child);
    }
    for (let i = Math.max(0, topChildren.length - 3); i < topChildren.length; i += 1) {
      const unit = this.getOrCreateUnit(topChildren[i]!);
      unit.previous = this.readUnitText(unit);
      this.clearUnitRanges(unit);
    }
  }

  private reconcile(): void {
    if (this.disposed) return;
    this.flushPendingMutations();
    const maxSpanChars = this.resolveRootMaxSpanChars();
    const tailSize = computeFadeTailSize(this.speedCps, maxSpanChars);
    const domChanged = this.domRevision !== this.reconciledRevision;
    const paramsChanged =
      this.enabled !== this.reconciledEnabled ||
      this.active !== this.reconciledActive ||
      (tailSize !== this.reconciledTailSize && this.hasAnyLiveCharacters());
    if (!domChanged && !paramsChanged) return;

    const wasActive = this.reconciledActive;
    this.reconciledRevision = this.domRevision;
    this.reconciledEnabled = this.enabled;
    this.reconciledActive = this.active;
    this.reconciledTailSize = tailSize;
    const allowNewFade = this.active || wasActive;

    const isHidden = this.root.ownerDocument?.visibilityState === "hidden";
    if (isHidden) {
      this.needsReseedAfterHide = true;
      this.clearAllRanges();
      this.clearFadeScope(true);
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      if (!this.active) {
        this.dispose();
        this.notifyIdleDispose();
      }
      return;
    }

    if (this.needsReseedAfterHide) {
      this.needsReseedAfterHide = false;
      this.seedAllCurrentUnitsAsSettled();
      this.clearAllRanges();
      this.clearFadeScope(true);
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      if (!this.active) {
        this.dispose();
        this.notifyIdleDispose();
      }
      return;
    }

    if (!this.enabled) {
      this.seedAllCurrentUnitsAsSettled();
      this.clearAllRanges();
      this.clearFadeScope(true);
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      if (!this.active) {
        this.dispose();
        this.notifyIdleDispose();
      }
      return;
    }

    this.updateSmoothDuration(maxSpanChars);
    const now = this.scheduler.window.performance.now();
    const units = this.collectBlocksToReconcile();

    // 从最末尾块向前分配新增字素预算，确保多块同帧挂载时仅在最底部笔尖窗口内淡入
    const perUnitBudgets = new Array<number>(units.length).fill(0);
    let remainingBudget = tailSize;
    for (let i = units.length - 1; i >= 0; i -= 1) {
      perUnitBudgets[i] = remainingBudget;
      if (remainingBudget > 0) {
        const len = this.readUnitText(units[i]!).length;
        remainingBudget = Math.max(0, remainingBudget - len);
      }
    }

    const prepared: Array<ReturnType<StreamFadeController["prepareUnitDiff"]>> = [];
    let splitCarry: SplitCarryOver | null = null;
    let totalNewVisible = 0;
    for (let i = 0; i < units.length; i += 1) {
      const res = this.prepareUnitDiff(
        units[i]!,
        now,
        perUnitBudgets[i]!,
        allowNewFade,
        splitCarry,
      );
      prepared.push(res);
      splitCarry = res.carryOut;
      totalNewVisible += res.newVisibleCount;
    }
    if (splitCarry) {
      for (const orphan of splitCarry.characters) {
        if (orphan.bucket >= 0) this.scheduler.highlights[orphan.bucket]?.delete(orphan.range);
      }
    }

    const sinceLastAppendMs =
      this.lastAppendAt !== null
        ? Math.max(0, now - this.lastAppendAt)
        : Math.min(INTERFRAME_SPREAD_CAP_MS, totalNewVisible * 2.5);
    const frameWindowMs =
      totalNewVisible > 1 ? Math.min(INTERFRAME_SPREAD_CAP_MS, sinceLastAppendMs * 0.92) : 0;
    if (totalNewVisible > 0) {
      this.lastAppendAt = now;
    }

    const ordinalState = { index: 0, total: totalNewVisible };
    for (let i = 0; i < prepared.length; i += 1) {
      prepared[i]!.apply(frameWindowMs, ordinalState);
    }

    if (this.paint(now)) {
      this.scheduler.pending.add(this);
      armScheduler(this.scheduler);
    } else {
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      if (!this.active) {
        this.dispose();
        this.notifyIdleDispose();
      }
    }
  }

  paint(now: number): boolean {
    const durationMs = this.currentDurationMs;
    const rootConnected = this.root.isConnected;

    for (const unit of [...this.liveUnits]) {
      unit.characters = unit.characters.filter((ch) => {
        const progress = (now - ch.born) / durationMs;
        if (
          progress >= 1 ||
          !rootConnected ||
          !this.root.contains(ch.range.startContainer) ||
          !this.root.contains(ch.range.endContainer)
        ) {
          if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
          return false;
        }
        const eased = reverseLogFadeProgress(progress);
        const bucket = Math.min(FADE_STEPS - 1, Math.max(0, Math.round(eased * (FADE_STEPS - 1))));
        if (bucket !== ch.bucket) {
          if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
          this.scheduler.highlights[bucket]!.add(ch.range);
          ch.bucket = bucket;
        }
        return true;
      });

      if (unit.characters.length === 0) {
        this.liveUnits.delete(unit);
      }
    }

    this.syncFadeScopeTargets();

    if (this.liveUnits.size === 0 && !this.active) {
      this.dispose();
      this.notifyIdleDispose();
    }
    return this.liveUnits.size > 0;
  }

  private stopIfIdle(): void {
    if (this.scheduler.pending.size !== 0 || this.scheduler.unsubscribeTask === null) return;
    const unsub = this.scheduler.unsubscribeTask;
    this.scheduler.unsubscribeTask = null;
    unsub();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observer.disconnect();
    if (
      this.onVisibilityChange &&
      typeof this.root.ownerDocument?.removeEventListener === "function"
    ) {
      this.root.ownerDocument.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.clearAllRanges();
    this.clearFadeScope(true);
    this.dirtyUnits.clear();
    this.liveUnits.clear();
    this.rootFallbackUnit = null;
    this.scheduler.pending.delete(this);
    this.scheduler.clients.delete(this);
    this.stopIfIdle();

    if (this.scheduler.clients.size === 0) {
      for (let i = 0; i < this.scheduler.highlights.length; i += 1) {
        const name = `${HIGHLIGHT_PREFIX}${i}`;
        if (this.scheduler.registry.get(name) === this.scheduler.highlights[i]) {
          this.scheduler.registry.delete(name);
        }
      }
      this.scheduler.unwatchAppearance();
      documentSchedulers.delete(this.root.ownerDocument);
    }
  }
}

/**
 * 在活动尾部容器上启用零 DOM 32 档反向对数跨行舒缓墨水晕开。
 * 历史消息（active=false）零分配、零 Observer、零 rAF 占用；
 * 流结束（active: true → false）后允许最后一批尾部字素自然落墨再彻底回收。
 */
export function useStreamLogarithmicFade(
  rootRef: React.RefObject<HTMLElement | null>,
  active: boolean,
  speedCpsRef?: React.MutableRefObject<number>,
): void {
  const timelineActive = useTimelineActive();
  const effectiveActive = active && timelineActive;
  const controllerRef = React.useRef<StreamFadeController | null>(null);
  const hadStaticContentRef = React.useRef(false);

  React.useLayoutEffect(() => {
    return () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
      hadStaticContentRef.current = false;
    };
  }, [rootRef]);

  React.useLayoutEffect(() => {
    const root = rootRef.current;
    if (!effectiveActive && controllerRef.current === null) {
      if (!hadStaticContentRef.current && root !== null && (root.textContent?.length ?? 0) > 0) {
        hadStaticContentRef.current = true;
      }
      return;
    }

    const enabled = timelineActive && typeof window !== "undefined" && !prefersReducedMotion();

    if (!enabled) {
      if (controllerRef.current) {
        controllerRef.current.dispose();
        controllerRef.current = null;
      }
      if (!hadStaticContentRef.current && root !== null && (root.textContent?.length ?? 0) > 0) {
        hadStaticContentRef.current = true;
      }
      return;
    }

    if (controllerRef.current === null && root !== null && effectiveActive) {
      controllerRef.current = StreamFadeController.create(root, () => {
        controllerRef.current = null;
      });
      if (hadStaticContentRef.current) {
        controllerRef.current?.update(false, false);
      }
    }

    controllerRef.current?.update(enabled, effectiveActive, speedCpsRef?.current ?? 100);
    if (!hadStaticContentRef.current && root !== null && (root.textContent?.length ?? 0) > 0) {
      hadStaticContentRef.current = true;
    }
  });
}
