/**
 * Layer 3A: 零 DOM 32 档跨行舒缓墨水晕开（基于 W3C CSS Custom Highlight API）。
 *
 * 核心特征：
 * 1. 0 新增 DOM <span>，仅在活动尾部 liveTailRef（.rk-markdown-live-tail 容器）上维护原生 Range，
 *    绝不撕裂拖拽划选，也不触发 Windows WebView2 ClearType 字体粗细跳变（零 filter: blur()）；
 * 2. 32 档反向对数凸型墨水阶梯（3.5% 轻雾起笔 → 50% 时间约 32.5% 通透浅影 → 97% 沉稳落墨，基础 420ms），
 *    中高速流下自然形成跨 2~3 行的舒缓显影波前，消除光标尾部的局促追赶感；
 * 3. 同帧新入多字素采用帧间隔内严格单调亚帧插值（≤16ms），零跨帧明暗斑马纹、不透支显影寿命；
 * 4. 速度自适应时长（<=900 cps 保持 420ms，超高速平滑收束至 >=180ms）+ 512 字素窗口 + 640 在途保活不断尾；
 * 5. 增量 TextNodeEntry[] + ineligiblePrefix 前缀和 + 二分定位 + MutationObserver 脏检查；
 * 6. 主题色自动同步与用完即撤（characters 归零立即清除内联 --rk-stream-ink）；
 * 7. 双轨 prefersReducedMotion / 低帧率 isLowFps / 不支持 CSS.highlights 时零开销降级。
 */

import * as React from "react";
import { prefersReducedMotion } from "~/lib/motion";
import {
  getStreamFrameCoordinator,
  type FrameTask,
  type StreamFrameCoordinator,
} from "~/lib/stream-frame-coordinator";
import { getGraphemeSegmenter } from "~/lib/stream-reveal-engine";

export const FADE_DURATION_MS = 420;
export const FADE_MIN_DURATION_MS = 180;
export const FADE_MAX_SPAN_CHARS = 380;
export const FADE_COMPACT_MAX_SPAN_CHARS = 150;
export const FADE_MIN_NARROW_SPAN_CHARS = 110;
const FADE_REFERENCE_COLUMN_WIDTH_PX = 720;
export const FADE_STEPS = 32;
const FADE_LOG_K = 5;
const FADE_MIN_TAIL_SIZE = 32;
export const FADE_MAX_TAIL_SIZE = 512;
const FADE_HARD_RETENTION_LIMIT = 640;
const INTERFRAME_SPREAD_CAP_MS = 16;
const HIGHLIGHT_PREFIX = "rk-stream-fade-";
const SCOPE_CLASS = "rk-stream-fade-scope";
const INK_PROPERTY = "--rk-stream-ink";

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
 * 前半程长时间保持通透浅灰阴影（p=0.5 时仅 ~30.1%），后半程从容沉稳落墨至 1，
 * 贴合人眼对深色对比度的韦伯-费希纳对数感知，拉出跨行的舒缓阅读过渡带。
 */
export function reverseLogFadeProgress(progress: number): number {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 1;
  return 1 - Math.log1p(FADE_LOG_K * (1 - p)) / Math.log1p(FADE_LOG_K);
}

/**
 * 按容器实测列宽与紧凑预览态解析最大在途显影字素跨度：
 * - 标准宽列（>=720px 或无实测宽度）维持 380 字素（~3.5~4 行舒缓阅读波前）；
 * - 工作区分栏 / 右侧工作台开启后的窄列按列宽等比收束（保底 110 字素），防止窄列中阴影拖尾淹没半屏；
 * - 思维链 96px 紧凑预览小窗（compact=true）收束至 <=150 字素（~2.2 行），确保小窗上半部始终实墨清晰可读。
 */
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

/**
 * 速度与列宽双重自适应显影时长：
 * - 常规与中高速流保持完整 420ms 舒缓跨行显影；
 * - 超极速流或窄分栏/紧凑预览窗按 maxSpanChars 平滑收束时长至 >=180ms，自然约束视觉行数而不硬截断跳黑。
 */
export function computeFadeDurationMs(
  speedCps: number,
  maxSpanChars = FADE_MAX_SPAN_CHARS,
): number {
  const speed = Number.isFinite(speedCps) ? Math.max(0, speedCps) : 0;
  if (speed <= 0) return FADE_DURATION_MS;
  const safeSpan = Number.isFinite(maxSpanChars) && maxSpanChars > 0 ? maxSpanChars : FADE_MAX_SPAN_CHARS;
  const spanBoundedMs = (safeSpan * 1000) / speed;
  return Math.round(
    Math.min(FADE_DURATION_MS, Math.max(FADE_MIN_DURATION_MS, spanBoundedMs)),
  );
}

/** 速度自适应尾部窗：按自适应显影时长完整覆盖在途字素，低速保底 32 字素，高速上限 512 字素。 */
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
  born: number;
  duration: number;
  range: Range;
  bucket: number;
}

interface TextNodeEntry {
  /** null 表示已被 O(1) 剪枝跳过的整棵排除子树（代码块、表格、公式等）边界哨兵。 */
  node: Text | null;
  start: number;
  end: number;
  eligible: boolean;
}

const EXCLUDED_SUBTREE_SENTINEL = "\uFFFC";

interface PreservedStyle {
  value: string;
  priority: string;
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

function attributeActuallyChanged(record: MutationRecord): boolean {
  const attr = record.attributeName;
  if (attr === null) return true;
  return record.oldValue !== (record.target as Element).getAttribute(attr);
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
      if (scheduler.coordinator.isLowFps) {
        for (const client of [...scheduler.pending]) {
          client.clearActiveFade();
          scheduler.pending.delete(client);
        }
      } else {
        for (const client of [...scheduler.pending]) {
          if (!client.paint(now)) {
            scheduler.pending.delete(client);
          }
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
  private previous = "";
  private characters: FadeCharacter[] = [];
  private enabled = false;
  private active = false;
  private speedCps = 100;
  private lastAppendAt: number | null = null;
  private disposed = false;
  private readonly observer: MutationObserver;
  private resizeObserver: ResizeObserver | null = null;
  private cachedColumnWidthPx: number | undefined;
  private nodes: TextNodeEntry[] = [];
  private ineligiblePrefix: number[] = [0];
  private excludedElements = new WeakMap<Element, { parent: Element | null; excluded: boolean }>();
  private ownExcluded = new WeakMap<Element, boolean>();
  private domRevision = 0;
  private structureRevision = 0;
  private scannedStructureRevision = -1;
  private reconciledRevision = -1;
  private reconciledEnabled = false;
  private reconciledActive = false;
  private reconciledTailSize = 0;
  private rootInkSet = false;
  private originalRootInk: PreservedStyle | null = null;
  private idleNotified = false;
  private needsReseedAfterHide = false;
  private readonly onVisibilityChange: (() => void) | null = null;

  private constructor(
    private readonly root: HTMLElement,
    private readonly scheduler: DocumentHighlightScheduler,
    private readonly onIdleDispose?: () => void,
  ) {
    scheduler.clients.add(this);
    // 仅在构造时读一次初始列宽，后续由 ResizeObserver 异步刷新，杜绝 reconcile() 内读 clientWidth 触发每帧强制同步重排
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
    if (this.disposed || !this.rootInkSet) return;
    this.restoreInkColor();
    this.domRevision += 1;
    this.reconcile();
  }

  private notifyIdleDispose(): void {
    if (this.idleNotified) return;
    this.idleNotified = true;
    this.onIdleDispose?.();
  }

  clearActiveFade(): void {
    this.clearRanges();
    this.root.classList.remove(SCOPE_CLASS);
    this.restoreInkColor();
    if (!this.active) {
      this.dispose();
      this.notifyIdleDispose();
    }
  }

  private isInsideExcludedContainer(node: Node | null): boolean {
    if (!node || node === this.root) return false;
    const el =
      (node as { nodeType?: number }).nodeType === 1
        ? (node as Element)
        : (node as { parentElement?: Element | null }).parentElement ?? null;
    if (!el || el === this.root) return false;
    return this.isElementExcluded(el);
  }

  private onDomMutation(records: MutationRecord[]): void {
    let changed = false;
    let exclusionMoved = false;
    for (const record of records) {
      if (record.type === "childList") {
        // 代码块（Shiki 逐帧增删 token span）、表格（逐帧增行/改单元格）、公式等已排除容器内部变更
        // 绝不影响可淡入散文节点，O(1) 直接忽略，避免每帧触发全量子树扫描与重排。
        if (!exclusionMoved && this.isInsideExcludedContainer(record.target)) {
          continue;
        }
        this.structureRevision += 1;
        changed = true;
        continue;
      }
      if (record.type === "characterData") {
        if (!exclusionMoved && this.isInsideExcludedContainer(record.target)) {
          continue;
        }
        changed = true;
        continue;
      }
      // 忽略本控制器在 root 自身增删 SCOPE_CLASS 产生的 class 变更，避免误清缓存并重入扫描
      if (record.target === this.root) continue;
      if (!attributeActuallyChanged(record)) continue;
      // 祖先已被排除时，其后代元素（如代码块内按钮/折叠层）属性变化不会解除排除状态
      const parentEl = (record.target as { parentElement?: Element | null }).parentElement ?? null;
      if (!exclusionMoved && parentEl !== null && parentEl !== this.root && this.isElementExcluded(parentEl)) {
        continue;
      }
      exclusionMoved = true;
      this.excludedElements = new WeakMap();
      this.ownExcluded = new WeakMap();
      this.structureRevision += 1;
      changed = true;
    }
    if (!changed) return;
    this.domRevision += 1;
    this.reconcile();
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

  private walkEligibleNodes(container: Node, out: TextNodeEntry[]): void {
    for (let child = container.firstChild; child !== null; child = child.nextSibling) {
      const nodeType = (child as { nodeType?: number }).nodeType;
      if (nodeType === 3) {
        out.push({ node: child as Text, start: 0, end: 0, eligible: true });
      } else if (nodeType === 1) {
        const el = child as Element;
        if (this.isElementOwnExcluded(el)) {
          this.excludedElements.set(el, { parent: el.parentElement, excluded: true });
          out.push({ node: null, start: 0, end: 0, eligible: false });
          continue;
        }
        this.excludedElements.set(el, { parent: el.parentElement, excluded: false });
        this.walkEligibleNodes(el, out);
      }
    }
  }

  private scanNodes(): void {
    this.excludedElements = new WeakMap();
    const nodes: TextNodeEntry[] = [];
    if ("firstChild" in (this.root as unknown as Record<string, unknown>)) {
      // 真实 DOM 快速路径：遇到代码块/表格/公式等排除元素直接整棵子树剪枝跳过，
      // 不再遍历成百上千个 Shiki token span 与表格单元格文本节点。
      this.walkEligibleNodes(this.root, nodes);
    } else {
      // 兼容仅实现 createTreeWalker 的极简测试替身
      const walker = this.root.ownerDocument.createTreeWalker(this.root, 4);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node as Text;
        const parent = text.parentElement;
        const eligible = parent !== null && !this.isElementExcluded(parent);
        nodes.push({ node: text, start: 0, end: 0, eligible });
      }
    }
    this.nodes = nodes;
    this.scannedStructureRevision = this.structureRevision;
  }

  private readText(): string {
    if (this.scannedStructureRevision !== this.structureRevision) {
      this.scanNodes();
    } else {
      for (const entry of this.nodes) {
        if (entry.node !== null && !this.root.contains(entry.node)) {
          this.scanNodes();
          break;
        }
      }
    }
    const nodes = this.nodes;
    const prefix = this.ineligiblePrefix;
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

  private firstNodeEndingAfter(offset: number): number {
    let low = 0;
    let high = this.nodes.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.nodes[mid]!.end > offset) high = mid;
      else low = mid + 1;
    }
    return low;
  }

  private lastNodeStartingBefore(offset: number): number {
    let low = -1;
    let high = this.nodes.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.nodes[mid]!.start < offset) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  private clearRanges(): void {
    for (const ch of this.characters) {
      if (ch.bucket >= 0) this.scheduler.highlights[ch.bucket]?.delete(ch.range);
    }
    this.characters = [];
  }

  private ensureInkColor(): void {
    if (this.rootInkSet) return;
    // 优先读取外层 .markdown 的计算墨色，避免受尾部容器自身样式干扰
    const colorTarget = this.root.parentElement ?? this.root;
    const computedColor = this.scheduler.window.getComputedStyle(colorTarget).color || "currentColor";
    this.originalRootInk = {
      value: this.root.style.getPropertyValue(INK_PROPERTY),
      priority: this.root.style.getPropertyPriority(INK_PROPERTY),
    };
    this.root.style.setProperty(INK_PROPERTY, computedColor);
    this.rootInkSet = true;
  }

  private restoreInkColor(): void {
    if (!this.rootInkSet) return;
    if (this.originalRootInk && this.originalRootInk.value !== "") {
      this.root.style.setProperty(
        INK_PROPERTY,
        this.originalRootInk.value,
        this.originalRootInk.priority,
      );
    } else {
      this.root.style.removeProperty(INK_PROPERTY);
    }
    this.originalRootInk = null;
    this.rootInkSet = false;
  }

  private resolveRootMaxSpanChars(): number {
    const columnWidthPx = this.cachedColumnWidthPx;
    const parentClassList = (this.root.parentElement as { classList?: { contains?: (cls: string) => boolean } } | null)
      ?.classList;
    const compact = Boolean(parentClassList?.contains?.("reasoning-markdown"));
    return resolveFadeMaxSpanChars(columnWidthPx, compact);
  }

  private reconcile(): void {
    if (this.disposed) return;
    const maxSpanChars = this.resolveRootMaxSpanChars();
    const tailSize = computeFadeTailSize(this.speedCps, maxSpanChars);
    const domChanged = this.domRevision !== this.reconciledRevision;
    const paramsChanged =
      this.enabled !== this.reconciledEnabled ||
      this.active !== this.reconciledActive ||
      (tailSize !== this.reconciledTailSize && this.characters.length > 0);
    if (!domChanged && !paramsChanged) return;

    this.reconciledRevision = this.domRevision;
    this.reconciledEnabled = this.enabled;
    this.reconciledActive = this.active;
    this.reconciledTailSize = tailSize;

    const isHidden = this.root.ownerDocument?.visibilityState === "hidden";
    if (isHidden) {
      this.needsReseedAfterHide = true;
      this.clearRanges();
      this.root.classList.remove(SCOPE_CLASS);
      this.restoreInkColor();
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      return;
    }

    if (this.needsReseedAfterHide) {
      this.needsReseedAfterHide = false;
      this.previous = this.readText();
      this.clearRanges();
      this.root.classList.remove(SCOPE_CLASS);
      this.restoreInkColor();
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      return;
    }

    const text = this.readText();
    const previous = this.previous;
    this.previous = text;
    const old = this.characters;

    if (!this.enabled || this.scheduler.coordinator.isLowFps) {
      this.clearRanges();
      this.root.classList.remove(SCOPE_CLASS);
      this.restoreInkColor();
      this.scheduler.pending.delete(this);
      this.stopIfIdle();
      return;
    }

    this.characters = [];

    const now = this.scheduler.window.performance.now();
    const charDuration = computeFadeDurationMs(this.speedCps, maxSpanChars);
    let appended = text.startsWith(previous);
    let prefix = appended ? previous.length : 0;
    let headShift = 0;

    if (!appended && previous.length > 0 && text.length > 0) {
      // 处理 frozenPrefix 块晋升导致的头部截断：从右往左优先匹配最小正位移（最大重叠后缀），
      // 防止包含 >=48 字重复行/段落时误选偏左锚点把已落墨旧文重新淡入
      const anchorLen = Math.min(48, previous.length - 1, text.length);
      if (anchorLen > 0) {
        const anchor = previous.slice(previous.length - anchorLen);
        let searchFrom = Math.min(text.length - anchorLen, previous.length - anchorLen - 1);
        while (searchFrom >= 0) {
          const anchorPos = text.lastIndexOf(anchor, searchFrom);
          if (anchorPos < 0) break;
          const candidateShift = previous.length - anchorLen - anchorPos;
          if (candidateShift > 0 && text.startsWith(previous.slice(candidateShift))) {
            headShift = candidateShift;
            prefix = previous.length - headShift;
            appended = true;
            break;
          }
          searchFrom = anchorPos - 1;
        }
      }
      // 重组件（代码块/表格，折叠为单字符 \uFFFC 哨兵）紧接不足 48 字新散文晋升时，
      // 上方 anchorLen 可能跨越 \uFFFC 哨兵而失配；按末哨兵后的散文后缀与短重叠后缀补匹配，
      // 确保新散文既有在途淡入不瞬时跳黑、新追加字符照常淡入。
      if (!appended) {
        const lastSentinel = previous.lastIndexOf(EXCLUDED_SUBTREE_SENTINEL);
        if (lastSentinel >= 0 && lastSentinel + 1 < previous.length) {
          const afterSentinel = previous.slice(lastSentinel + 1);
          if (text.startsWith(afterSentinel)) {
            headShift = lastSentinel + 1;
            prefix = afterSentinel.length;
            appended = true;
          }
        }
      }
      if (!appended) {
        const maxShortOverlap = Math.min(47, previous.length - 1, text.length);
        for (let overlap = maxShortOverlap; overlap >= 1; overlap -= 1) {
          const candidateShift = previous.length - overlap;
          if (text.startsWith(previous.slice(candidateShift))) {
            headShift = candidateShift;
            prefix = overlap;
            appended = true;
            break;
          }
        }
      }
      if (!appended) {
        while (prefix < previous.length && prefix < text.length && previous[prefix] === text[prefix]) {
          prefix += 1;
        }
      }
    }

    const retainedBySpan = new Map<string, FadeCharacter>();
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
      if (now - ch.born < ch.duration && ch.end <= prefix) {
        oldestLiveStart = Math.min(oldestLiveStart, ch.start);
      }
      retainedBySpan.set(`${ch.start}:${ch.end}`, ch);
    }

    const windowStart = Math.max(
      0,
      Math.min(
        text.length - FADE_HARD_RETENTION_LIMIT * 2,
        oldestLiveStart < Infinity ? oldestLiveStart : text.length,
      ),
    );
    const tailText = windowStart > 0 ? text.slice(windowStart) : text;
    const segmenter = getGraphemeSegmenter();

    // 收集本帧窗口内的尾部字素段：新增字素上限 FADE_MAX_TAIL_SIZE，已在途字素保活至 FADE_HARD_RETENTION_LIMIT 不断尾
    const spans: Array<{ start: number; end: number; segment: string }> = [];
    let end = text.length;
    if (segmenter) {
      const segments = segmenter.segment(tailText);
      if (typeof segments.containing === "function") {
        for (
          let count = 0;
          end > 0 &&
          ((count < tailSize && count < FADE_MAX_TAIL_SIZE) ||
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
          const withinNewWindow = spans.length < tailSize && spans.length < FADE_MAX_TAIL_SIZE;
          if (!withinNewWindow && segEnd <= oldestLiveStart) break;
          spans.push({ start, end: segEnd, segment: seg.segment });
        }
      }
    } else {
      for (
        let count = 0;
        end > 0 &&
        ((count < tailSize && count < FADE_MAX_TAIL_SIZE) ||
          (end > oldestLiveStart && count < FADE_HARD_RETENTION_LIMIT));
        count += 1
      ) {
        const start = end - 1;
        spans.push({ start, end, segment: text[start]! });
        end = start;
      }
    }

    // 统计本帧新增的非空白字素总数，在上一帧与本帧间隔内（≤16ms）做严格单调亚帧均匀插值：
    // 既让同帧多字呈现出细腻笔尖梯度，又保证跨帧诞生时间严格递增（绝不早于上一帧末尾字素产生斑马纹，也不透支显影时长）
    const newStartBoundary = prefix;
    let newVisibleCount = 0;
    if (this.active && appended) {
      for (const s of spans) {
        if (s.start >= newStartBoundary && s.segment.trim() !== "") {
          newVisibleCount += 1;
        }
      }
    }
    const sinceLastAppendMs =
      this.lastAppendAt !== null
        ? Math.max(0, now - this.lastAppendAt)
        : Math.min(INTERFRAME_SPREAD_CAP_MS, newVisibleCount * 2.5);
    const frameWindowMs =
      newVisibleCount > 1
        ? Math.min(INTERFRAME_SPREAD_CAP_MS, sinceLastAppendMs * 0.92)
        : 0;
    if (newVisibleCount > 0) {
      this.lastAppendAt = now;
    }

    // 按从左到右顺序处理：跨帧与帧内 born 严格单调递增，最末笔尖字素最通透（3.5% 起墨）
    let newOrdinal = 0;
    const nodes = this.nodes;
    const ineligible = this.ineligiblePrefix;

    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const { start, end: segEnd, segment } = spans[i]!;
      if (segment.trim() === "") continue;
      const spanKey = `${start}:${segEnd}`;
      const retained = segEnd <= prefix ? retainedBySpan.get(spanKey) : undefined;

      let born: number | null = null;
      let duration = charDuration;
      if (retained) {
        born = retained.born;
        duration = retained.duration;
      } else if (this.active && appended && start >= newStartBoundary) {
        const offsetFromTip = newVisibleCount - 1 - newOrdinal;
        born =
          newVisibleCount > 1
            ? now - (frameWindowMs * offsetFromTip) / newVisibleCount
            : now;
        newOrdinal += 1;
      }

      if (born === null || now - born >= duration) continue;

      const first = this.firstNodeEndingAfter(start);
      const last = this.lastNodeStartingBefore(segEnd);
      if (
        last >= first &&
        first < nodes.length &&
        nodes[last]!.end > start &&
        ineligible[last + 1] === ineligible[first]
      ) {
        const firstPart = nodes[first]!;
        const lastPart = nodes[last]!;
        if (firstPart.node && lastPart.node) {
          const range = retained?.range ?? this.root.ownerDocument.createRange();
          const startOffset = start - firstPart.start;
          const endOffset = segEnd - lastPart.start;
          if (range.startContainer !== firstPart.node || range.startOffset !== startOffset) {
            range.setStart(firstPart.node, startOffset);
          }
          if (range.endContainer !== lastPart.node || range.endOffset !== endOffset) {
            range.setEnd(lastPart.node, endOffset);
          }
          if (retained) {
            retainedBySpan.delete(spanKey);
            this.characters.push(retained);
          } else {
            this.characters.push({ start, end: segEnd, born, duration, range, bucket: -1 });
          }
        }
      }
    }

    for (const stale of retainedBySpan.values()) {
      if (stale.bucket >= 0) this.scheduler.highlights[stale.bucket]?.delete(stale.range);
    }

    if (this.characters.length > 0) {
      this.root.classList.add(SCOPE_CLASS);
      this.ensureInkColor();
    } else {
      this.root.classList.remove(SCOPE_CLASS);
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
    this.characters = this.characters.filter((ch) => {
      const progress = (now - ch.born) / ch.duration;
      if (
        progress >= 1 ||
        !this.root.isConnected ||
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

    if (this.characters.length === 0) {
      this.root.classList.remove(SCOPE_CLASS);
      this.restoreInkColor();
      if (!this.active) {
        this.dispose();
        this.notifyIdleDispose();
      }
    }
    return this.characters.length > 0;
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
    if (this.onVisibilityChange && typeof this.root.ownerDocument?.removeEventListener === "function") {
      this.root.ownerDocument.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.clearRanges();
    this.restoreInkColor();
    this.nodes = [];
    this.scannedStructureRevision = -1;
    this.root.classList.remove(SCOPE_CLASS);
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
  const controllerRef = React.useRef<StreamFadeController | null>(null);
  const committedRef = React.useRef(false);

  React.useLayoutEffect(() => {
    return () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
      committedRef.current = false;
    };
  }, [rootRef]);

  React.useLayoutEffect(() => {
    // 静态历史消息零开销短路：无控制器且非流式时不触发 matchMedia 或 DOM 扫描
    if (!active && controllerRef.current === null) {
      committedRef.current = true;
      return;
    }

    const enabled = typeof window !== "undefined" && !prefersReducedMotion();
    const root = rootRef.current;

    if (!enabled) {
      if (controllerRef.current) {
        controllerRef.current.dispose();
        controllerRef.current = null;
      }
      committedRef.current = true;
      return;
    }

    if (controllerRef.current === null && root !== null && active) {
      controllerRef.current = StreamFadeController.create(root, () => {
        controllerRef.current = null;
      });
      // 若在消息渲染中途启用，先以当前可读文本种子化，避免对已读文字重播淡入
      if (committedRef.current) {
        controllerRef.current?.update(false, false);
      }
    }

    controllerRef.current?.update(enabled, active, speedCpsRef?.current ?? 100);
    committedRef.current = true;
  });
}
