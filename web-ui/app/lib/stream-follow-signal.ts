/**
 * StreamFollowSignal — 流式吐字引擎与滚动域提词器之间的零渲染共享信令总线。
 *
 * 1. 文本流揭示层写入当前已揭示字符数（units）、实时速率（speedCps）、活跃态与推进时间戳；
 * 2. 滚动跟随层注册自身滚动容器（registerStreamFollowScroller），按「最近已溢出滚动容器优先」
 *    原则选取归属自己的文档序最底部活跃信源，并回写闭环背压倍率（revealScale）：
 *    - 思维链预览框前 1~5 行未溢出时由外层主时间线接管；
 *    - 溢出 max-h-24 后自动切换由内层预览框独占，外层平滑落底不互相覆盖背压；
 *    - 点开为 Expanded（无内层溢出）时无缝交还外层主时间线。
 * 3. 提供嵌套滚动容器手势判定（isEventConsumedByNestedScroller），防止用户在思维链/终端
 *    小窗内向上回看时误将外层主对话解钉。
 */

export interface StreamFollowSignal {
  units: number;
  speedCps: number;
  active: boolean;
  revealScale: number;
  lastAdvanceAt: number;
  /** 当前活动末尾块是否为代码块/表格等离散行高重组件（保护散文折行相位模型不被污染）。 */
  inNonProseBlock?: boolean;
}

interface FollowSourceEntry {
  readonly el: Element;
  readonly signal: StreamFollowSignal;
}

const activeSources = new Set<FollowSourceEntry>();
const activeScrollers = new Set<HTMLElement>();

export function createStreamFollowSignal(): StreamFollowSignal {
  return {
    units: 0,
    speedCps: 60,
    active: false,
    revealScale: 1,
    lastAdvanceAt: 0,
    inNonProseBlock: false,
  };
}

export function registerStreamFollowSource(
  el: Element,
  signal: StreamFollowSignal,
): () => void {
  const entry: FollowSourceEntry = { el, signal };
  activeSources.add(entry);
  return () => {
    activeSources.delete(entry);
  };
}

export function registerStreamFollowScroller(scroller: HTMLElement): () => void {
  activeScrollers.add(scroller);
  return () => {
    activeScrollers.delete(scroller);
  };
}

function isOwnedByNestedOverflowingScroller(outer: Element, targetEl: Element): boolean {
  for (const nested of activeScrollers) {
    if (nested === outer) continue;
    if (!outer.contains(nested) || !nested.contains(targetEl)) continue;
    if (nested.scrollHeight > nested.clientHeight + 1) {
      return true;
    }
  }
  return false;
}

function hasRegisteredAncestorScroller(inner: Element): boolean {
  for (const candidate of activeScrollers) {
    if (candidate !== inner && candidate.contains(inner)) {
      return true;
    }
  }
  return false;
}

export function pickStreamFollowSource(scroller: Element): StreamFollowSignal | null {
  // 尚未溢出的内层子容器不得提前认领信源，避免覆盖外层主时间线的闭环背压倍率
  const candidate = scroller as HTMLElement;
  if (
    typeof candidate.scrollHeight === "number" &&
    typeof candidate.clientHeight === "number" &&
    candidate.scrollHeight <= candidate.clientHeight + 1 &&
    hasRegisteredAncestorScroller(scroller)
  ) {
    return null;
  }

  // 多个信源同时活跃（如思考末句排空与正文起笔重叠）时取文档序最靠后者：滚动底线只由最底部
  // 的生长内容决定。按推进时间戳择优会在两路信源间逐帧来回翻转，反复清零相位追踪器。
  let picked: FollowSourceEntry | null = null;
  for (const entry of activeSources) {
    if (!entry.signal.active) continue;
    if (!scroller.contains(entry.el)) continue;
    if (isOwnedByNestedOverflowingScroller(scroller, entry.el)) continue;
    if (picked === null || isLaterSource(entry, picked)) {
      picked = entry;
    }
  }
  return picked?.signal ?? null;
}

function isLaterSource(candidate: FollowSourceEntry, current: FollowSourceEntry): boolean {
  const node = current.el as Partial<Node>;
  if (typeof node.compareDocumentPosition === "function" && typeof Node !== "undefined") {
    return (
      (node.compareDocumentPosition.call(current.el, candidate.el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  }
  return candidate.signal.lastAdvanceAt >= current.signal.lastAdvanceAt;
}

/**
 * 判断离散输入手势（wheel / touchmove / pointerdown / keydown）是否落在外层容器内部的
 * 可滚动子容器上（如思维链预览框或终端输出块），避免内层回看误触发外层主对话解钉。
 */
export function isEventConsumedByNestedScroller(
  target: EventTarget | null,
  outerScroller: HTMLElement,
  deltaY?: number,
): boolean {
  if (!(target instanceof Node)) return false;
  let el: Element | null = target instanceof Element ? target : target.parentElement;
  while (el && el !== outerScroller) {
    if (el instanceof HTMLElement && el.scrollHeight > el.clientHeight + 1) {
      const style = el.ownerDocument.defaultView?.getComputedStyle(el);
      const overflowY = style?.overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        if (deltaY === undefined) return true;
        if (deltaY < 0) {
          if (
            el.scrollTop > 0 ||
            style?.overscrollBehaviorY === "contain" ||
            style?.overscrollBehaviorY === "none"
          ) {
            return true;
          }
        } else if (deltaY > 0) {
          if (
            el.scrollTop + el.clientHeight < el.scrollHeight - 1 ||
            style?.overscrollBehaviorY === "contain" ||
            style?.overscrollBehaviorY === "none"
          ) {
            return true;
          }
        }
      }
    }
    el = el.parentElement;
  }
  return false;
}
