/**
 * Floating play-bar. Direct PC port of Android's TTSController.kt composable.
 *
 * Layout: [progress rings + chunk N/M] [status] [⏪ ⏯ ⏩] [×speed] [✕]
 *
 * Two concentric arcs:
 *   OUTER = positionMs / durationMs (progress within current chunk)
 *   INNER = currentChunkIndex / totalChunks (overall session progress)
 *
 * The bar is draggable so the user can reposition it if it covers content.
 */

import * as React from "react";
import { useTranslation } from "react-i18next";
import { FastForward, Pause, Play, Rewind, X } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

import { MOTION_TRANSITION } from "~/lib/motion";
import { ttsController, useTtsPlaybackState } from "~/lib/tts/tts-controller";
import { Button } from "~/components/ui/button";
import { IconSwap } from "~/components/ui/motion";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";

const SPEED_OPTIONS = [0.8, 1.0, 1.2, 1.5] as const;

export function TtsPlayBar() {
  const { t } = useTranslation("message");
  const state = useTtsPlaybackState();
  const visible = state.status !== "Idle" && state.status !== "Ended";
  const [speedOpen, setSpeedOpen] = React.useState(false);

  // 拖拽全程用 ref 直写 GPU translate3d(零 React 重渲染),并钳制在视口安全边距内。
  const dragBoxRef = React.useRef<HTMLDivElement>(null);
  const offsetRef = React.useRef({ x: 0, y: 0 });
  const dragRef = React.useRef<{
    startX: number;
    startY: number;
    ox: number;
    oy: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  } | null>(null);

  React.useEffect(() => {
    if (!visible) return;
    // 每次重新打开时确保位移未超出当前视口(例如窗口缩小后)。
    const node = dragBoxRef.current;
    if (!node) return;
    const margin = 16;
    const rect = node.getBoundingClientRect();
    if (
      rect.left < margin ||
      rect.right > window.innerWidth - margin ||
      rect.top < margin ||
      rect.bottom > window.innerHeight - margin
    ) {
      offsetRef.current = { x: 0, y: 0 };
      node.style.transform = "translate3d(0px, 0px, 0)";
    }
  }, [visible]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button, [role=button]")) return;
    const node = dragBoxRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const ox = offsetRef.current.x;
    const oy = offsetRef.current.y;
    const margin = 16;
    const baseLeft = rect.left - ox;
    const baseTop = rect.top - oy;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      ox,
      oy,
      minX: margin - baseLeft,
      maxX: window.innerWidth - margin - (baseLeft + rect.width),
      minY: margin - baseTop,
      maxY: window.innerHeight - margin - (baseTop + rect.height),
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const handlePointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    const node = dragBoxRef.current;
    if (!d || !node) return;
    const rawX = d.ox + (e.clientX - d.startX);
    const rawY = d.oy + (e.clientY - d.startY);
    const x = Math.min(Math.max(rawX, d.minX), d.maxX);
    const y = Math.min(Math.max(rawY, d.minY), d.maxY);
    offsetRef.current = { x, y };
    node.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  };
  const handlePointerUp = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    }
  };

  const totalChunks = Math.max(1, state.totalChunks);
  const currentChunk = Math.max(1, Math.min(state.currentChunkIndex || 1, totalChunks));
  const chunkFraction = state.durationMs > 0 ? Math.min(1, state.positionMs / state.durationMs) : 0;
  const overallFraction = Math.min(1, currentChunk / totalChunks);

  const isPlaying = state.status === "Playing";
  const isPaused = state.status === "Paused";
  const isBuffering = state.status === "Buffering";

  const togglePlayPause = () => {
    if (isPlaying || isBuffering) ttsController.pause();
    else if (isPaused) ttsController.resume();
  };

  const OUTER_R = 24;
  const INNER_R = 17;
  const outerC = 2 * Math.PI * OUTER_R;
  const innerC = 2 * Math.PI * INNER_R;

  const statusLabel = state.errorMessage
    ? state.errorMessage
    : isBuffering
      ? t("tts_bar.buffering")
      : isPaused
        ? t("tts_bar.paused")
        : t("tts_bar.playing");

  return (
    <AnimatePresence>
      {visible && (
        // 进出场归 motion(从下方 14px 浮上来,离场更快);拖拽位移写在独立内层 div 上避免被 motion 覆盖。
        <motion.div
          key="tts-play-bar"
          initial={{ opacity: 0, y: 14, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1, transition: MOTION_TRANSITION.enterBase }}
          exit={{ opacity: 0, y: 10, scale: 0.96, transition: MOTION_TRANSITION.exitBase }}
          className="pointer-events-none fixed inset-x-0 bottom-28 z-40 flex justify-center"
        >
          <div
            ref={dragBoxRef}
            style={{ transform: `translate3d(${offsetRef.current.x}px, ${offsetRef.current.y}px, 0)` }}
          >
          <div
            className="pointer-events-auto flex cursor-grab items-center gap-2 rounded-full border border-border/60 bg-background/95 px-4 py-2.5 shadow-lg backdrop-blur active:cursor-grabbing"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            {/* Progress rings. Number is OUTSIDE the rings to avoid overlap at 2+ digits. */}
            <div className="flex items-center gap-1.5">
              <div className="relative flex size-11 shrink-0 items-center justify-center">
                <svg viewBox="0 0 56 56" className="absolute inset-0 size-11 -rotate-90">
                  <circle
                    cx="28"
                    cy="28"
                    r={OUTER_R}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="text-muted-foreground/20"
                  />
                  {/* key={currentChunk}:切段时外环从 0 干净起跑,不出现从 100% 倒退回 0 的回卷残影。 */}
                  <circle
                    key={currentChunk}
                    cx="28"
                    cy="28"
                    r={OUTER_R}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeDasharray={outerC}
                    strokeDashoffset={outerC * (1 - chunkFraction)}
                    strokeLinecap="round"
                    className="text-primary transition-[stroke-dashoffset] duration-(--ds-duration-fast) ease-linear"
                  />
                  <circle
                    cx="28"
                    cy="28"
                    r={INNER_R}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    className="text-muted-foreground/15"
                  />
                  <circle
                    cx="28"
                    cy="28"
                    r={INNER_R}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeDasharray={innerC}
                    strokeDashoffset={innerC * (1 - overallFraction)}
                    strokeLinecap="round"
                    className="text-primary/70 transition-[stroke-dashoffset] duration-(--ds-duration-base) ease-(--ds-ease-soft)"
                  />
                </svg>
              </div>
              <span className="text-sm font-medium tabular-nums text-foreground">
                {currentChunk}/{totalChunks}
              </span>
            </div>

            <span
              className={cn(
                "min-w-[3rem] text-sm",
                state.errorMessage ? "text-destructive" : "text-muted-foreground",
              )}
              title={statusLabel}
            >
              <span key={statusLabel} className="rikkahub-animate-fade-in">
                {statusLabel}
              </span>
            </span>

            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-9"
                onClick={() => ttsController.seekBy(-5_000)}
                title={t("tts_bar.rewind")}
                aria-label={t("tts_bar.rewind")}
              >
                <Rewind className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-10"
                onClick={togglePlayPause}
                title={isPlaying || isBuffering ? t("tts_bar.pause") : t("tts_bar.resume")}
                aria-label={isPlaying || isBuffering ? t("tts_bar.pause") : t("tts_bar.resume")}
              >
                <IconSwap activeKey={isPlaying || isBuffering ? "pause" : "play"}>
                  {isPlaying || isBuffering ? (
                    <Pause className="size-5" />
                  ) : (
                    <Play className="size-5 translate-x-[1px]" />
                  )}
                </IconSwap>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-9"
                onClick={() => ttsController.seekBy(5_000)}
                title={t("tts_bar.forward")}
                aria-label={t("tts_bar.forward")}
              >
                <FastForward className="size-4" />
              </Button>
              <Popover open={speedOpen} onOpenChange={setSpeedOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-9 px-2.5 text-sm tabular-nums"
                    aria-label={t("tts_bar.speed")}
                  >
                    ×{state.speed.toFixed(1)}
                  </Button>
                </PopoverTrigger>
                <PopoverContent side="top" align="center" className="w-24 p-1.5">
                  <div className="flex flex-col gap-0.5">
                    {SPEED_OPTIONS.map((s) => {
                      const active = Math.abs(s - state.speed) < 0.01;
                      return (
                        <button
                          key={s}
                          type="button"
                          data-active={active || undefined}
                          onClick={() => {
                            ttsController.setSpeed(s);
                            setSpeedOpen(false);
                          }}
                          className="ds-menu-item justify-center px-2 py-1 tabular-nums"
                        >
                          ×{s.toFixed(1)}
                        </button>
                      );
                    })}
                  </div>
                </PopoverContent>
              </Popover>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-9"
                onClick={() => ttsController.stop()}
                title={t("tts_bar.stop")}
                aria-label={t("tts_bar.stop")}
              >
                <X className="size-4" />
              </Button>
            </div>
          </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
