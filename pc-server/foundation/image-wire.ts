// foundation/image-wire.ts — 全栈单源图像头嗅探、物理缩略图与上游视觉线规编解码底座
//
// 架构纪律：
//   1. 纯底座模块：仅依赖 node:fs / node:module / node:url 与 pc-server 自有的 @silvia-odwyer/photon-node；
//      零 persistence / conversations / api / pi-engine / ../pi 依赖，不直接读取可执行程序路径，
//      可同时在 "image-worker" 子进程、"engine-host" (pi-engine) 子进程与主进程(仅调头部快检)安全加载。
//   2. 单 exe 内嵌 WASM：通过 `with { type: "file" }` 将 photon_rs_bg.wasm 嵌进 bun build --compile 产物，
//      在首次加载 @silvia-odwyer/photon-node 的同步初始化窗口内将 fs.readFileSync 定向至内嵌路径。
//   3. 三阶无损保字出站线规（严禁退化为 2000px 方框一刀切）：
//      - 第一阶（0ms 原字节直通）：PNG/JPEG/WebP/GIF、EXIF orientation=1、最小边 >= 15px、
//        单边 <= 7680px、总像素 <= 1600 万（16 MP，含 4K/5K 屏与 1200×7500 竖长截图）、字节 <= 3.6 MB；
//      - 第二阶（100% 原始分辨率减重）：像素未超限仅体积超 3.6 MB（如 8 MB 4K PNG），1 像素不缩，
//        逐像素精确扫描 alpha < 255（修复采样漏检圆角黑三角问题），含透明优先无损 PNG/WebP，
//        超限合成 #ffffff 纯白底后阶梯高质量 JPEG（88 → 80 → 72 → 62）；
//      - 第三阶（3A 极长图 120px 自动重叠切片 vs 3B Lanczos3 等比降采样）：
//        longEdge > 7680px 且长宽比 >= 3.2 时沿长轴切为 2..6 张带 120px 接缝重叠带的满宽分片；
//        其余常规超清巨图走 Lanczos3 等比缩放。

import { closeSync, fstatSync, openSync, readSync, type PathOrFileDescriptor } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import photonWasmPath from "../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" with { type: "file" };

type PhotonModule = typeof import("@silvia-odwyer/photon-node");
type PhotonImageInstance = InstanceType<PhotonModule["PhotonImage"]>;

const cjsRequire = createRequire(import.meta.url);
const cjsFs = cjsRequire("fs") as typeof import("node:fs");

export const IMAGE_WIRE_POLICY_VERSION = 1;

export type WireSafeImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type SniffedImageMime = WireSafeImageMime | "image/bmp" | "image/tiff";

export const WIRE_PASSTHROUGH_MIMES: ReadonlySet<string> = new Set<WireSafeImageMime>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** 火山方舟 / 豆包等视觉接口拒收 <= 14px 极小图，统一补白保底 15px。 */
export const MODEL_WIRE_MIN_DIMENSION = 15;
/** 稳留 Anthropic Claude 8000px 与 OpenAI 8192px 单边协议硬顶余量。 */
export const MODEL_WIRE_MAX_DIMENSION = 7680;
/** 1600 万像素（16 MP）：完整覆盖 4000×4000、4K/5K 全屏及 1200×7500 竖长截图。 */
export const MODEL_WIRE_MAX_PIXELS = 16_000_000;
/** 3.6 MB 原字节（3,774,873 字节，Base64 ≈ 4.80 MB < 5 MB 红线）。 */
export const MODEL_WIRE_MAX_BYTES = Math.floor(3.6 * 1024 * 1024);

/** 极长图自动重叠切片参数（longEdge > 7680 且 longEdge / shortEdge >= 3.2）。 */
export const EXTREME_LONG_ASPECT_RATIO = 3.2;
export const TARGET_SLICE_LENGTH = 4096;
export const SLICE_SEAM_OVERLAP = 120;
export const MAX_LONG_IMAGE_SLICES = 6;

/** 附件胶囊 128×128 物理微缩略图参数。 */
export const THUMBNAIL_PASSTHROUGH_MAX_DIM = 256;
export const THUMBNAIL_PASSTHROUGH_MAX_BYTES = 32 * 1024;
export const THUMBNAIL_TARGET_SIDE = 128;
export const THUMBNAIL_TALL_TOP_CROP_RATIO = 2.2;
export const THUMBNAIL_JPEG_QUALITY = 82;

const JPEG_QUALITY_LADDER = [88, 80, 72, 62] as const;
const HEADER_SNIFF_READ_BYTES = 64 * 1024;

export interface SniffedImageHeader {
  mime: SniffedImageMime;
  width: number;
  height: number;
  /** EXIF Orientation 1..8（无标记或正常方向为 1）。 */
  orientation: number;
}

export interface InspectedImageFileHeader extends SniffedImageHeader {
  byteLength: number;
}

export interface ModelWireOptions {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
  minDimension?: number;
}

export interface WireImageSlice {
  mime: WireSafeImageMime;
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface PreparedWireImageResult {
  passthrough: boolean;
  /** EXIF 摆正后的原始视觉宽度。 */
  originalWidth: number;
  /** EXIF 摆正后的原始视觉高度。 */
  originalHeight: number;
  /** 常规图为 1 项；超限极长图（>7680px & 长宽比>=3.2）为 2..6 项连续重叠分片。 */
  slices: WireImageSlice[];
  /** 是否发生了几何缩放（供工作区 read 工具追加原始坐标映射倍率提示）。 */
  wasResized: boolean;
}

export interface GeneratedThumbnailResult {
  passthrough: boolean;
  mime: WireSafeImageMime;
  bytes: Uint8Array;
  width: number;
  height: number;
}

export function isWireSafeImageMime(mime: string): mime is WireSafeImageMime {
  return WIRE_PASSTHROUGH_MIMES.has(mime.toLowerCase());
}

/**
 * 统一构造超限极长图重叠切片的模型提示语：
 * 根据原始视觉宽高自动区分纵向切片（top-to-bottom）与横向切片（left-to-right）。
 */
export function formatLongImageSliceNote(
  sliceCount: number,
  options?: {
    originalWidth?: number;
    originalHeight?: number;
    overlapPx?: number;
    variant?: "chat" | "ocr" | "read";
  },
): string {
  const w = options?.originalWidth ?? 0;
  const h = options?.originalHeight ?? 0;
  const direction = w > 0 && h > 0 && w > h ? "left-to-right" : "top-to-bottom";
  const overlap = options?.overlapPx ?? SLICE_SEAM_OVERLAP;
  if (options?.variant === "ocr") {
    return `(Note: This long image has been split ${direction} into ${sliceCount} overlapping slices. Transcribe all slices in order without duplicating overlapped seam lines.)`;
  }
  if (options?.variant === "read") {
    const dimLabel = w > 0 && h > 0 ? ` (${w}x${h})` : "";
    return `[Long image${dimLabel} split ${direction} into ${sliceCount} overlapping slices with ${overlap}px seam overlap.]`;
  }
  return `[Long image split ${direction} into ${sliceCount} overlapping slices (${overlap}px seam overlap):]`;
}

// ── Photon WASM 单例加载器（兼容源码运行与 bun build --compile 单文件二进制） ──

let photonModuleCache: PhotonModule | null = null;
let photonLoadingPromise: Promise<PhotonModule> | null = null;

function resolvePathDescriptor(file: PathOrFileDescriptor): string | null {
  if (typeof file === "string") return file;
  if (file instanceof URL) return fileURLToPath(file);
  return null;
}

function installEmbeddedPhotonWasmHook(): () => void {
  type ReadFileSyncFn = typeof cjsFs.readFileSync;
  const originalReadFileSync: ReadFileSyncFn = cjsFs.readFileSync.bind(cjsFs);
  const mutableFs = cjsFs as { readFileSync: ReadFileSyncFn };

  const hookedReadFileSync: ReadFileSyncFn = ((...args: Parameters<ReadFileSyncFn>) => {
    const resolved = resolvePathDescriptor(args[0]);
    if (resolved && resolved.endsWith("photon_rs_bg.wasm")) {
      try {
        return args[1] === undefined
          ? originalReadFileSync(photonWasmPath)
          : originalReadFileSync(photonWasmPath, args[1]);
      } catch {
        return originalReadFileSync(...args);
      }
    }
    return originalReadFileSync(...args);
  }) as ReadFileSyncFn;

  try {
    mutableFs.readFileSync = hookedReadFileSync;
  } catch {
    Object.defineProperty(cjsFs, "readFileSync", {
      value: hookedReadFileSync,
      writable: true,
      configurable: true,
    });
  }

  return () => {
    try {
      mutableFs.readFileSync = originalReadFileSync;
    } catch {
      Object.defineProperty(cjsFs, "readFileSync", {
        value: originalReadFileSync,
        writable: true,
        configurable: true,
      });
    }
  };
}

export async function loadPhoton(): Promise<PhotonModule> {
  if (photonModuleCache) return photonModuleCache;
  if (photonLoadingPromise) return photonLoadingPromise;
  photonLoadingPromise = (async () => {
    const restore = installEmbeddedPhotonWasmHook();
    try {
      const mod = await import("@silvia-odwyer/photon-node");
      photonModuleCache = mod;
      return mod;
    } catch (err) {
      photonLoadingPromise = null;
      throw err;
    } finally {
      restore();
    }
  })();
  return photonLoadingPromise;
}

// ── < 0.02ms 纯 TS 图像头与 EXIF Orientation 嗅探器 ──────────────────────────

interface TiffIfd0Info {
  width: number;
  height: number;
  orientation: number;
}

function readTiffTagUint(view: DataView, tiffStart: number, entryOffset: number, littleEndian: boolean, limit: number): number {
  if (entryOffset + 12 > limit) return 0;
  const type = view.getUint16(entryOffset + 2, littleEndian);
  const count = view.getUint32(entryOffset + 4, littleEndian);
  if (count < 1) return 0;
  // SHORT (3)
  if (type === 3) {
    return view.getUint16(entryOffset + 8, littleEndian);
  }
  // LONG (4)
  if (type === 4) {
    return view.getUint32(entryOffset + 8, littleEndian);
  }
  // RATIONAL or indirect value not needed for width/height/orientation, ignore
  void tiffStart;
  return 0;
}

function parseTiffIfd0(bytes: Uint8Array, tiffOffset: number, endOffset: number = bytes.byteLength): TiffIfd0Info | null {
  const limit = Math.min(bytes.byteLength, endOffset);
  if (tiffOffset < 0 || tiffOffset + 8 > limit) return null;
  const b0 = bytes[tiffOffset]!;
  const b1 = bytes[tiffOffset + 1]!;
  let littleEndian: boolean;
  if (b0 === 0x49 && b1 === 0x49) littleEndian = true;
  else if (b0 === 0x4d && b1 === 0x4d) littleEndian = false;
  else return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(tiffOffset + 2, littleEndian) !== 0x002a) return null;
  const ifdRelOffset = view.getUint32(tiffOffset + 4, littleEndian);
  const ifdOffset = tiffOffset + ifdRelOffset;
  if (ifdOffset + 2 > limit) return null;

  const entryCount = view.getUint16(ifdOffset, littleEndian);
  let width = 0;
  let height = 0;
  let orientation = 1;
  const maxEntries = Math.min(entryCount, 256);
  for (let i = 0; i < maxEntries; i++) {
    const entryOffset = ifdOffset + 2 + i * 12;
    if (entryOffset + 12 > limit) break;
    const tag = view.getUint16(entryOffset, littleEndian);
    if (tag === 0x0100) {
      width = readTiffTagUint(view, tiffOffset, entryOffset, littleEndian, limit);
    } else if (tag === 0x0101) {
      height = readTiffTagUint(view, tiffOffset, entryOffset, littleEndian, limit);
    } else if (tag === 0x0112) {
      const rawOrientation = readTiffTagUint(view, tiffOffset, entryOffset, littleEndian, limit);
      if (rawOrientation >= 1 && rawOrientation <= 8) orientation = rawOrientation;
    }
  }
  return { width, height, orientation };
}

function parseExifPayloadOrientation(bytes: Uint8Array, payloadStart: number, payloadEnd: number): number {
  const limit = Math.min(bytes.byteLength, payloadEnd);
  if (payloadStart + 8 > limit) return 1;
  // 兼容带 "Exif\0\0" 前缀（JPEG APP1）与裸 TIFF 头（PNG eXIf / WebP EXIF）
  let tiffStart = payloadStart;
  if (
    payloadStart + 14 <= limit &&
    bytes[payloadStart] === 0x45 &&
    bytes[payloadStart + 1] === 0x78 &&
    bytes[payloadStart + 2] === 0x69 &&
    bytes[payloadStart + 3] === 0x66 &&
    bytes[payloadStart + 4] === 0x00 &&
    bytes[payloadStart + 5] === 0x00
  ) {
    tiffStart = payloadStart + 6;
  }
  return parseTiffIfd0(bytes, tiffStart, limit)?.orientation ?? 1;
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 && // DHT
    marker !== 0xc8 && // JPG
    marker !== 0xcc    // DAC
  );
}

export function sniffImageHeader(bytes: Uint8Array): SniffedImageHeader | null {
  const len = bytes.byteLength;
  if (len < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width <= 0 || height <= 0) return null;
    let orientation = 1;
    // 顺扫 IHDR 之后的元数据块（在 IDAT/IEND 前捕获可能存在的 eXIf 块）
    let chunkOffset = 8;
    while (chunkOffset + 12 <= len) {
      const chunkLen = view.getUint32(chunkOffset, false);
      const c0 = bytes[chunkOffset + 4];
      const c1 = bytes[chunkOffset + 5];
      const c2 = bytes[chunkOffset + 6];
      const c3 = bytes[chunkOffset + 7];
      // eXIf
      if (c0 === 0x65 && c1 === 0x58 && c2 === 0x49 && c3 === 0x66) {
        orientation = parseExifPayloadOrientation(bytes, chunkOffset + 8, chunkOffset + 8 + chunkLen);
        break;
      }
      // IDAT or IEND -> 结束扫描
      if (
        (c0 === 0x49 && c1 === 0x44 && c2 === 0x41 && c3 === 0x54) ||
        (c0 === 0x49 && c1 === 0x45 && c2 === 0x4e && c3 === 0x44)
      ) {
        break;
      }
      const next = chunkOffset + 12 + chunkLen;
      if (next <= chunkOffset) break;
      chunkOffset = next;
    }
    return { mime: "image/png", width, height, orientation };
  }

  // 2. GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width <= 0 || height <= 0) return null;
    return { mime: "image/gif", width, height, orientation: 1 };
  }

  // 3. WebP: RIFF....WEBP
  if (
    len >= 21 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    let width = 0;
    let height = 0;
    let orientation = 1;
    let offset = 12;
    while (offset + 8 <= len) {
      const c0 = bytes[offset]!;
      const c1 = bytes[offset + 1]!;
      const c2 = bytes[offset + 2]!;
      const c3 = bytes[offset + 3]!;
      const chunkSize = view.getUint32(offset + 4, true);
      const dataOffset = offset + 8;

      // "VP8 " (lossy)
      if (width === 0 && c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20 && dataOffset + 10 <= len) {
        if (bytes[dataOffset + 3] === 0x9d && bytes[dataOffset + 4] === 0x01 && bytes[dataOffset + 5] === 0x2a) {
          width = view.getUint16(dataOffset + 6, true) & 0x3fff;
          height = view.getUint16(dataOffset + 8, true) & 0x3fff;
        }
      }
      // "VP8L" (lossless)
      else if (width === 0 && c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c && dataOffset + 5 <= len) {
        if (bytes[dataOffset] === 0x2f) {
          const bits = view.getUint32(dataOffset + 1, true);
          width = (bits & 0x3fff) + 1;
          height = ((bits >>> 14) & 0x3fff) + 1;
        }
      }
      // "VP8X" (extended)
      else if (width === 0 && c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58 && dataOffset + 10 <= len) {
        width = ((bytes[dataOffset + 4]! | (bytes[dataOffset + 5]! << 8) | (bytes[dataOffset + 6]! << 16)) >>> 0) + 1;
        height = ((bytes[dataOffset + 7]! | (bytes[dataOffset + 8]! << 8) | (bytes[dataOffset + 9]! << 16)) >>> 0) + 1;
      }
      // "EXIF"
      else if (c0 === 0x45 && c1 === 0x58 && c2 === 0x49 && c3 === 0x46) {
        orientation = parseExifPayloadOrientation(bytes, dataOffset, dataOffset + chunkSize);
      }

      const paddedChunkSize = chunkSize + (chunkSize & 1);
      const next = dataOffset + paddedChunkSize;
      if (next <= offset) break;
      offset = next;
    }
    if (width > 0 && height > 0) {
      return { mime: "image/webp", width, height, orientation };
    }
    return null;
  }

  // 4. JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let width = 0;
    let height = 0;
    let orientation = 1;
    let sawExif = false;
    let offset = 2;
    while (offset < len) {
      if (bytes[offset] !== 0xff) break;
      while (offset < len && bytes[offset] === 0xff) offset++;
      if (offset >= len) break;
      const marker = bytes[offset++]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2) break;

      if (marker === 0xe1 && !sawExif && offset + 8 <= len) {
        // APP1 Exif\0\0
        if (
          bytes[offset + 2] === 0x45 &&
          bytes[offset + 3] === 0x78 &&
          bytes[offset + 4] === 0x69 &&
          bytes[offset + 5] === 0x66 &&
          bytes[offset + 6] === 0x00 &&
          bytes[offset + 7] === 0x00
        ) {
          sawExif = true;
          orientation = parseExifPayloadOrientation(bytes, offset + 2, offset + segLen);
        }
      } else if (width === 0 && isJpegSofMarker(marker)) {
        if (offset + 7 <= len) {
          height = view.getUint16(offset + 3, false);
          width = view.getUint16(offset + 5, false);
        }
      }

      if (width > 0 && height > 0 && sawExif) break;
      offset += segLen;
    }
    if (width > 0 && height > 0) {
      return { mime: "image/jpeg", width, height, orientation };
    }
    return null;
  }

  // 5. BMP: "BM"
  if (len >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const dibSize = view.getUint32(14, true);
    let width = 0;
    let height = 0;
    if (dibSize === 12) {
      width = view.getUint16(18, true);
      height = view.getUint16(20, true);
    } else if (dibSize >= 40) {
      width = view.getInt32(18, true);
      height = Math.abs(view.getInt32(22, true));
    }
    if (width > 0 && height > 0) {
      return { mime: "image/bmp", width, height, orientation: 1 };
    }
    return null;
  }

  // 6. TIFF: "II*\0" / "MM\0*"
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    const tiff = parseTiffIfd0(bytes, 0, len);
    if (tiff && tiff.width > 0 && tiff.height > 0) {
      return {
        mime: "image/tiff",
        width: tiff.width,
        height: tiff.height,
        orientation: tiff.orientation,
      };
    }
  }

  return null;
}

/**
 * 针对内嵌超大 ICC / Photoshop APP 段的相机/设计稿 JPEG（SOF 位于 64KB 之后）：
 * 仅按段头偏移量做极小字节随机跳跃，不将整个几 MB 文件读入堆。
 */
function scanLargeHeaderJpegFromFd(fd: number, fileSize: number): SniffedImageHeader | null {
  const probe = new Uint8Array(16);
  const probeView = new DataView(probe.buffer);
  let width = 0;
  let height = 0;
  let orientation = 1;
  let sawExif = false;
  let pos = 2;
  let steps = 0;

  while (pos + 4 <= fileSize && steps < 256) {
    steps++;
    const n = readSync(fd, probe, 0, Math.min(16, fileSize - pos), pos);
    if (n < 2 || probe[0] !== 0xff) break;
    let cursor = 0;
    while (cursor < n && probe[cursor] === 0xff) cursor++;
    if (cursor >= n) {
      pos += n;
      continue;
    }
    const marker = probe[cursor]!;
    const afterMarkerPos = pos + cursor + 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos = afterMarkerPos;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (cursor + 3 > n) {
      const m = readSync(fd, probe, 0, Math.min(12, fileSize - afterMarkerPos), afterMarkerPos);
      if (m < 2) break;
      const segLen = probeView.getUint16(0, false);
      if (segLen < 2) break;
      if (width === 0 && isJpegSofMarker(marker) && m >= 7) {
        height = probeView.getUint16(3, false);
        width = probeView.getUint16(5, false);
      }
      pos = afterMarkerPos + segLen;
      continue;
    }

    const segLen = probeView.getUint16(cursor + 1, false);
    if (segLen < 2) break;
    if (marker === 0xe1 && !sawExif) {
      const exifReadLen = Math.min(segLen, HEADER_SNIFF_READ_BYTES, fileSize - afterMarkerPos);
      if (exifReadLen >= 14) {
        const exifBuf = new Uint8Array(exifReadLen);
        const got = readSync(fd, exifBuf, 0, exifReadLen, afterMarkerPos);
        if (
          got >= 14 &&
          exifBuf[2] === 0x45 &&
          exifBuf[3] === 0x78 &&
          exifBuf[4] === 0x69 &&
          exifBuf[5] === 0x66 &&
          exifBuf[6] === 0x00 &&
          exifBuf[7] === 0x00
        ) {
          sawExif = true;
          orientation = parseExifPayloadOrientation(exifBuf, 2, got);
        }
      }
    } else if (width === 0 && isJpegSofMarker(marker)) {
      if (cursor + 8 <= n) {
        height = probeView.getUint16(cursor + 4, false);
        width = probeView.getUint16(cursor + 6, false);
      } else {
        const sofBuf = new Uint8Array(8);
        const got = readSync(fd, sofBuf, 0, 8, afterMarkerPos);
        if (got >= 7) {
          const sofView = new DataView(sofBuf.buffer);
          height = sofView.getUint16(3, false);
          width = sofView.getUint16(5, false);
        }
      }
    }
    if (width > 0 && height > 0 && sawExif) break;
    pos = afterMarkerPos + segLen;
  }

  return width > 0 && height > 0 ? { mime: "image/jpeg", width, height, orientation } : null;
}

/**
 * 仅读取文件头前 64KB + fstat 获取图像真实格式、宽高、EXIF 方向与字节长度。
 * 父进程快路径判定零大内存分配。
 */
export function inspectImageHeaderFromFile(filePath: string): InspectedImageFileHeader | null {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (size < 10) return null;
    const headLen = Math.min(size, HEADER_SNIFF_READ_BYTES);
    const buf = new Uint8Array(headLen);
    const bytesRead = readSync(fd, buf, 0, headLen, 0);
    const slice = bytesRead === headLen ? buf : buf.subarray(0, bytesRead);
    let header = sniffImageHeader(slice);
    if (!header && bytesRead >= 3 && slice[0] === 0xff && slice[1] === 0xd8 && slice[2] === 0xff && size > bytesRead) {
      header = scanLargeHeaderJpegFromFd(fd, size);
    }
    if (!header) return null;
    return { ...header, byteLength: size };
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

// ── 单源快路径直通判定（父进程与子进程 100% 共用） ───────────────────────────

export function canHeaderPassthroughModelWire(
  header: SniffedImageHeader | null,
  byteLength: number,
  options?: ModelWireOptions,
): header is SniffedImageHeader & { mime: WireSafeImageMime } {
  if (!header || !isWireSafeImageMime(header.mime)) return false;
  const maxBytes = options?.maxBytes ?? MODEL_WIRE_MAX_BYTES;
  const maxDim = options?.maxDimension ?? MODEL_WIRE_MAX_DIMENSION;
  const maxPixels = options?.maxPixels ?? MODEL_WIRE_MAX_PIXELS;
  const minDim = options?.minDimension ?? MODEL_WIRE_MIN_DIMENSION;

  if (byteLength <= 0 || byteLength > maxBytes) return false;
  if (header.orientation !== 1) return false;
  if (header.width < minDim || header.height < minDim) return false;
  if (header.width > maxDim || header.height > maxDim) return false;
  if (header.width * header.height > maxPixels) return false;
  return true;
}

export function canHeaderPassthroughThumbnail(
  header: SniffedImageHeader | null,
  byteLength: number,
): header is SniffedImageHeader & { mime: WireSafeImageMime } {
  if (!header || !isWireSafeImageMime(header.mime)) return false;
  if (byteLength <= 0 || byteLength > THUMBNAIL_PASSTHROUGH_MAX_BYTES) return false;
  if (header.orientation !== 1) return false;
  return header.width <= THUMBNAIL_PASSTHROUGH_MAX_DIM && header.height <= THUMBNAIL_PASSTHROUGH_MAX_DIM;
}

// ── 纯 RGBA 像素几何与白底合成原语 ───────────────────────────────────────────

/** 逐像素精确检测任何 alpha < 255 透明或半透明像素（杜绝采样漏检圆角透明边导致黑三角）。 */
export function hasAnyTransparentPixel(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.byteLength; i += 4) {
    if (rgba[i]! < 255) return true;
  }
  return false;
}

/** 将含透明通道的 RGBA 像素精确预乘混合到 #ffffff 纯白不透明底色上。 */
export function compositeOverWhite(rgba: Uint8Array): Uint8Array {
  const out = new Uint8Array(rgba.byteLength);
  for (let i = 0; i < rgba.byteLength; i += 4) {
    const a = rgba[i + 3]!;
    if (a === 255) {
      out[i] = rgba[i]!;
      out[i + 1] = rgba[i + 1]!;
      out[i + 2] = rgba[i + 2]!;
      out[i + 3] = 255;
    } else if (a === 0) {
      out[i] = 255;
      out[i + 1] = 255;
      out[i + 2] = 255;
      out[i + 3] = 255;
    } else {
      const inv = 255 - a;
      out[i] = Math.round((rgba[i]! * a + 255 * inv) / 255);
      out[i + 1] = Math.round((rgba[i + 1]! * a + 255 * inv) / 255);
      out[i + 2] = Math.round((rgba[i + 2]! * a + 255 * inv) / 255);
      out[i + 3] = 255;
    }
  }
  return out;
}

/** 按 EXIF Orientation (1..8) 无损旋转/翻转 RGBA 像素矩阵，输出 orientation=1 的正向像素。 */
export function orientRgbaPixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  orientation: number,
): { rgba: Uint8Array; width: number; height: number } {
  if (orientation <= 1 || orientation > 8) {
    return { rgba, width, height };
  }
  const swapAxes = orientation >= 5;
  const dstW = swapAxes ? height : width;
  const dstH = swapAxes ? width : height;
  const dst = new Uint8Array(dstW * dstH * 4);

  const alignedSrc = (rgba.byteOffset & 3) === 0 ? rgba : rgba.slice();
  const src32 = new Uint32Array(alignedSrc.buffer, alignedSrc.byteOffset, width * height);
  const dst32 = new Uint32Array(dst.buffer, 0, dstW * dstH);

  for (let y = 0; y < dstH; y++) {
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      let srcX: number;
      let srcY: number;
      switch (orientation) {
        case 2: // 水平翻转
          srcX = width - 1 - x;
          srcY = y;
          break;
        case 3: // 180°
          srcX = width - 1 - x;
          srcY = height - 1 - y;
          break;
        case 4: // 垂直翻转
          srcX = x;
          srcY = height - 1 - y;
          break;
        case 5: // 主对角转置
          srcX = y;
          srcY = x;
          break;
        case 6: // 顺时针 90°（手机竖拍最常见）
          srcX = y;
          srcY = height - 1 - x;
          break;
        case 7: // 副对角转置
          srcX = width - 1 - y;
          srcY = height - 1 - x;
          break;
        case 8: // 逆时针 90°（顺时针 270°）
          srcX = width - 1 - y;
          srcY = x;
          break;
        default:
          srcX = x;
          srcY = y;
          break;
      }
      dst32[dstRow + x] = src32[srcY * width + srcX]!;
    }
  }
  return { rgba: dst, width: dstW, height: dstH };
}

/** 极小图 (< 15px) 居中铺在 #ffffff 纯白不透明背景上补齐至最小线规尺寸。 */
export function padTinyRgbaOverWhite(
  rgba: Uint8Array,
  width: number,
  height: number,
  minDimension: number = MODEL_WIRE_MIN_DIMENSION,
): { rgba: Uint8Array; width: number; height: number } {
  if (width >= minDimension && height >= minDimension) {
    return { rgba, width, height };
  }
  const dstW = Math.max(minDimension, width);
  const dstH = Math.max(minDimension, height);
  const dst = new Uint8Array(dstW * dstH * 4);
  dst.fill(255); // #ffffff, alpha = 255

  const offsetX = Math.floor((dstW - width) / 2);
  const offsetY = Math.floor((dstH - height) / 2);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sIdx = (y * width + x) * 4;
      const dIdx = ((offsetY + y) * dstW + (offsetX + x)) * 4;
      const a = rgba[sIdx + 3]!;
      if (a === 255) {
        dst[dIdx] = rgba[sIdx]!;
        dst[dIdx + 1] = rgba[sIdx + 1]!;
        dst[dIdx + 2] = rgba[sIdx + 2]!;
        dst[dIdx + 3] = 255;
      } else if (a > 0) {
        const inv = 255 - a;
        dst[dIdx] = Math.round((rgba[sIdx]! * a + 255 * inv) / 255);
        dst[dIdx + 1] = Math.round((rgba[sIdx + 1]! * a + 255 * inv) / 255);
        dst[dIdx + 2] = Math.round((rgba[sIdx + 2]! * a + 255 * inv) / 255);
        dst[dIdx + 3] = 255;
      }
    }
  }
  return { rgba: dst, width: dstW, height: dstH };
}

export function extractRgbaSubRect(
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number,
): Uint8Array {
  if (cropX === 0 && cropY === 0 && cropW === srcW && cropH === srcH) {
    return srcRgba;
  }
  if (cropX === 0 && cropW === srcW) {
    return srcRgba.slice(cropY * srcW * 4, (cropY + cropH) * srcW * 4);
  }
  const dst = new Uint8Array(cropW * cropH * 4);
  const rowBytes = cropW * 4;
  for (let row = 0; row < cropH; row++) {
    const srcStart = ((cropY + row) * srcW + cropX) * 4;
    dst.set(srcRgba.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
  }
  return dst;
}

/**
 * 计算超长图像沿长轴的均匀重叠切片区间：
 *   - 分片数 2..maxSlices；
 *   - 相邻分片至少重叠 seamOverlap 像素（默认 120px），防止切缝压断一行文字；
 *   - 首片顶对齐 0，末片底对齐 totalLength，100% 覆盖无遗漏。
 */
export function computeLongImageSliceRanges(
  totalLength: number,
  targetSliceLength: number = TARGET_SLICE_LENGTH,
  seamOverlap: number = SLICE_SEAM_OVERLAP,
  maxSlices: number = MAX_LONG_IMAGE_SLICES,
): Array<{ start: number; length: number }> {
  const effectiveStep = Math.max(1, targetSliceLength - seamOverlap);
  const sliceCount = Math.min(
    maxSlices,
    Math.max(2, Math.ceil(Math.max(1, totalLength - seamOverlap) / effectiveStep)),
  );
  const sliceLen = Math.min(
    totalLength,
    Math.ceil((totalLength + (sliceCount - 1) * seamOverlap) / sliceCount),
  );
  const stride = Math.max(1, sliceLen - seamOverlap);
  const ranges: Array<{ start: number; length: number }> = [];
  for (let i = 0; i < sliceCount; i++) {
    const start = i === sliceCount - 1
      ? Math.max(0, totalLength - sliceLen)
      : Math.min(Math.max(0, totalLength - sliceLen), i * stride);
    ranges.push({ start, length: Math.min(sliceLen, totalLength - start) });
  }
  return ranges;
}

// ── Photon 单帧预算内高保真编码器（Stage 2 & Stage 3B 共用） ─────────────────

function tryEncodePhotonWithinBytes(
  photon: PhotonModule,
  img: PhotonImageInstance,
  maxBytes: number,
  hasAlpha: boolean,
  tryLosslessPngWhenOpaque: boolean,
): WireImageSlice | null {
  const width = img.get_width();
  const height = img.get_height();

  if (hasAlpha) {
    const candidates: WireImageSlice[] = [];
    try {
      const pngBytes = img.get_bytes();
      if (pngBytes.byteLength <= maxBytes) {
        candidates.push({ mime: "image/png", bytes: pngBytes, width, height });
      }
    } catch { /* ignore */ }
    try {
      const webpBytes = img.get_bytes_webp();
      if (webpBytes.byteLength <= maxBytes) {
        candidates.push({ mime: "image/webp", bytes: webpBytes, width, height });
      }
    } catch { /* ignore */ }
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.bytes.byteLength - b.bytes.byteLength);
      return candidates[0]!;
    }

    // 无损透明格式仍超 3.6 MB：合成到 #ffffff 纯白底后再跑阶梯高质量 JPEG（绝不变黑底）
    const mattedRgba = compositeOverWhite(img.get_raw_pixels());
    const mattedImg = new photon.PhotonImage(mattedRgba, width, height);
    try {
      for (const quality of JPEG_QUALITY_LADDER) {
        const jpegBytes = mattedImg.get_bytes_jpeg(quality);
        if (jpegBytes.byteLength <= maxBytes) {
          return { mime: "image/jpeg", bytes: jpegBytes, width, height };
        }
      }
    } finally {
      mattedImg.free();
    }
    return null;
  }

  // 完全不透明图像：小尺寸/裸位图先对比无损 PNG（保护极小图标与纯色代码图锐度）
  let losslessCandidate: WireImageSlice | null = null;
  if (tryLosslessPngWhenOpaque) {
    try {
      const pngBytes = img.get_bytes();
      if (pngBytes.byteLength <= maxBytes) {
        losslessCandidate = { mime: "image/png", bytes: pngBytes, width, height };
      }
    } catch { /* ignore */ }
  }

  for (const quality of JPEG_QUALITY_LADDER) {
    const jpegBytes = img.get_bytes_jpeg(quality);
    if (jpegBytes.byteLength <= maxBytes) {
      if (losslessCandidate && losslessCandidate.bytes.byteLength <= jpegBytes.byteLength) {
        return losslessCandidate;
      }
      return { mime: "image/jpeg", bytes: jpegBytes, width, height };
    }
  }
  return losslessCandidate;
}

/**
 * 将单张（或单个切片）RGBA 图像压入尺寸与字节预算：
 *   1. 若尺寸已在 maxDimension & maxPixels 内，先尝试 100% 原尺寸编码（Stage 2）；
 *   2. 若超尺寸或原尺寸编码仍超 maxBytes，按 Lanczos3 几何缩放直至落入预算（Stage 3B）。
 */
function encodeRgbaIntoSingleWireSlice(
  photon: PhotonModule,
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  hasAlpha: boolean,
  sourceMime: string,
  maxBytes: number,
  maxDimension: number,
  maxPixels: number,
  minDimension: number,
): WireImageSlice {
  const fitsGeometry = srcW <= maxDimension && srcH <= maxDimension && srcW * srcH <= maxPixels;
  const baseImg = new photon.PhotonImage(srcRgba, srcW, srcH);
  try {
    if (fitsGeometry) {
      const tryOpaquePng =
        srcW * srcH <= 524_288 ||
        sourceMime === "image/bmp" ||
        sourceMime === "image/tiff";
      const nativeHit = tryEncodePhotonWithinBytes(photon, baseImg, maxBytes, hasAlpha, tryOpaquePng);
      if (nativeHit) return nativeHit;
    }

    // 计算初始几何缩放比（若原图仅字节超限且 Stage 2 未命中，则从 0.85× 开始收缩）
    const geomScale = Math.min(
      1,
      maxDimension / Math.max(srcW, srcH),
      Math.sqrt(maxPixels / Math.max(1, srcW * srcH)),
    );
    let currentScale = fitsGeometry ? 0.85 : geomScale;
    let fallbackSmallest: WireImageSlice | null = null;

    // 若存在透明通道但需要走多轮缩放压体积，缩放后仍自动保留透明或白底合成
    for (let attempt = 0; attempt < 10; attempt++) {
      const targetW = Math.max(minDimension, Math.min(maxDimension, Math.floor(srcW * currentScale)));
      const targetH = Math.max(minDimension, Math.min(maxDimension, Math.floor(srcH * currentScale)));
      const resized = photon.resize(baseImg, targetW, targetH, photon.SamplingFilter.Lanczos3);
      try {
        const resizedHasAlpha = hasAlpha && hasAnyTransparentPixel(resized.get_raw_pixels());
        const hit = tryEncodePhotonWithinBytes(
          photon,
          resized,
          maxBytes,
          resizedHasAlpha,
          targetW * targetH <= 262_144,
        );
        if (hit) return hit;

        // 记录当前最小兜底产物（白底 q=52）以防极端噪点图
        if (resizedHasAlpha) {
          const matted = new photon.PhotonImage(compositeOverWhite(resized.get_raw_pixels()), targetW, targetH);
          try {
            const bytes = matted.get_bytes_jpeg(52);
            fallbackSmallest = { mime: "image/jpeg", bytes, width: targetW, height: targetH };
          } finally {
            matted.free();
          }
        } else {
          const bytes = resized.get_bytes_jpeg(52);
          fallbackSmallest = { mime: "image/jpeg", bytes, width: targetW, height: targetH };
        }
        if (fallbackSmallest.bytes.byteLength <= maxBytes) {
          return fallbackSmallest;
        }
      } finally {
        resized.free();
      }
      if (targetW <= minDimension && targetH <= minDimension) break;
      currentScale *= 0.8;
    }

    if (fallbackSmallest) return fallbackSmallest;
    const emergencyBytes = baseImg.get_bytes_jpeg(52);
    return { mime: "image/jpeg", bytes: emergencyBytes, width: srcW, height: srcH };
  } finally {
    baseImg.free();
  }
}

// ── 对外主入口一：发往上游模型的三阶图像线规处理 ─────────────────────────────

export async function prepareImageForModelWire(
  inputBytes: Uint8Array,
  declaredMime?: string,
  options?: ModelWireOptions,
): Promise<PreparedWireImageResult> {
  const maxBytes = options?.maxBytes ?? MODEL_WIRE_MAX_BYTES;
  const maxDimension = options?.maxDimension ?? MODEL_WIRE_MAX_DIMENSION;
  const maxPixels = options?.maxPixels ?? MODEL_WIRE_MAX_PIXELS;
  const minDimension = options?.minDimension ?? MODEL_WIRE_MIN_DIMENSION;

  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const sniffed = sniffImageHeader(bytes);

  // 第一阶：合规四大通用格式 0ms 原字节直通（不唤醒 WASM）
  if (canHeaderPassthroughModelWire(sniffed, bytes.byteLength, options)) {
    return {
      passthrough: true,
      originalWidth: sniffed.width,
      originalHeight: sniffed.height,
      slices: [
        {
          mime: sniffed.mime,
          bytes,
          width: sniffed.width,
          height: sniffed.height,
        },
      ],
      wasResized: false,
    };
  }

  const photon = await loadPhoton();
  const decoded = photon.PhotonImage.new_from_byteslice(bytes);
  let rawRgba: Uint8Array;
  let decodedW: number;
  let decodedH: number;
  try {
    decodedW = decoded.get_width();
    decodedH = decoded.get_height();
    rawRgba = decoded.get_raw_pixels();
  } finally {
    decoded.free();
  }

  // 1. EXIF 2..8 自动旋转/翻转摆正
  const oriented = orientRgbaPixels(rawRgba, decodedW, decodedH, sniffed?.orientation ?? 1);
  const originalWidth = oriented.width;
  const originalHeight = oriented.height;

  // 2. < 15px 极小图纯白底居中补齐
  const padded = padTinyRgbaOverWhite(oriented.rgba, oriented.width, oriented.height, minDimension);
  const workW = padded.width;
  const workH = padded.height;
  const workRgba = padded.rgba;
  const effectiveSourceMime = (sniffed?.mime ?? declaredMime ?? "").toLowerCase();

  // 第三阶分支 3A：超限极长图（单边 > 7680px 且长宽比 >= 3.2）自动 120px 接缝重叠切片
  const longEdge = Math.max(workW, workH);
  const shortEdge = Math.min(workW, workH);
  if (longEdge > maxDimension && longEdge / Math.max(1, shortEdge) >= EXTREME_LONG_ASPECT_RATIO) {
    const isVertical = workH >= workW;
    const maxCoverableLength =
      MAX_LONG_IMAGE_SLICES * TARGET_SLICE_LENGTH - (MAX_LONG_IMAGE_SLICES - 1) * SLICE_SEAM_OVERLAP;
    const preScale = Math.min(
      1,
      maxCoverableLength / longEdge,
      maxDimension / Math.max(1, shortEdge),
      maxPixels / Math.max(1, shortEdge * TARGET_SLICE_LENGTH),
    );

    let sliceSourceRgba = workRgba;
    let sliceSourceW = workW;
    let sliceSourceH = workH;
    if (preScale < 1) {
      const baseForPreScale = new photon.PhotonImage(workRgba, workW, workH);
      const scaledW = Math.max(minDimension, Math.floor(workW * preScale));
      const scaledH = Math.max(minDimension, Math.floor(workH * preScale));
      const preScaledImg = photon.resize(baseForPreScale, scaledW, scaledH, photon.SamplingFilter.Lanczos3);
      baseForPreScale.free();
      try {
        sliceSourceW = preScaledImg.get_width();
        sliceSourceH = preScaledImg.get_height();
        sliceSourceRgba = preScaledImg.get_raw_pixels();
      } finally {
        preScaledImg.free();
      }
    }

    const axisLen = isVertical ? sliceSourceH : sliceSourceW;
    const ranges = computeLongImageSliceRanges(
      axisLen,
      Math.min(TARGET_SLICE_LENGTH, maxDimension),
      Math.min(SLICE_SEAM_OVERLAP, Math.floor(maxDimension / 4)),
      MAX_LONG_IMAGE_SLICES,
    );

    const slices: WireImageSlice[] = [];
    for (const range of ranges) {
      const cropX = isVertical ? 0 : range.start;
      const cropY = isVertical ? range.start : 0;
      const cropW = isVertical ? sliceSourceW : range.length;
      const cropH = isVertical ? range.length : sliceSourceH;
      const subRgba = extractRgbaSubRect(sliceSourceRgba, sliceSourceW, sliceSourceH, cropX, cropY, cropW, cropH);
      const sliceHasAlpha = hasAnyTransparentPixel(subRgba);
      const encodedSlice = encodeRgbaIntoSingleWireSlice(
        photon,
        subRgba,
        cropW,
        cropH,
        sliceHasAlpha,
        effectiveSourceMime,
        maxBytes,
        maxDimension,
        maxPixels,
        minDimension,
      );
      slices.push(encodedSlice);
    }

    return {
      passthrough: false,
      originalWidth,
      originalHeight,
      slices,
      wasResized: preScale < 1,
    };
  }

  // 第二阶（100% 原始分辨率保真减重）& 第三阶分支 3B（常规超清大图 Lanczos3 等比降采样）
  const hasAlpha = hasAnyTransparentPixel(workRgba);
  const singleSlice = encodeRgbaIntoSingleWireSlice(
    photon,
    workRgba,
    workW,
    workH,
    hasAlpha,
    effectiveSourceMime,
    maxBytes,
    maxDimension,
    maxPixels,
    minDimension,
  );
  const wasResized =
    (oriented.width >= minDimension && oriented.height >= minDimension) &&
    (singleSlice.width !== originalWidth || singleSlice.height !== originalHeight);

  return {
    passthrough: false,
    originalWidth,
    originalHeight,
    slices: [singleSlice],
    wasResized,
  };
}

// ── 对外主入口二：128×128 物理微缩略图生成器 ─────────────────────────────────

export async function generateThumbnailBytes(inputBytes: Uint8Array): Promise<GeneratedThumbnailResult> {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const sniffed = sniffImageHeader(bytes);

  if (canHeaderPassthroughThumbnail(sniffed, bytes.byteLength)) {
    return {
      passthrough: true,
      mime: sniffed.mime,
      bytes,
      width: sniffed.width,
      height: sniffed.height,
    };
  }

  const photon = await loadPhoton();
  const decoded = photon.PhotonImage.new_from_byteslice(bytes);
  let rawRgba: Uint8Array;
  let decodedW: number;
  let decodedH: number;
  try {
    decodedW = decoded.get_width();
    decodedH = decoded.get_height();
    rawRgba = decoded.get_raw_pixels();
  } finally {
    decoded.free();
  }

  const oriented = orientRgbaPixels(rawRgba, decodedW, decodedH, sniffed?.orientation ?? 1);
  const w = oriented.width;
  const h = oriented.height;

  const cropSide = Math.max(1, Math.min(w, h));
  const cropX = Math.floor((w - cropSide) / 2);
  // 竖长图（高/宽 >= 2.2）截取顶部方形区域展示页面标题头，常规比例垂直居中裁剪
  const cropY = h / Math.max(1, w) >= THUMBNAIL_TALL_TOP_CROP_RATIO ? 0 : Math.floor((h - cropSide) / 2);
  const croppedRgba = extractRgbaSubRect(oriented.rgba, w, h, cropX, cropY, cropSide, cropSide);

  const croppedImg = new photon.PhotonImage(croppedRgba, cropSide, cropSide);
  let finalImg: PhotonImageInstance = croppedImg;
  try {
    if (cropSide > THUMBNAIL_TARGET_SIDE) {
      finalImg = photon.resize(
        croppedImg,
        THUMBNAIL_TARGET_SIDE,
        THUMBNAIL_TARGET_SIDE,
        photon.SamplingFilter.Lanczos3,
      );
    }
    const outSide = finalImg.get_width();
    const outRgba = finalImg.get_raw_pixels();
    if (hasAnyTransparentPixel(outRgba)) {
      return {
        passthrough: false,
        mime: "image/webp",
        bytes: finalImg.get_bytes_webp(),
        width: outSide,
        height: outSide,
      };
    }
    return {
      passthrough: false,
      mime: "image/jpeg",
      bytes: finalImg.get_bytes_jpeg(THUMBNAIL_JPEG_QUALITY),
      width: outSide,
      height: outSide,
    };
  } finally {
    if (finalImg !== croppedImg) finalImg.free();
    croppedImg.free();
  }
}
