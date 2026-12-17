// 对话内图片的通用查看能力:「在画室中打开」按钮与大图预览对话框。
// 普通图片部件(image-part)与生图工具卡片(generate-image-tool-card)共用,保证两处交互与视觉一致。

import * as React from "react";
import { Download, LoaderCircle, WandSparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInRouterContext, useNavigate } from "react-router";
import { toast } from "sonner";

import { downloadArtworkBlob } from "~/components/image-studio/types";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import { extractErrorMessage } from "~/lib/error";
import { resolveFileUrl } from "~/lib/files";
import { useStableDialogData } from "~/lib/motion";
import { cn } from "~/lib/utils";
import { useImageStudioStore } from "~/stores/image-studio-store";

export function downloadChatImage(rawUrl: string, errorFallback: string) {
  void downloadArtworkBlob(rawUrl).catch((err) => toast.error(extractErrorMessage(err, errorFallback)));
}

/** 把对话里的图片送入专业画室继续编辑。不在路由上下文中(如 SSR 测试)时不渲染。 */
export function OpenInStudioButton({
  rawUrl,
  variant,
  prompt,
  aspectRatio,
  onBeforeNavigate,
}: {
  rawUrl: string;
  /** overlay:悬浮在图片上的深色玻璃按钮;toolbar:预览对话框工具栏按钮。 */
  variant: "overlay" | "toolbar";
  prompt?: string;
  aspectRatio?: string;
  onBeforeNavigate?: () => void;
}) {
  const inRouter = useInRouterContext();
  if (!inRouter) return null;
  return (
    <OpenInStudioButtonInner
      rawUrl={rawUrl}
      variant={variant}
      prompt={prompt}
      aspectRatio={aspectRatio}
      onBeforeNavigate={onBeforeNavigate}
    />
  );
}

function OpenInStudioButtonInner({
  rawUrl,
  variant,
  prompt,
  aspectRatio,
  onBeforeNavigate,
}: {
  rawUrl: string;
  variant: "overlay" | "toolbar";
  prompt?: string;
  aspectRatio?: string;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [busy, setBusy] = React.useState(false);
  const inFlightRef = React.useRef(false);
  const label = t("common:image_page.open_in_studio");

  const handleOpen = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (busy || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    try {
      const store = useImageStudioStore.getState();
      store.rememberChatPath();
      await store.openExternalImageInStudio(rawUrl, {
        prompt,
        aspectRatio,
      });
      onBeforeNavigate?.();
      navigate("/images");
    } catch (err) {
      toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const icon = busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <WandSparkles className="size-3.5" />;
  return (
    <Button
      type="button"
      variant={variant === "toolbar" ? "secondary" : "ghost"}
      size="compact"
      disabled={busy}
      onClick={(event) => void handleOpen(event)}
      title={label}
      className={cn(variant === "overlay" && "h-7 gap-1.5 px-2 text-xs text-white hover:bg-white/15 hover:text-white")}
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}

/** 大图预览对话框:标题区可放模型等元信息,工具栏固定为「在画室中打开 / 下载 / 关闭」。 */
export function ChatImagePreviewDialog({
  rawUrl,
  open,
  onOpenChange,
  alt,
  meta,
  prompt,
  aspectRatio,
}: {
  rawUrl: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  alt: string;
  meta?: React.ReactNode;
  prompt?: string;
  aspectRatio?: string;
}) {
  const { t } = useTranslation("message");
  const stableUrl = useStableDialogData(open ? rawUrl : null);
  const close = () => onOpenChange(false);
  return (
    <Dialog open={open && Boolean(rawUrl)} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[92vh] max-w-[92vw] border-0 bg-[var(--ds-surface-elevated)]/95 p-0 shadow-2xl backdrop-blur-xl"
      >
        <DialogTitle className="sr-only">{t("tool_part.image_preview_title")}</DialogTitle>
        <div className="flex items-center justify-between gap-3 border-b border-[var(--ds-divider)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--ds-text-secondary)]">{meta}</div>
          {stableUrl ? (
            <div className="flex shrink-0 items-center gap-1.5">
              <OpenInStudioButton
                rawUrl={stableUrl}
                variant="toolbar"
                prompt={prompt}
                aspectRatio={aspectRatio}
                onBeforeNavigate={close}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={t("tool_part.image_download")}
                aria-label={t("tool_part.image_download")}
                onClick={() => downloadChatImage(stableUrl, t("tool_part.image_download"))}
              >
                <Download className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={t("tool_part.image_preview_close")}
                aria-label={t("tool_part.image_preview_close")}
                onClick={close}
              >
                <X className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
        <div className="flex max-h-[calc(92vh-52px)] items-center justify-center overflow-auto bg-black/5 p-4 dark:bg-black/30">
          {stableUrl ? (
            <img
              src={resolveFileUrl(stableUrl)}
              alt={alt}
              className="max-h-[calc(92vh-80px)] max-w-full rounded-[var(--ds-radius-md)] object-contain"
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
