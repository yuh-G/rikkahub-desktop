import { describe, expect, test } from "bun:test";

import {
  clampImageOffset,
  computeDoubleClickTargetScale,
  computeImagePreviewMetrics,
  computeZoomAtPoint,
  normalizeRotationDegrees,
} from "~/hooks/use-image-preview-transform";

describe("通用桌面看图器几何变换引擎 (useImagePreviewTransform)", () => {
  test("真实自然像素坐标系：小图标保持 <= 100% 不放大糊化，竖长图默认完整适应窗口且不做长宽比自动跳变", () => {
    // 1. 48×48 透明小图标：fitScale = 1（100%），最高可放大至 800% 查看像素网格
    const smallIcon = computeImagePreviewMetrics({
      viewportSize: { width: 1200, height: 800 },
      naturalSize: { width: 48, height: 48 },
      rotation: 0,
      manualScale: null,
      offset: { x: 0, y: 0 },
    });
    expect(smallIcon.fitScale).toBe(1);
    expect(smallIcon.scale).toBe(1);
    expect(smallIcon.zoomPercent).toBe(100);
    expect(smallIcon.maxScale).toBe(8);
    expect(smallIcon.canPan).toBe(false);
    expect(smallIcon.isFitted).toBe(true);
    expect(smallIcon.isActualSize).toBe(true);

    // 2. 1080×7000 手机竖长截图：默认打开严格处于 Fit 态（不做 h/w >= 2.2 自动切换），但 maxScale 达 800% 自然像素
    const tallShotFit = computeImagePreviewMetrics({
      viewportSize: { width: 1360, height: 800 },
      naturalSize: { width: 1080, height: 7000 },
      rotation: 0,
      manualScale: null,
      offset: { x: 0, y: 0 },
    });
    expect(tallShotFit.fitScale).toBeCloseTo(800 / 7000, 6);
    expect(tallShotFit.zoomPercent).toBe(11);
    expect(tallShotFit.maxScale).toBe(8);
    expect(tallShotFit.isFitted).toBe(true);
    expect(tallShotFit.canPan).toBe(false);

    // 3. 1080×7000 竖长图切换到 1:1 原始像素（manualScale = 1.0）：横向 1080 <= 1360 锁定正中，纵向 ±3100px 顺滑推拉
    const tallShotActual = computeImagePreviewMetrics({
      viewportSize: { width: 1360, height: 800 },
      naturalSize: { width: 1080, height: 7000 },
      rotation: 0,
      manualScale: 1,
      offset: { x: 450, y: 5000 },
    });
    expect(tallShotActual.scale).toBe(1);
    expect(tallShotActual.zoomPercent).toBe(100);
    expect(tallShotActual.isActualSize).toBe(true);
    expect(tallShotActual.canPan).toBe(true);
    expect(tallShotActual.offset.x).toBe(0);
    expect(tallShotActual.offset.y).toBe(3100);
  });

  test("鼠标指针锚点缩放不动点方程：缩放前后光标正下方的图像局部采样点保持屏幕坐标恒定", () => {
    const viewportWidth = 1200;
    const viewportHeight = 800;
    const rotatedWidth = 4000;
    const rotatedHeight = 3000;
    const prevScale = 0.5; // 当前渲染 2000×1500
    const prevOffset = { x: 40, y: -30 };
    const anchorX = 180;
    const anchorY = -110;

    // 缩放前：锚点在图像未缩放坐标系中的位置 p = (A - prevOffset) / prevScale
    const localPointX = (anchorX - prevOffset.x) / prevScale;
    const localPointY = (anchorY - prevOffset.y) / prevScale;

    const zoomed = computeZoomAtPoint({
      prevScale,
      nextScale: 1.25,
      minScale: 0.1,
      maxScale: 8,
      prevOffset,
      anchorX,
      anchorY,
      rotatedWidth,
      rotatedHeight,
      viewportWidth,
      viewportHeight,
    });

    // 缩放后该局部点的新屏幕位置 = zoomed.offset + localPoint * zoomed.scale，应精确等于 (anchorX, anchorY)
    const afterScreenX = zoomed.offset.x + localPointX * zoomed.scale;
    const afterScreenY = zoomed.offset.y + localPointY * zoomed.scale;
    expect(afterScreenX).toBeCloseTo(anchorX, 6);
    expect(afterScreenY).toBeCloseTo(anchorY, 6);
  });

  test("90° / 270° 旋转自动交换包围盒宽高重算适应比例与拖拽夹紧边界，横图竖转零裁切", () => {
    expect(normalizeRotationDegrees(-90)).toBe(270);
    expect(normalizeRotationDegrees(450)).toBe(90);

    const landscape0 = computeImagePreviewMetrics({
      viewportSize: { width: 1200, height: 800 },
      naturalSize: { width: 1920, height: 1080 },
      rotation: 0,
      manualScale: null,
      offset: { x: 0, y: 0 },
    });
    expect(landscape0.rotatedWidth).toBe(1920);
    expect(landscape0.rotatedHeight).toBe(1080);
    expect(landscape0.fitScale).toBeCloseTo(1200 / 1920, 6);

    const rotated90 = computeImagePreviewMetrics({
      viewportSize: { width: 1200, height: 800 },
      naturalSize: { width: 1920, height: 1080 },
      rotation: 90,
      manualScale: null,
      offset: { x: 0, y: 0 },
    });
    expect(rotated90.rotatedWidth).toBe(1080);
    expect(rotated90.rotatedHeight).toBe(1920);
    expect(rotated90.fitScale).toBeCloseTo(800 / 1920, 6);
    expect(rotated90.renderedHeight).toBeCloseTo(800, 5);
    expect(rotated90.renderedWidth).toBeLessThan(1200);

    // 旋转 90° 后放大至 1:1（1080×1920 在 1200×800 视口），横向 <= 1200 夹紧为 0，纵向最多平移 (1920-800)/2 = 560
    const clamped = clampImageOffset({ x: 200, y: -900 }, 1080, 1920, 1200, 800);
    expect(clamped).toEqual({ x: 0, y: -560 });
  });

  test("双击缩放策略：大图双击直达 1:1 (100%)，小图双击放大 2x，已放大态双击复位 Fit", () => {
    // 4K/竖长图（fitScale < 0.75）双击直达 1:1
    expect(computeDoubleClickTargetScale({ scale: 0.25, fitScale: 0.25, maxScale: 8 })).toBe(1);
    // 小图（fitScale >= 0.75）双击放大 2x
    expect(computeDoubleClickTargetScale({ scale: 1, fitScale: 1, maxScale: 8 })).toBe(2);
    // 已放大态双击返回 null 触发 fitToWindow
    expect(computeDoubleClickTargetScale({ scale: 1, fitScale: 0.25, maxScale: 8 })).toBeNull();
    expect(computeDoubleClickTargetScale({ scale: 2, fitScale: 1, maxScale: 8 })).toBeNull();
  });
});
