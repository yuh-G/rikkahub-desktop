/**
 * 通用滚动容器提词器跟随引擎（供主时间线、思维链预览小窗、终端实时输出共用）。
 *
 * 核心契约：
 * 1. 注册滚动容器层级（registerStreamFollowScroller），配合「最近已溢出容器优先」信源归属；
 * 2. 统一由 StreamFrameCoordinator 单一 rAF 三相调度（Read → Simulate → Write），零读写交叉 reflow；
 * 3. 0 帧嵌套感知解钉：滚轮上滑 / 手指下拉 / 滚动条轨道按下 / PageUp / ArrowUp / Home / 向上滚动
 *    立即解钉并打 150ms 冷却戳；内层可滚子容器消化掉的手势不误伤外层容器；
 * 4. 鼠标拖拽划选保护：左键按住且选区落在容器内时暂停程序化写 scrollTop；
 * 5. 精准收尾交接：仅当 streaming === false 且关联 StreamFollowSignal 已排空（!source.active）时
 *    才切入过阻尼二阶弹簧落底，避免 StreamRevealEngine 末句 settling 阶段被提前打断；
 * 6. 活跃追随期临时设置 overflow-anchor: none 与 scroll-behavior: auto；6 帧静默自动休眠（0% CPU）。
 */

import * as React from "react";
import { prefersReducedMotion } from "~/lib/motion";
import {
  isEventConsumedByNestedScroller,
  pickStreamFollowSource,
  registerStreamFollowScroller,
  type StreamFollowSignal,
} from "~/lib/stream-follow-signal";
import {
  FollowTrajectoryController,
  type FollowTrajectoryConfig,
} from "~/lib/stream-follow-trajectory";
import { getStreamFrameCoordinator, type FrameTask } from "~/lib/stream-frame-coordinator";

export const USER_ESCAPE_COOLDOWN_MS = 150;
const DEFAULT_REPIN_BOTTOM_TOLERANCE_PX = 40;
const DEFAULT_FOLLOW_SETTLE_QUIET_MS = 1100;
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

export interface UseSmoothContainerFollowOptions {
  /** 真实可滚动 DOM 容器。 */
  scrollerEl: HTMLElement | null;
  /** 容器是否处于激活可见态（保活隐藏面板传 false 以保证 0% rAF 开销）。 */
  active?: boolean;
  /** 内容是否正在流式生成中。 */
  streaming: boolean;
  /** 是否允许自动跟底。 */
  enabled?: boolean;
  /** 挂载或重新激活时若处于贴底态，在首帧绘制前同步定位至底端（用于思维链预览/终端输出防顶行闪现）。 */
  seedAtBottomOnMount?: boolean;
  /** 手动滚回距底该阈值内自动恢复图钉。 */
  repinTolerancePx?: number;
  /** streaming 结束后护航收尾与落底的静默时长（ms）。 */
  settleQuietMs?: number;
  /** 提词器轨迹规格（跑道高度、初始行高/列宽等）。 */
  trajectoryConfig?: FollowTrajectoryConfig;
  /** 初始图钉态（默认 true）。 */
  initialPinned?: boolean;
  /** 解钉/回吸状态变化回调。 */
  onPinChange?: (pinned: boolean) => void;
}

export interface SmoothContainerFollowResult {
  pinned: boolean;
  isSmoothFollowing: boolean;
  inSettleQuiet: boolean;
  pinnedRef: React.MutableRefObject<boolean>;
  lastUserEscapeAtRef: React.MutableRefObject<number>;
  lastProgrammaticWriteAtRef: React.MutableRefObject<number>;
  setPinnedState: (next: boolean) => void;
  repinBottom: () => void;
}

export function useSmoothContainerFollow({
  scrollerEl,
  active = true,
  streaming,
  enabled = true,
  seedAtBottomOnMount = false,
  repinTolerancePx = DEFAULT_REPIN_BOTTOM_TOLERANCE_PX,
  settleQuietMs = DEFAULT_FOLLOW_SETTLE_QUIET_MS,
  trajectoryConfig,
  initialPinned = true,
  onPinChange,
}: UseSmoothContainerFollowOptions): SmoothContainerFollowResult {
  const [pinned, setPinned] = React.useState(initialPinned);
  const [inSettleQuiet, setInSettleQuiet] = React.useState(false);

  const pinnedRef = React.useRef(initialPinned);
  const inSettleQuietRef = React.useRef(false);
  inSettleQuietRef.current = inSettleQuiet;
  const streamingRef = React.useRef(streaming);
  streamingRef.current = streaming;

  const controllerRef = React.useRef<FollowTrajectoryController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new FollowTrajectoryController(trajectoryConfig);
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
  const hasFreshReadRef = React.useRef(false);
  const idleFramesRef = React.useRef(0);
  const prevStreamingRef = React.useRef(streaming);
  const onPinChangeRef = React.useRef(onPinChange);
  onPinChangeRef.current = onPinChange;

  // 在 streaming: true → false 当次渲染同步衔接静默窗，彻底消除 1 帧退订重建与尾速归零
  const enteringSettleQuiet =
    prevStreamingRef.current && !streaming && active && enabled && pinned;
  const effectiveSettleQuiet = inSettleQuiet || enteringSettleQuiet;
  inSettleQuietRef.current = effectiveSettleQuiet;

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
      setPinned(next);
      if (!next) {
        desiredScrollTopRef.current = null;
        releaseBackpressure();
        setInSettleQuiet(false);
      }
      onPinChangeRef.current?.(next);
    },
    [releaseBackpressure],
  );

  // 登记当前滚动容器，使嵌套信源归属能够精准识别内层溢出容器
  React.useEffect(() => {
    if (!scrollerEl || !active || !enabled) return;
    return registerStreamFollowScroller(scrollerEl);
  }, [active, enabled, scrollerEl]);

  // 切换容器或在首帧绘制前对内层预览窗做同步底端播种（零顶行闪现）
  React.useLayoutEffect(() => {
    if (!scrollerEl) return;
    if (seedAtBottomOnMount && enabled && pinnedRef.current) {
      const floor = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
      if (floor > 0 && Math.abs(scrollerEl.scrollTop - floor) > 1) {
        scrollerEl.scrollTop = floor;
        lastProgrammaticWriteAtRef.current =
          typeof performance !== "undefined" ? performance.now() : 0;
        lastWrittenScrollTopRef.current = scrollerEl.scrollTop;
      }
    } else {
      lastWrittenScrollTopRef.current = null;
    }
    lastScrollTopRef.current = scrollerEl.scrollTop;
    releaseBackpressure();
    resetControllerFromScroller(scrollerEl);
  }, [enabled, releaseBackpressure, resetControllerFromScroller, scrollerEl, seedAtBottomOnMount]);

  // 流结束收尾静默窗：streaming true → false 后继续护航末句排空与过阻尼弹簧自然落底
  React.useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = streaming;
    if (streaming) {
      setInSettleQuiet(false);
      return;
    }
    if (wasStreaming && active && enabled && pinnedRef.current) {
      setInSettleQuiet(true);
      const timer = window.setTimeout(() => {
        setInSettleQuiet(false);
      }, settleQuietMs);
      return () => window.clearTimeout(timer);
    }
    setInSettleQuiet(false);
  }, [active, enabled, settleQuietMs, streaming]);

  const repinBottom = React.useCallback(() => {
    lastUserEscapeAtRef.current = 0;
    idleFramesRef.current = 0;
    resetControllerFromScroller(scrollerElRef.current);
    setPinnedState(true);
  }, [resetControllerFromScroller, setPinnedState]);

  const isSmoothFollowing = active && enabled && (streaming || effectiveSettleQuiet) && pinned;
  const shouldFollowRef = React.useRef(isSmoothFollowing);
  shouldFollowRef.current = isSmoothFollowing;

  // 原生用户输入监听：0 帧嵌套感知解钉 + 150ms 冷却 + 回底自动回吸
  React.useEffect(() => {
    if (!scrollerEl) return;
    ensureGlobalMouseTracker();

    let touchStartY: number | null = null;
    let touchTarget: EventTarget | null = null;

    const triggerUserEscape = () => {
      lastUserEscapeAtRef.current = performance.now();
      setPinnedState(false);
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < -0.5) {
        if (isEventConsumedByNestedScroller(event.target, scrollerEl, event.deltaY)) return;
        triggerUserEscape();
      }
    };

    const handleTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null;
      touchTarget = event.target;
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (touchStartY === null) return;
      const currentY = event.touches[0]?.clientY;
      if (currentY !== undefined && currentY - touchStartY > 5) {
        if (isEventConsumedByNestedScroller(touchTarget ?? event.target, scrollerEl, -1)) return;
        triggerUserEscape();
      }
    };

    const handleTouchEnd = () => {
      touchStartY = null;
      touchTarget = null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (isEventConsumedByNestedScroller(event.target, scrollerEl)) return;
      const rect = scrollerEl.getBoundingClientRect();
      if (event.clientX >= rect.right - SCROLLBAR_GUTTER_PX) {
        triggerUserEscape();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home") {
        if (isEventConsumedByNestedScroller(event.target, scrollerEl)) return;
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
      if (distance <= repinTolerancePx) {
        if (now - lastUserEscapeAtRef.current > USER_ESCAPE_COOLDOWN_MS) {
          setPinnedState(true);
        }
      } else if (currentTop < prevTop - 2) {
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
  }, [repinTolerancePx, scrollerEl, setPinnedState]);

  // 活跃追随期注册 FrameCoordinator 三相提词器任务 + 浅层 ResizeObserver 唤醒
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
        const currentTop = scrollerEl.scrollTop;
        floorRef.current = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
        readScrollTopRef.current = currentTop;
        selectingRef.current = isUserSelectingInside(scrollerEl);
        hasFreshReadRef.current = true;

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
        // 已进入静默休眠且本帧未触发 Phase 1 read（仅其它任务唤醒时钟）时，跳过陈旧几何积分
        if (idleFramesRef.current >= IDLE_SLEEP_FRAMES && !hasFreshReadRef.current) {
          return false;
        }
        hasFreshReadRef.current = false;
        if (selectingRef.current) {
          desiredScrollTopRef.current = null;
          if (lastSourceRef.current) lastSourceRef.current.revealScale = 1;
          coordinator.markLayoutDirty();
          return true;
        }

        const source = lastSourceRef.current;
        const sourceRevealing = source !== null && source.active;
        const out = controllerRef.current!.step({
          dtMs: growthDtMs,
          floorPx: floorRef.current,
          scrollTopPx: readScrollTopRef.current,
          revealedUnits: source ? source.units : null,
          speedCps: source ? source.speedCps : 60,
          // 仅当上游结束且文字缓释队列已彻底排空后才切入弹簧落底，防止末句排空被提前打断
          terminal: !streamingRef.current && !sourceRevealing,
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
        if (!pinnedRef.current || !shouldFollowRef.current) {
          desiredScrollTopRef.current = null;
          return;
        }

        const desired = desiredScrollTopRef.current;
        desiredScrollTopRef.current = null;
        if (desired === null) return;

        // 仅依据 Phase 1 采得的 readScrollTopRef 判定写差，不在 Phase 3 读 scrollTop 杜绝强制 reflow
        const beforeTop = readScrollTopRef.current;
        if (Math.abs(desired - beforeTop) <= 0.01) return;

        scrollerEl.scrollTop = desired;
        lastProgrammaticWriteAtRef.current = performance.now();
        lastWrittenScrollTopRef.current = desired;
        lastScrollTopRef.current = desired;
        readScrollTopRef.current = desired;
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
      const firstChild = scrollerEl.firstElementChild;
      if (firstChild instanceof HTMLElement) {
        desired.add(firstChild);
        if (firstChild.firstElementChild instanceof HTMLElement) {
          desired.add(firstChild.firstElementChild);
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
    pinned,
    isSmoothFollowing,
    inSettleQuiet: effectiveSettleQuiet,
    pinnedRef,
    lastUserEscapeAtRef,
    lastProgrammaticWriteAtRef,
    setPinnedState,
    repinBottom,
  };
}
