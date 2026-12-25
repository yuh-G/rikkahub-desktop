/**
 * 会话虚拟时间线（Virtuoso）单一权威滚动状态机与消息锚定导航引擎。
 *
 * 显式收敛整条时间线的全部纵向滚动所有权为 5 个互斥状态（TimelineScrollMode）：
 * - `pinned_bottom`：静息贴底态（新流式/尾部消息与异步撑高自动维持贴底）；
 * - `seeking_bottom`：确定性回底收敛态（驱动「↓ 回到底部」多跳挂载直至末项距底 <= 1.5px）；
 * - `seeking_anchor`：消息锚定飞行态（多跳邻域收敛 + 跨屏纯 GPU 五次缓出滑入 / 近邻视口相对微分滚入）；
 * - `anchored_hold`：无超时纯几何离屏锚定保持态（0% 静息 CPU，被动 ResizeObserver 永久免疫目标上方
 *   1200px 缓冲区内的延迟图片解码、离线 Mermaid 异步成图与顶部分页补页撑高，直至用户真实滚轮/触控接管）；
 * - `free_scroll`：用户自由浏览态（0 JS scrollTop 写入，100% 让渡给 Chromium 120Hz 合成器平滑滚轮动量）。
 */

import * as React from "react";
import type { VirtuosoHandle } from "react-virtuoso";

import { getConversationMessageAnchorId } from "~/components/conversation-quick-jump";
import {
  PHYSICAL_BOTTOM_EPSILON_PX,
  USER_GESTURE_WINDOW_MS,
} from "~/hooks/use-smooth-container-follow";
import { scrollBehavior } from "~/lib/utils";

/** 非首条消息跳转落点距滚动视口顶沿的光学留白（px）：避开顶部 28px 边缘羽化遮罩核心区，与首条消息 Header(16px) 视觉齐平。 */
export const QUICK_JUMP_TOP_OFFSET_PX = 12;
/** 视口阅读判定线距滚动容器顶沿的偏移（px）：高于 QUICK_JUMP_TOP_OFFSET_PX 且严格小于单行最短消息高度（~58px）。 */
export const QUICK_JUMP_READING_LINE_PX = 40;
/** 列表总高变化幅度不超过该值视为分数 DPI 下的亚像素舍入抖动，不触发静息贴底重对齐。 */
export const TOTAL_HEIGHT_JITTER_PX = 2;

/** 跨屏滑入动画时长（ms）。 */
const FAR_GLIDE_DURATION_MS = 380;
/** 跨屏收敛阶段单次无需再补跳的最大残余像素差（远小于 800px/1200px 虚拟缓冲，邻域已完整挂载）。 */
const CONVERGE_NEIGHBORHOOD_READY_PX = 96;
/** 最大多跳收敛帧数上限（覆盖极端百轮未测量跨度，防死循环）。 */
const MAX_CONVERGE_FRAMES = 18;
/** 确定性回底最大收敛帧数上限。 */
const MAX_BOTTOM_SEEK_FRAMES = 36;
/** 确定性回底租约窗口时长（ms）。 */
const BOTTOM_SEEK_LEASE_MS = 1800;

export type TimelineScrollMode =
  | { readonly kind: "pinned_bottom" }
  | { readonly kind: "seeking_bottom" }
  | { readonly kind: "seeking_anchor"; readonly anchorMessageId: string }
  | {
      readonly kind: "anchored_hold";
      readonly anchorMessageId: string;
      readonly lockedViewportY: number;
    }
  | { readonly kind: "free_scroll" };

export interface MountedItemRectSample {
  /** Virtuoso data-index（对应已加载数组本地 0-based 下标）。 */
  index: number;
  /** 元素相对视口顶部的 top（getBoundingClientRect().top - scrollerTop）。 */
  relativeTop: number;
  /** 元素相对视口顶部的 bottom（getBoundingClientRect().bottom - scrollerTop）。 */
  relativeBottom: number;
}

/**
 * 纯函数：根据当前滚动几何与已挂载直接子节点矩形，计算真实处于视口阅读线上的本地消息下标。
 * 严格过滤掉完全隐藏在上方 1200px 预渲染缓冲区（relativeBottom <= 8）内的节点。
 */
export function resolveReadingLineLocalIndex(params: {
  itemCount: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  isAtBottom: boolean;
  fallbackStartIndex: number;
  mountedSamples: readonly MountedItemRectSample[];
}): number {
  const {
    itemCount,
    scrollTop,
    scrollHeight,
    clientHeight,
    isAtBottom,
    fallbackStartIndex,
    mountedSamples,
  } = params;
  if (itemCount <= 0) return 0;

  const maxTop = Math.max(0, scrollHeight - clientHeight);
  if (maxTop <= 2 || scrollTop <= 4) {
    return 0;
  }
  if (maxTop - scrollTop <= 4 || isAtBottom) {
    return itemCount - 1;
  }

  let firstVisible = -1;
  let candidate = -1;
  for (let i = 0; i < mountedSamples.length; i += 1) {
    const sample = mountedSamples[i]!;
    if (sample.relativeBottom <= 8) continue;
    if (firstVisible === -1) {
      firstVisible = sample.index;
    }
    if (sample.relativeTop <= QUICK_JUMP_READING_LINE_PX) {
      candidate = sample.index;
    } else {
      break;
    }
  }

  const raw =
    candidate >= 0
      ? candidate
      : firstVisible >= 0
        ? firstVisible
        : fallbackStartIndex;
  return Math.max(0, Math.min(itemCount - 1, raw));
}

/**
 * 纯函数：视口相对微分步进器（精确亚像素闭环恒等式）。
 *
 * 记上一帧理想未量化虚拟坐标为 V_{k-1} = A_{k-1} + subpixelCarry（其中 A_{k-1} 为浏览器量化后的真实 scrollTop）：
 * - 真实虚拟剩余距离 `virtualRemaining = (T - A_{k-1}) - subpixelCarry = T - V_{k-1}`；
 * - 本帧步进 `nextScrollTop = A_{k-1} + subpixelCarry + virtualRemaining * ((e_k - e_{k-1}) / (1 - e_{k-1}))`
 *   代数展开严格恒等于解析轨线 `S_0 + (T - S_0) * e_k`（机器精度 < 1e-12，零跨帧量化累积偏差）；
 * - 同时当 Virtuoso upwardFixSystem 对 paddingTop 与 scrollTop 施加同向平移 +Δ 时，`targetClampedTop - currentScrollTop`
 *   严格抵消 +Δ，保持 100% 坐标平移不变性，彻底杜绝反向拉扯。
 */
export function computeViewportRelativeGlideStep(params: {
  currentScrollTop: number;
  targetClampedTop: number;
  prevEased: number;
  nextEased: number;
  subpixelCarry: number;
}): { nextScrollTop: number } {
  const { currentScrollTop, targetClampedTop, prevEased, nextEased, subpixelCarry } = params;
  if (nextEased >= 1 || prevEased >= 1 - 1e-9) {
    return { nextScrollTop: targetClampedTop };
  }
  const remainingDelta = targetClampedTop - currentScrollTop;
  const virtualRemaining = remainingDelta - subpixelCarry;
  const stepFrac = (nextEased - prevEased) / (1 - prevEased);
  const rawStep = subpixelCarry + virtualRemaining * stepFrac;
  return { nextScrollTop: currentScrollTop + rawStep };
}

export function getQuickJumpTargetViewportOffsetPx(localIndex: number): number {
  return localIndex <= 0 ? 0 : QUICK_JUMP_TOP_OFFSET_PX;
}

export interface TimelineMessageIdentityItem {
  message: { id: string };
}

export interface UseTimelineAnchorNavigatorOptions {
  active: boolean;
  activeId: string | null;
  isGenerating: boolean;
  hasFocusTarget: boolean;
  autoScrollEnabled: boolean;
  scrollerEl: HTMLElement | null;
  scrollerElRef: React.MutableRefObject<HTMLElement | Window | null>;
  virtuosoRef: React.MutableRefObject<VirtuosoHandle | null>;
  getItems: () => readonly TimelineMessageIdentityItem[];
  getNodesOffset: () => number;
  totalListHeightRef: React.MutableRefObject<number>;
  isAtBottomRef: React.MutableRefObject<boolean>;
  isSmoothFollowingRef: React.MutableRefObject<boolean>;
  lastUserEscapeAtRef: React.MutableRefObject<number>;
  bottomSeekUntilRef: React.MutableRefObject<number>;
  overscanExpandedRef: React.MutableRefObject<boolean>;
  overscanConfig: { readonly top: number; readonly bottom: number };
  initialLocalIndex: number;
  repinBottom: () => void;
  escapeBottom: () => void;
  beginBottomSeek: (durationMs?: number) => void;
  cancelBottomSeek: () => void;
  syncPinFromGeometry: () => boolean;
  onActiveLocalIndexChange: (localIndex: number) => void;
}

export interface TimelineAnchorNavigatorResult {
  /** 当前单一权威滚动状态机模式 ref。 */
  modeRef: React.MutableRefObject<TimelineScrollMode>;
  /** 跳转到当前已加载窗口内的指定本地下标（支持 instant 模式供 ?msg= 搜索命中定位复用）。 */
  jumpToLocalIndex: (localIndex: number, options?: { instant?: boolean }) => void;
  /** 确定性回底收敛（驱动「↓ 回到底部」按钮，直至末项挂载且物理距底 <= 1.5px）。 */
  scrollToBottomDeterministically: () => void;
  /** 主动中止在飞锚定与几何保持锁（如用户发送新消息或尾部追加新节点时交回贴底态）。 */
  abortAnchorNavigation: (clearPinnedIndicator?: boolean) => void;
  /** Virtuoso totalListHeightChanged 唯一权威处理器。 */
  handleTotalListHeightChanged: (height: number) => void;
  /** Virtuoso rangeChanged 唯一权威处理器。 */
  handleRangeChanged: (range: { startIndex: number; endIndex: number }) => void;
}

interface AnchorCleanupOptions {
  releasedByUserGesture?: boolean;
  deactivatingSlot?: boolean;
  nextMode?: TimelineScrollMode;
}

function isScrollNavigationKey(key: string): boolean {
  return (
    key === "ArrowUp" ||
    key === "ArrowDown" ||
    key === "PageUp" ||
    key === "PageDown" ||
    key === "Home" ||
    key === "End" ||
    key === " " ||
    key === "Escape"
  );
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable;
}

export function useTimelineAnchorNavigator({
  active,
  activeId,
  isGenerating,
  hasFocusTarget,
  autoScrollEnabled,
  scrollerEl,
  scrollerElRef,
  virtuosoRef,
  getItems,
  getNodesOffset,
  totalListHeightRef,
  isAtBottomRef,
  isSmoothFollowingRef,
  lastUserEscapeAtRef,
  bottomSeekUntilRef,
  overscanExpandedRef,
  overscanConfig,
  initialLocalIndex,
  repinBottom,
  escapeBottom,
  beginBottomSeek,
  cancelBottomSeek,
  syncPinFromGeometry,
  onActiveLocalIndexChange,
}: UseTimelineAnchorNavigatorOptions): TimelineAnchorNavigatorResult {
  const modeRef = React.useRef<TimelineScrollMode>(
    hasFocusTarget ? { kind: "free_scroll" } : { kind: "pinned_bottom" },
  );
  const activeRef = React.useRef(active);
  activeRef.current = active;
  const isGeneratingRef = React.useRef(isGenerating);
  isGeneratingRef.current = isGenerating;
  const autoScrollEnabledRef = React.useRef(autoScrollEnabled);
  autoScrollEnabledRef.current = autoScrollEnabled;

  const visibleLocalRangeRef = React.useRef<{ startIndex: number; endIndex: number }>({
    startIndex: 0,
    endIndex: 0,
  });
  const activeLocalIndexRef = React.useRef(initialLocalIndex);
  // 按稳定 messageId 锁定点击激活项：即使 >60 条分页会话中途顶部 prepend 补页改变数组长度，仍精准跟随原消息
  const pinnedMessageIdRef = React.useRef<string | null>(null);
  const abortCurrentRef = React.useRef<((opts?: AnchorCleanupOptions) => void) | null>(null);
  const holdCompensateRef = React.useRef<(() => void) | null>(null);
  const syncFrameRef = React.useRef<number | null>(null);
  const bottomSeekFrameRef = React.useRef<number | null>(null);
  const heightSyncFrameRef = React.useRef<number | null>(null);
  const heightSyncBaselineRef = React.useRef<number | null>(null);
  const heightSyncWasPinnedRef = React.useRef(false);
  const virtuosoListElRef = React.useRef<HTMLElement | null>(null);

  const getItemsRef = React.useRef(getItems);
  getItemsRef.current = getItems;
  const getNodesOffsetRef = React.useRef(getNodesOffset);
  getNodesOffsetRef.current = getNodesOffset;
  const onActiveChangeRef = React.useRef(onActiveLocalIndexChange);
  onActiveChangeRef.current = onActiveLocalIndexChange;

  const isInAnchorState = () => {
    const kind = modeRef.current.kind;
    return kind === "seeking_anchor" || kind === "anchored_hold";
  };

  const clearPendingBottomAndHeightFrames = React.useCallback(() => {
    if (bottomSeekFrameRef.current !== null) {
      window.cancelAnimationFrame(bottomSeekFrameRef.current);
      bottomSeekFrameRef.current = null;
    }
    if (heightSyncFrameRef.current !== null) {
      window.cancelAnimationFrame(heightSyncFrameRef.current);
      heightSyncFrameRef.current = null;
    }
    heightSyncBaselineRef.current = null;
    heightSyncWasPinnedRef.current = false;
  }, []);

  const resolveVirtuosoListEl = React.useCallback((scroller: HTMLElement): HTMLElement | null => {
    const cached = virtuosoListElRef.current;
    if (cached && cached.isConnected && scroller.contains(cached)) {
      return cached;
    }
    const found = scroller.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]');
    virtuosoListElRef.current = found;
    return found;
  }, []);

  const findLocalIndexByMessageId = React.useCallback((messageId: string): number => {
    const items = getItemsRef.current();
    for (let i = 0; i < items.length; i += 1) {
      if (items[i]!.message.id === messageId) return i;
    }
    return -1;
  }, []);

  const syncActiveIndexNow = React.useCallback(() => {
    const items = getItemsRef.current();
    const count = items.length;
    if (count <= 0) return;

    let resolvedIdx = -1;
    if (pinnedMessageIdRef.current !== null) {
      resolvedIdx = findLocalIndexByMessageId(pinnedMessageIdRef.current);
      if (resolvedIdx < 0) {
        // 目标消息已被删除或分支切换淘汰，自动解除旧锁定
        pinnedMessageIdRef.current = null;
      }
    }

    if (resolvedIdx < 0) {
      const el = scrollerElRef.current;
      if (!(el instanceof HTMLElement) || el.clientHeight <= 0) {
        resolvedIdx = Math.max(0, Math.min(count - 1, visibleLocalRangeRef.current.startIndex));
      } else {
        const listEl = resolveVirtuosoListEl(el);
        const scrollerTop = el.getBoundingClientRect().top;
        const samples: MountedItemRectSample[] = [];
        if (listEl) {
          const children = listEl.children;
          for (let i = 0; i < children.length; i += 1) {
            const child = children[i] as HTMLElement;
            // react-virtuoso 内部约定：data-index 恒为 F.originalIndex（本地 0-based 下标），
            // data-item-index 才携带 firstItemIndex(nodesOffset)，此处严禁二次减去 nodesOffset。
            const rawIdx = child.getAttribute("data-index");
            if (rawIdx === null) continue;
            const idx = Number(rawIdx);
            if (!Number.isFinite(idx)) continue;
            const rect = child.getBoundingClientRect();
            samples.push({
              index: idx,
              relativeTop: rect.top - scrollerTop,
              relativeBottom: rect.bottom - scrollerTop,
            });
          }
        }
        resolvedIdx = resolveReadingLineLocalIndex({
          itemCount: count,
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          isAtBottom: isAtBottomRef.current,
          fallbackStartIndex: visibleLocalRangeRef.current.startIndex,
          mountedSamples: samples,
        });
      }
    }

    activeLocalIndexRef.current = resolvedIdx;
    onActiveChangeRef.current(resolvedIdx);
  }, [findLocalIndexByMessageId, isAtBottomRef, resolveVirtuosoListEl, scrollerElRef]);

  const scheduleActiveIndexSync = React.useCallback(() => {
    if (syncFrameRef.current !== null) return;
    syncFrameRef.current = window.requestAnimationFrame(() => {
      syncFrameRef.current = null;
      holdCompensateRef.current?.();
      syncActiveIndexNow();
    });
  }, [syncActiveIndexNow]);

  const abortAnchorNavigation = React.useCallback(
    (clearPinnedIndicator = false) => {
      abortCurrentRef.current?.({ releasedByUserGesture: clearPinnedIndicator });
      if (clearPinnedIndicator) {
        pinnedMessageIdRef.current = null;
        scheduleActiveIndexSync();
      }
    },
    [scheduleActiveIndexSync],
  );

  // 若锚定在物理底边附近（如点击倒数第 2 条短消息）后会话开始流式输出，立即交回贴底追底引擎
  React.useEffect(() => {
    if (isGenerating && isAtBottomRef.current && modeRef.current.kind === "anchored_hold") {
      abortAnchorNavigation(true);
      modeRef.current = { kind: "pinned_bottom" };
    }
  }, [abortAnchorNavigation, isAtBottomRef, isGenerating]);

  // 切换会话或 RetainedTimelines 槽位退入后台(!active)时立即释放合成层与观察器，绝不在隐藏态读写布局改变已保存 scrollTop
  const prevConvRef = React.useRef<string | null>(activeId);
  if (prevConvRef.current !== activeId) {
    prevConvRef.current = activeId;
    pinnedMessageIdRef.current = null;
    activeLocalIndexRef.current = initialLocalIndex;
    virtuosoListElRef.current = null;
    modeRef.current = hasFocusTarget ? { kind: "free_scroll" } : { kind: "pinned_bottom" };
  }
  const prevActiveIdForEffectRef = React.useRef<string | null>(activeId);
  React.useEffect(() => {
    const convChanged = prevActiveIdForEffectRef.current !== activeId;
    if (!active || convChanged) {
      prevActiveIdForEffectRef.current = activeId;
      clearPendingBottomAndHeightFrames();
      cancelBottomSeek();
      abortCurrentRef.current?.({
        releasedByUserGesture: false,
        deactivatingSlot: !active && !convChanged,
      });
    }
  }, [active, activeId, cancelBottomSeek, clearPendingBottomAndHeightFrames]);

  React.useEffect(
    () => () => {
      clearPendingBottomAndHeightFrames();
      abortCurrentRef.current?.({ releasedByUserGesture: false, deactivatingSlot: true });
      if (syncFrameRef.current !== null) {
        window.cancelAnimationFrame(syncFrameRef.current);
      }
    },
    [clearPendingBottomAndHeightFrames],
  );

  // 常驻被动滚动监听：驱动阅读线指示器，并在自由态下用户真实滚动时清理残留点击指示并同步状态机
  React.useEffect(() => {
    if (!active || !scrollerEl) return;
    const clearClickPinOnManualScroll = () => {
      if (!isInAnchorState() && pinnedMessageIdRef.current !== null) {
        pinnedMessageIdRef.current = null;
      }
      if (modeRef.current.kind === "pinned_bottom" && !isAtBottomRef.current) {
        modeRef.current = { kind: "free_scroll" };
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target === scrollerEl && event.offsetX >= scrollerEl.clientWidth) {
        clearClickPinOnManualScroll();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableEventTarget(event.target)) return;
      if (isScrollNavigationKey(event.key)) {
        clearClickPinOnManualScroll();
      }
    };
    const onScroll = () => {
      if (!isInAnchorState() && modeRef.current.kind !== "seeking_bottom") {
        modeRef.current = isAtBottomRef.current
          ? { kind: "pinned_bottom" }
          : { kind: "free_scroll" };
      }
      scheduleActiveIndexSync();
    };
    scrollerEl.addEventListener("wheel", clearClickPinOnManualScroll, { passive: true });
    scrollerEl.addEventListener("touchmove", clearClickPinOnManualScroll, { passive: true });
    scrollerEl.addEventListener("pointerdown", onPointerDown, { passive: true });
    scrollerEl.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("keydown", onKeyDown, { passive: true });
    scheduleActiveIndexSync();
    return () => {
      scrollerEl.removeEventListener("wheel", clearClickPinOnManualScroll);
      scrollerEl.removeEventListener("touchmove", clearClickPinOnManualScroll);
      scrollerEl.removeEventListener("pointerdown", onPointerDown);
      scrollerEl.removeEventListener("scroll", onScroll);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, isAtBottomRef, scheduleActiveIndexSync, scrollerEl]);

  // 列表总高变化唯一权威处理器（按状态机显式分流）：
  // - seeking_anchor / anchored_hold：严禁抢底或锁存陈旧 wasPinned=true，仅合并到下一帧执行锚定几何补偿；
  // - pinned_bottom / seeking_bottom / free_scroll：合并同帧变化，仅在原处贴底且无近期用户上翻逃逸时执行贴底自愈。
  const handleTotalListHeightChanged = React.useCallback(
    (height: number) => {
      if (isInAnchorState()) {
        totalListHeightRef.current = height;
        scheduleActiveIndexSync();
        return;
      }
      if (heightSyncBaselineRef.current === null) {
        heightSyncBaselineRef.current = totalListHeightRef.current;
        heightSyncWasPinnedRef.current = isAtBottomRef.current;
      }
      totalListHeightRef.current = height;
      if (!activeRef.current || heightSyncFrameRef.current !== null) return;
      heightSyncFrameRef.current = window.requestAnimationFrame(() => {
        heightSyncFrameRef.current = null;
        const baseline = heightSyncBaselineRef.current ?? 0;
        const wasPinned = heightSyncWasPinnedRef.current;
        heightSyncBaselineRef.current = null;
        if (!activeRef.current || isSmoothFollowingRef.current || isInAnchorState()) {
          return;
        }

        const now = typeof performance !== "undefined" ? performance.now() : 0;
        const heightChanged =
          baseline === 0 ||
          Math.abs(totalListHeightRef.current - baseline) > TOTAL_HEIGHT_JITTER_PX;
        const seekingBottom =
          modeRef.current.kind === "seeking_bottom" || now < bottomSeekUntilRef.current;
        const escapedRecently =
          !seekingBottom && now - lastUserEscapeAtRef.current <= USER_GESTURE_WINDOW_MS;

        if (
          (seekingBottom || (heightChanged && wasPinned && autoScrollEnabledRef.current)) &&
          !escapedRecently
        ) {
          const el = scrollerElRef.current;
          const needsBottomAlign =
            !(el instanceof HTMLElement) ||
            el.clientHeight <= 0 ||
            el.scrollHeight - el.scrollTop - el.clientHeight > TOTAL_HEIGHT_JITTER_PX;
          if (needsBottomAlign) {
            repinBottom();
            virtuosoRef.current?.scrollToIndex({
              index: "LAST",
              align: "end",
              behavior: "auto",
            });
            if (el instanceof HTMLElement && el.clientHeight > 0) {
              el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
            }
          }
          if (modeRef.current.kind !== "seeking_bottom") {
            modeRef.current = { kind: "pinned_bottom" };
          }
          return;
        }

        const pinned = syncPinFromGeometry();
        if (modeRef.current.kind !== "seeking_bottom") {
          modeRef.current = pinned ? { kind: "pinned_bottom" } : { kind: "free_scroll" };
        }
      });
    },
    [
      bottomSeekUntilRef,
      isAtBottomRef,
      isSmoothFollowingRef,
      lastUserEscapeAtRef,
      repinBottom,
      scheduleActiveIndexSync,
      scrollerElRef,
      syncPinFromGeometry,
      totalListHeightRef,
      virtuosoRef,
    ],
  );

  const handleRangeChanged = React.useCallback(
    ({ startIndex, endIndex }: { startIndex: number; endIndex: number }) => {
      const offset = getNodesOffsetRef.current();
      visibleLocalRangeRef.current = {
        startIndex: startIndex - offset,
        endIndex: endIndex - offset,
      };
      // 绝不在 Virtuoso flushSync 的 rangeChanged 同步栈内强制读布局，统一合并到单次 rAF
      scheduleActiveIndexSync();
    },
    [scheduleActiveIndexSync],
  );

  const scrollToBottomDeterministically = React.useCallback(() => {
    abortAnchorNavigation(true);
    clearPendingBottomAndHeightFrames();
    modeRef.current = { kind: "seeking_bottom" };
    beginBottomSeek(BOTTOM_SEEK_LEASE_MS);

    const jumpOnce = () => {
      const count = getItemsRef.current().length;
      if (count <= 0) return;
      virtuosoRef.current?.scrollToIndex({
        index: count - 1,
        behavior: "auto",
        align: "end",
      });
      const el = scrollerElRef.current;
      if (el instanceof HTMLElement && el.clientHeight > 0) {
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      }
    };
    jumpOnce();

    let stableFrames = 0;
    let attempts = 0;
    const step = () => {
      bottomSeekFrameRef.current = null;
      if (modeRef.current.kind !== "seeking_bottom") {
        return;
      }
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      // 若租约到期或用户中途向上滚轮/触控（useSmoothContainerFollow 同步清零 bottomSeekUntilRef），立即退回真实几何态
      if (now >= bottomSeekUntilRef.current || attempts >= MAX_BOTTOM_SEEK_FRAMES) {
        cancelBottomSeek();
        const pinned = syncPinFromGeometry();
        modeRef.current = pinned ? { kind: "pinned_bottom" } : { kind: "free_scroll" };
        scheduleActiveIndexSync();
        return;
      }
      attempts += 1;
      const count = getItemsRef.current().length;
      const lastIndex = Math.max(0, count - 1);
      const el = scrollerElRef.current;
      const endMounted = visibleLocalRangeRef.current.endIndex >= lastIndex;
      const dist =
        el instanceof HTMLElement && el.clientHeight > 0
          ? el.scrollHeight - el.scrollTop - el.clientHeight
          : Infinity;

      if (!endMounted) {
        stableFrames = 0;
        jumpOnce();
      } else if (dist > 1.5) {
        stableFrames = 0;
        if (el instanceof HTMLElement) {
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
        }
      } else {
        stableFrames += 1;
        if (stableFrames >= 2) {
          cancelBottomSeek();
          repinBottom();
          modeRef.current = { kind: "pinned_bottom" };
          scheduleActiveIndexSync();
          return;
        }
      }
      bottomSeekFrameRef.current = window.requestAnimationFrame(step);
    };
    bottomSeekFrameRef.current = window.requestAnimationFrame(step);
  }, [
    abortAnchorNavigation,
    beginBottomSeek,
    bottomSeekUntilRef,
    cancelBottomSeek,
    clearPendingBottomAndHeightFrames,
    repinBottom,
    scheduleActiveIndexSync,
    scrollerElRef,
    syncPinFromGeometry,
    virtuosoRef,
  ]);

  const jumpToLocalIndex = React.useCallback(
    (clickedLocalIndex: number, options?: { instant?: boolean }) => {
      cancelBottomSeek();
      clearPendingBottomAndHeightFrames();
      abortCurrentRef.current?.({ releasedByUserGesture: false });

      const initialItems = getItemsRef.current();
      const targetItem = initialItems[clickedLocalIndex];
      if (!targetItem) return;
      const targetMessageId = targetItem.message.id;

      const prevActiveIdx = activeLocalIndexRef.current;
      pinnedMessageIdRef.current = targetMessageId;
      activeLocalIndexRef.current = clickedLocalIndex;
      onActiveChangeRef.current(clickedLocalIndex);
      escapeBottom();
      modeRef.current = { kind: "seeking_anchor", anchorMessageId: targetMessageId };

      const el = scrollerElRef.current;
      if (!(el instanceof HTMLElement) || el.clientHeight <= 0) {
        modeRef.current = { kind: "free_scroll" };
        virtuosoRef.current?.scrollToIndex({
          index: clickedLocalIndex,
          behavior: "auto",
          align: "start",
          offset: -getQuickJumpTargetViewportOffsetPx(clickedLocalIndex),
        });
        return;
      }

      const anchorId = getConversationMessageAnchorId(targetMessageId);
      const anchorSelector = `[id=${JSON.stringify(anchorId)}]`;

      const measureTargetAnchor = (
        appliedTranslateY = 0,
      ): {
        currentIndex: number;
        clampedTop: number;
        rawTop: number;
        exact: boolean;
      } => {
        const currentIndex = findLocalIndexByMessageId(targetMessageId);
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (currentIndex < 0) {
          return { currentIndex: -1, clampedTop: el.scrollTop, rawTop: el.scrollTop, exact: false };
        }
        if (currentIndex === 0) {
          const firstAnchor = el.querySelector<HTMLElement>(anchorSelector);
          return { currentIndex: 0, clampedTop: 0, rawTop: 0, exact: Boolean(firstAnchor) };
        }
        const anchorEl = el.querySelector<HTMLElement>(anchorSelector);
        if (!anchorEl) {
          return { currentIndex, clampedTop: el.scrollTop, rawTop: el.scrollTop, exact: false };
        }
        const desiredViewportOffset = getQuickJumpTargetViewportOffsetPx(currentIndex);
        const untransformedDelta =
          anchorEl.getBoundingClientRect().top -
          el.getBoundingClientRect().top -
          appliedTranslateY -
          desiredViewportOffset;
        const rawTop = el.scrollTop + untransformedDelta;
        return {
          currentIndex,
          clampedTop: Math.min(maxTop, Math.max(0, rawTop)),
          rawTop,
          exact: true,
        };
      };

      let aborted = false;
      let frameId: number | null = null;
      let holdResizeObserver: ResizeObserver | null = null;
      let transformedListEl: HTMLElement | null = null;
      let currentAppliedOffsetY = 0;

      const clearVisualTransform = () => {
        currentAppliedOffsetY = 0;
        if (transformedListEl) {
          transformedListEl.style.transform = "";
          transformedListEl.style.opacity = "";
          transformedListEl = null;
        }
      };

      const tryRestoreBottomPinIfAtPhysicalEnd = (): boolean => {
        if (el.clientHeight <= 0) return false;
        const lastIdx = Math.max(0, getItemsRef.current().length - 1);
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (
          distFromBottom <= PHYSICAL_BOTTOM_EPSILON_PX &&
          visibleLocalRangeRef.current.endIndex >= lastIdx
        ) {
          repinBottom();
          return true;
        }
        return false;
      };

      const cleanup = ({
        releasedByUserGesture = false,
        deactivatingSlot = false,
        nextMode,
      }: AnchorCleanupOptions = {}) => {
        if (aborted) return;
        aborted = true;
        holdCompensateRef.current = null;
        clearVisualTransform();
        if (frameId !== null) {
          window.cancelAnimationFrame(frameId);
          frameId = null;
        }
        if (holdResizeObserver !== null) {
          holdResizeObserver.disconnect();
          holdResizeObserver = null;
        }
        if (releasedByUserGesture) {
          pinnedMessageIdRef.current = null;
        }
        el.removeEventListener("wheel", onUserAbort);
        el.removeEventListener("touchstart", onUserAbort);
        el.removeEventListener("pointerdown", onPointerAbort);
        window.removeEventListener("keydown", onKeyAbort);
        if (abortCurrentRef.current === cleanup) {
          abortCurrentRef.current = null;
        }

        // 槽位退入后台(!active)时严禁读写隐藏容器的布局几何，直接保留原贴底/自由态与已保存 scrollTop
        if (deactivatingSlot || !activeRef.current) {
          modeRef.current =
            nextMode ??
            (isAtBottomRef.current ? { kind: "pinned_bottom" } : { kind: "free_scroll" });
          return;
        }

        if (nextMode) {
          modeRef.current = nextMode;
        } else if (!releasedByUserGesture && tryRestoreBottomPinIfAtPhysicalEnd()) {
          const lastIdx = Math.max(0, getItemsRef.current().length - 1);
          if (findLocalIndexByMessageId(targetMessageId) >= lastIdx || isGeneratingRef.current) {
            pinnedMessageIdRef.current = null;
          }
          modeRef.current = { kind: "pinned_bottom" };
        } else {
          const pinned = syncPinFromGeometry();
          modeRef.current = pinned ? { kind: "pinned_bottom" } : { kind: "free_scroll" };
        }
        scheduleActiveIndexSync();
      };

      const onUserAbort = () => cleanup({ releasedByUserGesture: true });
      const onPointerAbort = (event: PointerEvent) => {
        // 1. 点击/拖拽滚动条轨道或滑块：立即释放为自由滚动
        if (event.target === el && event.offsetX >= el.clientWidth) {
          cleanup({ releasedByUserGesture: true });
          return;
        }
        // 2. 在 anchored_hold 期间按纯几何位置分流点击意图：
        // - 点击当前锚点自身或下方消息（阅读划选、复制、激活代码块滚轮、展开/折叠自身卡片）：锚点顶沿不动，持续保持离屏上方保护；
        // - 点击当前锚点严格上方的可见消息（如展开上方露出的上一轮卡片）：无缝将几何保持锚点重绑至该上方消息当前视口 Y，
        //   既让被点卡片自然向下展开不把标题顶出屏幕，又继续保护其免受更上方离屏异步图片/图表撑高干扰。
        const mode = modeRef.current;
        if (mode.kind !== "anchored_hold") return;
        const targetNode = event.target instanceof Element ? event.target : null;
        const rowWrapper = targetNode?.closest<HTMLElement>("[data-index]");
        if (!rowWrapper) return;
        const clickedLocalIdx = Number(rowWrapper.getAttribute("data-index"));
        if (!Number.isFinite(clickedLocalIdx)) return;
        const currentAnchorIdx = findLocalIndexByMessageId(mode.anchorMessageId);
        if (clickedLocalIdx >= 0 && currentAnchorIdx >= 0 && clickedLocalIdx < currentAnchorIdx) {
          const clickedItem = getItemsRef.current()[clickedLocalIdx];
          if (!clickedItem) return;
          const clickedAnchorId = getConversationMessageAnchorId(clickedItem.message.id);
          const clickedAnchorEl = el.querySelector<HTMLElement>(
            `[id=${JSON.stringify(clickedAnchorId)}]`,
          );
          if (clickedAnchorEl) {
            pinnedMessageIdRef.current = null;
            modeRef.current = {
              kind: "anchored_hold",
              anchorMessageId: clickedItem.message.id,
              lockedViewportY:
                clickedAnchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top,
            };
            scheduleActiveIndexSync();
          } else {
            cleanup({ releasedByUserGesture: false });
          }
        }
      };
      const onKeyAbort = (event: KeyboardEvent) => {
        if (isEditableEventTarget(event.target)) return;
        if (isScrollNavigationKey(event.key)) {
          cleanup({ releasedByUserGesture: true });
        }
      };

      abortCurrentRef.current = cleanup;
      el.addEventListener("wheel", onUserAbort, { passive: true });
      el.addEventListener("touchstart", onUserAbort, { passive: true });
      el.addEventListener("pointerdown", onPointerAbort, { passive: true });
      window.addEventListener("keydown", onKeyAbort, { passive: true });

      // 滑入途中补偿：上方预渲染缓冲区尺寸变化时静默吸收 scrollTop 偏移，合成层 translate3d 轨迹零抖动
      const compensateSeekingGlideNow = () => {
        if (aborted || !activeRef.current) return;
        const m = measureTargetAnchor(currentAppliedOffsetY);
        if (m.currentIndex < 0) {
          cleanup({ releasedByUserGesture: false });
          return;
        }
        if (m.exact && Math.abs(el.scrollTop - m.clampedTop) > 0.75) {
          el.scrollTop = m.clampedTop;
        }
      };

      // 落点后无超时纯几何离屏上方锚定保持（0% 静息 CPU，弥补 Virtuoso 在向下跳转或静止 50ms 后关闭 upwardFixSystem 的盲区）
      const compensateAnchoredHoldNow = () => {
        if (aborted || !activeRef.current) return;
        const mode = modeRef.current;
        if (mode.kind !== "anchored_hold") return;
        const currentIndex = findLocalIndexByMessageId(mode.anchorMessageId);
        if (currentIndex < 0) {
          cleanup({ releasedByUserGesture: false });
          return;
        }
        const currentAnchorId = getConversationMessageAnchorId(mode.anchorMessageId);
        const anchorEl = el.querySelector<HTMLElement>(`[id=${JSON.stringify(currentAnchorId)}]`);
        if (!anchorEl) {
          cleanup({ releasedByUserGesture: false });
          return;
        }
        const actualY = anchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top;
        const deltaY = actualY - mode.lockedViewportY;
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const desiredTop = Math.min(maxTop, Math.max(0, el.scrollTop + deltaY));
        if (Math.abs(desiredTop - el.scrollTop) > 0.75) {
          el.scrollTop = desiredTop;
        } else if (desiredTop >= maxTop - 0.75 && actualY > mode.lockedViewportY + 1) {
          // 下方内容折叠缩高使 scrollTop 触底夹紧、锚点自然下移至新的静息高度：原地更新锁定 Y，防止再次展开时向上弹跳
          modeRef.current = {
            kind: "anchored_hold",
            anchorMessageId: mode.anchorMessageId,
            lockedViewportY: actualY,
          };
          syncPinFromGeometry();
        }
      };

      const enterAnchoredHold = () => {
        if (aborted) return;
        clearVisualTransform();
        const landed = measureTargetAnchor(0);
        if (landed.currentIndex < 0) {
          cleanup({ releasedByUserGesture: false });
          return;
        }
        if (landed.exact && Math.abs(el.scrollTop - landed.clampedTop) > 0.5) {
          el.scrollTop = landed.clampedTop;
        }

        const lastIdx = Math.max(0, getItemsRef.current().length - 1);
        if (tryRestoreBottomPinIfAtPhysicalEnd()) {
          // 点击末条消息或处于流式生成中：直接交还给贴底单源引擎（收起 ↓ 按钮并无缝续接流式追底）
          if (landed.currentIndex >= lastIdx || isGeneratingRef.current) {
            pinnedMessageIdRef.current = null;
            cleanup({ releasedByUserGesture: false, nextMode: { kind: "pinned_bottom" } });
            return;
          }
        }

        const anchorEl = el.querySelector<HTMLElement>(anchorSelector);
        if (!anchorEl) {
          cleanup({ releasedByUserGesture: false });
          return;
        }
        const lockedViewportY =
          anchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top;
        modeRef.current = {
          kind: "anchored_hold",
          anchorMessageId: targetMessageId,
          lockedViewportY,
        };
        holdCompensateRef.current = compensateAnchoredHoldNow;
        const listEl = resolveVirtuosoListEl(el);
        if (listEl && typeof ResizeObserver !== "undefined") {
          holdResizeObserver = new ResizeObserver(() => {
            compensateAnchoredHoldNow();
          });
          holdResizeObserver.observe(listEl);
        }
        scheduleActiveIndexSync();
      };

      const scrollVirtuosoToCurrentTarget = () => {
        const currentIndex = findLocalIndexByMessageId(targetMessageId);
        if (currentIndex < 0) {
          cleanup({ releasedByUserGesture: false });
          return false;
        }
        virtuosoRef.current?.scrollToIndex({
          index: currentIndex,
          behavior: "auto",
          align: "start",
          offset: -getQuickJumpTargetViewportOffsetPx(currentIndex),
        });
        if (currentIndex === 0) {
          el.scrollTop = 0;
        }
        return true;
      };

      // 降低动态效果或搜索命中直达模式：确定性多帧收敛后进入无超时纯几何保持态
      if (options?.instant === true || scrollBehavior() === "auto") {
        if (!scrollVirtuosoToCurrentTarget()) return;
        let attempts = 0;
        let stableCount = 0;
        const settleAuto = () => {
          if (aborted) return;
          frameId = null;
          attempts += 1;
          const m = measureTargetAnchor(0);
          if (m.currentIndex < 0) {
            cleanup({ releasedByUserGesture: false });
            return;
          }
          const lastIdx = Math.max(0, getItemsRef.current().length - 1);
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          const bottomReady = m.rawTop <= maxTop + 1 || visibleLocalRangeRef.current.endIndex >= lastIdx;
          if (!m.exact || !bottomReady) {
            stableCount = 0;
            scrollVirtuosoToCurrentTarget();
          } else if (Math.abs(el.scrollTop - m.clampedTop) > 0.75) {
            stableCount = 0;
            el.scrollTop = m.clampedTop;
          } else {
            stableCount += 1;
          }
          if (stableCount >= 2 || attempts >= MAX_CONVERGE_FRAMES) {
            enterAnchoredHold();
            return;
          }
          frameId = window.requestAnimationFrame(settleAuto);
        };
        frameId = window.requestAnimationFrame(settleAuto);
        return;
      }

      const initialCheck = measureTargetAnchor(0);
      const initialDist = initialCheck.clampedTop - el.scrollTop;

      // 形态一：近邻已挂载目标（<= 1.05 屏）—— 视口相对微分五次缓出滚动（精确亚像素闭环 + 对 upwardFixSystem 坐标平移不变）
      if (initialCheck.exact && Math.abs(initialDist) <= el.clientHeight * 1.05) {
        if (Math.abs(initialDist) <= 0.75) {
          el.scrollTop = initialCheck.clampedTop;
          enterAnchoredHold();
          return;
        }
        const durationMs = Math.round(
          Math.min(380, Math.max(250, 215 + Math.sqrt(Math.abs(initialDist)) * 5.8)),
        );
        let elapsedMs = 0;
        let prevEased = 0;
        let subpixelCarry = 0;
        let settleFrames = 0;
        let lastFrameAt = typeof performance !== "undefined" ? performance.now() : Date.now();

        const stepNear = () => {
          if (aborted) return;
          frameId = null;
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          elapsedMs += Math.min(50, Math.max(1, now - lastFrameAt));
          lastFrameAt = now;
          const t = Math.min(1, elapsedMs / durationMs);
          const eased = 1 - (1 - t) ** 5;
          const live = measureTargetAnchor(0);
          if (live.currentIndex < 0) {
            cleanup({ releasedByUserGesture: false });
            return;
          }

          if (t >= 1) {
            if (!live.exact) {
              scrollVirtuosoToCurrentTarget();
            } else {
              el.scrollTop = live.clampedTop;
            }
            if (
              settleFrames < 3 &&
              (!live.exact || Math.abs(live.clampedTop - el.scrollTop) > 0.75 || settleFrames < 1)
            ) {
              settleFrames += 1;
              frameId = window.requestAnimationFrame(stepNear);
              return;
            }
            enterAnchoredHold();
            return;
          }

          if (!live.exact) {
            scrollVirtuosoToCurrentTarget();
            frameId = window.requestAnimationFrame(stepNear);
            return;
          }

          const stepped = computeViewportRelativeGlideStep({
            currentScrollTop: el.scrollTop,
            targetClampedTop: live.clampedTop,
            prevEased,
            nextEased: eased,
            subpixelCarry,
          });
          prevEased = eased;
          const beforeWrite = el.scrollTop;
          el.scrollTop = stepped.nextScrollTop;
          const intendedDelta = stepped.nextScrollTop - beforeWrite;
          const actualDelta = el.scrollTop - beforeWrite;
          const quantError = intendedDelta - actualDelta;
          subpixelCarry = Math.abs(quantError) < 2 ? quantError : 0;
          frameId = window.requestAnimationFrame(stepNear);
        };

        frameId = window.requestAnimationFrame(stepNear);
        return;
      }

      // 形态二：跨屏远距跳转 —— 多跳收敛确保目标与邻域真实尺寸就位后，在已渲染 overscan 跑道内做 380ms 纯 GPU 五次缓出滑入
      const direction: 1 | -1 =
        clickedLocalIndex !== prevActiveIdx
          ? clickedLocalIndex > prevActiveIdx
            ? 1
            : -1
          : initialDist >= 0
            ? 1
            : -1;

      if (!scrollVirtuosoToCurrentTarget()) return;

      let phase: "converge" | "glide" = "converge";
      let convergeFrames = 0;
      let startOffsetY = 0;
      let elapsedMs = 0;
      let lastFrameAt = typeof performance !== "undefined" ? performance.now() : Date.now();

      const stepFar = () => {
        if (aborted) return;
        frameId = null;
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();

        if (phase === "converge") {
          convergeFrames += 1;
          const listEl = resolveVirtuosoListEl(el);
          const m = measureTargetAnchor(0);
          if (m.currentIndex < 0) {
            cleanup({ releasedByUserGesture: false });
            return;
          }
          const lastIdx = Math.max(0, getItemsRef.current().length - 1);
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          const bottomReady = m.rawTop <= maxTop + 1 || visibleLocalRangeRef.current.endIndex >= lastIdx;

          if ((!m.exact || !bottomReady) && convergeFrames < MAX_CONVERGE_FRAMES) {
            if (listEl) {
              transformedListEl = listEl;
              listEl.style.opacity = "0";
            }
            scrollVirtuosoToCurrentTarget();
            lastFrameAt = now;
            frameId = window.requestAnimationFrame(stepFar);
            return;
          }

          if (
            m.exact &&
            Math.abs(el.scrollTop - m.clampedTop) > CONVERGE_NEIGHBORHOOD_READY_PX &&
            convergeFrames < MAX_CONVERGE_FRAMES
          ) {
            if (listEl) {
              transformedListEl = listEl;
              listEl.style.opacity = "0";
            }
            el.scrollTop = m.clampedTop;
            lastFrameAt = now;
            frameId = window.requestAnimationFrame(stepFar);
            return;
          }

          if (m.exact && Math.abs(el.scrollTop - m.clampedTop) > 0.5) {
            el.scrollTop = m.clampedTop;
          }

          const settledTop = el.scrollTop;
          const settledMaxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          const idealRunway = Math.min(460, Math.max(240, el.clientHeight * 0.56));
          const availableOverscan =
            direction > 0
              ? Math.min(
                  settledTop,
                  overscanExpandedRef.current ? overscanConfig.top - 96 : 0,
                )
              : Math.min(
                  Math.max(0, settledMaxTop - settledTop),
                  overscanExpandedRef.current ? overscanConfig.bottom - 96 : 0,
                );
          const runwayPx = Math.min(idealRunway, availableOverscan);

          if (!listEl || runwayPx < 24) {
            enterAnchoredHold();
            return;
          }

          transformedListEl = listEl;
          listEl.style.opacity = "";
          startOffsetY = direction * runwayPx;
          currentAppliedOffsetY = startOffsetY;
          holdCompensateRef.current = compensateSeekingGlideNow;
          listEl.style.transform = `translate3d(0, ${currentAppliedOffsetY.toFixed(2)}px, 0)`;
          phase = "glide";
          elapsedMs = 0;
          lastFrameAt = now;
          frameId = window.requestAnimationFrame(stepFar);
          return;
        }

        elapsedMs += Math.min(50, Math.max(1, now - lastFrameAt));
        lastFrameAt = now;
        const t = Math.min(1, elapsedMs / FAR_GLIDE_DURATION_MS);

        if (t >= 1) {
          enterAnchoredHold();
          return;
        }

        const remaining = (1 - t) ** 5;
        currentAppliedOffsetY = startOffsetY * remaining;
        if (transformedListEl) {
          transformedListEl.style.transform = `translate3d(0, ${currentAppliedOffsetY.toFixed(2)}px, 0)`;
        }
        frameId = window.requestAnimationFrame(stepFar);
      };

      frameId = window.requestAnimationFrame(stepFar);
    },
    [
      cancelBottomSeek,
      clearPendingBottomAndHeightFrames,
      escapeBottom,
      findLocalIndexByMessageId,
      isAtBottomRef,
      overscanConfig.bottom,
      overscanConfig.top,
      overscanExpandedRef,
      repinBottom,
      resolveVirtuosoListEl,
      scheduleActiveIndexSync,
      scrollerElRef,
      syncPinFromGeometry,
      virtuosoRef,
    ],
  );

  return {
    modeRef,
    jumpToLocalIndex,
    scrollToBottomDeterministically,
    abortAnchorNavigation,
    handleTotalListHeightChanged,
    handleRangeChanged,
  };
}
