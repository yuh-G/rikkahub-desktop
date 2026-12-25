import * as React from "react";
import { FlipHorizontal2, Maximize2, RotateCcw, RotateCw, ZoomIn, ZoomOut } from "lucide-react";

import type {
  PreviewDimensions,
  PreviewOffset,
  UseImagePreviewTransformResult,
} from "~/hooks/use-image-preview-transform";
import { cn } from "~/lib/utils";

const TRANSPARENT_CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(255,255,255,0.06) 25%, transparent 25%), linear-gradient(-45deg, rgba(255,255,255,0.06) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.06) 75%), linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.06) 75%)",
  backgroundSize: "20px 20px",
  backgroundPosition: "0 0, 0 10px, 10px -10px, -10px 0",
};

const DRAG_SLOP_PX = 4;

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

function isOverlayControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-preview-overlay-control]"));
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export interface UseImagePreviewHotkeysOptions {
  enabled: boolean;
  transform: Pick<
    UseImagePreviewTransformResult,
    "zoomIn" | "zoomOut" | "fitToWindow" | "zoomToActualSize"
  >;
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;
}

/** 对话与画室灯箱同源共用的键盘导航与缩放快捷键（←/→ 切图、+/=/-/_ 缩放、0 适应窗口、1 原始比例）。 */
export function useImagePreviewHotkeys({
  enabled,
  transform,
  onPrev,
  onNext,
}: UseImagePreviewHotkeysOptions): void {
  const handlersRef = React.useRef({ transform, onPrev, onNext });
  handlersRef.current = { transform, onPrev, onNext };

  React.useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (isEditableKeyboardTarget(event.target)) return;
      const current = handlersRef.current;

      if (event.key === "ArrowLeft") {
        if (current.onPrev) {
          event.preventDefault();
          current.onPrev();
        }
      } else if (event.key === "ArrowRight") {
        if (current.onNext) {
          event.preventDefault();
          current.onNext();
        }
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        current.transform.zoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        current.transform.zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        current.transform.fitToWindow();
      } else if (event.key === "1") {
        event.preventDefault();
        current.transform.zoomToActualSize();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled]);
}

export interface ImagePreviewControlLabels {
  zoomOut: string;
  zoomIn: string;
  zoomFit: string;
  zoomActual: string;
  rotateLeft: string;
  rotateRight: string;
  flipHorizontal: string;
}

/** 对话与画室灯箱同源共用的画布几何控制坞（缩小 / 百分比归位 / 放大 / 1:1 / 适应重置 / ±90° 旋转 / 水平翻转）。 */
export function ImagePreviewControlsDock({
  transform,
  labels,
}: {
  transform: UseImagePreviewTransformResult;
  labels: ImagePreviewControlLabels;
}) {
  return (
    <div className="flex items-center gap-0.5 rounded-[var(--ds-radius-md)] bg-white/10 p-1 backdrop-blur-md">
      <button
        type="button"
        onClick={transform.zoomOut}
        title={labels.zoomOut}
        aria-label={labels.zoomOut}
        className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors duration-(--ds-duration-micro) hover:bg-white/15 hover:text-white"
      >
        <ZoomOut className="size-3.5" />
      </button>
      <button
        type="button"
        onClick={transform.fitToWindow}
        title={labels.zoomFit}
        className="min-w-13 rounded-[var(--ds-radius-sm)] px-2 py-1 text-center text-xs tabular-nums text-white/90 transition-colors duration-(--ds-duration-micro) hover:bg-white/15"
      >
        {transform.metrics.zoomPercent}%
      </button>
      <button
        type="button"
        onClick={transform.zoomIn}
        title={labels.zoomIn}
        aria-label={labels.zoomIn}
        className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors duration-(--ds-duration-micro) hover:bg-white/15 hover:text-white"
      >
        <ZoomIn className="size-3.5" />
      </button>

      <div className="mx-0.5 h-3.5 w-px bg-white/15" />

      <button
        type="button"
        onClick={transform.zoomToActualSize}
        title={transform.metrics.isActualSize ? labels.zoomFit : labels.zoomActual}
        aria-label={labels.zoomActual}
        className={cn(
          "flex h-7 items-center justify-center rounded-[var(--ds-radius-sm)] px-2 text-mini font-medium tabular-nums transition-colors duration-(--ds-duration-micro)",
          transform.metrics.isActualSize && transform.manualScale !== null
            ? "bg-white/25 text-white"
            : "text-white/80 hover:bg-white/15 hover:text-white",
        )}
      >
        1:1
      </button>
      <button
        type="button"
        onClick={transform.resetAll}
        title={labels.zoomFit}
        aria-label={labels.zoomFit}
        className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors duration-(--ds-duration-micro) hover:bg-white/15 hover:text-white"
      >
        <Maximize2 className="size-3.5" />
      </button>

      <div className="mx-0.5 h-3.5 w-px bg-white/15" />

      <button
        type="button"
        onClick={transform.rotateLeft}
        title={labels.rotateLeft}
        aria-label={labels.rotateLeft}
        className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors duration-(--ds-duration-micro) hover:bg-white/15 hover:text-white"
      >
        <RotateCcw className="size-3.5" />
      </button>
      <button
        type="button"
        onClick={transform.rotateRight}
        title={labels.rotateRight}
        aria-label={labels.rotateRight}
        className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors duration-(--ds-duration-micro) hover:bg-white/15 hover:text-white"
      >
        <RotateCw className="size-3.5" />
      </button>
      <button
        type="button"
        onClick={transform.toggleFlipX}
        title={labels.flipHorizontal}
        aria-label={labels.flipHorizontal}
        className={cn(
          "flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] transition-colors duration-(--ds-duration-micro)",
          transform.flipX
            ? "bg-white/25 text-white"
            : "text-white/80 hover:bg-white/15 hover:text-white",
        )}
      >
        <FlipHorizontal2 className="size-3.5" />
      </button>
    </div>
  );
}

export interface ImagePreviewStageProps {
  src: string;
  alt: string;
  resetKey: string | null;
  transform: UseImagePreviewTransformResult;
  naturalSize: PreviewDimensions | null;
  onViewportSizeChange: (size: PreviewDimensions) => void;
  onNaturalSizeChange: (size: PreviewDimensions) => void;
  onBackdropClick?: () => void;
  className?: string;
  children?: React.ReactNode;
}

/**
 * 全应用统一的桌面级图片预览画板（同时驱动对话 `ChatImagePreviewDialog` 与画室 `ArtworkLightbox`）：
 * - 局部画布容器挂载 `{ passive: false }` 滚轮/触控板捏合锚点缩放，卸载即销毁，零全局滚动污染；
 * - 指针捕获拖拽平移 + 4px 防误触死区 + 实时边界夹紧；
 * - 双击鼠标位置切换 `适应窗口 ↔ 1:1 原始尺寸`；
 * - 正确的屏幕空间 CSS Transform 复合顺序：`translate3d → scaleX → rotate → scale`。
 */
export function ImagePreviewStage({
  src,
  alt,
  resetKey,
  transform,
  naturalSize,
  onViewportSizeChange,
  onNaturalSizeChange,
  onBackdropClick,
  className,
  children,
}: ImagePreviewStageProps) {
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const innerViewportRef = React.useRef<HTMLDivElement | null>(null);
  const imgRef = React.useRef<HTMLImageElement | null>(null);
  const [isDragging, setIsDragging] = React.useState(false);

  const transformRef = React.useRef(transform);
  transformRef.current = transform;

  const viewportCallbackRef = React.useRef(onViewportSizeChange);
  viewportCallbackRef.current = onViewportSizeChange;

  const naturalCallbackRef = React.useRef(onNaturalSizeChange);
  naturalCallbackRef.current = onNaturalSizeChange;

  const lastReportedViewportRef = React.useRef<PreviewDimensions>({ width: 0, height: 0 });

  const dragSessionRef = React.useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startOffset: PreviewOffset;
    pointerDownOnBackdrop: boolean;
    captured: boolean;
  } | null>(null);
  const hasDraggedRef = React.useRef(false);

  // 同步测量内层可用视口并在窗口/侧栏伸缩时实时跟随
  useIsomorphicLayoutEffect(() => {
    const innerEl = innerViewportRef.current;
    if (!innerEl) return;

    const reportSize = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      const prev = lastReportedViewportRef.current;
      if (Math.abs(prev.width - width) <= 0.5 && Math.abs(prev.height - height) <= 0.5) {
        return;
      }
      lastReportedViewportRef.current = { width, height };
      viewportCallbackRef.current({ width, height });
    };

    const rect = innerEl.getBoundingClientRect();
    reportSize(rect.width, rect.height);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      reportSize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(innerEl);
    return () => observer.disconnect();
  }, []);

  // 命中浏览器内存缓存时在首帧绘制前同步提取自然像素尺寸，杜绝首帧比例跳变
  useIsomorphicLayoutEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      naturalCallbackRef.current({
        width: img.naturalWidth,
        height: img.naturalHeight,
      });
    }
  }, [src, resetKey]);

  // 局部非被动滚轮 / 触控板双指捏合监听（严格绑定于 stageEl，绝不挂 window/document）
  React.useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const handleWheel = (event: WheelEvent) => {
      if (isOverlayControlTarget(event.target)) return;
      event.preventDefault();

      const rawDelta =
        event.deltaMode === 1
          ? event.deltaY * 33
          : event.deltaMode === 2
            ? event.deltaY * 240
            : event.deltaY;
      if (rawDelta === 0 || !Number.isFinite(rawDelta)) return;

      const rect = stageEl.getBoundingClientRect();
      const anchorX = event.clientX - (rect.left + rect.width / 2);
      const anchorY = event.clientY - (rect.top + rect.height / 2);

      const isPinch = event.ctrlKey;
      const clampedDelta = isPinch
        ? Math.max(-120, Math.min(120, rawDelta))
        : Math.max(-240, Math.min(240, rawDelta));
      const gain = isPinch ? 0.009 : 0.0022;
      const factor = Math.exp(-clampedDelta * gain);

      transformRef.current.zoomByFactorAtPoint(factor, anchorX, anchorY);
    };

    stageEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      stageEl.removeEventListener("wheel", handleWheel);
    };
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isOverlayControlTarget(event.target)) return;
    const stageEl = stageRef.current;
    const innerEl = innerViewportRef.current;
    const pointerDownOnBackdrop = event.target === stageEl || event.target === innerEl;

    hasDraggedRef.current = false;
    dragSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffset: transform.metrics.offset,
      pointerDownOnBackdrop,
      captured: false,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;

    if (!hasDraggedRef.current) {
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
      hasDraggedRef.current = true;
      if (transform.metrics.canPan) {
        setIsDragging(true);
        const stageEl = stageRef.current;
        if (stageEl && !session.captured) {
          try {
            stageEl.setPointerCapture(event.pointerId);
            session.captured = true;
          } catch {
            /* 某些合成测试事件不支持 pointer capture */
          }
        }
      }
    }

    if (transform.metrics.canPan) {
      transform.panTo({
        x: session.startOffset.x + dx,
        y: session.startOffset.y + dy,
      });
    }
  };

  const finishPointerSession = (
    event: React.PointerEvent<HTMLDivElement>,
    allowBackdropClose: boolean,
  ) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    const stageEl = stageRef.current;
    const innerEl = innerViewportRef.current;
    if (session.captured && stageEl) {
      try {
        if (stageEl.hasPointerCapture(event.pointerId)) {
          stageEl.releasePointerCapture(event.pointerId);
        }
      } catch {
        /* ignore */
      }
    }

    const shouldCloseBackdrop =
      allowBackdropClose &&
      !hasDraggedRef.current &&
      session.pointerDownOnBackdrop &&
      (event.target === stageEl || event.target === innerEl);

    dragSessionRef.current = null;
    setIsDragging(false);

    if (shouldCloseBackdrop) {
      onBackdropClick?.();
    }
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (isOverlayControlTarget(event.target)) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const anchorX = event.clientX - (rect.left + rect.width / 2);
    const anchorY = event.clientY - (rect.top + rect.height / 2);
    transform.toggleDoubleClickZoom(anchorX, anchorY);
  };

  const { metrics } = transform;
  const hasGeometry =
    Boolean(naturalSize && naturalSize.width > 0 && naturalSize.height > 0) &&
    transform.viewportSize.width > 0 &&
    transform.viewportSize.height > 0;

  return (
    <div
      ref={stageRef}
      data-testid="image-preview-stage"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishPointerSession(event, true)}
      onPointerCancel={(event) => finishPointerSession(event, false)}
      onDoubleClick={handleDoubleClick}
      className={cn(
        "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 select-none sm:p-6",
        metrics.canPan ? (isDragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default",
        className,
      )}
    >
      <div
        ref={innerViewportRef}
        className="relative flex size-full items-center justify-center"
      >
        {src ? (
          <img
            ref={imgRef}
            key={resetKey ?? src}
            src={src}
            alt={alt}
            draggable={false}
            onLoad={(event) => {
              const el = event.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                onNaturalSizeChange({ width: el.naturalWidth, height: el.naturalHeight });
              }
            }}
            style={
              hasGeometry && naturalSize
                ? {
                    ...TRANSPARENT_CHECKERBOARD_STYLE,
                    width: `${naturalSize.width}px`,
                    height: `${naturalSize.height}px`,
                    transform: `translate3d(${metrics.offset.x}px, ${metrics.offset.y}px, 0) scaleX(${transform.flipX ? -1 : 1}) rotate(${transform.rotation}deg) scale(${metrics.scale})`,
                  }
                : TRANSPARENT_CHECKERBOARD_STYLE
            }
            className={cn(
              "rounded-[var(--ds-radius-sm)] shadow-2xl select-none",
              hasGeometry
                ? "max-h-none max-w-none shrink-0"
                : "max-h-full max-w-full object-contain",
            )}
          />
        ) : null}
      </div>

      {children}
    </div>
  );
}
