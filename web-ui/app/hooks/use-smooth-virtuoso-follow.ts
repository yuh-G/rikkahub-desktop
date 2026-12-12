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
  document.addEventListener("blur", clearDown, { passive: true });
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
  /** 当前是否由本引擎接管平滑追底（此时 Virtuoso 应传 followOutput={false} 防硬跳打架）。 */
  isSmoothFollowing: boolean;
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
  const programmaticScrollRef = React.useRef(false);
  const scrollCarryRef = React.useRef(0);
  const remainingRef = React.useRef(0);
  const pendingDyRef = React.useRef(0);
  const selectingRef = React.useRef(false);
  const idleFramesRef = React.useRef(0);
  const prevGeneratingRef = React.useRef(isGenerating);
  const onPinChangeRef = React.useRef(onPinChange);
  onPinChangeRef.current = onPinChange;

  // 同步外部 isAtBottomRef 初值变化（如切会话/初始定位）
  React.useEffect(() => {
    if (isAtBottomRef.current !== pinnedRef.current) {
      // 若用户刚在 150ms 内主动上翻脱钉，绝不让滞后的 Virtuoso 回调覆盖解钉态
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      if (isAtBottomRef.current && now - lastUserEscapeAtRef.current <= USER_ESCAPE_COOLDOWN_MS) {
        return;
      }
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

  const repinBottom = React.useCallback(() => {
    lastUserEscapeAtRef.current = 0;
    scrollCarryRef.current = 0;
    idleFramesRef.current = 0;
    setPinnedState(true);
  }, [setPinnedState]);

  const isSmoothFollowing = active && enabled && (isGenerating || inSettleQuiet) && pinned;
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
      if (programmaticScrollRef.current) {
        programmaticScrollRef.current = false;
        return;
      }
      const now = performance.now();
      const distance = scrollerEl.scrollHeight - scrollerEl.scrollTop - scrollerEl.clientHeight;
      if (distance <= REPIN_BOTTOM_TOLERANCE_PX) {
        if (now - lastUserEscapeAtRef.current > USER_ESCAPE_COOLDOWN_MS) {
          setPinnedState(true);
        }
      } else if (distance > REPIN_BOTTOM_TOLERANCE_PX + 20) {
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

  // 活跃追随期临时关闭 overflow-anchor 并注册 FrameCoordinator 三相追底任务
  React.useEffect(() => {
    if (!scrollerEl || !isSmoothFollowing) return;

    const prevOverflowAnchor = scrollerEl.style.overflowAnchor;
    scrollerEl.style.overflowAnchor = "none";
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

        const prevBehavior = scrollerEl.style.scrollBehavior;
        const computedBehavior = window.getComputedStyle(scrollerEl).scrollBehavior;
        if (computedBehavior !== "auto") {
          scrollerEl.style.scrollBehavior = "auto";
        }

        programmaticScrollRef.current = true;
        scrollerEl.scrollTop += step;
        // 若浏览器未触发 scroll 事件（例如已触顶/底），微任务兜底复位标志
        queueMicrotask(() => {
          programmaticScrollRef.current = false;
        });

        if (computedBehavior !== "auto") {
          scrollerEl.style.scrollBehavior = prevBehavior;
        }
      },
      onVisibilityHidden: () => {
        if (!pinnedRef.current || !shouldFollowRef.current) return;
        programmaticScrollRef.current = true;
        scrollerEl.scrollTop = scrollerEl.scrollHeight;
        queueMicrotask(() => {
          programmaticScrollRef.current = false;
        });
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
    };
  }, [scrollerEl, isSmoothFollowing]);

  return { isSmoothFollowing, repinBottom };
}
