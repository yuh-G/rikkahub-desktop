// foundation/image-wire.test.ts — 单源图像线规编解码与物理缩略图全场景单测
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  IMAGE_WIRE_POLICY_VERSION,
  MODEL_WIRE_MAX_BASE64_BYTES,
  MODEL_WIRE_MAX_BYTES,
  MODEL_WIRE_MAX_DIMENSION,
  THUMBNAIL_TARGET_SIDE,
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
async function makePng(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number],
): Promise<Uint8Array> {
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

/** 用 Photon 从 RGBA 编码真实 JPEG 字节。 */
async function makeJpeg(
  width: number,
  height: number,
  quality: number,
  fill: (x: number, y: number) => [number, number, number],
): Promise<Uint8Array> {
  const photon = await loadPhoton();
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b] = fill(x, y);
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  const img = new photon.PhotonImage(rgba, width, height);
  try {
    return img.get_bytes_jpeg(quality);
  } finally {
    img.free();
  }
}

/** 构造未压缩 24-bit BMP 字节（测试非常规格式解码与保真转码）。 */
function makeUncompressedBmp24(
  width: number,
  height: number,
  rgbAt: (x: number, y: number) => [number, number, number],
): Uint8Array {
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

/**
 * 构造真实双帧动态 GIF89a（1×1，第 0 帧全红、第 1 帧全蓝），
 * 验证出站层拒绝 GIF 裸直通并提取首帧转静态 PNG，而小尺寸缩略图保留原 GIF 动效。
 */
function makeTwoFrameAnimatedGif1x1(): Uint8Array {
  return new Uint8Array([
    // Header: GIF89a
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    // Logical Screen Descriptor: 1x1, GCT flag=1, 2 colors (size=0 -> 2^(0+1)=2)
    0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    // Global Color Table: [0]=Red(255,0,0), [1]=Blue(0,0,255)
    0xff, 0x00, 0x00, 0x00, 0x00, 0xff,
    // Netscape 2.0 Looping Application Extension
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00,
    // Frame 0 Graphic Control Extension (delay 10cs)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    // Frame 0 Image Descriptor (0,0 1x1)
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    // Frame 0 LZW (min code size=2; clear=4, idx0=0, eoi=5 -> 0x44, 0x01)
    0x02, 0x02, 0x44, 0x01, 0x00,
    // Frame 1 Graphic Control Extension (delay 10cs)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    // Frame 1 Image Descriptor (0,0 1x1)
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    // Frame 1 LZW (min code size=2; clear=4, idx1=1, eoi=5 -> 0x4c, 0x01)
    0x02, 0x02, 0x4c, 0x01, 0x00,
    // Trailer
    0x3b,
  ]);
}

/** 向真实 JPEG 字节流插入 APP1 EXIF Orientation 段（测试 EXIF 嗅探与自动旋转摆正）。 */
function injectJpegExifOrientation(jpegBytes: Uint8Array, orientation: number): Uint8Array {
  const payload = new Uint8Array(32);
  const view = new DataView(payload.buffer);
  payload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
  payload.set([0x49, 0x49], 6);
  view.setUint16(8, 0x002a, true);
  view.setUint32(10, 8, true);
  view.setUint16(14, 1, true);
  view.setUint16(16, 0x0112, true);
  view.setUint16(18, 3, true);
  view.setUint32(20, 1, true);
  view.setUint16(24, orientation, true);
  view.setUint32(28, 0, true);

  const segLen = payload.byteLength + 2;
  const app1 = new Uint8Array(2 + 2 + payload.byteLength);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (segLen >>> 8) & 0xff;
  app1[3] = app2Byte(segLen);
  app1.set(payload, 4);

  const out = new Uint8Array(jpegBytes.byteLength + app1.byteLength);
  out.set(jpegBytes.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(jpegBytes.subarray(2), 2 + app1.byteLength);
  return out;
}

function app2Byte(n: number): number {
  return n & 0xff;
}

describe("快路径 — 2000×2000 & 3.375 MiB (4.5 MiB Base64) 合规原图 0ms 原字节直通", () => {
  test("策略常量与 Pi 同源对齐：version=2, maxDimension=2000, maxBase64=4.5MiB, maxBytes=3.375MiB", () => {
    expect(IMAGE_WIRE_POLICY_VERSION).toBe(2);
    expect(MODEL_WIRE_MAX_DIMENSION).toBe(2000);
    expect(MODEL_WIRE_MAX_BASE64_BYTES).toBe(4.5 * 1024 * 1024);
    expect(MODEL_WIRE_MAX_BYTES).toBe(3_538_944);
  });

  test("1920×1080 代码截图 PNG 与 2000×1500 相机 JPEG（<= 3.375 MiB）100% 零拷贝原字节直通", async () => {
    const codePng = await makePng(1920, 1080, (x, y) =>
      y % 28 < 3 && x > 48 && x < 1600 ? [130, 170, 255, 255] : [24, 26, 32, 255],
    );
    expect(codePng.byteLength).toBeLessThan(MODEL_WIRE_MAX_BYTES);

    const pngRes = await prepareImageForModelWire(codePng, "image/png");
    expect(pngRes.passthrough).toBe(true);
    expect(pngRes.wasResized).toBe(false);
    expect(pngRes.mime).toBe("image/png");
    expect(pngRes.width).toBe(1920);
    expect(pngRes.height).toBe(1080);
    expect(pngRes.bytes).toBe(codePng);

    const cameraJpeg = await makeJpeg(2000, 1500, 85, (x, y) => [
      (x * 7) & 0xff,
      (y * 5) & 0xff,
      ((x + y) * 3) & 0xff,
    ]);
    expect(cameraJpeg.byteLength).toBeLessThan(MODEL_WIRE_MAX_BYTES);

    const jpegRes = await prepareImageForModelWire(cameraJpeg, "image/jpeg");
    expect(jpegRes.passthrough).toBe(true);
    expect(jpegRes.wasResized).toBe(false);
    expect(jpegRes.mime).toBe("image/jpeg");
    expect(jpegRes.width).toBe(2000);
    expect(jpegRes.height).toBe(1500);
    expect(jpegRes.bytes).toBe(cameraJpeg);
  });

  test("1×1 与 6×8 极小透明精灵图原尺寸无损直通，绝不被画白框篡改尺寸", async () => {
    const sprite1x1 = await makePng(1, 1, () => [0, 0, 0, 0]);
    const res1 = await prepareImageForModelWire(sprite1x1, "image/png");
    expect(res1.passthrough).toBe(true);
    expect(res1.wasResized).toBe(false);
    expect(res1.width).toBe(1);
    expect(res1.height).toBe(1);
    expect(res1.bytes).toBe(sprite1x1);

    const sprite6x8 = await makePng(6, 8, () => [220, 30, 60, 128]);
    const res2 = await prepareImageForModelWire(sprite6x8, "image/png");
    expect(res2.passthrough).toBe(true);
    expect(res2.wasResized).toBe(false);
    expect(res2.width).toBe(6);
    expect(res2.height).toBe(8);
    expect(res2.bytes).toBe(sprite6x8);
  });

  test("文件头检视器 inspectImageHeaderFromFile 兼容前置 >64KB APP 段的大元数据 JPEG", async () => {
    const baseJpeg = await makeJpeg(80, 40, 85, () => [200, 200, 200]);
    const app2PayloadLen = 60_000;
    const app2SegLen = app2PayloadLen + 2;
    const app2 = new Uint8Array(2 + 2 + app2PayloadLen);
    app2[0] = 0xff;
    app2[1] = 0xe2;
    app2[2] = (app2SegLen >>> 8) & 0xff;
    app2[3] = app2SegLen & 0xff;

    const app22 = new Uint8Array(app2);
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

describe("慢路径 — Codex 原格式保持无损 PNG 优先 + t3code 超限纯白底 JPEG 降级", () => {
  test("3840×2160 4K 暗色语法高亮代码截图缩至 2000×1125 后保持 100% 无损 image/png（绝不降级有损 JPEG）", async () => {
    const darkIde4k = await makePng(3840, 2160, (x, y) => {
      if (y % 36 < 4 && x >= 120 && x < 3200) {
        return (x >> 6) % 2 === 0 ? [198, 120, 221, 255] : [97, 175, 239, 255];
      }
      return [30, 34, 42, 255];
    });

    const res = await prepareImageForModelWire(darkIde4k, "image/png");
    expect(res.passthrough).toBe(false);
    expect(res.wasResized).toBe(true);
    expect(res.originalWidth).toBe(3840);
    expect(res.originalHeight).toBe(2160);
    expect(res.width).toBe(2000);
    expect(res.height).toBe(1125);
    expect(res.mime).toBe("image/png");
    expect(res.bytes.byteLength).toBeLessThanOrEqual(MODEL_WIRE_MAX_BYTES);
  });

  test("3000×4000 相机竖图 JPEG 等比缩至 1500×2000 并直接保持 image/jpeg，且 1 图恒出 1 图（绝不切多片）", async () => {
    const portraitJpeg = await makeJpeg(3000, 4000, 88, (x, y) => [
      (x * 3 + y) & 0xff,
      (y * 2) & 0xff,
      140,
    ]);

    const res = await prepareImageForModelWire(portraitJpeg, "image/jpeg");
    expect(res.passthrough).toBe(false);
    expect(res.wasResized).toBe(true);
    expect(res.originalWidth).toBe(3000);
    expect(res.originalHeight).toBe(4000);
    expect(res.width).toBe(1500);
    expect(res.height).toBe(2000);
    expect(res.mime).toBe("image/jpeg");
    expect(res.bytes.byteLength).toBeLessThanOrEqual(MODEL_WIRE_MAX_BYTES);
  });

  test("1080×9600 长截图统一等比收进 2000px 外接框（225×2000 单张图输出，不裂变为多张切片）", async () => {
    const tallPng = await makePng(1080, 9600, (_x, y) =>
      y % 60 < 5 ? [40, 45, 55, 255] : [250, 250, 252, 255],
    );

    const res = await prepareImageForModelWire(tallPng, "image/png");
    expect(res.passthrough).toBe(false);
    expect(res.wasResized).toBe(true);
    expect(res.width).toBe(225);
    expect(res.height).toBe(2000);
    expect(res.mime).toBe("image/png");
  });

  test("超体积照片/噪点大 PNG（无损 PNG > maxBytes）自动降级为高质量 JPEG；含透明圆角时铺 #ffffff 纯白底绝不变黑角", async () => {
    const photon = await loadPhoton();
    // 1) 真实 > 3.375 MiB 的高熵照片型大 PNG（1600×1200 伪随机纹理无损 PNG ~5.7 MiB > 3.375 MiB）
    let seed = 0x13579bdf;
    const hugeNoisyPng = await makePng(1600, 1200, () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const r = (seed >>> 24) & 0xff;
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const g = (seed >>> 24) & 0xff;
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const b = (seed >>> 24) & 0xff;
      return [r, g, b, 255];
    });
    expect(hugeNoisyPng.byteLength).toBeGreaterThan(MODEL_WIRE_MAX_BYTES);

    const photoRes = await prepareImageForModelWire(hugeNoisyPng, "image/png");
    expect(photoRes.passthrough).toBe(false);
    expect(photoRes.wasResized).toBe(false);
    expect(photoRes.width).toBe(1600);
    expect(photoRes.height).toBe(1200);
    expect(photoRes.mime).toBe("image/jpeg");
    expect(photoRes.bytes.byteLength).toBeLessThanOrEqual(MODEL_WIRE_MAX_BYTES);

    // 2) 圆角透明窗口噪点图在超字节预算降级 JPEG 时，四角必须合成 #ffffff 纯白底
    const w = 320;
    const h = 240;
    const radius = 24;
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

    const mattedRes = await prepareImageForModelWire(noisyRoundedPng, "image/png", { maxBytes: 90_000 });
    expect(mattedRes.mime).toBe("image/jpeg");
    expect(mattedRes.bytes.byteLength).toBeLessThanOrEqual(90_000);

    const decoded = photon.PhotonImage.new_from_byteslice(mattedRes.bytes);
    try {
      const pixels = decoded.get_raw_pixels();
      expect(hasAnyTransparentPixel(pixels)).toBe(false);
      expect(pixels[0]!).toBeGreaterThan(245);
      expect(pixels[1]!).toBeGreaterThan(245);
      expect(pixels[2]!).toBeGreaterThan(245);
    } finally {
      decoded.free();
    }
  });
});

describe("格式兼容与 EXIF 方向摆正 — GIF 抽首帧转静态 PNG、BMP 转无损 PNG、EXIF Orientation=6", () => {
  test("动态 GIF 出站拒绝原字节直通，自动提取第 0 帧转为静态 image/png；而小 GIF 缩略图保持原字节直通动效", async () => {
    const photon = await loadPhoton();
    const animGif = makeTwoFrameAnimatedGif1x1();
    expect(sniffImageHeader(animGif)).toEqual({
      mime: "image/gif",
      width: 1,
      height: 1,
      orientation: 1,
    });

    // 出站给模型：必须转成静态 image/png（第 0 帧纯红）
    const wireRes = await prepareImageForModelWire(animGif, "image/gif");
    expect(wireRes.passthrough).toBe(false);
    expect(wireRes.wasResized).toBe(false);
    expect(wireRes.mime).toBe("image/png");
    expect(wireRes.width).toBe(1);
    expect(wireRes.height).toBe(1);

    const decoded = photon.PhotonImage.new_from_byteslice(wireRes.bytes);
    try {
      const px = decoded.get_raw_pixels();
      expect([px[0], px[1], px[2], px[3]]).toEqual([255, 0, 0, 255]);
    } finally {
      decoded.free();
    }

    // 界面缩略图：<=256px & <=32KB 的小动态 GIF 保持原字节直通
    const thumbRes = await generateThumbnailBytes(animGif);
    expect(thumbRes.passthrough).toBe(true);
    expect(thumbRes.mime).toBe("image/gif");
    expect(thumbRes.bytes).toBe(animGif);
  });

  test("EXIF Orientation=6（顺时针 90° 竖拍 JPEG）拒绝误直通并自动旋转摆正宽高", async () => {
    const photon = await loadPhoton();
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
    expect(res.width).toBe(30);
    expect(res.height).toBe(60);
    expect(res.mime).toBe("image/jpeg");

    const upright = photon.PhotonImage.new_from_byteslice(res.bytes);
    try {
      const px = upright.get_raw_pixels();
      const topMid = (5 * 30 + 15) * 4;
      const bottomMid = (50 * 30 + 15) * 4;
      expect(px[topMid]!).toBeGreaterThan(200);
      expect(px[bottomMid + 2]!).toBeGreaterThan(200);
    } finally {
      upright.free();
    }
  });

  test("Windows 裸 BMP 图像在后端线规层自动无损转为 image/png", async () => {
    const bmp = makeUncompressedBmp24(64, 48, (x) => (x < 32 ? [10, 180, 90] : [250, 250, 250]));
    expect(sniffImageHeader(bmp)?.mime).toBe("image/bmp");
    const res = await prepareImageForModelWire(bmp, "image/bmp");
    expect(res.passthrough).toBe(false);
    expect(res.wasResized).toBe(false);
    expect(res.mime).toBe("image/png");
    expect(res.width).toBe(64);
    expect(res.height).toBe(48);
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
    const tallDoc = await makePng(300, 1000, (_x, y) => (y < 300 ? [20, 200, 80, 255] : [255, 255, 255, 255]));
    const thumb = await generateThumbnailBytes(tallDoc);
    expect(thumb.width).toBe(THUMBNAIL_TARGET_SIDE);
    expect(thumb.height).toBe(THUMBNAIL_TARGET_SIDE);

    const decoded = photon.PhotonImage.new_from_byteslice(thumb.bytes);
    try {
      const px = decoded.get_raw_pixels();
      const center = (64 * 128 + 64) * 4;
      expect(px[center + 1]!).toBeGreaterThan(170);
      expect(px[center]!).toBeLessThan(70);
    } finally {
      decoded.free();
    }
  });
});
