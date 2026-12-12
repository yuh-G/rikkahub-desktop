/**
 * Layer 4: Virtuoso 兼容的 dsh-smooth-stream 滚动域提词器恒速跟随 + 防抢夺图钉（150ms 冷却 + 40px 回吸 + 划选冻结锁）。
 *
 * 算法模型（ported from dsh-smooth-stream teleprompterGlide.ts，运行在原生滚动域零 transform 撕裂）：
 * 1. 字符域相位前馈（FollowRevealPhaseTracker）：按实时吐字进度预推虚拟目标，在折行前已匀速下滑，消除“一行一跳”；
 * 2. 加速度受限巡航轨迹（FollowTrajectoryController）：在 72px 底部跑道对应的安全滞后带 [minLag, 60px] 内平稳推进；
 * 3. 大块与收尾弹簧交接（k=130, c=24, m=1，4 子步）：突增代码块/表格或回合结束时零过冲自然落底；
 * 4. 滞后闭环背压（0.55x ~ 1.0x）：经 StreamFollowSignal 回写吐字倍率，防止高速流撑爆跑道；
 * 5. 0 帧即时解钉：向上轻拨滚轮 1 格 (deltaY < -0.5)、手指下拉 > 5px、点击滚动条轨道/滑块、
 *    或按 PageUp / ArrowUp / Home 当场解钉并打 150ms 冷却戳；
 * 6. 鼠标拖拽划选保护：左键按住且选区落在 scrollerEl 内时暂停程序化写 scrollTop；
 * 7. 收尾静默窗 (1100ms)：完整覆盖末句排空与弹簧自然落底，期间保护图钉不被误解；
 * 8. 活跃追随期临时设置 overflow-anchor: none 并强制 scroll-behavior: auto 防止与浏览器原生机制打架；
 * 9. 不替代 react-virtuoso 容器，完整保留 firstItemIndex / skipAnimationFrameInResizeObserver / #185 防线。
 */

import * as React from "react";
import { prefersReducedMotion } from "~/lib/motion";
import { pickStreamFollowSource, type StreamFollowSignal } from "~/lib/stream-follow-signal";
import { FollowTrajectoryController } from "~/lib/stream-follow-trajectory";
import { getStreamFrameCoordinator, type FrameTask } from "~/lib/stream-frame-coordinator";

const USER_ESCAPE_COOLDOWN_MS = 150;
const REPIN_BOTTOM_TOLERANCE_PX = 40;
const FOLLOW_SETTLE_QUIET_MS = 1100;
const SCROLLBAR_GUTTER_PX = 18;
const IDLE_SLEEP_FRAMES = 6;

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
  const inSettleQuietRef = React.useRef(false);
  inSettleQuietRef.current = inSettleQuiet;
  const isGeneratingRef = React.useRef(isGenerating);
  isGeneratingRef.current = isGenerating;

  const controllerRef = React.useRef<FollowTrajectoryController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new FollowTrajectoryController();
  }

  const scrollerElRef = React.useRef<HTMLElement | null>(scrollerEl);
  scrollerElRef.current = scrollerEl;
  const lastUserEscapeAtRef = React.useRef(0);
  const lastScrollTopRef = React.useRef(0);
  const lastProgrammaticWriteAtRef = React.useRef(0);
  const lastWrittenScrollTopRef = React.useRef<number | null>(null);
  const floorRef = React.useRef(0);
  const readScrollTopRef = React.useRef(0);
  const desiredScrollTopRef = React.useRef<number | null>(null);
  const lastSourceRef = React.useRef<StreamFollowSignal | null>(null);
  const selectingRef = React.useRef(false);
  const idleFramesRef = React.useRef(0);
  const prevGeneratingRef = React.useRef(isGenerating);
  const onPinChangeRef = React.useRef(onPinChange);
  onPinChangeRef.current = onPinChange;

  const releaseBackpressure = React.useCallback(() => {
    if (lastSourceRef.current) {
      lastSourceRef.current.revealScale = 1;
      lastSourceRef.current = null;
    }
  }, []);

  const resetControllerFromScroller = React.useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const floor = Math.max(0, el.scrollHeight - el.clientHeight);
    controllerRef.current?.reset(el.scrollTop, floor);
    desiredScrollTopRef.current = null;
    idleFramesRef.current = 0;
  }, []);

  const setPinnedState = React.useCallback(
    (next: boolean) => {
      if (pinnedRef.current === next) return;
      pinnedRef.current = next;
      isAtBottomRef.current = next;
      setPinned(next);
      if (!next) {
        desiredScrollTopRef.current = null;
        releaseBackpressure();
        setInSettleQuiet(false);
      }
      onPinChangeRef.current?.(next);
    },
    [isAtBottomRef, releaseBackpressure],
  );

  // Virtuoso atBottomStateChange 的冷却门控入口：用户刚主动上翻 150ms 内绝不让滞后回调覆盖回 true
  const handleVirtuosoAtBottomStateChange = React.useCallback(
    (atBottom: boolean) => {
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      if (atBottom && now - lastUserEscapeAtRef.current <= USER_ESCAPE_COOLDOWN_MS) {
        return;
      }
      if (!atBottom && (isGenerating || inSettleQuietRef.current) && pinnedRef.current) {
        // 提词器轨迹运行在滞后带内时 Virtuoso 会报告 atBottom=false，
        // 只要非用户主动上翻就保持图钉交由提词器轨迹平滑推进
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
    releaseBackpressure();
    resetControllerFromScroller(scrollerEl);
    if (isAtBottomRef.current !== pinnedRef.current) {
      pinnedRef.current = isAtBottomRef.current;
      setPinned(isAtBottomRef.current);
    }
  }, [isAtBottomRef, releaseBackpressure, resetControllerFromScroller, scrollerEl]);

  // 回合收尾静默窗：isGenerating 从 true → false 后护航 1100ms 吃净末句排空与弹簧自然落底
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
    idleFramesRef.current = 0;
    resetControllerFromScroller(scrollerElRef.current);
    setPinnedState(true);
  }, [resetControllerFromScroller, setPinnedState]);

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
        // 只有真实向上滚离（而非流式内容增高引起的 distance 增大）才解钉，避免滞后带自我解钉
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

  // 活跃追随期临时关闭 overflow-anchor 与平滑滚动拦截，注册 FrameCoordinator 三相提词器任务
  React.useEffect(() => {
    if (!scrollerEl || !isSmoothFollowing) return;

    const prevOverflowAnchor = scrollerEl.style.overflowAnchor;
    const prevScrollBehavior = scrollerEl.style.scrollBehavior;
    scrollerEl.style.overflowAnchor = "none";
    scrollerEl.style.scrollBehavior = "auto";
    resetControllerFromScroller(scrollerEl);

    const coordinator = getStreamFrameCoordinator(scrollerEl.ownerDocument);
    const task: FrameTask = {
      read: () => {
        floorRef.current = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
        readScrollTopRef.current = scrollerEl.scrollTop;
        selectingRef.current = isUserSelectingInside(scrollerEl);
        const picked = pickStreamFollowSource(scrollerEl);
        if (lastSourceRef.current && lastSourceRef.current !== picked) {
          lastSourceRef.current.revealScale = 1;
        }
        lastSourceRef.current = picked;
      },
      simulate: (_dtMs, growthDtMs) => {
        if (!shouldFollowRef.current || !pinnedRef.current) {
          desiredScrollTopRef.current = null;
          releaseBackpressure();
          return false;
        }
        if (selectingRef.current) {
          desiredScrollTopRef.current = null;
          if (lastSourceRef.current) lastSourceRef.current.revealScale = 1;
          coordinator.markLayoutDirty();
          return true;
        }

        const source = lastSourceRef.current;
        const out = controllerRef.current!.step({
          dtMs: growthDtMs,
          floorPx: floorRef.current,
          scrollTopPx: readScrollTopRef.current,
          revealedUnits: source ? source.units : null,
          speedCps: source ? source.speedCps : 60,
          terminal: !isGeneratingRef.current && inSettleQuietRef.current,
          reducedMotion: prefersReducedMotion(),
        });

        desiredScrollTopRef.current = out.scrollTopPx;
        if (source) {
          source.revealScale = out.revealScale;
        }

        if (out.mode === "settled" && out.lagPx <= 0.4) {
          idleFramesRef.current += 1;
          if (idleFramesRef.current >= IDLE_SLEEP_FRAMES) {
            return false;
          }
        } else {
          idleFramesRef.current = 0;
        }

        coordinator.markLayoutDirty();
        return true;
      },
      write: () => {
        const desired = desiredScrollTopRef.current;
        desiredScrollTopRef.current = null;
        if (desired === null || !pinnedRef.current || !shouldFollowRef.current) return;

        const beforeTop = scrollerEl.scrollTop;
        if (Math.abs(desired - beforeTop) <= 0.01) return;

        scrollerEl.scrollTop = desired;
        const actualTop = scrollerEl.scrollTop;
        if (Math.abs(actualTop - beforeTop) > 0) {
          lastProgrammaticWriteAtRef.current = performance.now();
          lastWrittenScrollTopRef.current = actualTop;
          lastScrollTopRef.current = actualTop;
        }
      },
      onVisibilityHidden: () => {
        if (!pinnedRef.current || !shouldFollowRef.current) return;
        releaseBackpressure();
        const floor = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
        scrollerEl.scrollTop = floor;
        controllerRef.current?.reset(scrollerEl.scrollTop, floor);
        lastProgrammaticWriteAtRef.current = performance.now();
        lastWrittenScrollTopRef.current = scrollerEl.scrollTop;
        lastScrollTopRef.current = scrollerEl.scrollTop;
      },
    };

    const unsubscribe = coordinator.subscribe(task);
    coordinator.markLayoutDirty();

    // 监听容器与 Virtuoso 内部列表高度增长，休眠期间一有换行/高度增长立刻唤醒追底；
    // 仅使用 ResizeObserver + 浅层 childList 观察（移除整树 subtree/characterData 风暴）
    const wakeFollower = () => {
      if (!pinnedRef.current || !shouldFollowRef.current) return;
      idleFramesRef.current = 0;
      coordinator.wake(true);
    };

    let ro: ResizeObserver | null = null;
    const observedEls = new Set<Element>();
    const syncObservedChildren = () => {
      if (!ro) return;
      const desired = new Set<Element>([scrollerEl]);
      const viewport = scrollerEl.firstElementChild;
      if (viewport instanceof HTMLElement) {
        desired.add(viewport);
        if (viewport.firstElementChild instanceof HTMLElement) {
          desired.add(viewport.firstElementChild);
        }
      }
      for (const el of observedEls) {
        if (!desired.has(el)) {
          ro.unobserve(el);
          observedEls.delete(el);
        }
      }
      for (const el of desired) {
        if (!observedEls.has(el)) {
          ro.observe(el);
          observedEls.add(el);
        }
      }
    };

    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(wakeFollower);
      syncObservedChildren();
    }
    const mo = new MutationObserver(() => {
      syncObservedChildren();
      wakeFollower();
    });
    mo.observe(scrollerEl, { childList: true });
    if (scrollerEl.firstElementChild instanceof HTMLElement) {
      mo.observe(scrollerEl.firstElementChild, { childList: true });
    }

    return () => {
      ro?.disconnect();
      observedEls.clear();
      mo.disconnect();
      unsubscribe();
      releaseBackpressure();
      scrollerEl.style.overflowAnchor = prevOverflowAnchor;
      scrollerEl.style.scrollBehavior = prevScrollBehavior;
    };
  }, [isSmoothFollowing, releaseBackpressure, resetControllerFromScroller, scrollerEl]);

  return {
    isSmoothFollowing,
    suppressVirtuosoFollow,
    handleVirtuosoAtBottomStateChange,
    repinBottom,
  };
}
