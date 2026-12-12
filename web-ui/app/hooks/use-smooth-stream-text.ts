import * as React from "react";
import { prefersReducedMotion } from "~/lib/motion";
import { getStreamFrameCoordinator, type FrameTask } from "~/lib/stream-frame-coordinator";
import { StreamRevealEngine, type StreamRevealPhase } from "~/lib/stream-reveal-engine";

export interface UseSmoothStreamTextOptions {
  /** 当前内容是否正处于流式生成态。历史消息传 false 走 0ms 同步直通。 */
  streaming: boolean;
  /** 允许调用方显式关闭缓释（默认 true）。 */
  enabled?: boolean;
}

export interface SmoothStreamTextResult {
  /** 平滑缓释后的当前展示文本（传给 <Markdown content={...} />）。 */
  text: string;
  /** 绑定缓释引擎相位：settling 排空期间保持 true，确保 Markdown 不提前退出 streaming 模式。 */
  isAnimating: boolean;
  phase: StreamRevealPhase;
  /** 实时流速引用（chars/s），供 Layer 3 墨水晕开动态调节尾部窗口长度。 */
  speedCpsRef: React.MutableRefObject<number>;
}

/**
 * 将后端 33ms 攒批 / 上游突发到达的流式文本转化为 60/120/144Hz 丝滑连续水流。
 *
 * 铁律：
 * - 绝不延迟 store 权威数据，仅作用于展示视图层；
 * - 历史静态消息挂载时 0ms 直通且零 rAF 订阅；
 * - SSR / reduced-motion / 页面隐藏态自动 100% 同步直通。
 */
export function useSmoothStreamText(
  rawText: string,
  options: UseSmoothStreamTextOptions,
): SmoothStreamTextResult {
  const { streaming, enabled = true } = options;
  const bypass = !enabled || typeof window === "undefined" || prefersReducedMotion();

  const speedCpsRef = React.useRef(60);
  const engineRef = React.useRef<StreamRevealEngine | null>(null);
  if (!engineRef.current) {
    const now = typeof performance !== "undefined" ? performance.now() : 0;
    engineRef.current = new StreamRevealEngine(rawText, !bypass && streaming, now);
  }

  const [view, setView] = React.useState<{
    text: string;
    phase: StreamRevealPhase;
  }>(() => {
    const snap = engineRef.current!.getSnapshot();
    return { text: snap.text, phase: snap.phase };
  });

  // 持有待在 Phase 3 write 提交的快照，确保读写相位清晰分离。
  const pendingViewRef = React.useRef<{ text: string; phase: StreamRevealPhase } | null>(null);
  const unsubscribeRef = React.useRef<(() => void) | null>(null);
  const taskRef = React.useRef<FrameTask | null>(null);

  const stopLoop = React.useCallback(() => {
    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
  }, []);

  if (!taskRef.current) {
    taskRef.current = {
      simulate: (_dtMs, growthDtMs, now) => {
        const engine = engineRef.current;
        if (!engine) return false;
        const snap = engine.step(growthDtMs, now);
        speedCpsRef.current = snap.speedCps;
        if (snap.changed) {
          pendingViewRef.current = { text: snap.text, phase: snap.phase };
        }
        return engine.hasWork();
      },
      write: () => {
        const next = pendingViewRef.current;
        if (next) {
          pendingViewRef.current = null;
          setView((prev) =>
            prev.text === next.text && prev.phase === next.phase ? prev : next,
          );
        }
        const engine = engineRef.current;
        if (engine && !engine.hasWork()) {
          stopLoop();
        }
      },
      onVisibilityHidden: () => {
        const engine = engineRef.current;
        if (!engine) return;
        const snap = engine.flush();
        speedCpsRef.current = snap.speedCps;
        pendingViewRef.current = null;
        stopLoop();
        if (snap.changed) {
          setView({ text: snap.text, phase: snap.phase });
        }
      },
    };
  }

  React.useLayoutEffect(() => {
    const engine = engineRef.current!;
    const now = typeof performance !== "undefined" ? performance.now() : 0;

    if (bypass || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
      stopLoop();
      engine.sync(rawText, streaming, now);
      const snap = engine.flush();
      speedCpsRef.current = snap.speedCps;
      setView((prev) =>
        prev.text === snap.text && prev.phase === snap.phase
          ? prev
          : { text: snap.text, phase: snap.phase },
      );
      return;
    }

    const immediateChange = engine.sync(rawText, streaming, now);
    const snap = engine.getSnapshot();
    speedCpsRef.current = snap.speedCps;
    if (immediateChange) {
      setView((prev) =>
        prev.text === snap.text && prev.phase === snap.phase
          ? prev
          : { text: snap.text, phase: snap.phase },
      );
    }

    if (engine.hasWork()) {
      const coordinator = getStreamFrameCoordinator();
      if (!unsubscribeRef.current && taskRef.current) {
        unsubscribeRef.current = coordinator.subscribe(taskRef.current);
      } else {
        coordinator.wake();
      }
    } else {
      stopLoop();
    }
  }, [rawText, streaming, bypass, stopLoop]);

  React.useEffect(() => stopLoop, [stopLoop]);

  if (bypass) {
    return {
      text: rawText,
      isAnimating: streaming,
      phase: streaming ? (rawText.length > 0 ? "streaming" : "idle") : "done",
      speedCpsRef,
    };
  }

  return {
    text: view.text,
    isAnimating: view.phase === "streaming" || view.phase === "settling",
    phase: view.phase,
    speedCpsRef,
  };
}
