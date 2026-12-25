// 对话内图片的通用查看能力:「在画室中打开」按钮与桌面级全功能大图预览对话框。
// 用户附件胶囊、输入框草稿图片胶囊、普通图片部件(image-part)与生图工具卡片(generate-image-tool-card)同源共用。

import * as React from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FlipHorizontal2,
  LoaderCircle,
  Maximize2,
  RotateCcw,
  RotateCw,
  WandSparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInRouterContext, useNavigate } from "react-router";
import { toast } from "sonner";

import { copyArtworkToClipboard, downloadArtworkBlob } from "~/components/image-studio/types";
import { Button } from "~/components/ui/button";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import { ImagePreviewStage } from "~/components/ui/image-preview-stage";
import {
  useImagePreviewTransform,
  type PreviewDimensions,
} from "~/hooks/use-image-preview-transform";
import { extractErrorMessage } from "~/lib/error";
import { resolveFileUrl } from "~/lib/files";
import { useStableDialogData } from "~/lib/motion";
import { cn } from "~/lib/utils";
import { useImageStudioStore } from "~/stores/image-studio-store";

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function downloadChatImage(rawUrl: string, errorFallback: string) {
  void downloadArtworkBlob(rawUrl).catch((err) => toast.error(extractErrorMessage(err, errorFallback)));
}

/** 把对话里的图片送入专业画室继续编辑。不在路由上下文中(如 SSR 测试)时不渲染。 */
export function OpenInStudioButton({
  rawUrl,
  variant,
  prompt,
  aspectRatio,
  onBeforeNavigate,
}: {
  rawUrl: string;
  /** overlay:悬浮在图片上的深色玻璃按钮;toolbar:预览对话框工具栏按钮。 */
  variant: "overlay" | "toolbar";
  prompt?: string;
  aspectRatio?: string;
  onBeforeNavigate?: () => void;
}) {
  const inRouter = useInRouterContext();
  if (!inRouter) return null;
  return (
    <OpenInStudioButtonInner
      rawUrl={rawUrl}
      variant={variant}
      prompt={prompt}
      aspectRatio={aspectRatio}
      onBeforeNavigate={onBeforeNavigate}
    />
  );
}

function OpenInStudioButtonInner({
  rawUrl,
  variant,
  prompt,
  aspectRatio,
  onBeforeNavigate,
}: {
  rawUrl: string;
  variant: "overlay" | "toolbar";
  prompt?: string;
  aspectRatio?: string;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [busy, setBusy] = React.useState(false);
  const inFlightRef = React.useRef(false);
  const label = t("common:image_page.open_in_studio");

  const handleOpen = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (busy || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    try {
      const store = useImageStudioStore.getState();
      store.rememberChatPath();
      await store.openExternalImageInStudio(rawUrl, {
        prompt,
        aspectRatio,
      });
      onBeforeNavigate?.();
      navigate("/images");
    } catch (err) {
      toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const icon = busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <WandSparkles className="size-3.5" />;
  return (
    <Button
      type="button"
      variant={variant === "toolbar" ? "secondary" : "ghost"}
      size="compact"
      disabled={busy}
      onClick={(event) => void handleOpen(event)}
      title={label}
      className={cn(
        variant === "overlay" && "h-7 gap-1.5 px-2 text-xs text-white hover:bg-white/15 hover:text-white",
        variant === "toolbar" && "h-7 gap-1.5 bg-white/12 px-2.5 text-xs text-white hover:bg-white/20 hover:text-white",
      )}
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}

export interface ChatImagePreviewItem {
  rawUrl: string;
  alt?: string;
  meta?: React.ReactNode;
  prompt?: string;
  aspectRatio?: string;
}

/**
 * 桌面级全功能图片预览对话框：
 * - 真实自然像素百分比、鼠标指针锚点滚轮与触控板捏合缩放（最高 800%）、双击切换 `适应窗口 ↔ 1:1`；
 * - 工具栏 `1:1`、放大/缩小、逆时针/顺时针 90° 旋转、水平镜像、边界夹紧拖拽平移；
 * - 复制原图到剪贴板、下载原图、在画室中打开、多图编组 `← / →` 翻页。
 */
export function ChatImagePreviewDialog({
  rawUrl,
  open,
  onOpenChange,
  alt,
  meta,
  prompt,
  aspectRatio,
  items,
  activeIndex = 0,
  onActiveIndexChange,
}: {
  rawUrl: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  alt: string;
  meta?: React.ReactNode;
  prompt?: string;
  aspectRatio?: string;
  items?: ChatImagePreviewItem[];
  activeIndex?: number;
  onActiveIndexChange?: (index: number) => void;
}) {
  const { t } = useTranslation("message");
  const hasGroup = Boolean(items && items.length > 0);
  const groupCount = items?.length ?? 0;
  const clampedIndex = groupCount > 0 ? Math.max(0, Math.min(groupCount - 1, activeIndex)) : 0;
  const currentItem: ChatImagePreviewItem | null = hasGroup
    ? (items?.[clampedIndex] ?? null)
    : rawUrl
      ? { rawUrl, alt, meta, prompt, aspectRatio }
      : null;

  const stableItem = useStableDialogData(open ? currentItem : null);
  const stableGroup = useStableDialogData(
    open && groupCount > 1 ? { count: groupCount, index: clampedIndex } : null,
  );

  const effectiveUrl = stableItem?.rawUrl ?? null;
  const effectiveAlt = stableItem?.alt ?? alt;
  const resetKey = effectiveUrl ? `${clampedIndex}:${effectiveUrl}` : null;

  const [viewportSize, setViewportSize] = React.useState<PreviewDimensions>({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = React.useState<PreviewDimensions | null>(null);
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<number | null>(null);

  const prevResetKeyRef = React.useRef(resetKey);
  let effectiveNaturalSize = naturalSize;
  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
    effectiveNaturalSize = null;
    if (naturalSize !== null) setNaturalSize(null);
    if (copied) setCopied(false);
  }

  React.useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const preview = useImagePreviewTransform({
    viewportSize,
    naturalSize: effectiveNaturalSize,
    resetKey,
  });

  const canGoPrev = groupCount > 1 && clampedIndex > 0 && Boolean(onActiveIndexChange);
  const canGoNext = groupCount > 1 && clampedIndex < groupCount - 1 && Boolean(onActiveIndexChange);

  const previewActionsRef = React.useRef(preview);
  previewActionsRef.current = preview;

  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (isEditableKeyboardTarget(event.target)) return;

      if (event.key === "ArrowLeft") {
        if (groupCount > 1 && clampedIndex > 0 && onActiveIndexChange) {
          event.preventDefault();
          onActiveIndexChange(clampedIndex - 1);
        }
      } else if (event.key === "ArrowRight") {
        if (groupCount > 1 && clampedIndex < groupCount - 1 && onActiveIndexChange) {
          event.preventDefault();
          onActiveIndexChange(clampedIndex + 1);
        }
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        previewActionsRef.current.zoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        previewActionsRef.current.zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        previewActionsRef.current.fitToWindow();
      } else if (event.key === "1") {
        event.preventDefault();
        previewActionsRef.current.zoomToActualSize();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [clampedIndex, groupCount, onActiveIndexChange, open]);

  const handleCopyImage = async () => {
    if (!effectiveUrl) return;
    try {
      await copyArtworkToClipboard(effectiveUrl);
      setCopied(true);
      toast.success(t("tool_part.image_copied"));
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    } catch {
      toast.error(t("tool_part.image_copy_failed"));
    }
  };

  const close = () => onOpenChange(false);
  const resolvedOriginalSrc = effectiveUrl ? resolveFileUrl(effectiveUrl) : "";

  return (
    <Dialog open={open && Boolean(currentItem?.rawUrl)} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="dark flex h-[90vh] max-h-[90vh] w-[94vw] max-w-[1360px] flex-col gap-0 overflow-hidden rounded-[var(--ds-radius-lg)] border border-white/10 bg-[#121417]/96 p-0 text-white shadow-2xl backdrop-blur-xl sm:max-w-[1360px]"
      >
        <DialogTitle className="sr-only">{t("tool_part.image_preview_title")}</DialogTitle>

        {/* 顶部工具栏：左侧文件/分辨率信息 · 中央画布缩放旋转工具坞 · 右侧业务动作组 */}
        <div className="relative z-20 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-white/80">
            {stableGroup ? (
              <span className="shrink-0 rounded-full bg-white/12 px-2 py-0.5 text-mini font-medium tabular-nums text-white/90">
                {stableGroup.index + 1} / {stableGroup.count}
              </span>
            ) : null}
            {stableItem?.meta ? (
              <div className="flex min-w-0 items-center gap-1.5 truncate">{stableItem.meta}</div>
            ) : effectiveAlt ? (
              <span className="truncate font-medium text-white/90">{effectiveAlt}</span>
            ) : null}
            {effectiveNaturalSize ? (
              <span className="shrink-0 rounded-[var(--ds-radius-sm)] bg-white/8 px-1.5 py-0.5 text-mini tabular-nums text-white/70">
                {effectiveNaturalSize.width} × {effectiveNaturalSize.height}
              </span>
            ) : null}
          </div>

          {effectiveUrl ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {/* 画布几何控制坞 */}
              <div className="flex items-center gap-0.5 rounded-[var(--ds-radius-md)] bg-white/10 p-1 backdrop-blur-md">
                <button
                  type="button"
                  onClick={preview.zoomOut}
                  title={t("tool_part.image_zoom_out")}
                  aria-label={t("tool_part.image_zoom_out")}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <ZoomOut className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={preview.fitToWindow}
                  title={t("tool_part.image_zoom_fit")}
                  className="min-w-13 rounded-[var(--ds-radius-sm)] px-2 py-1 text-center text-xs tabular-nums text-white/90 transition-colors hover:bg-white/15"
                >
                  {preview.metrics.zoomPercent}%
                </button>
                <button
                  type="button"
                  onClick={preview.zoomIn}
                  title={t("tool_part.image_zoom_in")}
                  aria-label={t("tool_part.image_zoom_in")}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <ZoomIn className="size-3.5" />
                </button>

                <div className="mx-0.5 h-3.5 w-px bg-white/15" />

                <button
                  type="button"
                  onClick={preview.zoomToActualSize}
                  title={
                    preview.metrics.isActualSize
                      ? t("tool_part.image_zoom_fit")
                      : t("tool_part.image_zoom_actual")
                  }
                  aria-label={t("tool_part.image_zoom_actual")}
                  className={cn(
                    "flex h-7 items-center justify-center rounded-[var(--ds-radius-sm)] px-2 text-mini font-medium tabular-nums transition-colors",
                    preview.metrics.isActualSize && preview.manualScale !== null
                      ? "bg-white/25 text-white"
                      : "text-white/80 hover:bg-white/15 hover:text-white",
                  )}
                >
                  1:1
                </button>
                <button
                  type="button"
                  onClick={preview.resetAll}
                  title={t("tool_part.image_zoom_fit")}
                  aria-label={t("tool_part.image_zoom_fit")}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <Maximize2 className="size-3.5" />
                </button>

                <div className="mx-0.5 h-3.5 w-px bg-white/15" />

                <button
                  type="button"
                  onClick={preview.rotateLeft}
                  title={t("tool_part.image_rotate_left")}
                  aria-label={t("tool_part.image_rotate_left")}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <RotateCcw className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={preview.rotateRight}
                  title={t("tool_part.image_rotate_right")}
                  aria-label={t("tool_part.image_rotate_right")}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <RotateCw className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={preview.toggleFlipX}
                  title={t("tool_part.image_flip_horizontal")}
                  aria-label={t("tool_part.image_flip_horizontal")}
                  className={cn(
                    "flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] transition-colors",
                    preview.flipX
                      ? "bg-white/25 text-white"
                      : "text-white/80 hover:bg-white/15 hover:text-white",
                  )}
                >
                  <FlipHorizontal2 className="size-3.5" />
                </button>
              </div>

              {/* 业务动作组 */}
              <div className="flex items-center gap-1">
                {stableGroup ? (
                  <div className="mr-0.5 flex items-center gap-0.5">
                    <button
                      type="button"
                      disabled={!canGoPrev}
                      title={t("tool_part.image_preview_prev")}
                      aria-label={t("tool_part.image_preview_prev")}
                      onClick={() => onActiveIndexChange?.(clampedIndex - 1)}
                      className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] bg-white/10 text-white/85 transition-colors hover:bg-white/20 hover:text-white disabled:pointer-events-none disabled:opacity-35"
                    >
                      <ChevronLeft className="size-4" />
                    </button>
                    <button
                      type="button"
                      disabled={!canGoNext}
                      title={t("tool_part.image_preview_next")}
                      aria-label={t("tool_part.image_preview_next")}
                      onClick={() => onActiveIndexChange?.(clampedIndex + 1)}
                      className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] bg-white/10 text-white/85 transition-colors hover:bg-white/20 hover:text-white disabled:pointer-events-none disabled:opacity-35"
                    >
                      <ChevronRight className="size-4" />
                    </button>
                  </div>
                ) : null}

                <OpenInStudioButton
                  rawUrl={effectiveUrl}
                  variant="toolbar"
                  prompt={stableItem?.prompt}
                  aspectRatio={stableItem?.aspectRatio}
                  onBeforeNavigate={close}
                />

                <button
                  type="button"
                  title={t("tool_part.image_copy")}
                  aria-label={t("tool_part.image_copy")}
                  onClick={() => void handleCopyImage()}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] bg-white/10 text-white/85 transition-colors hover:bg-white/20 hover:text-white"
                >
                  {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                </button>

                <button
                  type="button"
                  title={t("tool_part.image_download")}
                  aria-label={t("tool_part.image_download")}
                  onClick={() => downloadChatImage(effectiveUrl, t("tool_part.image_download"))}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] bg-white/10 text-white/85 transition-colors hover:bg-white/20 hover:text-white"
                >
                  <Download className="size-3.5" />
                </button>

                <button
                  type="button"
                  title={t("tool_part.image_preview_close")}
                  aria-label={t("tool_part.image_preview_close")}
                  onClick={close}
                  className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] bg-white/10 text-white/85 transition-colors hover:bg-white/20 hover:text-white"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* 统一看图画板（始终加载无 ?thumb=1 的 100% 无损真原图） */}
        <ImagePreviewStage
          src={resolvedOriginalSrc}
          alt={effectiveAlt}
          resetKey={resetKey}
          transform={preview}
          naturalSize={effectiveNaturalSize}
          onViewportSizeChange={setViewportSize}
          onNaturalSizeChange={setNaturalSize}
          onBackdropClick={close}
        >
          {stableGroup && canGoPrev ? (
            <button
              type="button"
              data-preview-overlay-control=""
              title={t("tool_part.image_preview_prev")}
              aria-label={t("tool_part.image_preview_prev")}
              onClick={() => onActiveIndexChange?.(clampedIndex - 1)}
              className="absolute left-3 top-1/2 z-20 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/12 text-white/90 shadow-lg backdrop-blur-md transition-colors hover:bg-white/22"
            >
              <ChevronLeft className="size-5" />
            </button>
          ) : null}
          {stableGroup && canGoNext ? (
            <button
              type="button"
              data-preview-overlay-control=""
              title={t("tool_part.image_preview_next")}
              aria-label={t("tool_part.image_preview_next")}
              onClick={() => onActiveIndexChange?.(clampedIndex + 1)}
              className="absolute right-3 top-1/2 z-20 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/12 text-white/90 shadow-lg backdrop-blur-md transition-colors hover:bg-white/22"
            >
              <ChevronRight className="size-5" />
            </button>
          ) : null}
        </ImagePreviewStage>
      </DialogContent>
    </Dialog>
  );
}
