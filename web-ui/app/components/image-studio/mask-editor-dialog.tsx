import * as React from "react";
import { Paintbrush, Eraser, Loader2, RotateCcw, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import type { UploadedImageAsset } from "~/components/image-studio/types";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Slider } from "~/components/ui/slider";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";

/**
 * 局部涂抹重绘（Inpainting Mask）画板：
 * - 底层展示原始参考图；
 * - 顶层交互 Canvas 记录用户画笔涂抹轨迹（视觉呈现半透珊瑚红蒙版）；
 * - 点击「应用遮罩」时按原图真实像素分辨率导出符合 OpenAI `/images/edits` 契约的 RGBA PNG：
 *   被涂抹重绘区 `alpha = 0`（透明），未涂抹保留区 `alpha = 255`（不透明）。
 */
export function MaskEditorDialog({
  open,
  onOpenChange,
  sourceImage,
  onApplyMask,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sourceImage: UploadedImageAsset | null;
  onApplyMask: (maskFile: UploadedImageAsset) => void;
}) {
  const { t } = useTranslation();
  const overlayCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const loadedImageRef = React.useRef<HTMLImageElement | null>(null);
  const drawingRef = React.useRef(false);
  const lastPointRef = React.useRef<{ x: number; y: number } | null>(null);
  const historyRef = React.useRef<ImageData[]>([]);

  const [tool, setTool] = React.useState<"brush" | "eraser">("brush");
  const [brushSize, setBrushSize] = React.useState(38);
  const [canUndo, setCanUndo] = React.useState(false);
  const [hasStrokes, setHasStrokes] = React.useState(false);
  const [naturalSize, setNaturalSize] = React.useState<{ w: number; h: number }>({ w: 1024, h: 1024 });
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!open || !sourceImage) return;
    let cancelled = false;
    historyRef.current = [];
    setCanUndo(false);
    setHasStrokes(false);
    setTool("brush");

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      loadedImageRef.current = img;
      const w = Math.max(1, img.naturalWidth || img.width || 1024);
      const h = Math.max(1, img.naturalHeight || img.height || 1024);
      setNaturalSize({ w, h });
      requestAnimationFrame(() => {
        const canvas = overlayCanvasRef.current;
        if (!canvas) return;
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, w, h);
      });
    };
    img.src = appendWebAuthQuery(sourceImage.url);
    return () => {
      cancelled = true;
    };
  }, [open, sourceImage]);

  const snapshotUndo = React.useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx || canvas.width <= 0 || canvas.height <= 0) return;
    const snap = ctx.getImageData(0, 0, canvas.width, canvas.height);
    historyRef.current = [...historyRef.current.slice(-19), snap];
    setCanUndo(true);
  }, []);

  const handleUndo = React.useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || historyRef.current.length === 0) return;
    const prev = historyRef.current.pop()!;
    ctx.putImageData(prev, 0, 0);
    setCanUndo(historyRef.current.length > 0);
    // 检查是否仍存在涂抹像素
    const data = prev.data;
    let anyAlpha = false;
    for (let i = 3; i < data.length; i += 16) {
      if (data[i]! > 0) {
        anyAlpha = true;
        break;
      }
    }
    setHasStrokes(anyAlpha);
  }, []);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, handleUndo]);

  const mapPointerToCanvas = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = overlayCanvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: (event.clientX - rect.left) * scaleX,
      y: (event.clientY - rect.top) * scaleY,
      scale: (scaleX + scaleY) / 2,
    };
  };

  const paintSegment = (
    from: { x: number; y: number },
    to: { x: number; y: number },
    radiusPx: number,
  ) => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = radiusPx;
    if (tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0,0,0,1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(235, 87, 87, 1)";
    }
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
    if (tool === "brush") setHasStrokes(true);
  };

  const handleClear = () => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    snapshotUndo();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasStrokes(false);
  };

  const handleSave = async () => {
    const overlay = overlayCanvasRef.current;
    const img = loadedImageRef.current;
    if (!overlay || !img || saving) return;
    setSaving(true);
    try {
      const w = overlay.width;
      const h = overlay.height;
      const exportCanvas = document.createElement("canvas");
      exportCanvas.width = w;
      exportCanvas.height = h;
      const outCtx = exportCanvas.getContext("2d", { willReadFrequently: true });
      const overlayCtx = overlay.getContext("2d", { willReadFrequently: true });
      if (!outCtx || !overlayCtx) throw new Error("Canvas 2D context unavailable");

      // 先铺原图不透明像素，再将用户涂抹过的区域 alpha 挖空为 0 (OpenAI Inpainting Mask 标准)
      outCtx.drawImage(img, 0, 0, w, h);
      const outData = outCtx.getImageData(0, 0, w, h);
      const maskData = overlayCtx.getImageData(0, 0, w, h).data;
      const pixels = outData.data;
      for (let i = 0; i < maskData.length; i += 4) {
        if (maskData[i + 3]! > 20) {
          pixels[i + 3] = 0;
        } else {
          pixels[i + 3] = 255;
        }
      }
      outCtx.putImageData(outData, 0, 0);

      const blob = await new Promise<Blob>((resolve, reject) => {
        exportCanvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("Mask PNG encoding failed"))),
          "image/png",
        );
      });
      exportCanvas.width = 0;
      exportCanvas.height = 0;

      const form = new FormData();
      form.append("files", new File([blob], `inpaint-mask-${Date.now()}.png`, { type: "image/png" }));
      const uploaded = await api.postMultipart<{ files: UploadedImageAsset[] }>("files/upload", form, {
        timeout: false,
      });
      const maskAsset = uploaded.files[0];
      if (!maskAsset) throw new Error("Mask upload returned empty file list");
      onApplyMask(maskAsset);
      onOpenChange(false);
    } catch (err) {
      toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("common:image_page.mask_dialog_title")}</DialogTitle>
          <DialogDescription>{t("common:image_page.mask_dialog_desc")}</DialogDescription>
        </DialogHeader>

        {sourceImage ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-3 py-2">
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="compact"
                  variant={tool === "brush" ? "default" : "ghost"}
                  onClick={() => setTool("brush")}
                >
                  <Paintbrush className="size-3.5" />
                  {t("common:image_page.mask_brush")}
                </Button>
                <Button
                  type="button"
                  size="compact"
                  variant={tool === "eraser" ? "default" : "ghost"}
                  onClick={() => setTool("eraser")}
                >
                  <Eraser className="size-3.5" />
                  {t("common:image_page.mask_eraser")}
                </Button>
              </div>

              <div className="flex min-w-[160px] items-center gap-2.5">
                <span className="text-xs text-[var(--ds-text-secondary)]">
                  {t("common:image_page.mask_size")}
                </span>
                <Slider
                  min={10}
                  max={100}
                  step={2}
                  value={[brushSize]}
                  onValueChange={(vals) => setBrushSize(vals[0] ?? 38)}
                  className="w-28"
                />
              </div>

              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="compact"
                  variant="ghost"
                  disabled={!canUndo}
                  onClick={handleUndo}
                >
                  <Undo2 className="size-3.5" />
                  {t("common:image_page.mask_undo")}
                </Button>
                <Button
                  type="button"
                  size="compact"
                  variant="ghost"
                  disabled={!hasStrokes}
                  onClick={handleClear}
                >
                  <RotateCcw className="size-3.5" />
                  {t("common:image_page.mask_clear")}
                </Button>
              </div>
            </div>

            <div className="relative flex max-h-[60vh] min-h-[280px] items-center justify-center overflow-hidden rounded-[var(--ds-radius-lg)] bg-black/80 p-2 select-none">
              <div
                className="relative max-h-[56vh] max-w-full"
                style={{ aspectRatio: `${naturalSize.w} / ${naturalSize.h}` }}
              >
                <img
                  src={appendWebAuthQuery(sourceImage.url)}
                  alt={sourceImage.fileName}
                  draggable={false}
                  className="block max-h-[56vh] w-auto max-w-full rounded object-contain select-none"
                />
                <canvas
                  ref={overlayCanvasRef}
                  onPointerDown={(event) => {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    snapshotUndo();
                    drawingRef.current = true;
                    const pt = mapPointerToCanvas(event);
                    lastPointRef.current = { x: pt.x, y: pt.y };
                    paintSegment(pt, pt, brushSize * pt.scale);
                  }}
                  onPointerMove={(event) => {
                    if (!drawingRef.current || !lastPointRef.current) return;
                    const pt = mapPointerToCanvas(event);
                    paintSegment(lastPointRef.current, pt, brushSize * pt.scale);
                    lastPointRef.current = { x: pt.x, y: pt.y };
                  }}
                  onPointerUp={() => {
                    drawingRef.current = false;
                    lastPointRef.current = null;
                  }}
                  onPointerCancel={() => {
                    drawingRef.current = false;
                    lastPointRef.current = null;
                  }}
                  className={cn(
                    "absolute inset-0 size-full touch-none rounded opacity-60",
                    tool === "brush" ? "cursor-crosshair" : "cursor-cell",
                  )}
                />
              </div>
            </div>
          </div>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            {t("common:image_page.cancel")}
          </Button>
          <Button type="button" onClick={() => void handleSave()} disabled={!hasStrokes || saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : null}
            {t("common:image_page.mask_save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
