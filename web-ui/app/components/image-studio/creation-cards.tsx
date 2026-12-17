import * as React from "react";
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  WandSparkles,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  aspectRatioNumericValue,
  normalizeImageAspectRatio,
} from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import {
  copyArtworkToClipboard,
  downloadArtworkBlob,
  STUDIO_INSPIRATION_TEMPLATES,
  type CreationBatchGroup,
  type GeneratedImage,
  type ImageAspectRatio,
  type PendingImageBatch,
  type StudioInspirationTemplate,
} from "~/components/image-studio/types";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { StatusBadge } from "~/components/ui/status-badge";
import { useElapsedSeconds } from "~/hooks/use-elapsed-since";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(128,128,128,0.10) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.10) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.10) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.10) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

function resolveTileAspectStyle(
  image: Pick<GeneratedImage, "width" | "height" | "aspectRatio">,
): React.CSSProperties {
  if (image.width && image.height && image.width > 0 && image.height > 0) {
    return { aspectRatio: `${image.width} / ${image.height}` };
  }
  const num = aspectRatioNumericValue(normalizeImageAspectRatio(image.aspectRatio));
  return { aspectRatio: `${num}` };
}

function singleTileMaxWidthClass(ratioNumeric: number): string {
  if (ratioNumeric >= 1.55) return "max-w-[640px]";
  if (ratioNumeric <= 0.78) return "max-w-[360px]";
  return "max-w-[460px]";
}

/**
 * 创作流空状态：社论级留白标题 + 6 组光影灵感范式卡片。
 */
export function StudioEmptyHero({
  onPickTemplate,
}: {
  onPickTemplate: (tpl: { prompt: string; aspectRatio: ImageAspectRatio }) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col items-center justify-center px-4 py-10">
      <div className="max-w-xl space-y-2 text-center">
        <div className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ds-on-surface)] px-3 py-1 text-xs font-medium text-[var(--ds-text-secondary)]">
          <Sparkles className="size-3.5 text-[var(--ds-brand-primary)]" />
          <span>{t("common:image_page.subtitle")}</span>
        </div>
        <h2 className="text-2xl font-medium tracking-[-0.03em] text-[var(--ds-text-primary)]">
          {t("common:image_page.hero_title")}
        </h2>
        <p className="text-[0.8125rem] leading-relaxed text-[var(--ds-text-secondary)]">
          {t("common:image_page.hero_subtitle")}
        </p>
      </div>

      <div className="mt-8 grid w-full grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {STUDIO_INSPIRATION_TEMPLATES.map((tpl: StudioInspirationTemplate) => {
          const promptText = t(tpl.promptKey);
          return (
            <button
              key={tpl.id}
              type="button"
              onClick={() =>
                onPickTemplate({
                  prompt: promptText,
                  aspectRatio: tpl.aspectRatio,
                })
              }
              className="group relative flex flex-col justify-between overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-4 text-left shadow-[var(--ds-tool-card-shadow)] transition-transform duration-(--ds-duration-fast) hover:-translate-y-0.5"
            >
              <div
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-0 bg-gradient-to-br opacity-80 transition-opacity group-hover:opacity-100",
                  tpl.accentGradient,
                )}
              />
              <div className="relative z-[1] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[0.875rem] font-medium text-[var(--ds-text-primary)]">
                    {t(tpl.titleKey)}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--ds-on-surface)] px-2 py-0.5 text-[0.6875rem] text-[var(--ds-text-secondary)]">
                    <AspectRatioGlyph ratio={tpl.aspectRatio} className="size-3" />
                    <span>{t(tpl.tagKey)}</span>
                  </span>
                </div>
                <p className="line-clamp-3 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
                  {promptText}
                </p>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 正在渲染或失败待重试的并发生成批次卡片。
 */
export function PendingBatchCard({
  batch,
  onCancel,
  onRetry,
  onReuse,
  onDismiss,
}: {
  batch: PendingImageBatch;
  onCancel: (batchId: string) => void;
  onRetry: (batch: PendingImageBatch) => void;
  onReuse?: (batch: PendingImageBatch) => void;
  onDismiss: (batchId: string) => void;
}) {
  const { t } = useTranslation();
  const elapsedSeconds = useElapsedSeconds(
    batch.status === "running" ? batch.startedAtIso : undefined,
    undefined,
  );
  const ratioNum = aspectRatioNumericValue(normalizeImageAspectRatio(batch.params.aspectRatio));

  return (
    <article className="rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-4 shadow-[var(--ds-tool-card-shadow)]">
      {/* 批次头部 */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AIIcon name={batch.modelLabel || batch.providerName} role="model" size={18} />
          <span className="truncate text-[0.8125rem] font-medium text-[var(--ds-text-primary)]">
            {batch.modelLabel}
          </span>
          <StatusBadge tone={batch.referenceImages.length > 0 ? "brand" : "neutral"}>
            {batch.referenceImages.length > 0
              ? t("common:image_page.badge_edit")
              : t("common:image_page.badge_generate")}
          </StatusBadge>
          {batch.params.aspectRatio ? (
            <span className="inline-flex items-center gap-1 rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] px-2 py-0.5 text-mini tabular-nums text-[var(--ds-text-secondary)]">
              <AspectRatioGlyph ratio={batch.params.aspectRatio} className="size-3" />
              {batch.params.aspectRatio === "auto"
                ? t("common:image_page.ratio_auto")
                : batch.params.aspectRatio}
            </span>
          ) : null}
        </div>

        {batch.status === "running" ? (
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-[var(--ds-text-secondary)]">
              <Loader2 className="size-3.5 animate-spin text-[var(--ds-brand-primary)]" />
              {elapsedSeconds !== null
                ? t("common:image_page.waiting_seconds", { seconds: elapsedSeconds })
                : t("common:image_page.generating_status")}
            </span>
            {onReuse ? (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={() => onReuse(batch)}
                title={t("common:image_page.reuse_params")}
                className="h-7 rounded-full px-2 text-xs text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <SlidersHorizontal className="size-3" />
                <span className="hidden sm:inline">{t("common:image_page.reuse_params")}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={() => onCancel(batch.batchId)}
              className="h-7 rounded-full bg-[var(--ds-on-surface)] px-2.5 text-xs hover:bg-[var(--ds-on-surface-hover)]"
            >
              <X className="size-3" />
              {t("common:image_page.cancel")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            {onReuse ? (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={() => onReuse(batch)}
                className="h-7 rounded-full px-2 text-xs text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <SlidersHorizontal className="size-3" />
                <span>{t("common:image_page.reuse_params")}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="tertiary"
              size="compact"
              onClick={() => onRetry(batch)}
              className="h-7 rounded-full px-2.5 text-xs"
            >
              <RefreshCw className="size-3" />
              {t("common:image_page.retry_batch")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={() => onDismiss(batch.batchId)}
              className="h-7 rounded-full px-2 text-xs text-[var(--ds-text-tertiary)] hover:text-[var(--ds-text-primary)]"
            >
              <X className="size-3" />
              {t("common:image_page.dismiss_batch")}
            </Button>
          </div>
        )}
      </div>

      {/* 提示词与参考缩略图 */}
      <div className="mt-2 flex items-start gap-2.5">
        {batch.referenceImages.length > 0 ? (
          <div className="flex shrink-0 -space-x-1.5">
            {batch.referenceImages.slice(0, 3).map((ref) => (
              <img
                key={ref.id}
                src={appendWebAuthQuery(ref.url)}
                alt={ref.fileName}
                className="size-8 rounded-md object-cover ring-2 ring-[var(--ds-surface-elevated)]"
              />
            ))}
          </div>
        ) : null}
        <p className="line-clamp-2 text-[0.8125rem] leading-relaxed text-[var(--ds-text-secondary)]">
          {batch.prompt}
        </p>
      </div>

      {/* 运行态等比例呼吸骨架网格 vs 失败错误横幅 */}
      {batch.status === "running" ? (
        <div
          className={cn(
            "mt-3 grid gap-2.5",
            batch.count === 1
              ? cn("grid-cols-1", singleTileMaxWidthClass(ratioNum))
              : "grid-cols-2 max-w-2xl",
          )}
        >
          {Array.from({ length: batch.count }, (_, idx) => (
            <div
              key={idx}
              style={{ aspectRatio: `${ratioNum}` }}
              className="relative overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)]"
            >
              <Skeleton className="size-full rounded-none" />
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-xs text-[var(--ds-text-tertiary)]">
                <Loader2 className="size-4 animate-spin" />
                <span>{t("common:image_page.generating_status")}</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-3 flex items-start gap-2 rounded-[var(--ds-radius-md)] bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1 break-words leading-relaxed">
            {batch.error || t("common:image_page.generate_failed")}
          </div>
        </div>
      )}
    </article>
  );
}

/**
 * 已完成的创作批次卡（Studio Feed 主体）：
 * 按真实宽高比自然呈现单张或多宫格作品，提供整组重跑、参数回填、一键作为参考图微调等完整闭环。
 */
export function CreationBatchCard({
  batch,
  selectionMode,
  selectedIds,
  onToggleSelect,
  onBeginSelection,
  onPreview,
  onUseAsReference,
  onReuseParams,
  onRerunBatch,
  onDeleteSingle,
  onDeleteBatch,
}: {
  batch: CreationBatchGroup;
  selectionMode: boolean;
  selectedIds: ReadonlySet<string>;
  onToggleSelect: (id: string) => void;
  onBeginSelection: (id: string) => void;
  onPreview: (artwork: GeneratedImage) => void;
  onUseAsReference: (artwork: GeneratedImage) => void;
  onReuseParams: (artwork: GeneratedImage) => void;
  onRerunBatch: (batch: CreationBatchGroup) => void;
  onDeleteSingle: (artwork: GeneratedImage) => void;
  onDeleteBatch: (batch: CreationBatchGroup) => void;
}) {
  const { t } = useTranslation();
  const [promptExpanded, setPromptExpanded] = React.useState(false);
  const firstArtwork = batch.images[0]!;
  const isLongPrompt = batch.prompt.length > 120 || batch.prompt.includes("\n");
  const ratioNum =
    firstArtwork.width && firstArtwork.height
      ? firstArtwork.width / firstArtwork.height
      : aspectRatioNumericValue(normalizeImageAspectRatio(batch.aspectRatio));

  return (
    <article className="group/batch rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-4 shadow-[var(--ds-tool-card-shadow)]">
      {/* 顶部模型信息与整组操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <AIIcon name={batch.model || batch.providerName || "auto"} role="model" size={18} />
          <span className="truncate text-[0.8125rem] font-medium text-[var(--ds-text-primary)]">
            {batch.model}
          </span>
          {batch.providerName ? (
            <span className="text-xs text-[var(--ds-text-tertiary)]">· {batch.providerName}</span>
          ) : null}
          <StatusBadge tone={batch.type === "image_edit" ? "brand" : "neutral"}>
            {batch.type === "image_edit"
              ? t("common:image_page.badge_edit")
              : t("common:image_page.badge_generate")}
          </StatusBadge>
          {batch.aspectRatio ? (
            <span className="inline-flex items-center gap-1 rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] px-2 py-0.5 text-mini tabular-nums text-[var(--ds-text-secondary)]">
              <AspectRatioGlyph ratio={batch.aspectRatio} className="size-3" />
              {batch.aspectRatio === "auto"
                ? t("common:image_page.ratio_auto")
                : batch.aspectRatio}
              {batch.resolution ? ` · ${batch.resolution}` : ""}
            </span>
          ) : null}
          {batch.background === "transparent" ? (
            <span className="rounded-full bg-[var(--ds-on-surface)] px-2 py-0.5 text-[0.6875rem] text-[var(--ds-text-secondary)]">
              {t("common:image_page.cap_alpha")}
            </span>
          ) : null}
          <span className="text-[0.6875rem] tabular-nums text-[var(--ds-text-tertiary)]">
            {new Date(batch.createdAt).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </span>
        </div>

        {/* 批次级快捷动作（悬浮渐显，触屏/窄屏常驻可点） */}
        <div className="flex items-center gap-1 opacity-85 transition-opacity group-hover/batch:opacity-100">
          <button
            type="button"
            onClick={() => onRerunBatch(batch)}
            title={t("common:image_page.rerun_batch")}
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          >
            <RefreshCw className="size-3" />
            <span className="hidden sm:inline">{t("common:image_page.rerun_batch")}</span>
          </button>
          <button
            type="button"
            onClick={() => onReuseParams(firstArtwork)}
            title={t("common:image_page.reuse_params")}
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          >
            <SlidersHorizontal className="size-3" />
            <span className="hidden sm:inline">{t("common:image_page.reuse_params")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(batch.prompt);
              toast.success(t("common:image_page.prompt_copied"));
            }}
            title={t("common:image_page.copy_prompt")}
            aria-label={t("common:image_page.copy_prompt")}
            className="flex size-7 items-center justify-center rounded-full text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          >
            <Copy className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onDeleteBatch(batch)}
            title={
              batch.images.length > 1
                ? t("common:image_page.delete_batch")
                : t("common:image_page.delete")
            }
            aria-label={t("common:image_page.delete_batch")}
            className="flex size-7 items-center justify-center rounded-full text-[var(--ds-text-tertiary)] transition-colors hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 className="size-3.5" />
          </button>
        </div>
      </div>

      {/* 提示词与参考原图缩略条（支持长历史提示词一键展开/收起及点图进详情） */}
      <div className="mt-2 flex items-start gap-2.5">
        {batch.sourceFileIds.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1 pt-0.5">
            {batch.sourceFileIds.slice(0, 3).map((fid) => (
              <img
                key={fid}
                src={appendWebAuthQuery(`/api/files/${fid}/content`)}
                alt={`Ref ${fid}`}
                className="size-8 rounded-md object-cover ring-1 ring-[var(--ds-divider)]"
              />
            ))}
          </div>
        ) : null}
        <div className="min-w-0 flex-1">
          <p
            onClick={() => {
              if (isLongPrompt) setPromptExpanded((v) => !v);
            }}
            className={cn(
              "text-[0.8125rem] leading-relaxed break-words text-[var(--ds-text-primary)] select-text",
              promptExpanded ? "whitespace-pre-wrap" : "line-clamp-3",
              isLongPrompt && "cursor-pointer",
            )}
          >
            {batch.prompt}
          </p>
          {isLongPrompt ? (
            <button
              type="button"
              onClick={() => setPromptExpanded((v) => !v)}
              className="mt-0.5 text-[0.6875rem] text-[var(--ds-text-tertiary)] transition-colors hover:text-[var(--ds-text-primary)]"
            >
              {promptExpanded
                ? t("common:image_page.prompt_collapse")
                : t("common:image_page.prompt_expand")}
            </button>
          ) : null}
        </div>
      </div>

      {/* 自适应自然画幅作品网格 */}
      <div
        className={cn(
          "mt-3 grid gap-2.5",
          batch.images.length === 1
            ? cn("grid-cols-1", singleTileMaxWidthClass(ratioNum))
            : "grid-cols-1 sm:grid-cols-2 max-w-3xl",
        )}
      >
        {batch.images.map((item) => {
          const isSelected = selectedIds.has(item.id);
          return (
            <div
              key={item.id}
              style={{
                ...resolveTileAspectStyle(item),
                ...(item.background === "transparent" ? CHECKERBOARD_STYLE : undefined),
              }}
              onContextMenu={(e) => {
                if (selectionMode) return;
                e.preventDefault();
                onBeginSelection(item.id);
              }}
              className={cn(
                "group/tile relative overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)] transition-shadow",
                isSelected && "ring-2 ring-[var(--ds-brand-primary)]",
              )}
            >
              <button
                type="button"
                onClick={() => (selectionMode ? onToggleSelect(item.id) : onPreview(item))}
                className="block size-full cursor-zoom-in focus:outline-none"
              >
                <img
                  src={appendWebAuthQuery(item.url)}
                  alt={item.prompt}
                  loading="lazy"
                  className="size-full object-cover transition-transform duration-300 ease-out group-hover/tile:scale-[1.015]"
                />
              </button>

              {selectionMode ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleSelect(item.id);
                  }}
                  aria-label="Select artwork"
                  className={cn(
                    "absolute top-2.5 left-2.5 z-10 flex size-6.5 items-center justify-center rounded-full transition-colors",
                    isSelected
                      ? "bg-[var(--ds-brand-primary)] text-[var(--ds-brand-primary-text)] shadow-md ring-2 ring-white/95"
                      : "border-[1.75px] border-white/95 bg-black/45 text-white shadow-sm backdrop-blur-md hover:bg-black/60",
                  )}
                >
                  {isSelected ? <Check className="size-3.5 stroke-[2.5]" /> : null}
                </button>
              ) : (
                <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between bg-gradient-to-t from-black/65 via-black/20 to-transparent p-2.5 opacity-0 transition-opacity duration-150 group-hover/tile:opacity-100">
                  {item.width && item.height ? (
                    <span className="rounded-[var(--ds-radius-sm)] bg-black/50 px-2 py-0.5 text-mini tabular-nums text-white/85 backdrop-blur-md">
                      {item.width}×{item.height}
                    </span>
                  ) : (
                    <span />
                  )}

                  <div className="pointer-events-auto flex items-center gap-1 rounded-full bg-black/55 p-1 text-white backdrop-blur-md">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onUseAsReference(item);
                      }}
                      title={t("common:image_page.use_as_reference")}
                      aria-label={t("common:image_page.use_as_reference")}
                      className="flex size-7 items-center justify-center rounded-full text-white/90 transition-colors hover:bg-white/20 hover:text-white"
                    >
                      <ImagePlus className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void copyArtworkToClipboard(item.url)
                          .then(() => toast.success(t("common:image_page.image_copied")))
                          .catch(() => toast.error(t("common:image_page.copy_image_failed")));
                      }}
                      title={t("common:image_page.copy_image")}
                      aria-label={t("common:image_page.copy_image")}
                      className="flex size-7 items-center justify-center rounded-full text-white/90 transition-colors hover:bg-white/20 hover:text-white"
                    >
                      <Copy className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void downloadArtworkBlob(item.url, item.fileName, item.mime)
                          .then(() => toast.success(t("common:image_page.image_saved")))
                          .catch((err: Error) => toast.error(err.message));
                      }}
                      title={t("common:image_page.save_image")}
                      aria-label={t("common:image_page.save_image")}
                      className="flex size-7 items-center justify-center rounded-full text-white/90 transition-colors hover:bg-white/20 hover:text-white"
                    >
                      <Download className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteSingle(item);
                      }}
                      title={t("common:image_page.delete")}
                      aria-label={t("common:image_page.delete")}
                      className="flex size-7 items-center justify-center rounded-full text-white/80 transition-colors hover:bg-red-500/80 hover:text-white"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </article>
  );
}

/**
 * 画廊墙模式下的高密度作品砖（自适应 CSS Columns 瀑布流自然画幅卡片）。
 */
export function GalleryArtworkCard({
  artwork,
  selectionMode,
  selected,
  onToggleSelect,
  onBeginSelection,
  onPreview,
  onLoadIntoStudio,
  onOpenSourceChat,
  onDelete,
}: {
  artwork: GeneratedImage;
  selectionMode: boolean;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onBeginSelection: (id: string) => void;
  onPreview: (artwork: GeneratedImage) => void;
  onLoadIntoStudio: (artwork: GeneratedImage) => void;
  onOpenSourceChat?: (conversationId: string) => void;
  onDelete?: (artwork: GeneratedImage) => void;
}) {
  const { t } = useTranslation();
  const isFromChat = Boolean(artwork.readonly || artwork.origin?.surface === "chat");
  const isReadonly = Boolean(artwork.readonly);
  const sourceConversationId = artwork.origin?.conversationId;
  const isEdit = artwork.type === "image_edit" || Boolean(artwork.parentImageId);
  const studioActionLabel = isReadonly
    ? t("common:image_page.open_in_studio")
    : t("common:image_page.load_into_studio");

  return (
    <article
      onClick={() => {
        if (selectionMode) onToggleSelect(artwork.id);
      }}
      onContextMenu={(e) => {
        if (selectionMode) return;
        e.preventDefault();
        onBeginSelection(artwork.id);
      }}
      className={cn(
        "group/gal relative mb-3 break-inside-avoid overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)] transition-shadow hover:shadow-[var(--ds-elevation-200)]",
        selectionMode && "cursor-pointer",
        selected && "ring-2 ring-[var(--ds-brand-primary)]",
      )}
    >
      {/* 上半部：自然比例画面 + 克制来源角标 + 一体化悬浮操作坞 */}
      <div
        style={{
          ...resolveTileAspectStyle(artwork),
          ...(artwork.background === "transparent" ? CHECKERBOARD_STYLE : undefined),
        }}
        className="relative w-full overflow-hidden bg-[var(--ds-surface-300)]"
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (selectionMode) onToggleSelect(artwork.id);
            else onPreview(artwork);
          }}
          className={cn(
            "block size-full focus:outline-none",
            selectionMode ? "cursor-pointer" : "cursor-zoom-in",
          )}
        >
          <img
            src={appendWebAuthQuery(artwork.url)}
            alt={artwork.prompt}
            loading="lazy"
            className="size-full object-cover transition-transform duration-300 ease-out group-hover/gal:scale-[1.015]"
          />
        </button>

        {isFromChat || isEdit ? (
          <div
            className={cn(
              "pointer-events-none absolute top-2.5 flex items-center gap-1",
              selectionMode ? "right-2.5" : "left-2.5",
            )}
          >
            {isFromChat ? (
              <span className="rounded-[var(--ds-radius-sm)] bg-black/60 px-1.5 py-0.5 text-mini text-white/95 backdrop-blur-md">
                {selectionMode && isReadonly
                  ? t("common:image_page.from_chat_readonly_badge")
                  : t("common:image_page.from_chat_badge")}
              </span>
            ) : null}
            {isEdit ? (
              <span className="rounded-[var(--ds-radius-sm)] bg-black/60 px-1.5 py-0.5 text-mini text-white/95 backdrop-blur-md">
                {t("common:image_page.badge_edit")}
              </span>
            ) : null}
          </div>
        ) : null}

        {selectionMode ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(artwork.id);
            }}
            aria-label="Select artwork"
            className={cn(
              "absolute top-2.5 left-2.5 z-10 flex size-6.5 items-center justify-center rounded-full transition-colors",
              selected
                ? "bg-[var(--ds-brand-primary)] text-[var(--ds-brand-primary-text)] shadow-md ring-2 ring-white/95"
                : "border-[1.75px] border-white/95 bg-black/45 text-white shadow-sm backdrop-blur-md hover:bg-black/60",
            )}
          >
            {selected ? <Check className="size-3.5 stroke-[2.5]" /> : null}
          </button>
        ) : (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end bg-gradient-to-t from-black/60 to-transparent p-2 opacity-0 transition-opacity duration-150 group-hover/gal:opacity-100">
            <div className="pointer-events-auto inline-flex items-center gap-0.5 rounded-[var(--ds-radius-sm)] bg-black/65 p-0.5 text-white backdrop-blur-md">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onLoadIntoStudio(artwork);
                }}
                title={studioActionLabel}
                aria-label={studioActionLabel}
                className="inline-flex h-6.5 items-center gap-1 rounded-[0.375rem] px-2 text-xs text-white/95 transition-colors hover:bg-white/20 hover:text-white"
              >
                <WandSparkles className="size-3" />
                <span>{studioActionLabel}</span>
              </button>
              {isFromChat && sourceConversationId && onOpenSourceChat ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSourceChat(sourceConversationId);
                  }}
                  title={t("common:image_page.open_source_chat")}
                  aria-label={t("common:image_page.open_source_chat")}
                  className="flex size-6.5 items-center justify-center rounded-[0.375rem] text-white/90 transition-colors hover:bg-white/20 hover:text-white"
                >
                  <ExternalLink className="size-3.5" />
                </button>
              ) : null}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void downloadArtworkBlob(artwork.url, artwork.fileName, artwork.mime)
                    .then(() => toast.success(t("common:image_page.image_saved")))
                    .catch((err: Error) => toast.error(err.message));
                }}
                title={t("common:image_page.save_image")}
                aria-label={t("common:image_page.save_image")}
                className="flex size-6.5 items-center justify-center rounded-[0.375rem] text-white/90 transition-colors hover:bg-white/20 hover:text-white"
              >
                <Download className="size-3.5" />
              </button>
              {!isReadonly && onDelete ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(artwork);
                  }}
                  title={t("common:image_page.delete")}
                  aria-label={t("common:image_page.delete")}
                  className="flex size-6.5 items-center justify-center rounded-[0.375rem] text-white/80 transition-colors hover:bg-red-500/80 hover:text-white"
                >
                  <Trash2 className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>

      {/* 下半部：常驻可见历史提示词摘要 + 点击直达完整提示词详情灯箱 */}
      <div className="space-y-1.5 p-3">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (selectionMode) onToggleSelect(artwork.id);
            else onPreview(artwork);
          }}
          className="block w-full text-left focus:outline-none"
        >
          <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ds-text-primary)] transition-colors group-hover/gal:text-[var(--ds-brand-primary)]">
            {artwork.prompt}
          </p>
        </button>
        <div className="flex items-center justify-between gap-2 text-mini text-[var(--ds-text-tertiary)]">
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <AIIcon name={artwork.model || artwork.providerName || "auto"} role="model" size={13} />
            <span className="truncate">{artwork.model}</span>
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void navigator.clipboard.writeText(artwork.prompt);
              toast.success(t("common:image_page.prompt_copied"));
            }}
            title={t("common:image_page.copy_prompt")}
            aria-label={t("common:image_page.copy_prompt")}
            className="flex size-6 shrink-0 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          >
            <Copy className="size-3" />
          </button>
        </div>
      </div>
    </article>
  );
}
