import * as React from "react";
import { AlertCircle, Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { GeneratedImage, PendingImageBatch } from "~/components/image-studio/types";
import { WaterRippleMiniThumb } from "~/components/image-studio/water-ripple-surface";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

export interface StudioFilmstripProps {
  artworks: readonly GeneratedImage[];
  pendingBatches: readonly PendingImageBatch[];
  selectedArtworkId: string | null;
  selectedPendingBatchId: string | null;
  isBlankCanvas: boolean;
  onNewBlankCanvas: () => void;
  onSelectArtwork: (artwork: GeneratedImage) => void;
  onSelectPendingBatch: (batchId: string) => void;
  onDeleteArtwork: (artwork: GeneratedImage) => void;
}

/**
 * 画板右侧紧凑胶片与版本条 (Studio Filmstrip)：
 * - 顶部 `+` 一键切换至空白新画板；
 * - 正在生成的并发批次以轻量水波纹缩略块置顶呈现；
 * - 历史与连续精修产出的作品以胶片缩略图按序排列，支持微标识别「精修演进」与悬停快删。
 */
export function StudioFilmstrip({
  artworks,
  pendingBatches,
  selectedArtworkId,
  selectedPendingBatchId,
  isBlankCanvas,
  onNewBlankCanvas,
  onSelectArtwork,
  onSelectPendingBatch,
  onDeleteArtwork,
}: StudioFilmstripProps) {
  const { t } = useTranslation();

  return (
    <aside
      data-testid="studio-filmstrip"
      className="hidden w-[84px] shrink-0 flex-col items-center border-l border-[var(--ds-divider)] bg-[var(--ds-surface-200)]/60 py-2.5 sm:flex"
    >
      <button
        type="button"
        onClick={onNewBlankCanvas}
        title={t("common:image_page.new_canvas")}
        aria-label={t("common:image_page.new_canvas")}
        className={cn(
          "mb-2 flex size-14 shrink-0 items-center justify-center rounded-[var(--ds-radius-md)] transition-all",
          isBlankCanvas
            ? "bg-[var(--ds-brand-primary)] text-[var(--ds-brand-primary-text)] shadow-xs"
            : "bg-[var(--ds-surface-300)] text-[var(--ds-icon)] ring-1 ring-[var(--ds-divider)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
        )}
      >
        <Plus className="size-4.5" />
      </button>

      <ScrollArea data-studio-scroll="" className="min-h-0 w-full flex-1">
        <div className="flex flex-col items-center gap-2 px-2 pb-3">
          {pendingBatches.map((batch) => {
            const active = selectedPendingBatchId === batch.batchId;
            const failed = batch.status === "failed";
            return (
              <button
                key={batch.batchId}
                type="button"
                onClick={() => onSelectPendingBatch(batch.batchId)}
                title={batch.prompt}
                className={cn(
                  "relative size-14 shrink-0 overflow-hidden rounded-[var(--ds-radius-md)] transition-shadow",
                  active
                    ? "ring-2 ring-[var(--ds-brand-primary)]"
                    : "ring-1 ring-[var(--ds-divider)]",
                )}
              >
                {failed ? (
                  <div className="flex size-full items-center justify-center bg-destructive/15 text-destructive">
                    <AlertCircle className="size-4" />
                  </div>
                ) : (
                  <WaterRippleMiniThumb />
                )}
                {batch.count > 1 ? (
                  <span className="pointer-events-none absolute right-1 bottom-1 rounded bg-black/60 px-1 font-mono text-[0.625rem] tabular-nums text-white">
                    {batch.count}×
                  </span>
                ) : null}
              </button>
            );
          })}

          {artworks.map((art) => {
            const selected = !selectedPendingBatchId && !isBlankCanvas && art.id === selectedArtworkId;
            const isEdit = art.type === "image_edit" || Boolean(art.parentImageId);
            return (
              <div
                key={art.id}
                className={cn(
                  "group/strip relative size-14 shrink-0 overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] transition-all",
                  selected
                    ? "ring-2 ring-[var(--ds-brand-primary)] shadow-xs"
                    : "opacity-82 ring-1 ring-[var(--ds-divider)] hover:opacity-100",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectArtwork(art)}
                  title={art.prompt}
                  className="block size-full focus:outline-none"
                >
                  <img
                    src={appendWebAuthQuery(art.url)}
                    alt={art.prompt}
                    loading="lazy"
                    className="size-full object-cover"
                  />
                </button>

                {isEdit ? (
                  <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-black/60 px-1 text-[0.5625rem] leading-tight text-white backdrop-blur-xs">
                    {t("common:image_page.lineage_version")}
                  </span>
                ) : null}

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteArtwork(art);
                  }}
                  title={t("common:image_page.delete")}
                  aria-label={t("common:image_page.delete")}
                  className="absolute top-0.5 right-0.5 flex size-4.5 items-center justify-center rounded-full bg-black/65 text-white opacity-0 transition-opacity group-hover/strip:opacity-100 hover:bg-red-500"
                >
                  <Trash2 className="size-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </aside>
  );
}
