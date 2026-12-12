/**
 * Layer 4: Virtuoso 兼容帧同步阻尼追底 + Open-Claude-UI 防抢夺图钉（150ms 冷却 + 40px 回吸 + 划选冻结锁）。
 *
 * 工程防暗坑护航：
 * 1. 0 帧即时解钉：向上轻拨滚轮 1 格 (deltaY < -0.5)、手指下拉 > 5px、点击滚动条轨道/滑块、
 *    或按 PageUp / ArrowUp / Home 当场解钉并打 150ms 冷却戳；
 * 2. 鼠标拖拽划选保护：左键按住且选区落在 scrollerEl 内时暂停程序化写 scrollTop；
 * 3. 收尾级联静默窗 (260ms)：isGenerating 结束后短时护航，丝滑吃完末句排空/思考收起/操作栏挂载的高度变动；
 * 4. 活跃追随期临时设置 overflow-anchor: none 并强制 scroll-behavior: auto 防止与浏览器原生机制打架；
 * 5. 不替代 react-virtuoso 容器，完整保留 firstItemIndex / skipAnimationFrameInResizeObserver / #185 防线。
 */

import * as React from "react";
import { prefersReducedMotion } from "~/lib/motion";
import { getStreamFrameCoordinator, type FrameTask } from "~/lib/stream-frame-coordinator";

const USER_ESCAPE_COOLDOWN_MS = 150;
const REPIN_BOTTOM_TOLERANCE_PX = 40;
const FOLLOW_SETTLE_QUIET_MS = 260;
const SCROLLBAR_GUTTER_PX = 18;
const IDLE_SLEEP_FRAMES = 4;

let globalMouseDown = false;
let mouseListenersAttached = false;

function ensureGlobalMouseTracker(): void {
  if (mouseListenersAttached || typeof document === "undefined") return;
  mouseListenersAttached = true;
  document.addEventListener(
    "mousedown",
    () => {
      globalMouseDown = true;
    },
    { passive: true },
  );
  const clearDown = () => {
    globalMouseDown = false;
  };
  document.addEventListener("mouseup", clearDown, { passive: true });
  document.addEventListener("pointerup", clearDown, { passive: true });
  document.addEventListener("pointercancel", clearDown, { passive: true });
  if (typeof window !== "undefined") {
    window.addEventListener("blur", clearDown, { passive: true });
  }
}

function isUserSelectingInside(scroller: HTMLElement): boolean {
  if (!globalMouseDown || typeof window === "undefined") return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  const common = range.commonAncestorContainer;
  return scroller.contains(common) || common.contains(scroller);
}

export interface UseSmoothVirtuosoFollowOptions {
  /** Virtuoso 滚动容器真实 DOM 元素（来自 scrollerRef 回调）。 */
  scrollerEl: HTMLElement | null;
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
  /** 显式重钉底部（点击「回到底部」或用户发送新消息时调用，立即清除冷却锁）。 */
  repinBottom: () => void;
}

export function useSmoothVirtuosoFollow({
  scrollerEl,
  active,
  isGenerating,
  enabled,
  isAtBottomRef,
  onPinChange,
}: UseSmoothVirtuosoFollowOptions): SmoothVirtuosoFollowResult {
  const [pinned, setPinned] = React.useState(true);
  const [inSettleQuiet, setInSettleQuiet] = React.useState(false);

  const pinnedRef = React.useRef(true);
  const lastUserEscapeAtRef = React.useRef(0);
  const lastScrollTopRef = React.useRef(0);
  const lastProgrammaticWriteAtRef = React.useRef(0);
  const lastWrittenScrollTopRef = React.useRef<number | null>(null);
  const scrollCarryRef = React.useRef(0);
  const remainingRef = React.useRef(0);
  const pendingDyRef = React.useRef(0);
  const selectingRef = React.useRef(false);
  const idleFramesRef = React.useRef(0);
  const prevGeneratingRef = React.useRef(isGenerating);
  const onPinChangeRef = React.useRef(onPinChange);
  onPinChangeRef.current = onPinChange;

  const setPinnedState = React.useCallback(
    (next: boolean) => {
      if (pinnedRef.current === next) return;
      pinnedRef.current = next;
      isAtBottomRef.current = next;
      setPinned(next);
      if (!next) {
        scrollCarryRef.current = 0;
        pendingDyRef.current = 0;
        setInSettleQuiet(false);
      }
      onPinChangeRef.current?.(next);
    },
    [isAtBottomRef],
  );

  // Virtuoso atBottomStateChange 的冷却门控入口：用户刚主动上翻 150ms 内绝不让滞后回调覆盖回 true
  const handleVirtuosoAtBottomStateChange = React.useCallback(
    (atBottom: boolean) => {
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      if (atBottom && now - lastUserEscapeAtRef.current <= USER_ESCAPE_COOLDOWN_MS) {
        return;
      }
      if (!atBottom && isGenerating && pinnedRef.current) {
        // 流式追底期间内容骤增可瞬时令 Virtuoso 报告 atBottom=false，但若非用户主动上翻则保持图钉由阻尼追底追上
        const recentlyWritten = now - lastProgrammaticWriteAtRef.current < 120;
        if (recentlyWritten || now - lastUserEscapeAtRef.current > USER_ESCAPE_COOLDOWN_MS) {
          return;
        }
      }
      setPinnedState(atBottom);
    },
    [isGenerating, setPinnedState],
  );

  // 切换容器时同步初值（如切会话/搜索聚焦）
  React.useEffect(() => {
    if (!scrollerEl) return;
    lastScrollTopRef.current = scrollerEl.scrollTop;
    lastWrittenScrollTopRef.current = null;
    if (isAtBottomRef.current !== pinnedRef.current) {
      pinnedRef.current = isAtBottomRef.current;
      setPinned(isAtBottomRef.current);
    }
  }, [isAtBottomRef, scrollerEl]);

  // 回合收尾级联静默窗：isGenerating 从 true → false 后多护航 260ms 吃净收尾高度变动
  React.useEffect(() => {
    const wasGenerating = prevGeneratingRef.current;
    prevGeneratingRef.current = isGenerating;
    if (isGenerating) {
      setInSettleQuiet(false);
      return;
    }
    if (wasGenerating && active && enabled && pinnedRef.current) {
      setInSettleQuiet(true);
      const timer = window.setTimeout(() => {
        setInSettleQuiet(false);
      }, FOLLOW_SETTLE_QUIET_MS);
      return () => window.clearTimeout(timer);
    }
    setInSettleQuiet(false);
  }, [isGenerating, active, enabled]);

  const repinBottom = React.useCallback(() => {
    lastUserEscapeAtRef.current = 0;
    scrollCarryRef.current = 0;
    idleFramesRef.current = 0;
    setPinnedState(true);
  }, [setPinnedState]);

  const isSmoothFollowing = active && enabled && (isGenerating || inSettleQuiet) && pinned;
  // 只要处于生成/收尾窗或已被用户解钉，都压制 Virtuoso 原生 followOutput，彻底防抢夺回底
  const suppressVirtuosoFollow = isSmoothFollowing || isGenerating || inSettleQuiet || !pinned;
  const shouldFollowRef = React.useRef(isSmoothFollowing);
  shouldFollowRef.current = isSmoothFollowing;

  // 原生用户输入监听：0 帧即时解钉 + 150ms 冷却 + 40px 自动回吸
  React.useEffect(() => {
    if (!scrollerEl) return;
    ensureGlobalMouseTracker();

    let touchStartY: number | null = null;

    const triggerUserEscape = () => {
      lastUserEscapeAtRef.current = performance.now();
      setPinnedState(false);
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < -0.5) {
        triggerUserEscape();
      }
    };

    const handleTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null;
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (touchStartY === null) return;
      const currentY = event.touches[0]?.clientY;
      if (currentY !== undefined && currentY - touchStartY > 5) {
        // 手指向下拖 = 视口向上回看历史，立即解钉
        triggerUserEscape();
      }
    };

    const handleTouchEnd = () => {
      touchStartY = null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      const rect = scrollerEl.getBoundingClientRect();
      if (event.clientX >= rect.right - SCROLLBAR_GUTTER_PX) {
        triggerUserEscape();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home") {
        triggerUserEscape();
      }
    };

    const handleScroll = () => {
      const now = performance.now();
      const currentTop = scrollerEl.scrollTop;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = currentTop;

      const isRecentProgrammatic =
        lastWrittenScrollTopRef.current !== null &&
        now - lastProgrammaticWriteAtRef.current < 90 &&
        Math.abs(currentTop - lastWrittenScrollTopRef.current) <= 2.5;
      if (isRecentProgrammatic) return;

      const distance = scrollerEl.scrollHeight - currentTop - scrollerEl.clientHeight;
      if (distance <= REPIN_BOTTOM_TOLERANCE_PX) {
        if (now - lastUserEscapeAtRef.current > USER_ESCAPE_COOLDOWN_MS) {
          setPinnedState(true);
        }
      } else if (currentTop < prevTop - 2) {
        // 只有真实向上滚离（而非流式内容增高引起的 distance 增大）才解钉，避免阻尼追底自我解钉
        lastUserEscapeAtRef.current = now;
        setPinnedState(false);
      }
    };

    scrollerEl.addEventListener("wheel", handleWheel, { passive: true });
    scrollerEl.addEventListener("touchstart", handleTouchStart, { passive: true });
    scrollerEl.addEventListener("touchmove", handleTouchMove, { passive: true });
    scrollerEl.addEventListener("touchend", handleTouchEnd, { passive: true });
    scrollerEl.addEventListener("pointerdown", handlePointerDown, { passive: true });
    scrollerEl.addEventListener("keydown", handleKeyDown, { passive: true });
    scrollerEl.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      scrollerEl.removeEventListener("wheel", handleWheel);
      scrollerEl.removeEventListener("touchstart", handleTouchStart);
      scrollerEl.removeEventListener("touchmove", handleTouchMove);
      scrollerEl.removeEventListener("touchend", handleTouchEnd);
      scrollerEl.removeEventListener("pointerdown", handlePointerDown);
      scrollerEl.removeEventListener("keydown", handleKeyDown);
      scrollerEl.removeEventListener("scroll", handleScroll);
    };
  }, [scrollerEl, setPinnedState]);

  // 活跃追随期临时关闭 overflow-anchor 与平滑滚动拦截，注册 FrameCoordinator 三相追底任务
  React.useEffect(() => {
    if (!scrollerEl || !isSmoothFollowing) return;

    const prevOverflowAnchor = scrollerEl.style.overflowAnchor;
    const prevScrollBehavior = scrollerEl.style.scrollBehavior;
    scrollerEl.style.overflowAnchor = "none";
    scrollerEl.style.scrollBehavior = "auto";
    idleFramesRef.current = 0;

    const coordinator = getStreamFrameCoordinator(scrollerEl.ownerDocument);
    const task: FrameTask = {
      read: () => {
        remainingRef.current = Math.max(
          0,
          scrollerEl.scrollHeight - scrollerEl.clientHeight - scrollerEl.scrollTop,
        );
        selectingRef.current = isUserSelectingInside(scrollerEl);
      },
      simulate: (_dtMs, growthDtMs) => {
        if (!shouldFollowRef.current || !pinnedRef.current) {
          pendingDyRef.current = 0;
          return false;
        }
        if (selectingRef.current) {
          pendingDyRef.current = 0;
          coordinator.markLayoutDirty();
          return true;
        }
        const remaining = remainingRef.current;
        if (remaining <= 0.5) {
          pendingDyRef.current = 0;
          scrollCarryRef.current = 0;
          idleFramesRef.current += 1;
          if (idleFramesRef.current >= IDLE_SLEEP_FRAMES) {
            // 已经完全贴底，暂时休眠等待下次高度变化唤醒（0% 空转）
            return false;
          }
          coordinator.markLayoutDirty();
          return true;
        }

        idleFramesRef.current = 0;
        if (prefersReducedMotion()) {
          pendingDyRef.current = remaining;
        } else {
          // 自适应无过冲阻尼时间常数 τ ∈ [20ms, 54ms]：小行柔和如提词器，大块骤增利落跟上
          const tau = Math.max(20, Math.min(54, 54 - remaining / 12));
          const alpha = 1 - Math.exp(-growthDtMs / tau);
          const minStep = 0.12 * growthDtMs;
          pendingDyRef.current = Math.min(remaining, Math.max(remaining * alpha, minStep));
        }
        coordinator.markLayoutDirty();
        return true;
      },
      write: () => {
        const dy = pendingDyRef.current;
        if (dy <= 0 || !pinnedRef.current || !shouldFollowRef.current) return;
        pendingDyRef.current = 0;

        scrollCarryRef.current += dy;
        if (scrollCarryRef.current < 0.5 && remainingRef.current > 1) return;
        const step = scrollCarryRef.current;
        scrollCarryRef.current = 0;

        const targetTop = scrollerEl.scrollTop + step;
        scrollerEl.scrollTop = targetTop;
        lastProgrammaticWriteAtRef.current = performance.now();
        lastWrittenScrollTopRef.current = scrollerEl.scrollTop;
        lastScrollTopRef.current = scrollerEl.scrollTop;
      },
      onVisibilityHidden: () => {
        if (!pinnedRef.current || !shouldFollowRef.current) return;
        scrollerEl.scrollTop = scrollerEl.scrollHeight;
        lastProgrammaticWriteAtRef.current = performance.now();
        lastWrittenScrollTopRef.current = scrollerEl.scrollTop;
        lastScrollTopRef.current = scrollerEl.scrollTop;
      },
    };

    const unsubscribe = coordinator.subscribe(task);
    coordinator.markLayoutDirty();

    // 监听容器与内部列表尺寸增长，休眠期间一有新行/高度增长立刻唤醒追底
    const wakeFollower = () => {
      if (!pinnedRef.current || !shouldFollowRef.current) return;
      idleFramesRef.current = 0;
      coordinator.wake(true);
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(wakeFollower);
      ro.observe(scrollerEl);
      if (scrollerEl.firstElementChild instanceof HTMLElement) {
        ro.observe(scrollerEl.firstElementChild);
      }
    }
    const mo = new MutationObserver(wakeFollower);
    mo.observe(scrollerEl, { subtree: true, childList: true, characterData: true });

    return () => {
      ro?.disconnect();
      mo.disconnect();
      unsubscribe();
      scrollerEl.style.overflowAnchor = prevOverflowAnchor;
      scrollerEl.style.scrollBehavior = prevScrollBehavior;
    };
  }, [scrollerEl, isSmoothFollowing]);

  return {
    isSmoothFollowing,
    suppressVirtuosoFollow,
    handleVirtuosoAtBottomStateChange,
    repinBottom,
  };
}
