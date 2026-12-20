/**
 * Layer 4: Virtuoso 滚动域提词器适配层（基于通用 useSmoothContainerFollow 引擎）。
 *
 * 保留 react-virtuoso 全部既有防线（firstItemIndex / skipAnimationFrameInResizeObserver / #185），
 * 仅薄封装 Virtuoso 专属的 isAtBottomRef 双侧同步、150ms 冷却门控 atBottomStateChange 回调，
 * 以及 suppressVirtuosoFollow 压制标志。
 */

import * as React from "react";
import {
  USER_ESCAPE_COOLDOWN_MS,
  useSmoothContainerFollow,
} from "~/hooks/use-smooth-container-follow";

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
  /** 是否应压制 Virtuoso 原生 followOutput（含用户刚解钉的冷却/离底期间，防 Virtuoso 抢夺回底）。 */
  suppressVirtuosoFollow: boolean;
  /** 带 150ms 用户上翻冷却门控的 Virtuoso atBottomStateChange 包装回调，保持双侧单源一致。 */
  handleVirtuosoAtBottomStateChange: (atBottom: boolean) => void;
  /** 显式重钉底部（点击「回到底部」或发出新消息时调用，立即清除冷却锁）。 */
  repinBottom: () => void;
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
    pinned,
    isSmoothFollowing,
    inSettleQuiet,
    pinnedRef,
    lastUserEscapeAtRef,
    lastProgrammaticWriteAtRef,
    setPinnedState,
    repinBottom,
    syncPinFromGeometry,
  } = useSmoothContainerFollow({
    scrollerEl,
    runwayEl,
    active,
    streaming: isGenerating,
    enabled,
    repinTolerancePx: 40,
    settleQuietMs: 1600,
    initialPinned: isAtBottomRef.current,
    onPinChange: handlePinChange,
  });

  const inSettleQuietRef = React.useRef(inSettleQuiet);
  inSettleQuietRef.current = inSettleQuiet;

  // 切换容器时同步外部 isAtBottomRef（如切会话/搜索聚焦）
  React.useEffect(() => {
    if (!scrollerEl) return;
    if (isAtBottomRef.current !== pinnedRef.current) {
      setPinnedState(isAtBottomRef.current);
    }
  }, [isAtBottomRef, pinnedRef, scrollerEl, setPinnedState]);

  // Virtuoso atBottomStateChange 的冷却门控入口：用户刚主动上翻 150ms 内绝不让滞后回调覆盖回 true
  const handleVirtuosoAtBottomStateChange = React.useCallback(
    (atBottom: boolean) => {
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      if (atBottom && now - lastUserEscapeAtRef.current <= USER_ESCAPE_COOLDOWN_MS) {
        return;
      }
      if (
        !atBottom &&
        enabled &&
        active &&
        (isGenerating || inSettleQuietRef.current) &&
        pinnedRef.current
      ) {
        // 提词器轨迹滞后带期间 Virtuoso 会报告 atBottom=false，只要非用户主动上翻就保持图钉交由引擎平滑推进
        const recentlyWritten = now - lastProgrammaticWriteAtRef.current < 120;
        if (recentlyWritten || now - lastUserEscapeAtRef.current > USER_ESCAPE_COOLDOWN_MS) {
          return;
        }
      }
      setPinnedState(atBottom);
    },
    [active, enabled, isGenerating, lastProgrammaticWriteAtRef, lastUserEscapeAtRef, pinnedRef, setPinnedState],
  );

  const suppressVirtuosoFollow = isSmoothFollowing || isGenerating || inSettleQuiet || !pinned;

  return {
    isSmoothFollowing,
    suppressVirtuosoFollow,
    handleVirtuosoAtBottomStateChange,
    repinBottom,
    syncPinFromGeometry,
  };
}
