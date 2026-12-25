import * as React from "react";

export type ImageQuarterRotation = 0 | 90 | 180 | 270;

export interface PreviewDimensions {
  width: number;
  height: number;
}

export interface PreviewOffset {
  x: number;
  y: number;
}

export interface ImagePreviewTransformState {
  /** `null` 表示跟随「适应窗口 (Fit)」；非 `null` 表示真实自然像素缩放倍率（`1.0` = `1:1` 原始像素）。 */
  manualScale: number | null;
  /** 屏幕坐标系平移偏移（单位：CSS px）。 */
  offset: PreviewOffset;
  /** 顺时针旋转角度（0 / 90 / 180 / 270）。 */
  rotation: ImageQuarterRotation;
  /** 屏幕水平镜像。 */
  flipX: boolean;
}

export interface ImagePreviewMetrics {
  rotatedWidth: number;
  rotatedHeight: number;
  fitScale: number;
  minScale: number;
  maxScale: number;
  scale: number;
  zoomPercent: number;
  renderedWidth: number;
  renderedHeight: number;
  offset: PreviewOffset;
  canPan: boolean;
  isFitted: boolean;
  isActualSize: boolean;
}

const ZOOM_STEP_RATIO = 1.25;

export function normalizeRotationDegrees(rotation: number): ImageQuarterRotation {
  if (!Number.isFinite(rotation)) return 0;
  const snapped = Math.round(rotation / 90) * 90;
  const mod = ((snapped % 360) + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

/**
 * 屏幕空间拖拽边界夹紧：
 * - 当某轴渲染尺寸未超出视口（如 `1080×7000` 竖长图在 `1360×800` 视口切到 `1:1` 时横向 `1080 <= 1360`），
 *   该轴 `maxOffset = 0`，自动稳稳锁定居中不晃动；
 * - 超出视口轴允许在 `[-maxOffset, +maxOffset]` 范围内无死角推拉查看全部边缘像素。
 */
export function clampImageOffset(
  offset: PreviewOffset,
  renderedWidth: number,
  renderedHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): PreviewOffset {
  if (viewportWidth <= 0 || viewportHeight <= 0 || renderedWidth <= 0 || renderedHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const maxOffsetX = Math.max(0, (renderedWidth - viewportWidth) / 2);
  const maxOffsetY = Math.max(0, (renderedHeight - viewportHeight) / 2);
  return {
    x: maxOffsetX === 0 ? 0 : Math.max(-maxOffsetX, Math.min(maxOffsetX, offset.x)),
    y: maxOffsetY === 0 ? 0 : Math.max(-maxOffsetY, Math.min(maxOffsetY, offset.y)),
  };
}

/**
 * 计算真实自然像素坐标系下的完整看图几何指标（纯函数，无任何长宽比启发式自动跳转）。
 */
export function computeImagePreviewMetrics(params: {
  viewportSize: PreviewDimensions;
  naturalSize: PreviewDimensions | null;
  rotation: number;
  manualScale: number | null;
  offset: PreviewOffset;
}): ImagePreviewMetrics {
  const normRot = normalizeRotationDegrees(params.rotation);
  const quarterTurn = normRot === 90 || normRot === 270;
  const natW =
    params.naturalSize && Number.isFinite(params.naturalSize.width) && params.naturalSize.width > 0
      ? params.naturalSize.width
      : 0;
  const natH =
    params.naturalSize && Number.isFinite(params.naturalSize.height) && params.naturalSize.height > 0
      ? params.naturalSize.height
      : 0;

  const rotatedWidth = quarterTurn ? natH : natW;
  const rotatedHeight = quarterTurn ? natW : natH;

  const vpW =
    Number.isFinite(params.viewportSize.width) && params.viewportSize.width > 0
      ? params.viewportSize.width
      : 0;
  const vpH =
    Number.isFinite(params.viewportSize.height) && params.viewportSize.height > 0
      ? params.viewportSize.height
      : 0;

  // 小图保持 <= 1.0 原始锐度不糊化；大图按旋转后包围盒完整装入视口
  const fitScale =
    vpW > 0 && vpH > 0 && rotatedWidth > 0 && rotatedHeight > 0
      ? Math.min(1, vpW / rotatedWidth, vpH / rotatedHeight)
      : 1;

  const minScale = Math.min(0.1, fitScale * 0.5);
  // 自然像素最高可放大至 800%，彻底解决竖长图 fitScale 极小时旧 5x fit 永远放不到 1:1 的缺陷
  const maxScale = Math.max(8, fitScale * 8);

  const scale =
    params.manualScale === null
      ? fitScale
      : Math.max(minScale, Math.min(maxScale, params.manualScale));

  const zoomPercent = Math.max(1, Math.round(scale * 100));
  const renderedWidth = rotatedWidth * scale;
  const renderedHeight = rotatedHeight * scale;

  const clampedOffset =
    params.manualScale === null
      ? { x: 0, y: 0 }
      : clampImageOffset(params.offset, renderedWidth, renderedHeight, vpW, vpH);

  const canPan = vpW > 0 && vpH > 0 && (renderedWidth > vpW + 0.5 || renderedHeight > vpH + 0.5);
  const isFitted =
    params.manualScale === null ||
    (Math.abs(scale - fitScale) < 1e-3 &&
      Math.abs(clampedOffset.x) < 0.5 &&
      Math.abs(clampedOffset.y) < 0.5);
  const isActualSize = Math.abs(scale - 1) < 1e-3;

  return {
    rotatedWidth,
    rotatedHeight,
    fitScale,
    minScale,
    maxScale,
    scale,
    zoomPercent,
    renderedWidth,
    renderedHeight,
    offset: clampedOffset,
    canPan,
    isFitted,
    isActualSize,
  };
}

/**
 * 以屏幕空间锚点 `(anchorX, anchorY)`（相对视口中心）为不动点进行等比缩放，并按新渲染包围盒夹紧偏移。
 */
export function computeZoomAtPoint(params: {
  prevScale: number;
  nextScale: number;
  minScale: number;
  maxScale: number;
  prevOffset: PreviewOffset;
  anchorX: number;
  anchorY: number;
  rotatedWidth: number;
  rotatedHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): { scale: number; offset: PreviewOffset } {
  const clampedScale = Math.max(params.minScale, Math.min(params.maxScale, params.nextScale));
  const ratio = params.prevScale > 0 ? clampedScale / params.prevScale : 1;
  const rawOffset: PreviewOffset = {
    x: params.anchorX - (params.anchorX - params.prevOffset.x) * ratio,
    y: params.anchorY - (params.anchorY - params.prevOffset.y) * ratio,
  };
  const offset = clampImageOffset(
    rawOffset,
    params.rotatedWidth * clampedScale,
    params.rotatedHeight * clampedScale,
    params.viewportWidth,
    params.viewportHeight,
  );
  return { scale: clampedScale, offset };
}

/**
 * 双击缩放目标倍率：
 * - 当前已高于适应窗口尺寸时：返回 `null`（复位回适应窗口）；
 * - 当前处于适应窗口（或更小）时：大图（`fitScale < 0.75`）直接放大至 `1.0`（`1:1` 原始像素），小图放大 `2×`。
 */
export function computeDoubleClickTargetScale(params: {
  scale: number;
  fitScale: number;
  maxScale: number;
}): number | null {
  if (params.scale > params.fitScale + 1e-3) {
    return null;
  }
  return params.fitScale < 0.75 ? 1 : Math.min(params.maxScale, params.fitScale * 2);
}

const INITIAL_TRANSFORM_STATE: ImagePreviewTransformState = {
  manualScale: null,
  offset: { x: 0, y: 0 },
  rotation: 0,
  flipX: false,
};

export interface UseImagePreviewTransformResult {
  viewportSize: PreviewDimensions;
  naturalSize: PreviewDimensions | null;
  rotation: ImageQuarterRotation;
  flipX: boolean;
  manualScale: number | null;
  metrics: ImagePreviewMetrics;
  zoomAtPoint: (nextScale: number, anchorX?: number, anchorY?: number) => void;
  zoomByFactorAtPoint: (factor: number, anchorX?: number, anchorY?: number) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  fitToWindow: () => void;
  zoomToActualSize: () => void;
  toggleDoubleClickZoom: (anchorX?: number, anchorY?: number) => void;
  rotateLeft: () => void;
  rotateRight: () => void;
  toggleFlipX: () => void;
  panTo: (nextOffset: PreviewOffset) => void;
  resetAll: () => void;
}

export function useImagePreviewTransform(params: {
  viewportSize: PreviewDimensions;
  naturalSize: PreviewDimensions | null;
  resetKey: string | null;
}): UseImagePreviewTransformResult {
  const { viewportSize, naturalSize, resetKey } = params;
  const [state, setState] = React.useState<ImagePreviewTransformState>(INITIAL_TRANSFORM_STATE);

  // 切换图片时在 render 期同步归零变换态，避免新图首帧闪现上一张图的缩放/旋转
  const prevResetKeyRef = React.useRef(resetKey);
  let effectiveState = state;
  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
    effectiveState = INITIAL_TRANSFORM_STATE;
    if (
      state.manualScale !== null ||
      state.offset.x !== 0 ||
      state.offset.y !== 0 ||
      state.rotation !== 0 ||
      state.flipX !== false
    ) {
      setState(INITIAL_TRANSFORM_STATE);
    }
  }

  const layoutRef = React.useRef({ viewportSize, naturalSize });
  layoutRef.current = { viewportSize, naturalSize };

  const metrics = React.useMemo(
    () =>
      computeImagePreviewMetrics({
        viewportSize,
        naturalSize,
        rotation: effectiveState.rotation,
        manualScale: effectiveState.manualScale,
        offset: effectiveState.offset,
      }),
    [
      effectiveState.manualScale,
      effectiveState.offset,
      effectiveState.rotation,
      naturalSize,
      viewportSize,
    ],
  );

  const zoomAtPoint = React.useCallback((nextScale: number, anchorX = 0, anchorY = 0) => {
    if (!Number.isFinite(nextScale) || nextScale <= 0) return;
    setState((prev) => {
      const { viewportSize: vp, naturalSize: nat } = layoutRef.current;
      const curr = computeImagePreviewMetrics({
        viewportSize: vp,
        naturalSize: nat,
        rotation: prev.rotation,
        manualScale: prev.manualScale,
        offset: prev.offset,
      });
      const zoomed = computeZoomAtPoint({
        prevScale: curr.scale,
        nextScale,
        minScale: curr.minScale,
        maxScale: curr.maxScale,
        prevOffset: curr.offset,
        anchorX,
        anchorY,
        rotatedWidth: curr.rotatedWidth,
        rotatedHeight: curr.rotatedHeight,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      });
      return {
        ...prev,
        manualScale: zoomed.scale,
        offset: zoomed.offset,
      };
    });
  }, []);

  const zoomByFactorAtPoint = React.useCallback((factor: number, anchorX = 0, anchorY = 0) => {
    if (!Number.isFinite(factor) || factor <= 0) return;
    setState((prev) => {
      const { viewportSize: vp, naturalSize: nat } = layoutRef.current;
      const curr = computeImagePreviewMetrics({
        viewportSize: vp,
        naturalSize: nat,
        rotation: prev.rotation,
        manualScale: prev.manualScale,
        offset: prev.offset,
      });
      const zoomed = computeZoomAtPoint({
        prevScale: curr.scale,
        nextScale: curr.scale * factor,
        minScale: curr.minScale,
        maxScale: curr.maxScale,
        prevOffset: curr.offset,
        anchorX,
        anchorY,
        rotatedWidth: curr.rotatedWidth,
        rotatedHeight: curr.rotatedHeight,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      });
      return {
        ...prev,
        manualScale: zoomed.scale,
        offset: zoomed.offset,
      };
    });
  }, []);

  const zoomIn = React.useCallback(() => {
    zoomByFactorAtPoint(ZOOM_STEP_RATIO, 0, 0);
  }, [zoomByFactorAtPoint]);

  const zoomOut = React.useCallback(() => {
    zoomByFactorAtPoint(1 / ZOOM_STEP_RATIO, 0, 0);
  }, [zoomByFactorAtPoint]);

  const fitToWindow = React.useCallback(() => {
    setState((prev) => ({
      ...prev,
      manualScale: null,
      offset: { x: 0, y: 0 },
    }));
  }, []);

  const zoomToActualSize = React.useCallback(() => {
    setState((prev) => {
      const { viewportSize: vp, naturalSize: nat } = layoutRef.current;
      const curr = computeImagePreviewMetrics({
        viewportSize: vp,
        naturalSize: nat,
        rotation: prev.rotation,
        manualScale: prev.manualScale,
        offset: prev.offset,
      });
      if (curr.isActualSize && prev.manualScale !== null) {
        return {
          ...prev,
          manualScale: null,
          offset: { x: 0, y: 0 },
        };
      }
      const zoomed = computeZoomAtPoint({
        prevScale: curr.scale,
        nextScale: 1,
        minScale: curr.minScale,
        maxScale: curr.maxScale,
        prevOffset: curr.offset,
        anchorX: 0,
        anchorY: 0,
        rotatedWidth: curr.rotatedWidth,
        rotatedHeight: curr.rotatedHeight,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      });
      return {
        ...prev,
        manualScale: zoomed.scale,
        offset: zoomed.offset,
      };
    });
  }, []);

  const toggleDoubleClickZoom = React.useCallback((anchorX = 0, anchorY = 0) => {
    setState((prev) => {
      const { viewportSize: vp, naturalSize: nat } = layoutRef.current;
      const curr = computeImagePreviewMetrics({
        viewportSize: vp,
        naturalSize: nat,
        rotation: prev.rotation,
        manualScale: prev.manualScale,
        offset: prev.offset,
      });
      const target = computeDoubleClickTargetScale({
        scale: curr.scale,
        fitScale: curr.fitScale,
        maxScale: curr.maxScale,
      });
      if (target === null) {
        return {
          ...prev,
          manualScale: null,
          offset: { x: 0, y: 0 },
        };
      }
      const zoomed = computeZoomAtPoint({
        prevScale: curr.scale,
        nextScale: target,
        minScale: curr.minScale,
        maxScale: curr.maxScale,
        prevOffset: curr.offset,
        anchorX,
        anchorY,
        rotatedWidth: curr.rotatedWidth,
        rotatedHeight: curr.rotatedHeight,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      });
      return {
        ...prev,
        manualScale: zoomed.scale,
        offset: zoomed.offset,
      };
    });
  }, []);

  const rotateBy = React.useCallback((deltaDegrees: -90 | 90) => {
    setState((prev) => {
      const nextRotation = normalizeRotationDegrees(prev.rotation + deltaDegrees);
      if (prev.manualScale === null) {
        return {
          ...prev,
          rotation: nextRotation,
          offset: { x: 0, y: 0 },
        };
      }
      const { viewportSize: vp, naturalSize: nat } = layoutRef.current;
      const rotatedMetrics = computeImagePreviewMetrics({
        viewportSize: vp,
        naturalSize: nat,
        rotation: nextRotation,
        manualScale: prev.manualScale,
        offset: { x: 0, y: 0 },
      });
      return {
        ...prev,
        rotation: nextRotation,
        manualScale: rotatedMetrics.scale,
        offset: { x: 0, y: 0 },
      };
    });
  }, []);

  const rotateLeft = React.useCallback(() => {
    rotateBy(-90);
  }, [rotateBy]);

  const rotateRight = React.useCallback(() => {
    rotateBy(90);
  }, [rotateBy]);

  const toggleFlipX = React.useCallback(() => {
    setState((prev) => ({ ...prev, flipX: !prev.flipX }));
  }, []);

  const panTo = React.useCallback((nextOffset: PreviewOffset) => {
    setState((prev) => {
      const { viewportSize: vp, naturalSize: nat } = layoutRef.current;
      const curr = computeImagePreviewMetrics({
        viewportSize: vp,
        naturalSize: nat,
        rotation: prev.rotation,
        manualScale: prev.manualScale,
        offset: prev.offset,
      });
      if (!curr.canPan) return prev;
      const clamped = clampImageOffset(
        nextOffset,
        curr.renderedWidth,
        curr.renderedHeight,
        vp.width,
        vp.height,
      );
      return {
        ...prev,
        manualScale: curr.scale,
        offset: clamped,
      };
    });
  }, []);

  const resetAll = React.useCallback(() => {
    setState(INITIAL_TRANSFORM_STATE);
  }, []);

  return {
    viewportSize,
    naturalSize,
    rotation: effectiveState.rotation,
    flipX: effectiveState.flipX,
    manualScale: effectiveState.manualScale,
    metrics,
    zoomAtPoint,
    zoomByFactorAtPoint,
    zoomIn,
    zoomOut,
    fitToWindow,
    zoomToActualSize,
    toggleDoubleClickZoom,
    rotateLeft,
    rotateRight,
    toggleFlipX,
    panTo,
    resetAll,
  };
}
