import * as React from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FlipHorizontal2,
  Maximize2,
  PanelRight,
  RotateCcw,
  RotateCw,
  Trash2,
  WandSparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  copyArtworkToClipboard,
  downloadArtworkBlob,
  resolveArtworkSourceUrl,
  type GeneratedImage,
} from "~/components/image-studio/types";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import { ImagePreviewStage } from "~/components/ui/image-preview-stage";
import { ScrollArea } from "~/components/ui/scroll-area";
import { StatusBadge } from "~/components/ui/status-badge";
import {
  useImagePreviewTransform,
  type PreviewDimensions,
} from "~/hooks/use-image-preview-transform";
import { resolveFileUrl, resolveThumbnailFileUrl } from "~/lib/files";
import { useStableDialogData } from "~/lib/motion";
import { cn } from "~/lib/utils";

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function ArtworkLightbox({
  artwork,
  galleryList,
  onSelectArtwork,
  onClose,
  onLoadIntoStudio,
  onOpenSourceChat,
  onDelete,
}: {
  artwork: GeneratedImage | null;
  galleryList: readonly GeneratedImage[];
  onSelectArtwork: (next: GeneratedImage) => void;
  onClose: () => void;
  onLoadIntoStudio: (target: GeneratedImage) => void;
  onOpenSourceChat?: (conversationId: string) => void;
  onDelete?: (target: GeneratedImage) => void;
}) {
  const { t } = useTranslation();
  const active = useStableDialogData(artwork);

  const [showInspector, setShowInspector] = React.useState(true);
  const [comparingSource, setComparingSource] = React.useState(false);
  const [viewportSize, setViewportSize] = React.useState<PreviewDimensions>({ width: 0, height: 0 });
  const [measuredDim, setMeasuredDim] = React.useState<PreviewDimensions | null>(null);

  const resetKey = active?.id ?? null;
  const prevResetKeyRef = React.useRef(resetKey);
  let effectiveMeasuredDim = measuredDim;
  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
    effectiveMeasuredDim = null;
    if (measuredDim !== null) setMeasuredDim(null);
    if (comparingSource) setComparingSource(false);
  }

  const fallbackDim = React.useMemo<PreviewDimensions | null>(
    () =>
      active?.width && active?.height && active.width > 0 && active.height > 0
        ? { width: active.width, height: active.height }
        : null,
    [active?.height, active?.width],
  );
  const effectiveNaturalSize = effectiveMeasuredDim ?? fallbackDim;

  const preview = useImagePreviewTransform({
    viewportSize,
    naturalSize: effectiveNaturalSize,
    resetKey,
  });
  const previewActionsRef = React.useRef(preview);
  previewActionsRef.current = preview;

  const currentIndex = React.useMemo(
    () => (active ? galleryList.findIndex((item) => item.id === active.id) : -1),
    [active, galleryList],
  );
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < galleryList.length - 1;

  React.useEffect(() => {
    if (!artwork) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (isEditableKeyboardTarget(e.target)) return;

      if (e.key === "ArrowLeft" && hasPrev) {
        e.preventDefault();
        onSelectArtwork(galleryList[currentIndex - 1]!);
      } else if (e.key === "ArrowRight" && hasNext) {
        e.preventDefault();
        onSelectArtwork(galleryList[currentIndex + 1]!);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        previewActionsRef.current.zoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        previewActionsRef.current.zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        previewActionsRef.current.fitToWindow();
      } else if (e.key === "1") {
        e.preventDefault();
        previewActionsRef.current.zoomToActualSize();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [artwork, currentIndex, galleryList, hasNext, hasPrev, onSelectArtwork]);

  const compareSourceUrl = React.useMemo(
    () => resolveArtworkSourceUrl(active, galleryList),
    [active, galleryList],
  );
  const displayUrl =
    comparingSource && compareSourceUrl
      ? resolveFileUrl(compareSourceUrl)
      : active
        ? resolveFileUrl(active.url)
        : "";

  const actualWidth = active?.width ?? effectiveMeasuredDim?.width;
  const actualHeight = active?.height ?? effectiveMeasuredDim?.height;

  return (
    <Dialog open={artwork !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[90vh] max-h-[90vh] w-[94vw] max-w-[1320px] flex-col gap-0 overflow-hidden rounded-[var(--ds-radius-lg)] border border-white/10 bg-[#121417]/96 p-0 text-white shadow-2xl backdrop-blur-xl sm:max-w-[1320px] md:flex-row"
      >
        <DialogTitle className="sr-only">
          {active?.prompt || t("common:image_page.inspector_title")}
        </DialogTitle>

        {active ? (
          <>
            {/* 左侧沉浸式检视画板（与对话预览同源共用 ImagePreviewStage） */}
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {/* 顶部画布工具坞（建筑感圆角矩形，零 font-mono） */}
              <div className="relative z-20 flex items-center justify-between gap-2 px-4 py-3">
                <div className="flex items-center gap-0.5 rounded-[var(--ds-radius-md)] bg-white/10 p-1 backdrop-blur-md">
                  <button
                    type="button"
                    onClick={preview.zoomOut}
                    title={t("common:image_page.zoom_out")}
                    aria-label={t("common:image_page.zoom_out")}
                    className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                  >
                    <ZoomOut className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={preview.fitToWindow}
                    title={t("common:image_page.zoom_fit")}
                    className="min-w-13 rounded-[var(--ds-radius-sm)] px-2 py-1 text-center text-xs tabular-nums text-white/90 transition-colors hover:bg-white/15"
                  >
                    {preview.metrics.zoomPercent}%
                  </button>
                  <button
                    type="button"
                    onClick={preview.zoomIn}
                    title={t("common:image_page.zoom_in")}
                    aria-label={t("common:image_page.zoom_in")}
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
                        ? t("common:image_page.zoom_fit")
                        : t("common:image_page.zoom_actual")
                    }
                    aria-label={t("common:image_page.zoom_actual")}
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
                    title={t("common:image_page.zoom_fit")}
                    aria-label={t("common:image_page.zoom_fit")}
                    className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                  >
                    <Maximize2 className="size-3.5" />
                  </button>

                  <div className="mx-0.5 h-3.5 w-px bg-white/15" />

                  <button
                    type="button"
                    onClick={preview.rotateLeft}
                    title={t("common:image_page.rotate_left")}
                    aria-label={t("common:image_page.rotate_left")}
                    className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                  >
                    <RotateCcw className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={preview.rotateRight}
                    title={t("common:image_page.rotate_right")}
                    aria-label={t("common:image_page.rotate_right")}
                    className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                  >
                    <RotateCw className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={preview.toggleFlipX}
                    title={t("common:image_page.flip_horizontal")}
                    aria-label={t("common:image_page.flip_horizontal")}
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

                <div className="flex items-center gap-1.5">
                  {compareSourceUrl ? (
                    <button
                      type="button"
                      onPointerDown={() => setComparingSource(true)}
                      onPointerUp={() => setComparingSource(false)}
                      onPointerLeave={() => setComparingSource(false)}
                      onPointerCancel={() => setComparingSource(false)}
                      onBlur={() => setComparingSource(false)}
                      className={cn(
                        "inline-flex h-8 items-center gap-1.5 rounded-[var(--ds-radius-md)] px-3 text-xs transition-colors select-none",
                        comparingSource
                          ? "bg-white text-black"
                          : "bg-white/12 text-white/90 hover:bg-white/20",
                      )}
                    >
                      <Eye className="size-3.5" />
                      {t("common:image_page.compare_hold")}
                    </button>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => setShowInspector((s) => !s)}
                    title={t("common:image_page.inspector_toggle")}
                    aria-label={t("common:image_page.inspector_toggle")}
                    className={cn(
                      "flex size-8 items-center justify-center rounded-[var(--ds-radius-md)] transition-colors",
                      showInspector
                        ? "bg-white/20 text-white"
                        : "bg-white/10 text-white/75 hover:bg-white/20 hover:text-white",
                    )}
                  >
                    <PanelRight className="size-4" />
                  </button>

                  <button
                    type="button"
                    onClick={onClose}
                    title={t("common:image_page.close")}
                    aria-label={t("common:image_page.close")}
                    className="flex size-8 items-center justify-center rounded-[var(--ds-radius-md)] bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              </div>

              {/* 主画布区（指针锚点滚轮无极缩放 + 边界夹紧拖拽平移 + 透明棋盘格） */}
              <ImagePreviewStage
                src={displayUrl}
                alt={active.prompt}
                resetKey={resetKey}
                transform={preview}
                naturalSize={effectiveNaturalSize}
                onViewportSizeChange={setViewportSize}
                onNaturalSizeChange={setMeasuredDim}
              >
                {hasPrev ? (
                  <button
                    type="button"
                    data-preview-overlay-control=""
                    onClick={() => onSelectArtwork(galleryList[currentIndex - 1]!)}
                    aria-label="Previous artwork"
                    className="absolute left-3 top-1/2 z-20 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white/85 backdrop-blur-md transition-colors hover:bg-white/20"
                  >
                    <ChevronLeft className="size-5" />
                  </button>
                ) : null}

                {hasNext ? (
                  <button
                    type="button"
                    data-preview-overlay-control=""
                    onClick={() => onSelectArtwork(galleryList[currentIndex + 1]!)}
                    aria-label="Next artwork"
                    className="absolute right-3 top-1/2 z-20 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white/85 backdrop-blur-md transition-colors hover:bg-white/20"
                  >
                    <ChevronRight className="size-5" />
                  </button>
                ) : null}

                {galleryList.length > 1 && currentIndex >= 0 ? (
                  <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-[var(--ds-radius-sm)] bg-black/55 px-2.5 py-0.5 text-xs tabular-nums text-white/80 backdrop-blur-md">
                    {currentIndex + 1} / {galleryList.length}
                  </div>
                ) : null}
              </ImagePreviewStage>
            </div>

            {/* 右侧元数据与快捷工作流面板 */}
            {showInspector ? (
              <aside className="flex max-h-[45vh] min-h-0 w-full shrink-0 flex-col border-t border-white/10 bg-[var(--ds-surface-200)] text-[var(--ds-text-primary)] md:h-full md:max-h-none md:w-[336px] md:border-t-0 md:border-l md:border-[var(--ds-divider)]">
                <div className="flex items-center justify-between border-b border-[var(--ds-divider)] px-4 py-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <AIIcon name={active.model || active.providerName || "auto"} role="model" size={20} />
                    <div className="min-w-0">
                      <div className="truncate text-compact font-medium">{active.model}</div>
                      {active.providerName ? (
                        <div className="truncate text-mini text-[var(--ds-text-tertiary)]">
                          {active.providerName}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <StatusBadge tone={active.type === "image_edit" ? "brand" : "neutral"}>
                    {active.type === "image_edit"
                      ? t("common:image_page.badge_edit")
                      : t("common:image_page.badge_generate")}
                  </StatusBadge>
                </div>

                <ScrollArea data-studio-scroll="" className="min-h-0 flex-1">
                  <div className="space-y-4 p-4">
                    {/* 提示词卡片 */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-mini font-medium text-[var(--ds-text-tertiary)]">
                          {t("common:image_page.prompt_label")}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(active.prompt);
                            toast.success(t("common:image_page.prompt_copied"));
                          }}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-mini text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                        >
                          <Copy className="size-3" />
                          {t("common:image_page.copy_prompt")}
                        </button>
                      </div>
                      <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-2.5 text-xs leading-relaxed break-words whitespace-pre-wrap text-[var(--ds-text-primary)] select-text">
                        {active.prompt}
                      </div>
                    </div>

                    {active.revisedPrompt ? (
                      <div className="space-y-1">
                        <span className="text-mini font-medium text-[var(--ds-text-tertiary)]">
                          {t("common:image_page.inspector_revised_prompt")}
                        </span>
                        <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-2.5 text-xs leading-relaxed text-[var(--ds-text-secondary)] select-text">
                          {active.revisedPrompt}
                        </div>
                      </div>
                    ) : null}

                    {active.negativePrompt ? (
                      <div className="space-y-1">
                        <span className="text-mini font-medium text-[var(--ds-text-tertiary)]">
                          {t("common:image_page.negative_prompt")}
                        </span>
                        <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-2 text-xs text-[var(--ds-text-secondary)] select-text">
                          {active.negativePrompt}
                        </div>
                      </div>
                    ) : null}

                    {/* 结构化参数矩阵（统一界面字体 + tabular-nums，零 font-mono） */}
                    <div className="grid grid-cols-2 gap-2 text-xs">
                      {actualWidth && actualHeight ? (
                        <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-2.5 py-2">
                          <div className="text-mini text-[var(--ds-text-tertiary)]">
                            {t("common:image_page.inspector_dimensions")}
                          </div>
                          <div className="mt-0.5 font-medium tabular-nums">
                            {actualWidth} × {actualHeight}
                          </div>
                        </div>
                      ) : null}

                      {active.aspectRatio ? (
                        <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-2.5 py-2">
                          <div className="text-mini text-[var(--ds-text-tertiary)]">
                            {t("common:image_page.ratio")}
                          </div>
                          <div className="mt-0.5 font-medium tabular-nums">
                            {active.aspectRatio}
                            {active.resolution ? ` · ${active.resolution}` : ""}
                          </div>
                        </div>
                      ) : null}

                      {active.seed !== undefined ? (
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(String(active.seed));
                            toast.success(`Seed: ${active.seed}`);
                          }}
                          className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--ds-on-surface-hover)]"
                        >
                          <div className="text-mini text-[var(--ds-text-tertiary)]">
                            {t("common:image_page.seed")}
                          </div>
                          <div className="mt-0.5 truncate font-medium tabular-nums">
                            {active.seed}
                          </div>
                        </button>
                      ) : null}

                      <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-2.5 py-2">
                        <div className="text-mini text-[var(--ds-text-tertiary)]">
                          {t("common:image_page.inspector_created_at")}
                        </div>
                        <div className="mt-0.5 truncate tabular-nums">
                          {new Date(active.createdAt).toLocaleString([], {
                            month: "2-digit",
                            day: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </div>
                      </div>
                    </div>

                    {/* 溯源参考图列表 */}
                    {active.sourceFileIds && active.sourceFileIds.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="text-mini font-medium text-[var(--ds-text-tertiary)]">
                          {t("common:image_page.inspector_references")}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {active.sourceFileIds.map((fid) => (
                            <div
                              key={fid}
                              className="size-14 overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)]"
                            >
                              <img
                                src={resolveThumbnailFileUrl(`/api/files/${fid}/content`)}
                                alt={`Reference ${fid}`}
                                className="size-full object-cover"
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </ScrollArea>

                {/* 底部一键工作流闭环按钮组 */}
                <div className="space-y-2 border-t border-[var(--ds-divider)] p-3.5">
                  <Button
                    type="button"
                    className="w-full justify-center"
                    onClick={() => {
                      onLoadIntoStudio(active);
                      onClose();
                    }}
                  >
                    <WandSparkles className="size-4" />
                    {active.readonly
                      ? t("common:image_page.open_in_studio")
                      : t("common:image_page.load_into_studio")}
                  </Button>

                  {active.origin?.surface === "chat" &&
                  active.origin.conversationId &&
                  onOpenSourceChat ? (
                    <Button
                      type="button"
                      variant="tertiary"
                      size="sm"
                      className="w-full justify-center"
                      onClick={() => {
                        onOpenSourceChat(active.origin!.conversationId!);
                        onClose();
                      }}
                    >
                      {t("common:image_page.open_source_chat")}
                    </Button>
                  ) : null}

                  <div className="grid grid-cols-2 gap-1.5">
                    <Button
                      type="button"
                      variant="tertiary"
                      size="sm"
                      onClick={() => {
                        void copyArtworkToClipboard(active.url)
                          .then(() => toast.success(t("common:image_page.image_copied")))
                          .catch(() => toast.error(t("common:image_page.copy_image_failed")));
                      }}
                    >
                      <Copy className="size-3.5" />
                      {t("common:image_page.copy_image")}
                    </Button>
                    <Button
                      type="button"
                      variant="tertiary"
                      size="sm"
                      onClick={() => {
                        void downloadArtworkBlob(active.url, active.fileName, active.mime)
                          .then(() => toast.success(t("common:image_page.image_saved")))
                          .catch((err: Error) => toast.error(err.message));
                      }}
                    >
                      <Download className="size-3.5" />
                      {t("common:image_page.save_image")}
                    </Button>
                  </div>

                  {!active.readonly && onDelete ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="w-full justify-center text-destructive hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => onDelete(active)}
                    >
                      <Trash2 className="size-3.5" />
                      {t("common:image_page.delete")}
                    </Button>
                  ) : (
                    <p className="px-1 text-center text-mini leading-relaxed text-[var(--ds-text-tertiary)]">
                      {t("common:image_page.chat_readonly_hint")}
                    </p>
                  )}
                </div>
              </aside>
            ) : null}
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
