/**
 * Layer 4: Virtuoso 兼容帧同步过阻尼二阶提词器追底 + Open-Claude-UI 防抢夺图钉（150ms 冷却 + 40px 回吸 + 划选冻结锁）。
 *
 * 工程防暗坑护航：
 * 1. 二阶过阻尼弹簧 (k=105, c=22, ζ≈1.073 > 1)：换行瞬间初速度 v(0)=0 零冲击，0% 过冲，
 *    连续换行间速度自然衔接如提词器平滑上滑；
 * 2. 亚像素残差守恒：在 100%/125% DPI 下 Chromium 截断 scrollTop 小数位时保留未消耗残差，消除粘滞跳动；
 * 3. 0 帧即时解钉：向上轻拨滚轮 1 格 (deltaY < -0.5)、手指下拉 > 5px、点击滚动条轨道/滑块、
 *    或按 PageUp / ArrowUp / Home 当场解钉并打 150ms 冷却戳；
 * 4. 鼠标拖拽划选保护：左键按住且选区落在 scrollerEl 内时暂停程序化写 scrollTop；
 * 5. 收尾级联静默窗 (460ms)：覆盖 250ms 末句排空 + 210ms 末行弹簧滑落，期间同样保护图钉不被误解；
 * 6. 活跃追随期临时设置 overflow-anchor: none 并强制 scroll-behavior: auto 防止与浏览器原生机制打架；
 * 7. 不替代 react-virtuoso 容器，完整保留 firstItemIndex / skipAnimationFrameInResizeObserver / #185 防线。
 */

import * as React from "react";
import { prefersReducedMotion } from "~/lib/motion";
import { getStreamFrameCoordinator, type FrameTask } from "~/lib/stream-frame-coordinator";

const USER_ESCAPE_COOLDOWN_MS = 150;
const REPIN_BOTTOM_TOLERANCE_PX = 40;
const FOLLOW_SETTLE_QUIET_MS = 460;
const SCROLLBAR_GUTTER_PX = 18;
const IDLE_SLEEP_FRAMES = 6;

const SPRING_STIFFNESS = 105;
const SPRING_DAMPING = 22;
const SPRING_MASS = 1;
const SPRING_SUBSTEPS = 4;
const SPRING_MAX_DT_SECONDS = 0.032;

export interface TeleprompterSpringStep {
  readonly advancePx: number;
  readonly velocityPxPerSec: number;
}

/**
 * 4 子步半隐式过阻尼二阶提词器弹簧积分器。
 * 基础阻尼比 ζ = 22 / (2 * sqrt(105)) ≈ 1.073 > 1（严格零过冲、v(0)=0 零顿挫起滑）；
 * 面对突然插入的大块（>140px）按等阻尼比柔和提刚度，保证大块仍利落落位且零回弹。
 */
export function stepTeleprompterSpring(
  lagPx: number,
  velocityPxPerSec: number,
  dtMs: number,
): TeleprompterSpringStep {
  if (lagPx <= 0 || dtMs <= 0) {
    return { advancePx: 0, velocityPxPerSec: 0 };
  }
  let lag = lagPx;
  let vel = Math.max(0, velocityPxPerSec);
  const k =
    lag > 140
      ? SPRING_STIFFNESS + Math.min(60, (lag - 140) * 0.25)
      : SPRING_STIFFNESS;
  const c = lag > 140 ? 2.14 * Math.sqrt(k) : SPRING_DAMPING;
  const clampedDtS = Math.min(SPRING_MAX_DT_SECONDS, dtMs / 1000);
  const subDt = clampedDtS / SPRING_SUBSTEPS;

  for (let i = 0; i < SPRING_SUBSTEPS; i += 1) {
    const accel = (k * lag - c * vel) / SPRING_MASS;
    vel = Math.max(0, vel + accel * subDt);
    const step = vel * subDt;
    if (step >= lag) {
      return { advancePx: lagPx, velocityPxPerSec: 0 };
    }
    lag -= step;
  }

  return { advancePx: lagPx - lag, velocityPxPerSec: vel };
}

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
  const lastUserEscapeAtRef = React.useRef(0);
  const lastScrollTopRef = React.useRef(0);
  const lastProgrammaticWriteAtRef = React.useRef(0);
  const lastWrittenScrollTopRef = React.useRef<number | null>(null);
  const scrollCarryRef = React.useRef(0);
  const velocityRef = React.useRef(0);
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
        velocityRef.current = 0;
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
      if (!atBottom && (isGenerating || inSettleQuietRef.current) && pinnedRef.current) {
        // 流式追底及收尾滑落期间内容增高可瞬时令 Virtuoso 报告 atBottom=false，
        // 只要非用户主动上翻就保持图钉交由二阶弹簧丝滑追上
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
    scrollCarryRef.current = 0;
    velocityRef.current = 0;
    if (isAtBottomRef.current !== pinnedRef.current) {
      pinnedRef.current = isAtBottomRef.current;
      setPinned(isAtBottomRef.current);
    }
  }, [isAtBottomRef, scrollerEl]);

  // 回合收尾级联静默窗：isGenerating 从 true → false 后多护航 460ms 吃净末句排空与末行弹簧滑落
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
    velocityRef.current = 0;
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
          velocityRef.current = 0;
          return false;
        }
        if (selectingRef.current) {
          pendingDyRef.current = 0;
          velocityRef.current = 0;
          coordinator.markLayoutDirty();
          return true;
        }
        const rawRemaining = remainingRef.current;
        if (rawRemaining <= 0.4) {
          pendingDyRef.current = 0;
          scrollCarryRef.current = 0;
          velocityRef.current = 0;
          idleFramesRef.current += 1;
          if (idleFramesRef.current >= IDLE_SLEEP_FRAMES) {
            // 已经完全贴底，暂时休眠等待下次高度变化唤醒（0% 空转）
            return false;
          }
          coordinator.markLayoutDirty();
          return true;
        }

        idleFramesRef.current = 0;
        const logicalRemaining = Math.max(0, rawRemaining - scrollCarryRef.current);
        if (prefersReducedMotion()) {
          pendingDyRef.current = rawRemaining;
          scrollCarryRef.current = 0;
          velocityRef.current = 0;
        } else if (logicalRemaining <= 0.05) {
          pendingDyRef.current = 0;
        } else {
          // 4 子步过阻尼二阶提词器弹簧：换行零初速柔和起滑，连续换行间保持顺滑速度衔接
          const step = stepTeleprompterSpring(logicalRemaining, velocityRef.current, growthDtMs);
          velocityRef.current = step.velocityPxPerSec;
          pendingDyRef.current = step.advancePx;
        }
        coordinator.markLayoutDirty();
        return true;
      },
      write: () => {
        const desiredDelta = scrollCarryRef.current + pendingDyRef.current;
        pendingDyRef.current = 0;
        if (desiredDelta <= 0.01 || !pinnedRef.current || !shouldFollowRef.current) return;

        const beforeTop = scrollerEl.scrollTop;
        const maxTop = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
        const targetTop = Math.min(maxTop, beforeTop + desiredDelta);
        scrollerEl.scrollTop = targetTop;

        const actualTop = scrollerEl.scrollTop;
        const actualMoved = Math.max(0, actualTop - beforeTop);
        // 亚像素残差守恒：在 1x / 1.25x DPI 截断 scrollTop 时保留未消费小数，绝不丢步或粘滞
        scrollCarryRef.current =
          targetTop >= maxTop - 0.05 ? 0 : Math.max(0, Math.min(2, desiredDelta - actualMoved));

        if (actualMoved > 0 || Math.abs(actualTop - beforeTop) > 0) {
          lastProgrammaticWriteAtRef.current = performance.now();
          lastWrittenScrollTopRef.current = actualTop;
          lastScrollTopRef.current = actualTop;
        }
      },
      onVisibilityHidden: () => {
        if (!pinnedRef.current || !shouldFollowRef.current) return;
        scrollCarryRef.current = 0;
        velocityRef.current = 0;
        scrollerEl.scrollTop = scrollerEl.scrollHeight;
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
