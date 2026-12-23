import { originalImageUrl } from "~/lib/image-originals";
import * as React from "react";
import { ImageOff } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Skeleton } from "~/components/ui/skeleton";
import { isImageUrlDecoded, markImageUrlDecoded } from "~/lib/decoded-image-cache";
import { resolveFileUrl } from "~/lib/files";
import { cn } from "~/lib/utils";

import { ChatImagePreviewDialog, OpenInStudioButton } from "./chat-image-viewer";

interface ImagePartProps {
  url: string;
  metadata?: Record<string, unknown> | null;
}


export function ImagePart({ url, metadata }: ImagePartProps) {
  const { t } = useTranslation(["message", "common"]);
  const imageUrl = resolveFileUrl(url);
  const [error, setError] = React.useState(false);
  const [loaded, setLoaded] = React.useState(() => isImageUrlDecoded(imageUrl));
  const [previewOpen, setPreviewOpen] = React.useState(false);

  // URL 切换时在 render 期派生重置（绝不用 useEffect 滞后重置，否则会覆盖浏览器缓存同步触发的 onLoad）
  const prevImageUrlRef = React.useRef(imageUrl);
  if (prevImageUrlRef.current !== imageUrl) {
    prevImageUrlRef.current = imageUrl;
    if (error) setError(false);
    const nextDecoded = isImageUrlDecoded(imageUrl);
    if (loaded !== nextDecoded) setLoaded(nextDecoded);
  }

  const handleImgRef = React.useCallback(
    (node: HTMLImageElement | null) => {
      if (node && node.complete && node.naturalWidth > 0) {
        markImageUrlDecoded(imageUrl);
        setLoaded((prev) => (prev ? prev : true));
      }
    },
    [imageUrl],
  );

  const metaPrompt =
    typeof metadata?.prompt === "string" && metadata.prompt.trim() ? metadata.prompt.trim() : undefined;
  const metaAspectRatio =
    typeof metadata?.aspectRatio === "string" && metadata.aspectRatio.trim()
      ? metadata.aspectRatio.trim()
      : undefined;

  if (!url) return null;

  if (error) {
    return (
      <div className="flex items-center gap-2 rounded-[var(--ds-radius-md)] border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <ImageOff className="size-4 shrink-0" />
        <span>{t("common:errors.read_image_failed")}</span>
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
            ref={handleImgRef}
            src={imageUrl}
            alt="Message attachment"
            className="block h-auto max-h-[460px] w-auto max-w-full rounded-[var(--ds-radius-lg)]"
            onLoad={() => {
              markImageUrlDecoded(imageUrl);
              setLoaded(true);
            }}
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
      </div>
      <ChatImagePreviewDialog
        rawUrl={originalImageUrl(metadata?.originalImageUrl) ?? url}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        alt="Message attachment preview"
        prompt={metaPrompt}
        aspectRatio={metaAspectRatio}
      />
    </>
  );
}
