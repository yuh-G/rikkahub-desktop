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
 * 统一采用温润白卡微环选中态与无 font-mono 界面字体，杜绝深色实心块与杂乱胶囊。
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
      className="hidden w-[80px] shrink-0 flex-col items-center border-l border-[var(--ds-divider)] bg-[var(--ds-sidebar-surface)]/45 py-3 sm:flex"
    >
      <button
        type="button"
        onClick={onNewBlankCanvas}
        title={t("common:image_page.new_canvas")}
        aria-label={t("common:image_page.new_canvas")}
        className={cn(
          "mb-2.5 flex size-13 shrink-0 items-center justify-center rounded-[var(--ds-radius-md)] transition-[background-color,color,box-shadow]",
          isBlankCanvas
            ? "bg-[var(--ds-surface-elevated)] text-[var(--ds-text-primary)] shadow-[var(--ds-input-shadow-focus)]"
            : "border border-dashed border-[var(--ds-divider)] text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
        )}
      >
        <Plus className="size-4" />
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
                  "relative size-13 shrink-0 overflow-hidden rounded-[var(--ds-radius-md)] transition-shadow",
                  active
                    ? "shadow-[var(--ds-input-shadow-focus)]"
                    : "shadow-[var(--ds-input-shadow)]",
                )}
              >
                {failed ? (
                  <div className="flex size-full items-center justify-center bg-[var(--ds-danger-bg)] text-[var(--ds-danger)]">
                    <AlertCircle className="size-4" />
                  </div>
                ) : (
                  <WaterRippleMiniThumb />
                )}
                {batch.count > 1 ? (
                  <span className="pointer-events-none absolute right-1 bottom-1 rounded bg-black/55 px-1 text-micro tabular-nums text-white">
                    {batch.count}×
                  </span>
                ) : null}
              </button>
            );
          })}

          {artworks.map((art) => {
            const selected =
              !selectedPendingBatchId && !isBlankCanvas && art.id === selectedArtworkId;
            const isEdit = art.type === "image_edit" || Boolean(art.parentImageId);
            return (
              <div
                key={art.id}
                className={cn(
                  "group/strip relative size-13 shrink-0 overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] transition-[opacity,box-shadow]",
                  selected
                    ? "opacity-100 shadow-[var(--ds-input-shadow-focus)]"
                    : "opacity-78 shadow-[var(--ds-input-shadow)] hover:opacity-100",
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
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-1 left-1 size-1.5 rounded-full bg-white shadow-xs"
                  />
                ) : null}

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteArtwork(art);
                  }}
                  title={t("common:image_page.delete")}
                  aria-label={t("common:image_page.delete")}
                  className="absolute top-0.5 right-0.5 flex size-4.5 items-center justify-center rounded-[var(--ds-radius-sm)] bg-black/60 text-white opacity-0 transition-opacity group-hover/strip:opacity-100 hover:bg-black/85"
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
