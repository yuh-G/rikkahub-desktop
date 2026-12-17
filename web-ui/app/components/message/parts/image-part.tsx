import * as React from "react";
import { CheckCircle2, ImageOff, LoaderCircle, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import { IconSwap } from "~/components/ui/motion";
import { Skeleton } from "~/components/ui/skeleton";
import { resolveFileUrl } from "~/lib/files";
import { cn } from "~/lib/utils";

import { ChatImagePreviewDialog, OpenInStudioButton } from "./chat-image-viewer";

interface ImagePartProps {
  url: string;
  metadata?: Record<string, unknown> | null;
}

function OcrStatus({ metadata }: { metadata?: Record<string, unknown> | null }) {
  const status = typeof metadata?.ocrStatus === "string" ? metadata.ocrStatus : "";
  if (status !== "pending" && status !== "done" && status !== "failed") return null;
  return (
    <div
      className={cn(
        "rikkahub-animate-fade-in mt-1 flex items-center gap-1.5 text-xs",
        status === "failed" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <IconSwap activeKey={status}>
        {status === "pending" ? (
          <LoaderCircle className="size-3 animate-spin" />
        ) : status === "done" ? (
          <CheckCircle2 className="size-3 text-success" />
        ) : (
          <TriangleAlert className="size-3" />
        )}
      </IconSwap>
      <span>
        {status === "pending"
          ? "正在 OCR 识别图片..."
          : status === "done"
            ? "OCR 已完成"
            : "OCR 识别失败"}
      </span>
    </div>
  );
}


export function ImagePart({ url, metadata }: ImagePartProps) {
  const { t } = useTranslation("message");
  const [error, setError] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const imageUrl = resolveFileUrl(url);
  const metaPrompt =
    typeof metadata?.prompt === "string" && metadata.prompt.trim() ? metadata.prompt.trim() : undefined;
  const metaAspectRatio =
    typeof metadata?.aspectRatio === "string" && metadata.aspectRatio.trim()
      ? metadata.aspectRatio.trim()
      : undefined;

  if (!url) return null;

  if (error) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        <ImageOff className="h-4 w-4" />
        <span>Failed to load image: {imageUrl}</span>
      </div>
    );
  }

  return (
    <>
      <div className="group/chat-image relative my-2 inline-block w-fit max-w-md">
        {!loaded && (
          <Skeleton className="h-48 w-64 rounded-[var(--ds-radius-lg)]" />
        )}
        <button
          type="button"
          className={cn(
            "block w-fit max-w-full cursor-zoom-in overflow-hidden rounded-[var(--ds-radius-lg)] text-left transition-[opacity,filter] duration-(--ds-duration-fast) ease-(--ds-ease-soft) hover:brightness-[0.98] active:opacity-80 active:duration-0",
            loaded ? "opacity-100" : "pointer-events-none absolute inset-0 opacity-0",
          )}
          onClick={() => setPreviewOpen(true)}
          aria-label={t("tool_part.image_preview_title")}
        >
          <img
            src={imageUrl}
            alt="Message attachment"
            className="block h-auto max-h-[460px] w-auto max-w-full rounded-[var(--ds-radius-lg)]"
            onLoad={() => setLoaded(true)}
            onError={() => setError(true)}
          />
        </button>
        {loaded ? (
          <div className="pointer-events-none absolute top-2 right-2 rounded-[var(--ds-radius-md)] bg-black/62 p-0.5 opacity-0 shadow-[var(--ds-elevation-200)] ring-1 ring-inset ring-white/15 backdrop-blur-md transition-opacity duration-150 group-focus-within/chat-image:pointer-events-auto group-focus-within/chat-image:opacity-100 group-hover/chat-image:pointer-events-auto group-hover/chat-image:opacity-100">
            <OpenInStudioButton
              rawUrl={url}
              variant="overlay"
              prompt={metaPrompt}
              aspectRatio={metaAspectRatio}
            />
          </div>
        ) : null}
        <OcrStatus metadata={metadata} />
      </div>
      <ChatImagePreviewDialog
        rawUrl={url}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        alt="Message attachment preview"
        prompt={metaPrompt}
        aspectRatio={metaAspectRatio}
      />
    </>
  );
}
