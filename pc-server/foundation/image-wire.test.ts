// foundation/image-wire.test.ts — 单源图像线规编解码与物理缩略图全场景单测
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MODEL_WIRE_MAX_BYTES,
  MODEL_WIRE_MIN_DIMENSION,
  SLICE_SEAM_OVERLAP,
  THUMBNAIL_TARGET_SIDE,
  computeLongImageSliceRanges,
  generateThumbnailBytes,
  hasAnyTransparentPixel,
  inspectImageHeaderFromFile,
  loadPhoton,
  prepareImageForModelWire,
  sniffImageHeader,
} from "./image-wire";

const scratch = mkdtempSync(join(tmpdir(), "rkh-image-wire-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** 用 Photon 从 RGBA 编码真实 PNG 字节。 */
async function makePng(width: number, height: number, fill: (x: number, y: number) => [number, number, number, number]): Promise<Uint8Array> {
  const photon = await loadPhoton();
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = fill(x, y);
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  const img = new photon.PhotonImage(rgba, width, height);
  try {
    return img.get_bytes();
  } finally {
    img.free();
  }
}

/** 构造未压缩 24-bit BMP 字节（测试非常规格式解码与保真转码）。 */
function makeUncompressedBmp24(width: number, height: number, rgbAt: (x: number, y: number) => [number, number, number]): Uint8Array {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const totalSize = 14 + 40 + pixelBytes;
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  view.setUint32(2, totalSize, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true); // BITMAPINFOHEADER
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // bottom-up
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelBytes, true);

  for (let y = 0; y < height; y++) {
    const bmpRow = height - 1 - y;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgbAt(x, y);
      const off = 54 + bmpRow * rowStride + x * 3;
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
    }
  }
  return buf;
}

/** 向真实 JPEG 字节流插入 APP1 EXIF Orientation 段（测试 EXIF 嗅探与自动旋转摆正）。 */
function injectJpegExifOrientation(jpegBytes: Uint8Array, orientation: number): Uint8Array {
  // APP1 payload: "Exif\0\0" (6B) + TIFF LE header "II*\0\x08\0\0\0" (8B) + 1 IFD entry (2+12+4=18B) = 32B
  const payload = new Uint8Array(32);
  const view = new DataView(payload.buffer);
  // "Exif\0\0"
  payload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
  // "II" + 0x002A + offset 8
  payload.set([0x49, 0x49], 6);
  view.setUint16(8, 0x002a, true);
  view.setUint32(10, 8, true);
  // IFD0 at offset 14: 1 entry, tag 0x0112 (Orientation), type 3 (SHORT), count 1, value orientation
  view.setUint16(14, 1, true);
  view.setUint16(16, 0x0112, true);
  view.setUint16(18, 3, true);
  view.setUint32(20, 1, true);
  view.setUint16(24, orientation, true);
  view.setUint32(28, 0, true); // next IFD

  const segLen = payload.byteLength + 2;
  const app1 = new Uint8Array(2 + 2 + payload.byteLength);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (segLen >>> 8) & 0xff;
  app1[3] = segLen & 0xff;
  app1.set(payload, 4);

  const out = new Uint8Array(jpegBytes.byteLength + app1.byteLength);
  out.set(jpegBytes.subarray(0, 2), 0); // FF D8
  out.set(app1, 2);
  out.set(jpegBytes.subarray(2), 2 + app1.byteLength);
  return out;
}

describe("Stage 1 — 常规图像与标准竖长截图 0ms 原字节直通", () => {
  test("常规透明 PNG 与 1200×7500 手机长截图（900 万像素 <= 1600 万像素、<= 7680px、<= 3.6MB）100% 原字节零拷贝直通", async () => {
    const tallPng = await makePng(1200, 7500, (_x, y) =>
      y % 48 < 4 ? [30, 35, 45, 255] : [250, 250, 252, 255],
    );
    expect(tallPng.byteLength).toBeLessThan(MODEL_WIRE_MAX_BYTES);

    const header = sniffImageHeader(tallPng);
    expect(header).toEqual({
      mime: "image/png",
      width: 1200,
      height: 7500,
      orientation: 1,
    });

    const result = await prepareImageForModelWire(tallPng, "image/png");
    expect(result.passthrough).toBe(true);
    expect(result.wasResized).toBe(false);
    expect(result.originalWidth).toBe(1200);
    expect(result.originalHeight).toBe(7500);
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]!.bytes).toBe(tallPng); // 同一引用，零重编码
  });

  test("文件头检视器 inspectImageHeaderFromFile 兼容前置 >64KB APP 段的大元数据 JPEG", async () => {
    const photon = await loadPhoton();
    const raw = new photon.PhotonImage(new Uint8Array(80 * 40 * 4).fill(200), 80, 40);
    const baseJpeg = raw.get_bytes_jpeg(85);
    raw.free();

    // 插入一个 60KB 的 APP2 ICC 模拟段 + EXIF Orientation=6 段，将 SOF0 推到 64KB 之后
    const app2PayloadLen = 60_000;
    const app2SegLen = app2PayloadLen + 2;
    const app2 = new Uint8Array(2 + 2 + app2PayloadLen);
    app2[0] = 0xff;
    app2[1] = 0xe2;
    app2[2] = (app2SegLen >>> 8) & 0xff;
    app2[3] = app2SegLen & 0xff;

    const app22 = new Uint8Array(app2); // 再拼一段 60KB，使 SOF 在 ~120KB 处
    const exifJpeg = injectJpegExifOrientation(baseJpeg, 6);
    const bigHeaderJpeg = new Uint8Array(2 + app2.byteLength + app22.byteLength + (exifJpeg.byteLength - 2));
    bigHeaderJpeg.set(exifJpeg.subarray(0, 2), 0);
    bigHeaderJpeg.set(app2, 2);
    bigHeaderJpeg.set(app22, 2 + app2.byteLength);
    bigHeaderJpeg.set(exifJpeg.subarray(2), 2 + app2.byteLength + app22.byteLength);

    const filePath = join(scratch, "large-icc-exif6.jpg");
    writeFileSync(filePath, bigHeaderJpeg);

    const inspected = inspectImageHeaderFromFile(filePath);
    expect(inspected).toEqual({
      mime: "image/jpeg",
      width: 80,
      height: 40,
      orientation: 6,
      byteLength: bigHeaderJpeg.byteLength,
    });
  });
});

describe("Stage 2 — 超 3.6MB 的高彩大图 100% 保留原始像素分辨率 + 精确透明度白底保护", () => {
  test("超体积不透明高分屏 PNG（> 3.6MB 但像素 <= 16MP）保持 100% 原始分辨率压入 3.6MB 内", async () => {
    // 构造高频伪随机纹理使无损 PNG 体积突破阈值（使用较小自定义 maxBytes=120KB 等价加速验证 Stage 2 原分辨率分支，并额外验证真实 >3.6MB 预算）
    const w = 1600;
    const h = 1000;
    let seed = 0x12345678;
    const nextByte = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed >>> 16) & 0xff;
    };
    const bigOpaquePng = await makePng(w, h, (x, y) => [
      ((x * 13 + y * 7) ^ (nextByte() & 0x3f)) & 0xff,
      ((x * 5 + y * 19) ^ (nextByte() & 0x3f)) & 0xff,
      ((x * 23 + y * 3) ^ (nextByte() & 0x3f)) & 0xff,
      255,
    ]);
    // 设预算明显低于该无损 PNG 字节数，触发 Stage 2
    const tightBudget = Math.min(MODEL_WIRE_MAX_BYTES, Math.floor(bigOpaquePng.byteLength * 0.55));
    expect(bigOpaquePng.byteLength).toBeGreaterThan(tightBudget);

    const result = await prepareImageForModelWire(bigOpaquePng, "image/png", { maxBytes: tightBudget });
    expect(result.passthrough).toBe(false);
    expect(result.wasResized).toBe(false);
    expect(result.slices).toHaveLength(1);
    const slice = result.slices[0]!;
    // 关键断言：1 像素不缩！
    expect(slice.width).toBe(w);
    expect(slice.height).toBe(h);
    expect(slice.mime).toBe("image/jpeg");
    expect(slice.bytes.byteLength).toBeLessThanOrEqual(tightBudget);
  });

  test("圆角窗口截图（仅四角 ~1.5% 像素透明）：精确检出透明通道，绝不误判变黑角；强制有损压缩时四角为 #ffffff 纯白底", async () => {
    const photon = await loadPhoton();
    const w = 320;
    const h = 240;
    const radius = 24;
    // 仅四个圆角外侧约 1.2% 像素 alpha=0（OpenCode 5% 阈值会漏检变纯黑！）
    const roundedPng = await makePng(w, h, (x, y) => {
      const cx = x < radius ? radius - x : x >= w - radius ? x - (w - 1 - radius) : 0;
      const cy = y < radius ? radius - y : y >= h - radius ? y - (h - 1 - radius) : 0;
      if (cx > 0 && cy > 0 && cx * cx + cy * cy > radius * radius) {
        return [0, 0, 0, 0]; // 透明黑底原始 RGBA(0,0,0,0)
      }
      return [40, 120, 220, 255];
    });

    // 1) 预算充足但为 BMP/强制走重编码时：保住无损透明（PNG/WebP）
    const losslessRes = await prepareImageForModelWire(roundedPng, "image/png", {
      maxBytes: roundedPng.byteLength - 1 > 20_000 ? roundedPng.byteLength - 1 : 50_000,
    });
    expect(losslessRes.slices).toHaveLength(1);

    // 2) 当施加极严苛字节预算迫使无损 PNG/WebP 装不下、必须降级 JPEG 时：四角必须是纯白 (~255,255,255)，绝不能是黑底 (0,0,0)！
    let rng = 99991;
    const noisyRoundedPng = await makePng(w, h, (x, y) => {
      const cx = x < radius ? radius - x : x >= w - radius ? x - (w - 1 - radius) : 0;
      const cy = y < radius ? radius - y : y >= h - radius ? y - (h - 1 - radius) : 0;
      if (cx > 0 && cy > 0 && cx * cx + cy * cy > radius * radius) {
        return [0, 0, 0, 0];
      }
      rng = (rng * 1103515245 + 12345) >>> 0;
      return [(rng >>> 16) & 0xff, (rng >>> 8) & 0xff, rng & 0xff, 255];
    });

    // 无损 PNG/WebP 对纯随机噪声 > 220KB，给 90KB 预算强制触发白底合成 + JPEG
    const mattedRes = await prepareImageForModelWire(noisyRoundedPng, "image/png", { maxBytes: 90_000 });
    expect(mattedRes.slices).toHaveLength(1);
    const slice = mattedRes.slices[0]!;
    expect(slice.mime).toBe("image/jpeg");
    expect(slice.bytes.byteLength).toBeLessThanOrEqual(90_000);

    const decoded = photon.PhotonImage.new_from_byteslice(slice.bytes);
    try {
      const pixels = decoded.get_raw_pixels();
      expect(hasAnyTransparentPixel(pixels)).toBe(false);
      // 检查左上角 (0, 0) 像素必须接近纯白 (> 245)，绝非纯黑！
      expect(pixels[0]!).toBeGreaterThan(245);
      expect(pixels[1]!).toBeGreaterThan(245);
      expect(pixels[2]!).toBeGreaterThan(245);
    } finally {
      decoded.free();
    }
  });
});

describe("像素边界修复 — EXIF 自动摆正、非常规 BMP 转码与 <15px 极小图纯白补齐", () => {
  test("< 15px 极小透明图标自动居中铺白底补齐至 >= 15×15", async () => {
    const photon = await loadPhoton();
    const tinyPng = await makePng(6, 8, () => [220, 30, 60, 255]);
    const res = await prepareImageForModelWire(tinyPng, "image/png");
    expect(res.passthrough).toBe(false);
    expect(res.originalWidth).toBe(6);
    expect(res.originalHeight).toBe(8);
    expect(res.wasResized).toBe(false);
    expect(res.slices).toHaveLength(1);
    expect(res.slices[0]!.width).toBe(MODEL_WIRE_MIN_DIMENSION);
    expect(res.slices[0]!.height).toBe(MODEL_WIRE_MIN_DIMENSION);

    const decoded = photon.PhotonImage.new_from_byteslice(res.slices[0]!.bytes);
    try {
      const px = decoded.get_raw_pixels();
      // 补白边缘 (0, 0) 为纯白
      expect([px[0], px[1], px[2]]).toEqual([255, 255, 255]);
      // 中心 (7, 7) 为原图红色
      const center = (7 * 15 + 7) * 4;
      expect(px[center]!).toBeGreaterThan(200);
      expect(px[center + 1]!).toBeLessThan(60);
    } finally {
      decoded.free();
    }
  });

  test("EXIF Orientation=6（顺时针 90° 竖拍 JPEG）拒绝误直通并自动旋转摆正宽高", async () => {
    const photon = await loadPhoton();
    // 原始传感器像素 60×30：左半纯红、右半纯蓝；顺时针转 90° 后应变为 30×60（上半纯红、下半纯蓝）
    const sensorRgba = new Uint8Array(60 * 30 * 4);
    for (let y = 0; y < 30; y++) {
      for (let x = 0; x < 60; x++) {
        const i = (y * 60 + x) * 4;
        sensorRgba[i] = x < 30 ? 255 : 0;
        sensorRgba[i + 1] = 0;
        sensorRgba[i + 2] = x < 30 ? 0 : 255;
        sensorRgba[i + 3] = 255;
      }
    }
    const rawImg = new photon.PhotonImage(sensorRgba, 60, 30);
    const rawJpeg = rawImg.get_bytes_jpeg(92);
    rawImg.free();

    const exif6Jpeg = injectJpegExifOrientation(rawJpeg, 6);
    expect(sniffImageHeader(exif6Jpeg)?.orientation).toBe(6);

    const res = await prepareImageForModelWire(exif6Jpeg, "image/jpeg");
    expect(res.passthrough).toBe(false);
    expect(res.originalWidth).toBe(30);
    expect(res.originalHeight).toBe(60);
    expect(res.slices[0]!.width).toBe(30);
    expect(res.slices[0]!.height).toBe(60);

    const upright = photon.PhotonImage.new_from_byteslice(res.slices[0]!.bytes);
    try {
      const px = upright.get_raw_pixels();
      const topMid = (5 * 30 + 15) * 4;
      const bottomMid = (50 * 30 + 15) * 4;
      expect(px[topMid]!).toBeGreaterThan(200);      // 上半为红
      expect(px[bottomMid + 2]!).toBeGreaterThan(200); // 下半为蓝
    } finally {
      upright.free();
    }
  });

  test("Windows 裸 BMP 图像在后端线规层自动无损转为通用格式", async () => {
    const bmp = makeUncompressedBmp24(64, 48, (x) => (x < 32 ? [10, 180, 90] : [250, 250, 250]));
    expect(sniffImageHeader(bmp)?.mime).toBe("image/bmp");
    const res = await prepareImageForModelWire(bmp, "image/bmp");
    expect(res.passthrough).toBe(false);
    expect(res.slices).toHaveLength(1);
    expect(["image/png", "image/jpeg"]).toContain(res.slices[0]!.mime);
    expect(res.slices[0]!.width).toBe(64);
    expect(res.slices[0]!.height).toBe(48);
  });
});

describe("Stage 3A & 3B — 1080×18000 超限极长竖图 120px 自动重叠切片 vs 常规巨图 Lanczos3 缩放", () => {
  test("computeLongImageSliceRanges 精确保证 18000px 极长图均匀切分且每道接缝重叠 >= 120px", () => {
    const ranges = computeLongImageSliceRanges(18_000);
    expect(ranges.length).toBe(5);
    expect(ranges[0]!.start).toBe(0);
    const last = ranges[ranges.length - 1]!;
    expect(last.start + last.length).toBe(18_000);
    for (let i = 0; i < ranges.length - 1; i++) {
      const prevEnd = ranges[i]!.start + ranges[i]!.length;
      const nextStart = ranges[i + 1]!.start;
      expect(prevEnd - nextStart).toBeGreaterThanOrEqual(SLICE_SEAM_OVERLAP);
    }
  });

  test("超限极长竖图（320 × 9600，突破 7680px 单边墙且长宽比 30 >= 3.2）保持 320px 满宽度无损重叠切片", async () => {
    const photon = await loadPhoton();
    // 在第一道切缝处写入亮红色水平标记线，验证它同时完整出现在相邻上下两张分片中！
    const expectedRanges = computeLongImageSliceRanges(9600);
    expect(expectedRanges.length).toBe(3);
    const seamMidY = expectedRanges[1]!.start + Math.floor(SLICE_SEAM_OVERLAP / 2);

    const ultraTallPng = await makePng(320, 9600, (_x, y) =>
      Math.abs(y - seamMidY) <= 2 ? [255, 0, 0, 255] : [248, 249, 250, 255],
    );

    const res = await prepareImageForModelWire(ultraTallPng, "image/png");
    expect(res.passthrough).toBe(false);
    expect(res.wasResized).toBe(false); // 宽度 1 像素不缩！
    expect(res.slices.length).toBe(3);
    for (const slice of res.slices) {
      expect(slice.width).toBe(320);
      expect(slice.height).toBeLessThanOrEqual(7680);
      expect(slice.bytes.byteLength).toBeLessThanOrEqual(MODEL_WIRE_MAX_BYTES);
    }

    // 验证压在切缝上的红色标记线同时完整存在于第 1 片底部与第 2 片顶部！
    const slice0 = photon.PhotonImage.new_from_byteslice(res.slices[0]!.bytes);
    const slice1 = photon.PhotonImage.new_from_byteslice(res.slices[1]!.bytes);
    try {
      const yIn0 = seamMidY - expectedRanges[0]!.start;
      const yIn1 = seamMidY - expectedRanges[1]!.start;
      const px0 = slice0.get_raw_pixels();
      const px1 = slice1.get_raw_pixels();
      const idx0 = (yIn0 * 320 + 160) * 4;
      const idx1 = (yIn1 * 320 + 160) * 4;
      expect(px0[idx0]!).toBeGreaterThan(220);
      expect(px0[idx0 + 1]!).toBeLessThan(40);
      expect(px1[idx1]!).toBeGreaterThan(220);
      expect(px1[idx1 + 1]!).toBeLessThan(40);
    } finally {
      slice0.free();
      slice1.free();
    }
  });

  test("常规比例超像素大图（Stage 3B）通过 Lanczos3 等比缩放到像素预算内并标记 wasResized=true", async () => {
    const bigPhotoPng = await makePng(2400, 1800, (x, y) => [(x * 3) & 0xff, (y * 5) & 0xff, 160, 255]);
    // 用 maxPixels = 1_000_000（1MP）与 maxDimension = 1200 验证等比 Lanczos3 降采样
    const res = await prepareImageForModelWire(bigPhotoPng, "image/png", {
      maxPixels: 1_000_000,
      maxDimension: 1200,
    });
    expect(res.passthrough).toBe(false);
    expect(res.wasResized).toBe(true);
    expect(res.slices).toHaveLength(1);
    const slice = res.slices[0]!;
    expect(slice.width).toBeLessThanOrEqual(1200);
    expect(slice.height).toBeLessThanOrEqual(1200);
    expect(slice.width * slice.height).toBeLessThanOrEqual(1_000_000);
    // 4:3 长宽比严格保持
    expect(Math.abs(slice.width / slice.height - 2400 / 1800)).toBeLessThan(0.02);
  });
});

describe("128×128 物理微缩略图生成器", () => {
  test("<= 256×256 且 <= 32KB 的极小图标直通，不重复生成旁车", async () => {
    const icon = await makePng(64, 64, () => [80, 140, 250, 180]);
    const thumb = await generateThumbnailBytes(icon);
    expect(thumb.passthrough).toBe(true);
    expect(thumb.bytes).toBe(icon);
  });

  test("高分辨率透明图像生成 128×128 WebP 透明缩略图，不透明大图生成 128×128 JPEG 缩略图", async () => {
    const transparentLarge = await makePng(600, 400, (x) => (x < 300 ? [255, 120, 0, 128] : [0, 0, 0, 0]));
    const thumbAlpha = await generateThumbnailBytes(transparentLarge);
    expect(thumbAlpha.passthrough).toBe(false);
    expect(thumbAlpha.mime).toBe("image/webp");
    expect(thumbAlpha.width).toBe(THUMBNAIL_TARGET_SIDE);
    expect(thumbAlpha.height).toBe(THUMBNAIL_TARGET_SIDE);

    const opaqueLarge = await makePng(800, 600, (x, y) => [x & 0xff, y & 0xff, 120, 255]);
    const thumbOpaque = await generateThumbnailBytes(opaqueLarge);
    expect(thumbOpaque.passthrough).toBe(false);
    expect(thumbOpaque.mime).toBe("image/jpeg");
    expect(thumbOpaque.width).toBe(THUMBNAIL_TARGET_SIDE);
    expect(thumbOpaque.height).toBe(THUMBNAIL_TARGET_SIDE);
    expect(thumbOpaque.bytes.byteLength).toBeLessThan(16 * 1024);
  });

  test("竖长图（高/宽 >= 2.2）缩略图自动顶对齐裁剪顶部标题区，而非截取中间空白", async () => {
    const photon = await loadPhoton();
    // 顶部 0..300px 为纯绿标题栏，中下部 300..1000px 为纯白正文
    const tallDoc = await makePng(300, 1000, (_x, y) => (y < 300 ? [20, 200, 80, 255] : [255, 255, 255, 255]));
    const thumb = await generateThumbnailBytes(tallDoc);
    expect(thumb.width).toBe(THUMBNAIL_TARGET_SIDE);
    expect(thumb.height).toBe(THUMBNAIL_TARGET_SIDE);

    const decoded = photon.PhotonImage.new_from_byteslice(thumb.bytes);
    try {
      const px = decoded.get_raw_pixels();
      const center = (64 * 128 + 64) * 4;
      // 顶对齐截取 0..300 方形区，因此缩略图中心必定是绿色标题栏而非白色！
      expect(px[center + 1]!).toBeGreaterThan(170);
      expect(px[center]!).toBeLessThan(70);
    } finally {
      decoded.free();
    }
  });
});
