import * as React from "react";
import { Check, Copy, Download, ExternalLink, Trash2, WandSparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  aspectRatioNumericValue,
  normalizeImageAspectRatio,
} from "@server/media/image-capabilities";
import { downloadArtworkBlob, type GeneratedImage } from "~/components/image-studio/types";
import { AIIcon } from "~/components/ui/ai-icon";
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

/**
 * 作品库先行后列瀑布流下的高密度作品卡片（完整保留自然画幅比例、只读对话角标与多选支持）。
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
        "group/gal relative overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)] transition-shadow hover:shadow-[var(--ds-elevation-200)]",
        selectionMode && "cursor-pointer",
        selected && "ring-2 ring-[var(--ds-brand-primary)]",
      )}
    >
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
            aria-label={t("common:image_page.select")}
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
                className="inline-flex h-6.5 items-center gap-1 rounded-[var(--ds-radius-sm)] px-2 text-xs text-white/95 transition-colors hover:bg-white/20 hover:text-white"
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
                  className="flex size-6.5 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/90 transition-colors hover:bg-white/20 hover:text-white"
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
                className="flex size-6.5 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/90 transition-colors hover:bg-white/20 hover:text-white"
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
                  className="flex size-6.5 items-center justify-center rounded-[var(--ds-radius-sm)] text-white/80 transition-colors hover:bg-red-500/80 hover:text-white"
                >
                  <Trash2 className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>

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
