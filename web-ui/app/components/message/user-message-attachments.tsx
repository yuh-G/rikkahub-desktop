import * as React from "react";
import { Check, Copy, ImageOff, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  AttachmentTileIcon,
  extractFilenameFromUrl,
  formatAttachmentBytes,
  isPastedTextAttachment,
  resolveAttachmentExtLabel,
  resolveAttachmentTitle,
} from "~/components/input/attachment-chip";
import { Button } from "~/components/ui/button";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { copyTextToClipboard } from "~/lib/clipboard";
import { isImageUrlDecoded, markImageUrlDecoded } from "~/lib/decoded-image-cache";
import { resolveFileUrl } from "~/lib/files";
import { useThumbnailImageSrc } from "~/lib/thumbnail-cache";
import { cn } from "~/lib/utils";
import type { UIMessagePart } from "~/types";

import {
  ChatImagePreviewDialog,
  type ChatImagePreviewItem,
} from "./parts/chat-image-viewer";

const NON_WHITESPACE_RE = /\S/;

export type UserChipAttachmentPart = Extract<UIMessagePart, { type: "image" | "document" }>;
export type UserStandaloneMediaPart = Extract<UIMessagePart, { type: "video" | "audio" }>;

export interface PartitionedUserMessageParts {
  chipAttachments: UserChipAttachmentPart[];
  standaloneMedia: UserStandaloneMediaPart[];
  bubbleParts: UIMessagePart[];
}

/**
 * 将用户消息拆分为「上方右对齐紧凑附件胶囊条（图片 + 文档）」「独立音视频播放器」与「纯文字气泡正文」。
 * 对齐主流桌面 Agent（NewMax / ChatGPT / Claude）的图文解耦范式：
 * - 多图与文档统一为 44px 恒定高度胶囊贴片，彻底消除大图单列刷屏与 Virtuoso 异步解码高度跳变；
 * - 仅发附件无文字时 bubbleParts 无可渲染项，外层不再套空的暖色文字气泡框。
 */
export function partitionUserMessageParts(parts: UIMessagePart[]): PartitionedUserMessageParts {
  const chipAttachments: UserChipAttachmentPart[] = [];
  const standaloneMedia: UserStandaloneMediaPart[] = [];
  const bubbleParts: UIMessagePart[] = [];

  for (const part of parts) {
    if (part.type === "image") {
      if (NON_WHITESPACE_RE.test(part.url)) {
        chipAttachments.push(part);
      }
      continue;
    }
    if (part.type === "document") {
      if (NON_WHITESPACE_RE.test(part.url) || NON_WHITESPACE_RE.test(part.fileName)) {
        chipAttachments.push(part);
      }
      continue;
    }
    if (part.type === "video" || part.type === "audio") {
      if (NON_WHITESPACE_RE.test(part.url)) {
        standaloneMedia.push(part);
      }
      continue;
    }
    bubbleParts.push(part);
  }

  return { chipAttachments, standaloneMedia, bubbleParts };
}

function hasExplicitImageName(part: Extract<UIMessagePart, { type: "image" }>): boolean {
  const metaName = part.metadata?.fileName;
  if (typeof metaName === "string" && metaName.trim().length > 0) return true;
  return extractFilenameFromUrl(part.url) !== null;
}

const CHIP_BASE_CLASS =
  "group/user-chip relative flex h-11 min-w-[8.5rem] max-w-[13.5rem] shrink-0 items-center gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-1.5 pr-2.5 text-left shadow-[var(--ds-tool-card-shadow)] transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-soft) hover:bg-[var(--ds-surface-400)] focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:outline-none";

function UserImageThumbnail({ url, alt }: { url: string; alt: string }) {
  const resolved = useThumbnailImageSrc(url);
  const [error, setError] = React.useState(false);

  const prevResolvedRef = React.useRef(resolved);
  if (prevResolvedRef.current !== resolved) {
    prevResolvedRef.current = resolved;
    if (error) setError(false);
  }

  const handleImgRef = React.useCallback(
    (node: HTMLImageElement | null) => {
      if (node && node.complete && node.naturalWidth > 0 && !isImageUrlDecoded(resolved)) {
        markImageUrlDecoded(resolved);
      }
    },
    [resolved],
  );

  if (error) {
    return <ImageOff className="size-4 text-destructive/80" />;
  }

  return (
    <img
      ref={handleImgRef}
      src={resolved}
      alt={alt}
      decoding="async"
      className="size-full object-cover"
      onLoad={() => markImageUrlDecoded(resolved)}
      onError={() => setError(true)}
    />
  );
}

function PastedTextPreviewDialog({
  url,
  open,
  onOpenChange,
}: {
  url: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["message", "input"]);
  const [loading, setLoading] = React.useState(false);
  const [content, setContent] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  const copiedTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    if (!open || !url) return;
    let cancelled = false;
    setLoading(true);
    fetch(resolveFileUrl(url), { credentials: "same-origin" })
      .then((res) => (res.ok ? res.text() : ""))
      .then((txt) => {
        if (!cancelled) setContent(txt);
      })
      .catch(() => {
        if (!cancelled) setContent("");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, url]);

  React.useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  const handleCopy = async () => {
    if (!content) return;
    await copyTextToClipboard(content);
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  };

  return (
    <Dialog open={open && Boolean(url)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader className="flex flex-row items-center justify-between gap-2 pr-6">
          <DialogTitle>{t("message:user_attachments.pasted_text_preview_title")}</DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={loading || !content}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            <span>{copied ? t("message:chat_message.copied") : t("message:chat_message.copy")}</span>
          </Button>
        </DialogHeader>
        {loading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-xs text-[var(--ds-text-secondary)]">
            <LoaderCircle className="size-4 animate-spin" />
            <span>{t("input:chat.pasted_text_loading")}</span>
          </div>
        ) : (
          <div className="max-h-[60vh] overflow-y-auto rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)]/60 p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-[var(--ds-text-primary)] select-text">
            {content}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export const UserMessageAttachments = React.memo(function UserMessageAttachments({
  parts,
  selecting = false,
}: {
  parts: UserChipAttachmentPart[];
  selecting?: boolean;
}) {
  const { t } = useTranslation(["message", "input"]);
  const [previewIndex, setPreviewIndex] = React.useState<number | null>(null);
  const [pastedPreviewUrl, setPastedPreviewUrl] = React.useState<string | null>(null);

  const resolvedChips = React.useMemo(() => {
    const unnamedImageTotal = parts.reduce(
      (acc, part) => (part.type === "image" && !hasExplicitImageName(part) ? acc + 1 : acc),
      0,
    );
    let unnamedCursor = 0;
    let imageCursor = 0;

    return parts.map((part) => {
      const sizeLabel = formatAttachmentBytes(
        typeof part.metadata?.fileSize === "number" ? part.metadata.fileSize : null,
      );
      const ext = resolveAttachmentExtLabel(part);

      if (part.type === "image") {
        const currentImageIndex = imageCursor;
        imageCursor += 1;

        let fallback = t("input:chat.attachment_image");
        if (!hasExplicitImageName(part) && unnamedImageTotal > 1) {
          unnamedCursor += 1;
          fallback = `${fallback} ${unnamedCursor}`;
        }
        const title = resolveAttachmentTitle(part, fallback);
        const subtitle = sizeLabel ? `${sizeLabel} · ${ext}` : ext;
        const prompt =
          typeof part.metadata?.prompt === "string" && part.metadata.prompt.trim()
            ? part.metadata.prompt.trim()
            : undefined;
        const aspectRatio =
          typeof part.metadata?.aspectRatio === "string" && part.metadata.aspectRatio.trim()
            ? part.metadata.aspectRatio.trim()
            : undefined;

        return {
          kind: "image" as const,
          part,
          imageIndex: currentImageIndex,
          title,
          subtitle,
          sizeLabel,
          prompt,
          aspectRatio,
        };
      }

      const isPasted = isPastedTextAttachment(part);
      const title = resolveAttachmentTitle(part, t("input:chat.attachment_file"));
      const subtitle = isPasted
        ? sizeLabel
          ? `${sizeLabel} · ${t("message:user_attachments.pasted_text_hint")}`
          : t("message:user_attachments.pasted_text_hint")
        : sizeLabel
          ? `${sizeLabel} · ${ext}`
          : ext;

      return {
        kind: "document" as const,
        part,
        isPasted,
        title,
        subtitle,
      };
    });
  }, [parts, t]);

  const imagePreviewItems = React.useMemo<ChatImagePreviewItem[]>(
    () =>
      resolvedChips.flatMap((chip) => {
        if (chip.kind !== "image") return [];
        return [
          {
            rawUrl: chip.part.url,
            alt: chip.title,
            prompt: chip.prompt,
            aspectRatio: chip.aspectRatio,
            meta: (
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                <span className="truncate font-medium text-[var(--ds-text-primary)]">{chip.title}</span>
                {chip.sizeLabel ? (
                  <span className="shrink-0 tabular-nums text-[var(--ds-text-tertiary)]">
                    · {chip.sizeLabel}
                  </span>
                ) : null}
              </span>
            ),
          },
        ];
      }),
    [resolvedChips],
  );

  if (resolvedChips.length === 0) return null;

  return (
    <>
      <div data-user-attachments className="flex w-full justify-end">
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {resolvedChips.map((chip, index) => {
            const tile = (
              <div className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)]">
                {chip.kind === "image" ? (
                  <UserImageThumbnail url={chip.part.url} alt={chip.title} />
                ) : (
                  <AttachmentTileIcon part={chip.part} />
                )}
              </div>
            );

            const labels = (
              <div className="min-w-0 flex-1">
                <div
                  title={chip.title}
                  className="truncate text-xs font-medium leading-4 text-[var(--ds-text-primary)]"
                >
                  {chip.title}
                </div>
                <div className="mt-0.5 truncate text-mini leading-3.5 tabular-nums text-[var(--ds-text-tertiary)]">
                  {chip.subtitle}
                </div>
              </div>
            );

            if (chip.kind === "image") {
              return (
                <button
                  key={`img-${index}-${chip.part.url}`}
                  type="button"
                  data-user-attachment-chip="image"
                  className={cn(CHIP_BASE_CLASS, !selecting && "cursor-zoom-in")}
                  aria-label={chip.title}
                  onClick={
                    selecting
                      ? undefined
                      : () => {
                          setPreviewIndex(chip.imageIndex);
                        }
                  }
                >
                  {tile}
                  {labels}
                </button>
              );
            }

            if (chip.isPasted && chip.part.url) {
              return (
                <button
                  key={`pasted-${index}-${chip.part.url}`}
                  type="button"
                  data-user-attachment-chip="pasted"
                  className={cn(CHIP_BASE_CLASS, !selecting && "cursor-pointer")}
                  aria-label={chip.title}
                  onClick={
                    selecting
                      ? undefined
                      : () => {
                          setPastedPreviewUrl(chip.part.url);
                        }
                  }
                >
                  {tile}
                  {labels}
                </button>
              );
            }

            return (
              <a
                key={`doc-${index}-${chip.part.url || chip.part.fileName}`}
                href={chip.part.url ? resolveFileUrl(chip.part.url) : undefined}
                target="_blank"
                rel="noreferrer"
                data-user-attachment-chip="document"
                className={cn(CHIP_BASE_CLASS, !selecting && "cursor-pointer")}
                onClick={
                  selecting
                    ? (event) => {
                        event.preventDefault();
                      }
                    : undefined
                }
              >
                {tile}
                {labels}
              </a>
            );
          })}
        </div>
      </div>

      {imagePreviewItems.length > 0 ? (
        <ChatImagePreviewDialog
          rawUrl={previewIndex !== null ? (imagePreviewItems[previewIndex]?.rawUrl ?? null) : null}
          open={previewIndex !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPreviewIndex(null);
          }}
          alt={
            (previewIndex !== null ? imagePreviewItems[previewIndex]?.alt : undefined) ??
            t("message:tool_part.image_preview_title")
          }
          items={imagePreviewItems}
          activeIndex={previewIndex ?? 0}
          onActiveIndexChange={setPreviewIndex}
        />
      ) : null}

      <PastedTextPreviewDialog
        url={pastedPreviewUrl}
        open={pastedPreviewUrl !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPastedPreviewUrl(null);
        }}
      />
    </>
  );
});
