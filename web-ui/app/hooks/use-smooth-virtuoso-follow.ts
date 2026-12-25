/**
 * Layer 4: Virtuoso 滚动域提词器适配层（基于通用 useSmoothContainerFollow 引擎）。
 *
 * Virtuoso 原生 followOutput 永久保持字面量 false，彻底消除其 followOutputSystem 100ms
 * "SIZE_INCREASED" 闭包抢底陷阱与双跟随器竞态；本层统一收口贴底图钉权威（isAtBottomRef 双侧同步、
 * 实时几何校验与定向门控的 atBottomStateChange 回调）。
 */

import * as React from "react";
import { useTimelineActive } from "~/contexts/timeline-activity-context";
import {
  PHYSICAL_BOTTOM_EPSILON_PX,
  USER_ESCAPE_COOLDOWN_MS,
  USER_GESTURE_WINDOW_MS,
  useSmoothContainerFollow,
} from "~/hooks/use-smooth-container-follow";

const VIRTUOSO_REPIN_TOLERANCE_PX = 40;

export interface UseSmoothVirtuosoFollowOptions {
  /** Virtuoso 滚动容器真实 DOM 元素（来自 scrollerRef 回调）。 */
  scrollerEl: HTMLElement | null;
  /** 列表底部留白元素（Virtuoso Footer），由引擎按实测静息高度在溢出流式期间临时加高为提词器跑道。 */
  runwayEl?: HTMLElement | null;
  /** 当前时间线是否处于激活可见态（保活的隐藏实例不跑 rAF）。 */
  active: boolean;
  /** 当前会话是否处于流式生成中。 */
  isGenerating: boolean;
  /** 是否允许自动跟底（关闭 enableAutoScroll 或带 ?msg= 聚焦定位时传 false）。 */
  enabled: boolean;
  /** 与 Virtuoso 共享的贴底状态引用。 */
  isAtBottomRef: React.MutableRefObject<boolean>;
  /** 0 帧解钉或回吸时同步通知外部更新 isAtBottom / 悬浮回底按钮。 */
  onPinChange?: (pinned: boolean) => void;
}

export interface SmoothVirtuosoFollowResult {
  /** 当前是否由本引擎接管平滑追底。 */
  isSmoothFollowing: boolean;
  /** 最近一次用户主动上翻逃逸的高精度时间戳（performance.now()，无逃逸时为 -Infinity）。 */
  lastUserEscapeAtRef: React.MutableRefObject<number>;
  /** 带实时几何与定向门控的 Virtuoso atBottomStateChange 包装回调，保持双侧单源一致。 */
  handleVirtuosoAtBottomStateChange: (atBottom: boolean) => void;
  /** 显式重钉底部（点击「回到底部」或发出新消息时调用，立即清除冷却锁）。 */
  repinBottom: () => void;
  /** 显式离底解钉（如点击右侧快速跳转条跳往指定轮次时调用，立即打逃逸戳并解钉）。 */
  escapeBottom: () => void;
  /** 开启确定性回底收敛租约（防长距离虚拟跳转中途被过渡 scroll 误解钉，任意向上手势立即打断）。 */
  beginBottomSeek: (durationMs?: number) => void;
  cancelBottomSeek: () => void;
  bottomSeekUntilRef: React.MutableRefObject<number>;
  /** 按真实滚动几何校准图钉（内容高度变化不会触发 scroll 事件，由列表总高变化回调调用）。 */
  syncPinFromGeometry: () => boolean;
}

export function useSmoothVirtuosoFollow({
  scrollerEl,
  runwayEl,
  active,
  isGenerating,
  enabled,
  isAtBottomRef,
  onPinChange,
}: UseSmoothVirtuosoFollowOptions): SmoothVirtuosoFollowResult {
  const timelineActive = useTimelineActive();
  const effectiveActive = active && timelineActive;
  const onPinChangeRef = React.useRef(onPinChange);
  onPinChangeRef.current = onPinChange;

  const handlePinChange = React.useCallback(
    (next: boolean) => {
      isAtBottomRef.current = next;
      onPinChangeRef.current?.(next);
    },
    [isAtBottomRef],
  );

  const {
    isSmoothFollowing,
    inSettleQuiet,
    pinnedRef,
    lastUserEscapeAtRef,
    lastUserScrollDirRef,
    lastProgrammaticWriteAtRef,
    bottomSeekUntilRef,
    setPinnedState,
    repinBottom,
    escapeBottom,
    beginBottomSeek,
    cancelBottomSeek,
    syncPinFromGeometry,
  } = useSmoothContainerFollow({
    scrollerEl,
    runwayEl,
    active: effectiveActive,
    streaming: isGenerating,
    enabled,
    repinTolerancePx: VIRTUOSO_REPIN_TOLERANCE_PX,
    settleQuietMs: 1600,
    initialPinned: isAtBottomRef.current,
    onPinChange: handlePinChange,
  });

  const inSettleQuietRef = React.useRef(inSettleQuiet);
  inSettleQuietRef.current = inSettleQuiet;
  const scrollerElRef = React.useRef(scrollerEl);
  scrollerElRef.current = scrollerEl;

  // 切换容器时同步外部 isAtBottomRef（如切会话/搜索聚焦）
  React.useEffect(() => {
    if (!scrollerEl) return;
    if (isAtBottomRef.current !== pinnedRef.current) {
      setPinnedState(isAtBottomRef.current);
    }
  }, [isAtBottomRef, pinnedRef, scrollerEl, setPinnedState]);

  // Virtuoso atBottomStateChange（内部 50ms 节流、4px 阈值）的实时几何与定向门控：
  // 1. atBottom=true 时必须复核当前实时 DOM 确实贴紧底边，且最近用户手势非上翻逃逸（杜绝 flushSync 瞬态夹紧的迟到回调伪重钉）；
  // 2. atBottom=false 时统一对齐 40px 容差带，避免 4px..40px 静息停留区双阈值来回振荡。
  const handleVirtuosoAtBottomStateChange = React.useCallback(
    (atBottom: boolean) => {
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      const el = scrollerElRef.current;
      const liveDistance =
        el && el.clientHeight > 0
          ? el.scrollHeight - el.scrollTop - el.clientHeight
          : null;

      if (atBottom) {
        if (now - lastUserEscapeAtRef.current <= USER_ESCAPE_COOLDOWN_MS) {
          return;
        }
        if (
          lastUserScrollDirRef.current < 0 &&
          now - lastUserEscapeAtRef.current <= USER_GESTURE_WINDOW_MS
        ) {
          return;
        }
        if (liveDistance !== null && liveDistance > PHYSICAL_BOTTOM_EPSILON_PX) {
          return;
        }
        bottomSeekUntilRef.current = -Infinity;
        setPinnedState(true);
        return;
      }

      if (now < bottomSeekUntilRef.current) {
        return;
      }

      if (
        enabled &&
        effectiveActive &&
        (isGenerating || inSettleQuietRef.current) &&
        pinnedRef.current
      ) {
        // 提词器轨迹滞后带期间 Virtuoso 会报告 atBottom=false，只要非用户主动上翻就保持图钉交由引擎平滑推进
        const recentlyWritten = now - lastProgrammaticWriteAtRef.current < 120;
        if (recentlyWritten || now - lastUserEscapeAtRef.current > USER_ESCAPE_COOLDOWN_MS) {
          return;
        }
      }
      if (
        liveDistance !== null &&
        liveDistance <= VIRTUOSO_REPIN_TOLERANCE_PX &&
        lastUserScrollDirRef.current >= 0
      ) {
        return;
      }
      setPinnedState(false);
    },
    [
      bottomSeekUntilRef,
      effectiveActive,
      enabled,
      isGenerating,
      lastProgrammaticWriteAtRef,
      lastUserEscapeAtRef,
      lastUserScrollDirRef,
      pinnedRef,
      setPinnedState,
    ],
  );

  return {
    isSmoothFollowing,
    lastUserEscapeAtRef,
    handleVirtuosoAtBottomStateChange,
    repinBottom,
    escapeBottom,
    beginBottomSeek,
    cancelBottomSeek,
    bottomSeekUntilRef,
    syncPinFromGeometry,
  };
}
