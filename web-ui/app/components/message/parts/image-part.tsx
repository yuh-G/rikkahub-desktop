import * as React from "react";
import {
  CheckCircle2,
  Download,
  ImageOff,
  LoaderCircle,
  TriangleAlert,
  WandSparkles,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInRouterContext, useNavigate } from "react-router";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import { IconSwap } from "~/components/ui/motion";
import { Skeleton } from "~/components/ui/skeleton";
import { extractErrorMessage } from "~/lib/error";
import { resolveFileUrl } from "~/lib/files";
import { fileExtensionFromMime } from "~/lib/image-download";
import { cn } from "~/lib/utils";
import { useImageStudioStore } from "~/stores/image-studio-store";

interface ImagePartProps {
  url: string;
  metadata?: Record<string, unknown> | null;
}

function OpenInStudioButton({
  rawUrl,
  variant = "overlay",
  onBeforeNavigate,
}: {
  rawUrl: string;
  variant?: "overlay" | "toolbar";
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [busy, setBusy] = React.useState(false);

  const handleOpen = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    try {
      await useImageStudioStore.getState().openExternalImageInStudio(rawUrl);
      onBeforeNavigate?.();
      navigate("/images");
    } catch (err) {
      toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
    } finally {
      setBusy(false);
    }
  };

  const label = t("common:image_page.open_in_studio");

  if (variant === "toolbar") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="compact"
        disabled={busy}
        onClick={(e) => void handleOpen(e)}
        className="h-8 gap-1.5 rounded-full px-2.5 text-xs"
      >
        {busy ? (
          <LoaderCircle className="size-3.5 animate-spin" />
        ) : (
          <WandSparkles className="size-3.5" />
        )}
        <span>{label}</span>
      </Button>
    );
  }

  return (
    <button
      type="button"
      disabled={busy}
      onClick={(e) => void handleOpen(e)}
      title={label}
      aria-label={label}
      className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/15 bg-black/62 px-2.5 text-xs font-medium text-white shadow-sm backdrop-blur-md transition-all hover:bg-black/78 disabled:opacity-60"
    >
      {busy ? (
        <LoaderCircle className="size-3.5 animate-spin" />
      ) : (
        <WandSparkles className="size-3.5" />
      )}
      <span>{label}</span>
    </button>
  );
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

async function downloadImage(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载图片失败：${response.status}`);
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = `rikkahub-image-${Date.now()}.${fileExtensionFromMime(blob.type)}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export function ImagePart({ url, metadata }: ImagePartProps) {
  const [error, setError] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const inRouter = useInRouterContext();
  const imageUrl = resolveFileUrl(url);

  if (!url) return null;

  if (error) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        <ImageOff className="h-4 w-4" />
        <span>Failed to load image: {resolveFileUrl(url)}</span>
      </div>
    );
  }

  return (
    <>
      <div className="group/chat-image relative my-2 inline-block max-w-md">
        {!loaded && (
          <Skeleton className="h-48 w-64 rounded-md border border-border/40" />
        )}
        <button
          type="button"
          className={cn(
            "block cursor-zoom-in rounded-md text-left transition-[opacity,filter] duration-(--ds-duration-fast) ease-(--ds-ease-soft) hover:brightness-95 active:opacity-80 active:duration-0",
            loaded ? "opacity-100" : "pointer-events-none absolute inset-0 opacity-0",
          )}
          onClick={() => setPreviewOpen(true)}
          aria-label="预览图片"
        >
          <img
            src={imageUrl}
            alt="Message attachment"
            className="rounded-md border border-muted object-contain"
            onLoad={() => setLoaded(true)}
            onError={() => setError(true)}
            style={{ maxHeight: "500px", width: "auto" }}
          />
        </button>
        {loaded && inRouter ? (
          <div className="pointer-events-none absolute top-2 right-2 opacity-0 transition-opacity duration-150 group-focus-within/chat-image:pointer-events-auto group-focus-within/chat-image:opacity-100 group-hover/chat-image:pointer-events-auto group-hover/chat-image:opacity-100">
            <OpenInStudioButton rawUrl={url} variant="overlay" />
          </div>
        ) : null}
        <OcrStatus metadata={metadata} />
      </div>
      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent showCloseButton={false} className="max-h-[92vh] max-w-[92vw] border-0 bg-background/95 p-0 shadow-2xl">
          <DialogTitle className="sr-only">图片预览</DialogTitle>
          <div className="flex items-center justify-end gap-2 border-b px-3 py-2">
            {inRouter ? (
              <OpenInStudioButton
                rawUrl={url}
                variant="toolbar"
                onBeforeNavigate={() => setPreviewOpen(false)}
              />
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="下载图片"
              title="下载图片"
              onClick={() => {
                void downloadImage(imageUrl).catch((downloadError) => {
                  toast.error(
                    downloadError instanceof Error ? downloadError.message : "下载图片失败",
                  );
                });
              }}
            >
              <Download className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭预览"
              title="关闭预览"
              onClick={() => setPreviewOpen(false)}
            >
              <X className="size-4" />
            </Button>
          </div>
          <div className="flex max-h-[calc(92vh-48px)] items-center justify-center overflow-auto bg-muted/20 p-3">
            <img
              src={imageUrl}
              alt="Message attachment preview"
              className="max-h-[calc(92vh-72px)] max-w-full object-contain"
            />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
