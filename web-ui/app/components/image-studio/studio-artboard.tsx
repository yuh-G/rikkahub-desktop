import * as React from "react";
import {
  AlertCircle,
  Columns2,
  Copy,
  Download,
  Eraser,
  Eye,
  FlipHorizontal2,
  FolderOpen,
  ImagePlus,
  LayoutGrid,
  Loader2,
  Lock,
  MoreHorizontal,
  Paintbrush,
  RefreshCw,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  SquareDashed,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  aspectRatioNumericValue,
  normalizeImageAspectRatio,
} from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import {
  copyArtworkToClipboard,
  downloadArtworkBlob,
  resolveArtworkSourceUrl,
  STUDIO_INSPIRATION_TEMPLATES,
  type DraftInpaintMask,
  type GeneratedImage,
  type ImageAspectRatio,
  type ImageModelCapabilitySpec,
  type PendingImageBatch,
  type UploadedImageAsset,
} from "~/components/image-studio/types";
import { WaterRippleWaitingFrame } from "~/components/image-studio/water-ripple-surface";
import { AIIcon } from "~/components/ui/ai-icon";
import { ImageCanvasIcon } from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import { Slider } from "~/components/ui/slider";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

interface CompactAlphaSnapshot {
  width: number;
  height: number;
  alpha: Uint8Array;
}

const MAX_MASK_UNDO_STEPS = 10;
const MASK_PAINT_RGB: [number, number, number] = [235, 87, 87];

function extractCanvasAlpha(canvas: HTMLCanvasElement): CompactAlphaSnapshot | null {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || canvas.width <= 0 || canvas.height <= 0) return null;
  const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const alpha = new Uint8Array(canvas.width * canvas.height);
  for (let p = 0, i = 3; i < rgba.length; p += 1, i += 4) {
    alpha[p] = rgba[i]!;
  }
  return { width: canvas.width, height: canvas.height, alpha };
}

function restoreCanvasAlpha(canvas: HTMLCanvasElement, snap: CompactAlphaSnapshot): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  if (canvas.width !== snap.width || canvas.height !== snap.height) {
    canvas.width = snap.width;
    canvas.height = snap.height;
  }
  const imgData = ctx.createImageData(snap.width, snap.height);
  const dst = imgData.data;
  for (let p = 0, i = 0; p < snap.alpha.length; p += 1, i += 4) {
    const a = snap.alpha[p]!;
    if (a > 0) {
      dst[i] = MASK_PAINT_RGB[0];
      dst[i + 1] = MASK_PAINT_RGB[1];
      dst[i + 2] = MASK_PAINT_RGB[2];
      dst[i + 3] = a;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

function hasAnyAlphaPixels(alpha: Uint8Array): boolean {
  for (let i = 0; i < alpha.length; i += 4) {
    if (alpha[i]! > 20) return true;
  }
  return false;
}

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(128,128,128,0.12) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.12) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.12) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.12) 75%)",
  backgroundSize: "18px 18px",
  backgroundPosition: "0 0, 0 9px, 9px -9px, -9px 0",
};

type InpaintToolKind = "brush" | "marquee" | "eraser";

export interface StudioArtboardProps {
  activeArtwork: GeneratedImage | null;
  allArtworks: readonly GeneratedImage[];
  /** 作品库总作品数（画室作品 + 来自对话只读投影），用于空白画板「浏览作品库」快捷按钮计数。 */
  libraryTotalCount?: number;
  activePendingBatch: PendingImageBatch | null;
  primaryReference: UploadedImageAsset | null;
  maskAsset: UploadedImageAsset | null;
  draftMask?: DraftInpaintMask | null;
  capability: ImageModelCapabilitySpec;
  targetAspectRatio: ImageAspectRatio;
  newlyRevealedIds: ReadonlySet<string>;
  onConsumeRevealed?: (artworkId: string) => void;
  showInspirations?: boolean;
  onApplyInspiration?: (tpl: { prompt: string; aspectRatio: ImageAspectRatio }) => void;
  onCancelPending: (batchId: string) => void;
  onRetryPending: (batch: PendingImageBatch) => void;
  onDismissPending: (batchId: string) => void;
  onUseArtworkAsBase: (artwork: GeneratedImage) => void;
  onEnsureAssetAsPrimaryBase: (asset: UploadedImageAsset) => void;
  onApplyMaskAsset: (mask: UploadedImageAsset | null) => void;
  onApplyDraftMask?: (draft: DraftInpaintMask | null) => void;
  onPreparingMaskChange?: (preparing: boolean) => void;
  onReuseParams: (artwork: GeneratedImage) => void;
  onLockArtworkSeed: (seed: number) => void;
  onDeleteArtwork: (artwork: GeneratedImage) => void;
  onPickUploadFiles: () => void;
  onSwitchToLibrary: () => void;
}

/**
 * 专业图像工作台中央交互式大画板 (Interactive Studio Artboard)：
 * - 生成中：呈现谷歌风格流体水波纹焦散图框；
 * - 检视态：支持滚轮无极缩放、拖拽平移、旋转镜像、透明棋盘格底纹；
 * - 前后对比态：内置可拖拽分割线的「原图 vs 精修后」像素级滑动对比器；
 * - 画板直操重绘态：无需跳出任何二级弹窗，直接在当前画布上用画笔或矩形选区标记重绘区域并自动同步 RGBA 遮罩。
 */
export function StudioArtboard({
  activeArtwork,
  allArtworks,
  libraryTotalCount,
  activePendingBatch,
  primaryReference,
  maskAsset,
  draftMask = null,
  capability,
  targetAspectRatio,
  newlyRevealedIds,
  onConsumeRevealed,
  showInspirations = false,
  onApplyInspiration,
  onCancelPending,
  onRetryPending,
  onDismissPending,
  onUseArtworkAsBase,
  onEnsureAssetAsPrimaryBase,
  onApplyMaskAsset,
  onApplyDraftMask,
  onPreparingMaskChange,
  onReuseParams,
  onLockArtworkSeed,
  onDeleteArtwork,
  onPickUploadFiles,
  onSwitchToLibrary,
}: StudioArtboardProps) {
  const { t } = useTranslation();
  const effectiveLibraryCount = libraryTotalCount ?? allArtworks.length;

  // 当前画板承载的视觉主体：优先展示选中的生成作品；若处于空白起稿态但已放入主参考底图，则直接将主底图铺上大画板供检视与涂抹遮罩
  const canvasTargetAsset = React.useMemo<UploadedImageAsset | null>(() => {
    if (activeArtwork) {
      return {
        id: activeArtwork.fileId,
        url: activeArtwork.url,
        fileName: activeArtwork.fileName,
        mime: activeArtwork.mime,
      };
    }
    return primaryReference;
  }, [activeArtwork, primaryReference]);

  const compareSourceUrl = React.useMemo(
    () => resolveArtworkSourceUrl(activeArtwork, allArtworks),
    [activeArtwork, allArtworks],
  );

  // 视口变换态
  const [zoom, setZoom] = React.useState(1);
  const [pan, setPan] = React.useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [rotation, setRotation] = React.useState(0);
  const [flippedH, setFlippedH] = React.useState(false);
  const [measuredDim, setMeasuredDim] = React.useState<{ w: number; h: number } | null>(null);
  const panDragRef = React.useRef<{ x: number; y: number; panX: number; panY: number } | null>(
    null,
  );

  // 前后对比态（支持滑动分割线 + 按住眨眼对比）
  const [splitCompareOpen, setSplitCompareOpen] = React.useState(false);
  const [splitPercent, setSplitPercent] = React.useState(50);
  const [holdCompare, setHoldCompare] = React.useState(false);
  const splitSlidingRef = React.useRef(false);

  // 画板直操局部重绘态 (Direct On-Canvas Inpainting)
  const [inpaintActive, setInpaintActive] = React.useState(false);
  const [inpaintTool, setInpaintTool] = React.useState<InpaintToolKind>("brush");
  const [brushSize, setBrushSize] = React.useState(38);
  const [canUndoMask, setCanUndoMask] = React.useState(false);
  const [hasMaskStrokes, setHasMaskStrokes] = React.useState(false);
  const [syncingMask, setSyncingMask] = React.useState(false);

  const maskCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const stageViewportRef = React.useRef<HTMLDivElement | null>(null);
  const loadedBaseImgRef = React.useRef<HTMLImageElement | null>(null);
  const maskHistoryRef = React.useRef<CompactAlphaSnapshot[]>([]);
  const activeMaskAlphaRef = React.useRef<CompactAlphaSnapshot | null>(null);
  const maskSeqRef = React.useRef(0);
  const drawingStrokeRef = React.useRef(false);
  const lastBrushPtRef = React.useRef<{ x: number; y: number } | null>(null);
  const marqueeStartRef = React.useRef<{ x: number; y: number; baseSnap: CompactAlphaSnapshot | null } | null>(
    null,
  );
  const hasAnyStoredMask = Boolean(maskAsset || draftMask);

  // 切换作品或底图时重置画板几何变换与对比/涂抹开关（同步递增序列号作废飞行中的遮罩编码）
  const targetKey = activeArtwork ? `art:${activeArtwork.id}` : canvasTargetAsset ? `ref:${canvasTargetAsset.id}` : "empty";
  const targetKeyRef = React.useRef(targetKey);
  targetKeyRef.current = targetKey;
  const initialTargetKeyRef = React.useRef(targetKey);
  const hasSwitchedTargetRef = React.useRef(false);
  if (initialTargetKeyRef.current !== targetKey) {
    hasSwitchedTargetRef.current = true;
  }
  React.useEffect(() => {
    maskSeqRef.current += 1;
    setSyncingMask(false);
    onPreparingMaskChange?.(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setRotation(0);
    setFlippedH(false);
    setSplitCompareOpen(false);
    setSplitPercent(50);
    setHoldCompare(false);
    setInpaintActive(false);
    setHasMaskStrokes(false);
    setCanUndoMask(false);
    maskHistoryRef.current = [];
    activeMaskAlphaRef.current = null;
    setMeasuredDim(null);
  }, [onPreparingMaskChange, targetKey]);

  // 外部（左栏或底部输入框）点击「清除遮罩」或提交生成清空草稿后，同步清空本地涂抹缓存
  React.useEffect(() => {
    if (hasAnyStoredMask) return;
    maskHistoryRef.current = [];
    activeMaskAlphaRef.current = null;
    setCanUndoMask(false);
    setHasMaskStrokes(false);
    const canvas = maskCanvasRef.current;
    if (canvas) {
      canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, [hasAnyStoredMask]);

  React.useEffect(() => {
    if (!capability.canMask && inpaintActive) {
      setInpaintActive(false);
    }
  }, [capability.canMask, inpaintActive]);

  // 非被动滚轮监听，消除 Chromium 合成事件 preventDefault 警告
  React.useEffect(() => {
    const el = stageViewportRef.current;
    if (!el || inpaintActive || splitCompareOpen) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.14 : -0.14;
      setZoom((z) => Math.min(5, Math.max(0.25, Number((z + delta).toFixed(2)))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [inpaintActive, splitCompareOpen, targetKey]);

  // 开启局部重绘时，将底层真实分辨率载入蒙版 Canvas，并恢复未提交的已绘涂抹轨迹
  React.useEffect(() => {
    if (!inpaintActive || !canvasTargetAsset) return;
    let cancelled = false;
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setRotation(0);
    setFlippedH(false);
    setSplitCompareOpen(false);

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      loadedBaseImgRef.current = img;
      const w = Math.max(1, img.naturalWidth || img.width || 1024);
      const h = Math.max(1, img.naturalHeight || img.height || 1024);
      setMeasuredDim({ w, h });
      requestAnimationFrame(() => {
        const canvas = maskCanvasRef.current;
        if (!canvas || cancelled) return;
        const saved = activeMaskAlphaRef.current;
        if (saved && saved.width === w && saved.height === h) {
          restoreCanvasAlpha(canvas, saved);
        } else {
          canvas.width = w;
          canvas.height = h;
          canvas.getContext("2d")?.clearRect(0, 0, w, h);
        }
      });
    };
    img.src = appendWebAuthQuery(canvasTargetAsset.url);
    return () => {
      cancelled = true;
    };
  }, [inpaintActive, canvasTargetAsset]);

  const encodeDraftMaskFromCanvas = React.useCallback(async () => {
    const overlay = maskCanvasRef.current;
    const baseImg = loadedBaseImgRef.current;
    const lockedTargetKey = targetKeyRef.current;
    const lockedAsset = canvasTargetAsset;
    if (!overlay || !baseImg || !lockedAsset) return;

    const currentAlpha = extractCanvasAlpha(overlay);
    activeMaskAlphaRef.current = currentAlpha;
    if (!currentAlpha || !hasAnyAlphaPixels(currentAlpha.alpha)) {
      activeMaskAlphaRef.current = null;
      setHasMaskStrokes(false);
      onApplyMaskAsset(null);
      onApplyDraftMask?.(null);
      return;
    }

    setHasMaskStrokes(true);
    const seq = ++maskSeqRef.current;
    setSyncingMask(true);
    onPreparingMaskChange?.(true);
    try {
      const w = currentAlpha.width;
      const h = currentAlpha.height;
      const exportCanvas = document.createElement("canvas");
      exportCanvas.width = w;
      exportCanvas.height = h;
      const outCtx = exportCanvas.getContext("2d", { willReadFrequently: true });
      if (!outCtx) throw new Error("Canvas 2D unavailable");

      outCtx.drawImage(baseImg, 0, 0, w, h);
      const outData = outCtx.getImageData(0, 0, w, h);
      const pixels = outData.data;
      const alpha = currentAlpha.alpha;
      for (let p = 0, i = 3; p < alpha.length; p += 1, i += 4) {
        pixels[i] = alpha[p]! > 20 ? 0 : 255;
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

      // 目标画板在编码期间已切换或新笔触已覆盖：静默丢弃过期结果，杜绝串图覆盖
      if (seq !== maskSeqRef.current || targetKeyRef.current !== lockedTargetKey) return;

      onEnsureAssetAsPrimaryBase(lockedAsset);
      onApplyMaskAsset(null);
      onApplyDraftMask?.({
        targetKey: lockedTargetKey,
        baseAsset: lockedAsset,
        blob,
      });
    } catch (err) {
      if (seq === maskSeqRef.current) {
        toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
      }
    } finally {
      if (seq === maskSeqRef.current) {
        setSyncingMask(false);
        onPreparingMaskChange?.(false);
      }
    }
  }, [
    canvasTargetAsset,
    onApplyDraftMask,
    onApplyMaskAsset,
    onEnsureAssetAsPrimaryBase,
    onPreparingMaskChange,
    t,
  ]);

  const snapshotMaskUndo = React.useCallback(() => {
    const canvas = maskCanvasRef.current;
    if (!canvas) return;
    const snap = extractCanvasAlpha(canvas);
    if (!snap) return;
    maskHistoryRef.current = [...maskHistoryRef.current.slice(-(MAX_MASK_UNDO_STEPS - 1)), snap];
    setCanUndoMask(true);
  }, []);

  const handleMaskUndo = React.useCallback(() => {
    const canvas = maskCanvasRef.current;
    if (!canvas || maskHistoryRef.current.length === 0) return;
    const prev = maskHistoryRef.current.pop()!;
    restoreCanvasAlpha(canvas, prev);
    setCanUndoMask(maskHistoryRef.current.length > 0);
    void encodeDraftMaskFromCanvas();
  }, [encodeDraftMaskFromCanvas]);

  const handleMaskClear = React.useCallback(() => {
    maskSeqRef.current += 1;
    setSyncingMask(false);
    onPreparingMaskChange?.(false);
    const canvas = maskCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      snapshotMaskUndo();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    activeMaskAlphaRef.current = null;
    setHasMaskStrokes(false);
    onApplyMaskAsset(null);
    onApplyDraftMask?.(null);
  }, [onApplyDraftMask, onApplyMaskAsset, onPreparingMaskChange, snapshotMaskUndo]);

  React.useEffect(() => {
    if (!inpaintActive) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        handleMaskUndo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inpaintActive, handleMaskUndo]);

  const mapPointerToMaskCanvas = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = maskCanvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: (event.clientX - rect.left) * scaleX,
      y: (event.clientY - rect.top) * scaleY,
      scale: (scaleX + scaleY) / 2,
    };
  };

  const paintBrushSegment = (
    from: { x: number; y: number },
    to: { x: number; y: number },
    radiusPx: number,
  ) => {
    const canvas = maskCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = radiusPx;
    if (inpaintTool === "eraser") {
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
  };

  // ==================== 1. 生成中（或失败待重试）画板态 ====================
  if (activePendingBatch) {
    const pendingRatio = normalizeImageAspectRatio(
      activePendingBatch.params.aspectRatio ?? targetAspectRatio,
    );
    const ratioNum = aspectRatioNumericValue(pendingRatio);

    if (activePendingBatch.status === "failed") {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6">
          <div className="w-full max-w-md space-y-3 rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-5 shadow-[var(--ds-elevation-200)]">
            <div className="flex items-center gap-2 text-sm font-medium text-destructive">
              <AlertCircle className="size-4 shrink-0" />
              <span>{t("common:image_page.generate_failed")}</span>
            </div>
            <p className="text-xs leading-relaxed break-words text-[var(--ds-text-secondary)] select-text">
              {activePendingBatch.error || t("common:image_page.generate_failed")}
            </p>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={() => onDismissPending(activePendingBatch.batchId)}
              >
                <X className="size-3.5" />
                <span>{t("common:image_page.dismiss_batch")}</span>
              </Button>
              <Button
                type="button"
                size="compact"
                onClick={() => onRetryPending(activePendingBatch)}
              >
                <RefreshCw className="size-3.5" />
                <span>{t("common:image_page.retry_batch")}</span>
              </Button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        data-testid="studio-artboard"
        className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-5"
      >
        <WaterRippleWaitingFrame
          aspectRatioNum={ratioNum}
          aspectRatioLabel={pendingRatio}
          modelLabel={activePendingBatch.modelLabel}
          providerName={activePendingBatch.providerName}
          prompt={activePendingBatch.prompt}
          count={activePendingBatch.count}
          startedAtIso={activePendingBatch.startedAtIso}
          onCancel={() => onCancelPending(activePendingBatch.batchId)}
          className={cn(
            "w-full",
            ratioNum >= 1.45
              ? "max-h-[56vh] max-w-[780px]"
              : ratioNum <= 0.8
                ? "max-h-[62vh] max-w-[420px]"
                : "max-h-[58vh] max-w-[540px]",
          )}
        />
      </div>
    );
  }

  // ==================== 2. 空白新画板就绪态 ====================
  if (!canvasTargetAsset) {
    const blankRatioNum = aspectRatioNumericValue(normalizeImageAspectRatio(targetAspectRatio));
    return (
      <div
        data-testid="studio-artboard"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden px-5 py-3"
      >
        <div
          style={{ aspectRatio: `${blankRatioNum}` }}
          className={cn(
            "flex max-h-[46vh] min-h-[190px] w-full flex-col items-center justify-center gap-3 rounded-[var(--ds-radius-lg)] border border-dashed border-[var(--ds-divider)] bg-[var(--ds-surface-300)]/45 p-6 text-center transition-[aspect-ratio,max-width] duration-(--ds-duration-base) ease-(--ds-ease-soft)",
            blankRatioNum >= 1.45
              ? "max-w-[700px]"
              : blankRatioNum <= 0.8
                ? "max-w-[360px]"
                : "max-w-[480px]",
          )}
        >
          <div className="flex size-11 items-center justify-center rounded-2xl bg-[var(--ds-on-surface)] text-[var(--ds-icon)]">
            <ImageCanvasIcon className="size-5" />
          </div>
          <div className="max-w-sm space-y-1">
            <h2 className="text-sm font-medium text-[var(--ds-text-primary)]">
              {t("common:image_page.blank_canvas_title")}
            </h2>
            <p className="text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {t("common:image_page.blank_canvas_desc")}
            </p>
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            {capability.canEdit ? (
              <Button
                type="button"
                variant="secondary"
                size="compact"
                onClick={onPickUploadFiles}
              >
                <FolderOpen className="size-3.5" />
                <span>{t("common:image_page.quick_upload_edit")}</span>
              </Button>
            ) : null}
            {effectiveLibraryCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={onSwitchToLibrary}
                className="text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
              >
                <LayoutGrid className="size-3.5" />
                <span>
                  {t("common:image_page.quick_browse_library", { count: effectiveLibraryCount })}
                </span>
              </Button>
            ) : null}
          </div>
        </div>

        {showInspirations && onApplyInspiration ? (
          <div className="hidden w-full max-w-[700px] grid-cols-3 gap-2 sm:grid">
            {STUDIO_INSPIRATION_TEMPLATES.map((tpl) => {
              const promptText = t(tpl.promptKey);
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() =>
                    onApplyInspiration({
                      prompt: promptText,
                      aspectRatio: tpl.aspectRatio,
                    })
                  }
                  className="group flex flex-col gap-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-elevated)]/85 px-3 py-2 text-left shadow-[var(--ds-elevation-100)] transition-[background-color,box-shadow,transform] duration-(--ds-duration-fast) ease-(--ds-ease-soft) hover:-translate-y-0.5 hover:bg-[var(--ds-surface-elevated)] hover:shadow-[var(--ds-elevation-200)]"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-xs font-medium text-[var(--ds-text-primary)]">
                      {t(tpl.titleKey)}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-mini tabular-nums text-[var(--ds-text-tertiary)]">
                      <AspectRatioGlyph ratio={tpl.aspectRatio} className="size-3" />
                      <span>{tpl.aspectRatio}</span>
                    </span>
                  </div>
                  <p className="line-clamp-1 text-mini text-[var(--ds-text-secondary)]">
                    {promptText}
                  </p>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  }

  // ==================== 3. 作品 / 主底图交互式大画板态 ====================
  const displayUrl =
    holdCompare && compareSourceUrl
      ? appendWebAuthQuery(compareSourceUrl)
      : appendWebAuthQuery(canvasTargetAsset.url);
  const actualW = activeArtwork?.width ?? measuredDim?.w;
  const actualH = activeArtwork?.height ?? measuredDim?.h;
  const isNewlyRevealed = activeArtwork ? newlyRevealedIds.has(activeArtwork.id) : false;
  const showCheckerboard =
    activeArtwork?.background === "transparent" || canvasTargetAsset.mime === "image/png";

  return (
    <div
      data-testid="studio-artboard"
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* 顶部单一一体化建筑感工具坞（收敛全部检视、重绘、对比与流转动作，彻底告别满屏散装胶囊） */}
      <div className="relative z-20 flex items-center justify-center px-4 pt-3 pb-1">
        <div className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-elevated)]/92 p-1 shadow-[var(--ds-elevation-100)] backdrop-blur-md">
          {/* 1. 缩放与几何变换区 */}
          <button
            type="button"
            disabled={inpaintActive || splitCompareOpen}
            onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
            aria-label="Zoom out"
            className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] disabled:opacity-35"
          >
            <ZoomOut className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={inpaintActive || splitCompareOpen}
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
              setRotation(0);
              setFlippedH(false);
            }}
            title={t("common:image_page.zoom_fit")}
            className="min-w-11 rounded-[var(--ds-radius-sm)] px-1.5 py-1 text-center text-xs tabular-nums text-[var(--ds-text-primary)] transition-colors hover:bg-[var(--ds-on-surface)] disabled:opacity-45"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            disabled={inpaintActive || splitCompareOpen}
            onClick={() => setZoom((z) => Math.min(5, Number((z + 0.25).toFixed(2))))}
            aria-label="Zoom in"
            className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] disabled:opacity-35"
          >
            <ZoomIn className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={inpaintActive || splitCompareOpen}
            onClick={() => setRotation((r) => (r + 90) % 360)}
            title={t("common:image_page.rotate_right")}
            aria-label={t("common:image_page.rotate_right")}
            className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] disabled:opacity-35"
          >
            <RotateCw className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={inpaintActive || splitCompareOpen}
            onClick={() => setFlippedH((f) => !f)}
            title={t("common:image_page.flip_horizontal")}
            aria-label={t("common:image_page.flip_horizontal")}
            className={cn(
              "flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] transition-colors disabled:opacity-35",
              flippedH
                ? "bg-[var(--ds-on-surface-active)] text-[var(--ds-text-primary)]"
                : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
            )}
          >
            <FlipHorizontal2 className="size-3.5" />
          </button>

          {/* 2. 画板直操精修与前后对比区 */}
          {(capability.canMask || compareSourceUrl || (activeArtwork && capability.canEdit)) ? (
            <span aria-hidden="true" className="mx-1 h-4 w-px bg-[var(--ds-divider)]" />
          ) : null}

          {activeArtwork && capability.canEdit ? (
            <button
              type="button"
              onClick={() => onUseArtworkAsBase(activeArtwork)}
              className="inline-flex h-7 items-center gap-1.5 rounded-[var(--ds-radius-sm)] px-2 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              <ImagePlus className="size-3.5" />
              <span>{t("common:image_page.set_as_base")}</span>
            </button>
          ) : null}

          {capability.canMask ? (
            <button
              type="button"
              onClick={() => {
                const next = !inpaintActive;
                setInpaintActive(next);
                if (next && canvasTargetAsset) {
                  onEnsureAssetAsPrimaryBase(canvasTargetAsset);
                }
              }}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-[var(--ds-radius-sm)] px-2 text-xs transition-colors",
                inpaintActive || hasAnyStoredMask
                  ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-brand-primary)]"
                  : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
              )}
            >
              <Paintbrush className="size-3.5" />
              <span>{t("common:image_page.inpaint_toggle")}</span>
            </button>
          ) : null}

          {compareSourceUrl ? (
            <>
              <button
                type="button"
                disabled={inpaintActive}
                onClick={() => setSplitCompareOpen((v) => !v)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-[var(--ds-radius-sm)] px-2 text-xs transition-colors disabled:opacity-40",
                  splitCompareOpen
                    ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-brand-primary)]"
                    : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
                )}
              >
                <Columns2 className="size-3.5" />
                <span>{t("common:image_page.compare_split")}</span>
              </button>

              {!splitCompareOpen && !inpaintActive ? (
                <button
                  type="button"
                  onPointerDown={() => setHoldCompare(true)}
                  onPointerUp={() => setHoldCompare(false)}
                  onPointerLeave={() => setHoldCompare(false)}
                  onPointerCancel={() => setHoldCompare(false)}
                  onBlur={() => setHoldCompare(false)}
                  title={t("common:image_page.compare_hold")}
                  aria-label={t("common:image_page.compare_hold")}
                  className={cn(
                    "flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] transition-colors select-none",
                    holdCompare
                      ? "bg-[var(--ds-on-surface-active)] text-[var(--ds-text-primary)]"
                      : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  <Eye className="size-3.5" />
                </button>
              ) : null}
            </>
          ) : null}

          {/* 3. 流转导出与收束菜单区 */}
          {activeArtwork ? (
            <>
              <span aria-hidden="true" className="mx-1 h-4 w-px bg-[var(--ds-divider)]" />
              <button
                type="button"
                onClick={() => {
                  void copyArtworkToClipboard(activeArtwork.url)
                    .then(() => toast.success(t("common:image_page.image_copied")))
                    .catch(() => toast.error(t("common:image_page.copy_image_failed")));
                }}
                title={t("common:image_page.copy_image")}
                aria-label={t("common:image_page.copy_image")}
                className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <Copy className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  void downloadArtworkBlob(
                    activeArtwork.url,
                    activeArtwork.fileName,
                    activeArtwork.mime,
                  )
                    .then(() => toast.success(t("common:image_page.image_saved")))
                    .catch((err: Error) => toast.error(err.message));
                }}
                title={t("common:image_page.save_image")}
                aria-label={t("common:image_page.save_image")}
                className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <Download className="size-3.5" />
              </button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("settings:common.item_actions")}
                    className="flex size-7 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem
                    onSelect={() => {
                      void copyArtworkToClipboard(activeArtwork.url)
                        .then(() => toast.success(t("common:image_page.image_copied")))
                        .catch(() => toast.error(t("common:image_page.copy_image_failed")));
                    }}
                  >
                    <Copy className="size-4" />
                    <span>{t("common:image_page.copy_image")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onReuseParams(activeArtwork)}>
                    <SlidersHorizontal className="size-4" />
                    <span>{t("common:image_page.reuse_params")}</span>
                  </DropdownMenuItem>
                  {activeArtwork.seed !== undefined ? (
                    <DropdownMenuItem
                      onSelect={() => {
                        onLockArtworkSeed(activeArtwork.seed!);
                        toast.success(`Seed: ${activeArtwork.seed}`);
                      }}
                    >
                      <Lock className="size-4" />
                      <span>
                        {t("common:image_page.seed_lock")} ({activeArtwork.seed})
                      </span>
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => onDeleteArtwork(activeArtwork)}
                  >
                    <Trash2 className="size-4" />
                    <span>{t("common:image_page.delete")}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : null}
        </div>
      </div>

      {/* 画板内局部重绘二级工具条（与主坞同材质同圆角，接入原生 SegmentedControl） */}
      {inpaintActive && capability.canMask ? (
        <div className="relative z-20 mx-auto mt-1 flex flex-wrap items-center gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-elevated)]/92 px-2.5 py-1.5 shadow-[var(--ds-elevation-100)] backdrop-blur-md">
          <SegmentedControl<InpaintToolKind>
            size="sm"
            aria-label={t("common:image_page.inpaint_toggle")}
            value={inpaintTool}
            onChange={setInpaintTool}
            items={[
              {
                value: "brush",
                label: (
                  <>
                    <Paintbrush className="size-3" />
                    <span>{t("common:image_page.mask_brush")}</span>
                  </>
                ),
              },
              {
                value: "marquee",
                label: (
                  <>
                    <SquareDashed className="size-3" />
                    <span>{t("common:image_page.inpaint_marquee")}</span>
                  </>
                ),
              },
              {
                value: "eraser",
                label: (
                  <>
                    <Eraser className="size-3" />
                    <span>{t("common:image_page.mask_eraser")}</span>
                  </>
                ),
              },
            ]}
          />

          {inpaintTool !== "marquee" ? (
            <div className="flex items-center gap-2 px-1">
              <span className="text-xs text-[var(--ds-text-secondary)]">
                {t("common:image_page.mask_size")}
              </span>
              <Slider
                min={10}
                max={100}
                step={2}
                value={[brushSize]}
                onValueChange={(vals) => setBrushSize(vals[0] ?? 38)}
                className="w-24"
              />
            </div>
          ) : null}

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              disabled={!canUndoMask}
              onClick={handleMaskUndo}
              className="inline-flex h-7 items-center gap-1 rounded-[var(--ds-radius-sm)] px-2 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] disabled:opacity-35"
            >
              <Undo2 className="size-3" />
              <span>{t("common:image_page.mask_undo")}</span>
            </button>
            <button
              type="button"
              disabled={!hasMaskStrokes && !hasAnyStoredMask}
              onClick={handleMaskClear}
              className="inline-flex h-7 items-center gap-1 rounded-[var(--ds-radius-sm)] px-2 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] disabled:opacity-35"
            >
              <RotateCcw className="size-3" />
              <span>{t("common:image_page.mask_clear")}</span>
            </button>
          </div>

          {syncingMask ? (
            <span className="inline-flex items-center gap-1 text-xs text-[var(--ds-brand-primary)]">
              <Loader2 className="size-3 animate-spin" />
              {t("common:image_page.inpaint_uploading")}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 中央无边界检视/重绘/对比舞台 */}
      <div
        ref={stageViewportRef}
        onPointerDown={(e) => {
          if (inpaintActive || splitCompareOpen || zoom <= 1) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          panDragRef.current = {
            x: e.clientX,
            y: e.clientY,
            panX: pan.x,
            panY: pan.y,
          };
        }}
        onPointerMove={(e) => {
          if (!panDragRef.current) return;
          setPan({
            x: panDragRef.current.panX + (e.clientX - panDragRef.current.x),
            y: panDragRef.current.panY + (e.clientY - panDragRef.current.y),
          });
        }}
        onPointerUp={() => {
          panDragRef.current = null;
        }}
        onPointerCancel={() => {
          panDragRef.current = null;
        }}
        className={cn(
          "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 py-3 select-none",
          !inpaintActive && !splitCompareOpen && zoom > 1
            ? "cursor-grab active:cursor-grabbing"
            : "cursor-default",
        )}
      >
        <div
          style={{
            ...(showCheckerboard ? CHECKERBOARD_STYLE : undefined),
            transform:
              inpaintActive || splitCompareOpen
                ? undefined
                : `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg) scaleX(${flippedH ? -1 : 1})`,
          }}
          className="relative inline-flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-[var(--ds-radius-md)] shadow-[var(--ds-elevation-300)] ring-1 ring-[var(--ds-divider)] transition-transform duration-75 ease-out"
        >
          <img
            key={canvasTargetAsset.url}
            src={displayUrl}
            alt={activeArtwork?.prompt || canvasTargetAsset.fileName}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight) {
                setMeasuredDim({ w: el.naturalWidth, h: el.naturalHeight });
              }
            }}
            onAnimationEnd={() => {
              if (isNewlyRevealed && activeArtwork) {
                onConsumeRevealed?.(activeArtwork.id);
              }
            }}
            className={cn(
              "block max-h-[56vh] w-auto max-w-full object-contain select-none",
              isNewlyRevealed
                ? "rk-artwork-emerge"
                : hasSwitchedTargetRef.current && "rk-content-enter",
            )}
          />

          {/* 前后滑动分割对比覆盖层 */}
          {splitCompareOpen && compareSourceUrl ? (
            <div
              data-testid="artboard-split-compare"
              onPointerDown={(e) => {
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                splitSlidingRef.current = true;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width > 0) {
                  setSplitPercent(
                    Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100)),
                  );
                }
              }}
              onPointerMove={(e) => {
                if (!splitSlidingRef.current) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width > 0) {
                  setSplitPercent(
                    Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100)),
                  );
                }
              }}
              onPointerUp={() => {
                splitSlidingRef.current = false;
              }}
              onPointerCancel={() => {
                splitSlidingRef.current = false;
              }}
              className="absolute inset-0 cursor-ew-resize touch-none"
            >
              <img
                src={appendWebAuthQuery(compareSourceUrl)}
                alt="Before source"
                draggable={false}
                style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
                className="pointer-events-none absolute inset-0 size-full object-contain select-none"
              />

              <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-[var(--ds-radius-sm)] bg-black/60 px-2 py-0.5 text-mini text-white backdrop-blur-md">
                {t("common:image_page.compare_before")}
              </span>
              <span className="pointer-events-none absolute top-2.5 right-2.5 rounded-[var(--ds-radius-sm)] bg-black/60 px-2 py-0.5 text-mini text-white backdrop-blur-md">
                {t("common:image_page.compare_after")}
              </span>

              <div
                aria-hidden="true"
                style={{ left: `${splitPercent}%` }}
                className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white shadow-[0_0_8px_rgba(0,0,0,0.45)]"
              >
                <div className="absolute top-1/2 left-1/2 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white text-black shadow-md">
                  <Columns2 className="size-3.5" />
                </div>
              </div>
            </div>
          ) : null}

          {/* 画板内直接局部重绘交互 Canvas */}
          {inpaintActive && capability.canMask ? (
            <canvas
              ref={maskCanvasRef}
              data-testid="artboard-inpaint-canvas"
              onPointerDown={(event) => {
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                snapshotMaskUndo();
                const pt = mapPointerToMaskCanvas(event);

                if (inpaintTool === "marquee") {
                  const baseSnap = extractCanvasAlpha(event.currentTarget);
                  marqueeStartRef.current = { x: pt.x, y: pt.y, baseSnap };
                } else {
                  drawingStrokeRef.current = true;
                  lastBrushPtRef.current = { x: pt.x, y: pt.y };
                  paintBrushSegment(pt, pt, brushSize * pt.scale);
                }
              }}
              onPointerMove={(event) => {
                if (marqueeStartRef.current) {
                  const pt = mapPointerToMaskCanvas(event);
                  const canvas = maskCanvasRef.current;
                  const ctx = canvas?.getContext("2d");
                  if (!canvas || !ctx) return;
                  if (marqueeStartRef.current.baseSnap) {
                    restoreCanvasAlpha(canvas, marqueeStartRef.current.baseSnap);
                  } else {
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                  }
                  const rx = Math.min(marqueeStartRef.current.x, pt.x);
                  const ry = Math.min(marqueeStartRef.current.y, pt.y);
                  const rw = Math.abs(pt.x - marqueeStartRef.current.x);
                  const rh = Math.abs(pt.y - marqueeStartRef.current.y);
                  ctx.fillStyle = "rgba(235, 87, 87, 1)";
                  ctx.fillRect(rx, ry, rw, rh);
                  return;
                }
                if (!drawingStrokeRef.current || !lastBrushPtRef.current) return;
                const pt = mapPointerToMaskCanvas(event);
                paintBrushSegment(lastBrushPtRef.current, pt, brushSize * pt.scale);
                lastBrushPtRef.current = { x: pt.x, y: pt.y };
              }}
              onPointerUp={() => {
                drawingStrokeRef.current = false;
                lastBrushPtRef.current = null;
                marqueeStartRef.current = null;
                void encodeDraftMaskFromCanvas();
              }}
              onPointerCancel={() => {
                drawingStrokeRef.current = false;
                lastBrushPtRef.current = null;
                marqueeStartRef.current = null;
              }}
              className={cn(
                "absolute inset-0 size-full touch-none opacity-60",
                inpaintTool === "eraser" ? "cursor-cell" : "cursor-crosshair",
              )}
            />
          ) : null}
        </div>
      </div>

      {/* 画板底部静默无胶囊元数据行（统一界面字体 + tabular-nums，零 font-mono） */}
      {activeArtwork ? (
        <div className="relative z-10 flex flex-wrap items-center justify-center gap-1.5 px-4 pb-1 text-mini tabular-nums text-[var(--ds-text-tertiary)]">
          <span className="inline-flex items-center gap-1 text-[var(--ds-text-secondary)]">
            <AIIcon
              name={activeArtwork.model || activeArtwork.providerName || "auto"}
              role="model"
              size={13}
            />
            <span>{activeArtwork.model}</span>
          </span>

          {actualW && actualH ? (
            <span>
              · {actualW} × {actualH}
            </span>
          ) : null}

          {activeArtwork.seed !== undefined ? (
            <button
              type="button"
              onClick={() => {
                onLockArtworkSeed(activeArtwork.seed!);
                toast.success(`Seed: ${activeArtwork.seed}`);
              }}
              title={t("common:image_page.seed_lock")}
              className="rounded-[var(--ds-radius-sm)] px-1 transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              · Seed {activeArtwork.seed}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
