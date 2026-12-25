import * as React from "react";
import {
  File,
  FileCode,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  Mic,
  TriangleAlert,
  Video,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { resolveFileUrl } from "~/lib/files";
import { useThumbnailImageSrc } from "~/lib/thumbnail-cache";
import { uploadFilesToDraft } from "~/lib/upload";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { useChatInputStore } from "~/stores";
import type { ExtractionStatusDto, UIMessagePart } from "~/types";

export function getPartFileId(part: UIMessagePart): number | null {
  const value = part.metadata?.fileId;
  return typeof value === "number" ? value : null;
}

export function formatAttachmentBytes(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, "")} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
}

export function isPastedTextAttachment(part: UIMessagePart): boolean {
  if (part.metadata?.isPastedText === true) return true;
  return part.type === "document" && part.fileName === "pasted_text.txt";
}

const NON_FILE_BASENAMES = new Set(["content", "download", "raw", "blob", "image", "file"]);

export function extractFilenameFromUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  const withoutHash = trimmed.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  const lastSlash = withoutQuery.lastIndexOf("/");
  const rawBase = lastSlash >= 0 ? withoutQuery.slice(lastSlash + 1) : withoutQuery;
  if (!rawBase) return null;
  let decoded = rawBase;
  try {
    decoded = decodeURIComponent(rawBase);
  } catch {
    decoded = rawBase;
  }
  const dotIdx = decoded.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx >= decoded.length - 1) return null;
  const stem = decoded.slice(0, dotIdx).toLowerCase();
  const ext = decoded.slice(dotIdx + 1);
  if (NON_FILE_BASENAMES.has(stem) && !/^[a-z0-9]{2,6}$/i.test(ext)) return null;
  if (!/^[a-z0-9]{1,8}$/i.test(ext)) return null;
  return decoded;
}

export function resolveAttachmentTitle(
  part: UIMessagePart,
  fallbackLabel: string,
): string {
  if (part.type === "document" && part.fileName.trim()) {
    return part.fileName.trim();
  }
  const metaName = part.metadata?.fileName;
  if (typeof metaName === "string" && metaName.trim()) {
    return metaName.trim();
  }
  if ("url" in part && typeof part.url === "string") {
    const fromUrl = extractFilenameFromUrl(part.url);
    if (fromUrl) return fromUrl;
  }
  return fallbackLabel;
}

export function resolveAttachmentExtLabel(part: UIMessagePart): string {
  const urlName =
    "url" in part && typeof part.url === "string" ? (extractFilenameFromUrl(part.url) ?? "") : "";
  const name =
    part.type === "document"
      ? part.fileName
      : typeof part.metadata?.fileName === "string" && part.metadata.fileName.trim()
        ? part.metadata.fileName
        : urlName;
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx > -1 && dotIdx < name.length - 1) {
    return name.slice(dotIdx + 1).toUpperCase().slice(0, 6);
  }
  if ("url" in part && typeof part.url === "string" && part.url.startsWith("data:")) {
    const mimeMatch = /^data:[a-z0-9.+-]+\/([a-z0-9.+-]+)[;,]/i.exec(part.url);
    if (mimeMatch?.[1]) {
      const sub = mimeMatch[1].toLowerCase();
      if (sub === "jpeg") return "JPG";
      if (sub === "svg+xml") return "SVG";
      if (sub === "plain") return "TXT";
      return sub.toUpperCase().slice(0, 6);
    }
  }
  switch (part.type) {
    case "image":
      return "IMG";
    case "video":
      return "VIDEO";
    case "audio":
      return "AUDIO";
    default:
      return "FILE";
  }
}

export function AttachmentTileIcon({ part }: { part: UIMessagePart }) {
  const ext = resolveAttachmentExtLabel(part).toLowerCase();
  if (part.type === "video") return <Video className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
  if (part.type === "audio") return <Mic className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
  if (part.type === "image") return <ImageIcon className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
  if (ext === "csv" || ext === "tsv") {
    return <FileSpreadsheet className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
  }
  if (ext === "json" || ext === "yaml" || ext === "yml" || ext === "md" || ext === "markdown") {
    return <FileCode className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
  }
  if (ext === "txt" || ext === "pdf" || ext === "docx" || ext === "epub") {
    return <FileText className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
  }
  return <File className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />;
}

export function ProgressRing({
  percent,
  className,
}: {
  percent: number | null;
  className?: string;
}) {
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  if (percent == null) {
    return (
      <svg className={cn("size-3.5 shrink-0 animate-spin text-primary", className)} viewBox="0 0 14 14">
        <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={`${circumference * 0.3} ${circumference}`}
          strokeLinecap="round"
        />
      </svg>
    );
  }
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <svg className={cn("size-3.5 shrink-0 -rotate-90 text-primary", className)} viewBox="0 0 14 14">
      <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - clamped / 100)}
        strokeLinecap="round"
        className="transition-[stroke-dashoffset] duration-(--ds-duration-base) ease-(--ds-ease-soft)"
      />
    </svg>
  );
}

function useExtractionStatus(fileId: number | null, isDocument: boolean): ExtractionStatusDto | null {
  const [status, setStatus] = React.useState<ExtractionStatusDto | null>(null);
  React.useEffect(() => {
    if (fileId == null || !isDocument) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const next = await api.get<ExtractionStatusDto>(`files/${fileId}/extraction`);
        if (cancelled) return;
        setStatus(next);
        if (next.status === "pending") timer = setTimeout(poll, 600);
      } catch {
        if (!cancelled) setStatus(null);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [fileId, isDocument]);
  return status;
}

export function UploadingAttachmentChip({ percent }: { percent: number | null }) {
  const { t } = useTranslation("input");
  return (
    <div className="flex w-[164px] shrink-0 items-center gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-1.5 pr-2.5 shadow-[var(--ds-tool-card-shadow)]">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)]">
        <ProgressRing percent={percent} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium leading-4 text-[var(--ds-text-primary)]">
          {t("chat.uploading_progress", { percent: percent ?? 0 })}
        </div>
        <div className="mt-0.5 truncate text-mini leading-3.5 tabular-nums text-[var(--ds-text-tertiary)]">
          {percent != null ? `${Math.round(percent)}%` : "…"}
        </div>
      </div>
    </div>
  );
}

function AttachmentImageThumb({ url, alt }: { url: string; alt: string }) {
  const thumbSrc = useThumbnailImageSrc(url);
  return <img alt={alt} decoding="async" className="size-full object-cover" src={thumbSrc} />;
}

export interface AttachmentChipProps {
  part: UIMessagePart;
  fallbackLabel: string;
  canEditPasted?: boolean;
  onRemove: () => Promise<void> | void;
  onReplacePastedText?: (nextPart: UIMessagePart) => Promise<void> | void;
  onPreviewImage?: () => void;
}

export const AttachmentChip = React.memo(function AttachmentChip({
  part,
  fallbackLabel,
  canEditPasted = true,
  onRemove,
  onReplacePastedText,
  onPreviewImage,
}: AttachmentChipProps) {
  const { t } = useTranslation("input");
  const fileId = getPartFileId(part);
  const status = useExtractionStatus(fileId, part.type === "document");
  const setPartParsing = useChatInputStore((state) => state.setPartParsing);
  const parsing = status?.status === "pending";

  React.useEffect(() => {
    if (fileId == null) return;
    setPartParsing(fileId, parsing);
    if (parsing) return () => setPartParsing(fileId, false);
  }, [fileId, parsing, setPartParsing]);

  const isPasted = isPastedTextAttachment(part) && Boolean(onReplacePastedText) && canEditPasted;
  const [editOpen, setEditOpen] = React.useState(false);
  const [editLoading, setEditLoading] = React.useState(false);
  const [editSaving, setEditSaving] = React.useState(false);
  const [draftText, setDraftText] = React.useState("");

  const openEditor = React.useCallback(async () => {
    if (!isPasted || !("url" in part) || !part.url) return;
    setEditOpen(true);
    setEditLoading(true);
    try {
      const res = await fetch(resolveFileUrl(part.url), { credentials: "same-origin" });
      const txt = res.ok ? await res.text() : "";
      setDraftText(txt);
    } catch {
      setDraftText("");
    } finally {
      setEditLoading(false);
    }
  }, [isPasted, part]);

  const saveEditedText = React.useCallback(async () => {
    if (!onReplacePastedText || editSaving) return;
    const nextContent = draftText;
    if (!nextContent.trim()) return;
    setEditSaving(true);
    try {
      const file = new globalThis.File([nextContent], "pasted_text.txt", { type: "text/plain" });
      let uploadedPart: UIMessagePart | null = null;
      const result = await uploadFilesToDraft(
        [file],
        (parts) => {
          uploadedPart = parts[0] ?? null;
        },
        { isPastedText: true },
      );
      if (!result.error && uploadedPart) {
        await onReplacePastedText(uploadedPart);
        setEditOpen(false);
      }
    } finally {
      setEditSaving(false);
    }
  }, [draftText, editSaving, onReplacePastedText]);

  const title = resolveAttachmentTitle(part, fallbackLabel);
  const ext = resolveAttachmentExtLabel(part);
  const sizeLabel = formatAttachmentBytes(
    typeof part.metadata?.fileSize === "number" ? part.metadata.fileSize : null,
  );

  const renderSecondLine = () => {
    if (status?.status === "pending") {
      const hasPageProgress = status.done != null && status.total != null && status.total > 0;
      const percent = hasPageProgress ? Math.round((status.done! / status.total!) * 100) : null;
      const progressText = hasPageProgress
        ? t("chat.parsing_progress", { done: status.done, total: status.total })
        : t("chat.parsing");
      return (
        <span className="inline-flex min-w-0 items-center gap-1 text-[var(--ds-text-secondary)]">
          <ProgressRing percent={percent} className="size-3" />
          <span className="truncate">{progressText}</span>
        </span>
      );
    }
    if (status?.status === "failed" || status?.status === "empty") {
      const warnText = t(status.status === "failed" ? "chat.extraction_failed" : "chat.extraction_empty");
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex min-w-0 items-center gap-1 text-warning">
              <TriangleAlert className="size-3 shrink-0" />
              <span className="truncate">{ext}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent>{warnText}</TooltipContent>
        </Tooltip>
      );
    }
    if (isPasted) {
      return <span className="truncate group-hover/chip:text-[var(--ds-brand-primary)]">{t("chat.pasted_text_edit_hint")}</span>;
    }
    return (
      <span className="truncate">
        {sizeLabel ? `${sizeLabel} · ${ext}` : ext}
      </span>
    );
  };

  const canPreviewImage = part.type === "image" && Boolean(onPreviewImage);
  const handleChipActivate = isPasted
    ? () => void openEditor()
    : canPreviewImage
      ? () => onPreviewImage?.()
      : undefined;

  return (
    <>
      <div
        data-testid="attachment-chip"
        role={handleChipActivate ? "button" : undefined}
        tabIndex={handleChipActivate ? 0 : undefined}
        onClick={handleChipActivate}
        onKeyDown={
          handleChipActivate
            ? (event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  handleChipActivate();
                }
              }
            : undefined
        }
        className={cn(
          "group/chip relative flex w-[164px] shrink-0 items-center gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-1.5 pr-2 shadow-[var(--ds-tool-card-shadow)] transition-[background-color,opacity,scale] duration-(--ds-duration-fast) ease-(--ds-ease-soft) starting:scale-[0.96] starting:opacity-0",
          isPasted && "cursor-pointer hover:bg-[var(--ds-surface-400)]",
          canPreviewImage && "cursor-zoom-in hover:bg-[var(--ds-surface-400)]",
        )}
      >
        <div className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)]">
          {part.type === "image" ? (
            <AttachmentImageThumb url={part.url} alt={title} />
          ) : (
            <AttachmentTileIcon part={part} />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div
            title={title}
            className="truncate text-xs font-medium leading-4 text-[var(--ds-text-primary)] transition-[padding-right] duration-(--ds-duration-micro) group-hover/chip:pr-4"
          >
            {title}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center text-mini leading-3.5 tabular-nums text-[var(--ds-text-tertiary)]">
            {renderSecondLine()}
          </div>
        </div>

        <button
          type="button"
          aria-label={t("chat.remove_attachment")}
          title={t("chat.remove_attachment")}
          onClick={(event) => {
            event.stopPropagation();
            void onRemove();
          }}
          className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-[var(--ds-surface-elevated)] text-[var(--ds-text-secondary)] opacity-0 shadow-[var(--ds-elevation-100)] transition-[opacity,color] duration-(--ds-duration-micro) group-focus-within/chip:opacity-100 group-hover/chip:opacity-100 hover:text-[var(--ds-danger)] focus-visible:opacity-100"
        >
          <X className="size-3" strokeWidth={2} />
        </button>
      </div>

      {isPasted ? (
        <Dialog open={editOpen} onOpenChange={(next) => !editSaving && setEditOpen(next)}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>{t("chat.pasted_text_dialog_title")}</DialogTitle>
            </DialogHeader>
            {editLoading ? (
              <div className="flex h-48 items-center justify-center gap-2 text-xs text-[var(--ds-text-secondary)]">
                <LoaderCircle className="size-4 animate-spin" />
                <span>{t("chat.pasted_text_loading")}</span>
              </div>
            ) : (
              <Textarea
                value={draftText}
                onChange={(event) => setDraftText(event.target.value)}
                className="min-h-56 font-mono text-xs leading-relaxed"
              />
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={editSaving}
                onClick={() => setEditOpen(false)}
              >
                {t("queue.cancel")}
              </Button>
              <Button
                type="button"
                disabled={editLoading || editSaving || !draftText.trim()}
                onClick={() => void saveEditedText()}
              >
                {editSaving ? <LoaderCircle className="size-4 animate-spin" /> : null}
                {t("chat.pasted_text_save")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
});
