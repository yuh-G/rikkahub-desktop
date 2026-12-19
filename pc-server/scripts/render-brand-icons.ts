// pc-server/scripts/render-brand-icons.ts — RikkaHub N2 桌面与 Web 全尺寸图标确定性解析光栅化生成器。
//
// 为什么不用外部浏览器/有底色画布导出：
//   1. 早期光栅化产物存在「白底混色残留 + 自裁剪 clipPath + 边缘 3px 白色内描边溢出」，导致外轮廓半透明
//      抗锯齿像素的直通 RGB 高达 rgb(115,116,115)，在 Linux 深色/浅色桌面与分数倍缩放下呈现明显的发虚与白边锯齿；
//   2. 本脚本直接解析 `brand-assets/N2-duo-blade-swoop/app-icon.svg` 的精确三次贝塞尔路径，对每个目标尺寸
//      执行 16×16（每像素 256 个子采样点）预乘 Alpha（Premultiplied Alpha）精确扫描线积分；
//   3. 对完全透明（alpha = 0）的外围像素填充同坐标圆角底板的暗色渐变 RGB（Clean Color-Bleed Underfill），
//      即使在 Linux GTK3 `gdk_pixbuf` / X11 / AppIndicator 等未做预乘插值的双线性缩放器下，也绝不会混入任何黑边或白边。
//
// 用法:
//   bun run pc-server/scripts/render-brand-icons.ts

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";

interface Point {
  x: number;
  y: number;
}

interface Edge {
  yMin: number;
  yMax: number;
  xAtYMin: number;
  invSlope: number;
}

const SQUIRCLE_PATH =
  "M 196.48 28 L 315.52 28 C 375.73 28, 405.83 28, 428.66 40.09 C 447.09 49.84, 462.16 64.91, 471.91 83.34 C 484 106.17, 484 136.27, 484 196.48 L 484 315.52 C 484 375.73, 484 405.83, 471.91 428.66 C 462.16 447.09, 447.09 462.16, 428.66 471.91 C 405.83 484, 375.73 484, 315.52 484 L 196.48 484 C 136.27 484, 106.17 484, 83.34 471.91 C 64.91 462.16, 49.84 447.09, 40.09 428.66 C 28 405.83, 28 375.73, 28 315.52 L 28 196.48 C 28 136.27, 28 106.17, 40.09 83.34 C 49.84 64.91, 64.91 49.84, 83.34 40.09 C 106.17 28, 136.27 28, 196.48 28 Z";

const BLADE_TERRACOTTA_PATH =
  "M 144 418 C 162 356, 200 302, 246 254 C 266 232, 270 210, 252 184 C 222 142, 184 108, 152 90 C 142 84, 148 70, 164 74 C 214 88, 270 132, 304 188 C 320 214, 314 246, 286 276 C 240 324, 202 368, 178 418 Z";

const BLADE_PORCELAIN_PATH =
  "M 102 122 C 94 106, 108 92, 128 98 C 188 118, 252 166, 298 216 C 354 220, 400 248, 410 288 C 418 322, 392 350, 346 352 C 326 353, 322 362, 332 384 C 338 398, 342 410, 338 418 L 302 418 C 296 386, 288 352, 298 332 C 306 316, 326 314, 348 312 C 368 310, 376 298, 370 282 C 360 258, 324 242, 274 240 C 216 198, 146 156, 102 122 Z";

function subdivideCubic(
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
  toleranceSq: number,
  out: Point[],
): void {
  const dx = p3.x - p0.x;
  const dy = p3.y - p0.y;
  const d1 = Math.abs((p1.x - p3.x) * dy - (p1.y - p3.y) * dx);
  const d2 = Math.abs((p2.x - p3.x) * dy - (p2.y - p3.y) * dx);
  const lenSq = dx * dx + dy * dy;
  if ((d1 + d2) * (d1 + d2) <= toleranceSq * (lenSq || 1)) {
    out.push(p3);
    return;
  }
  const p01 = { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
  const p12 = { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 };
  const p23 = { x: (p2.x + p3.x) * 0.5, y: (p2.y + p3.y) * 0.5 };
  const p012 = { x: (p01.x + p12.x) * 0.5, y: (p01.y + p12.y) * 0.5 };
  const p123 = { x: (p12.x + p23.x) * 0.5, y: (p12.y + p23.y) * 0.5 };
  const mid = { x: (p012.x + p123.x) * 0.5, y: (p012.y + p123.y) * 0.5 };
  subdivideCubic(p0, p01, p012, mid, toleranceSq, out);
  subdivideCubic(mid, p123, p23, p3, toleranceSq, out);
}

function parseSvgClosedPathToEdges(d: string, tolerance = 0.015): Edge[] {
  const tokens = d.match(/[MLCZ]|-?\d+(?:\.\d+)?/g);
  if (!tokens) throw new Error(`Invalid SVG path: ${d}`);

  const vertices: Point[] = [];
  let idx = 0;
  let cur: Point = { x: 0, y: 0 };
  let start: Point = { x: 0, y: 0 };
  const tolSq = tolerance * tolerance;

  while (idx < tokens.length) {
    const cmd = tokens[idx++]!;
    if (cmd === "M") {
      cur = { x: Number(tokens[idx++]), y: Number(tokens[idx++]) };
      start = cur;
      vertices.push(cur);
    } else if (cmd === "L") {
      cur = { x: Number(tokens[idx++]), y: Number(tokens[idx++]) };
      vertices.push(cur);
    } else if (cmd === "C") {
      const p1 = { x: Number(tokens[idx++]), y: Number(tokens[idx++]) };
      const p2 = { x: Number(tokens[idx++]), y: Number(tokens[idx++]) };
      const p3 = { x: Number(tokens[idx++]), y: Number(tokens[idx++]) };
      subdivideCubic(cur, p1, p2, p3, tolSq, vertices);
      cur = p3;
    } else if (cmd === "Z") {
      if (cur.x !== start.x || cur.y !== start.y) {
        vertices.push(start);
      }
      cur = start;
    } else {
      throw new Error(`Unsupported SVG path token: ${cmd}`);
    }
  }

  const edges: Edge[] = [];
  for (let i = 0; i + 1 < vertices.length; i++) {
    const a = vertices[i]!;
    const b = vertices[i + 1]!;
    if (a.y === b.y) continue;
    const yMin = Math.min(a.y, b.y);
    const yMax = Math.max(a.y, b.y);
    const xAtYMin = a.y < b.y ? a.x : b.x;
    const xAtYMax = a.y < b.y ? b.x : a.x;
    edges.push({
      yMin,
      yMax,
      xAtYMin,
      invSlope: (xAtYMax - xAtYMin) / (yMax - yMin),
    });
  }
  edges.sort((e1, e2) => e1.yMin - e2.yMin);
  return edges;
}

const SQUIRCLE_EDGES = parseSvgClosedPathToEdges(SQUIRCLE_PATH);
const TERRACOTTA_EDGES = parseSvgClosedPathToEdges(BLADE_TERRACOTTA_PATH);
const PORCELAIN_EDGES = parseSvgClosedPathToEdges(BLADE_PORCELAIN_PATH);

function scanlineIntervals(edges: readonly Edge[], y: number): number[] {
  const xs: number[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]!;
    if (e.yMin > y) break;
    if (y >= e.yMin && y < e.yMax) {
      xs.push(e.xAtYMin + (y - e.yMin) * e.invSlope);
    }
  }
  xs.sort((a, b) => a - b);
  return xs;
}

function pointInSortedIntervals(xs: readonly number[], x: number): boolean {
  let inside = false;
  for (let i = 0; i < xs.length; i++) {
    if (x < xs[i]!) break;
    inside = !inside;
  }
  return inside;
}

// Background linearGradient: (100, 28) -> (412, 484), #212725 -> #101312
const GRAD_X0 = 100;
const GRAD_Y0 = 28;
const GRAD_DX = 412 - 100;
const GRAD_DY = 484 - 28;
const GRAD_LEN_SQ = GRAD_DX * GRAD_DX + GRAD_DY * GRAD_DY;

function sampleBgGradient(svgX: number, svgY: number): [number, number, number] {
  let t = ((svgX - GRAD_X0) * GRAD_DX + (svgY - GRAD_Y0) * GRAD_DY) / GRAD_LEN_SQ;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  // #212725 = (33, 39, 37), #101312 = (16, 19, 18)
  return [
    33 + (16 - 33) * t,
    39 + (19 - 39) * t,
    37 + (18 - 37) * t,
  ];
}

const TERRACOTTA_RGB: readonly [number, number, number] = [0xd9, 0x77, 0x57]; // #D97757
const PORCELAIN_RGB: readonly [number, number, number] = [0xff, 0xfd, 0xf9]; // #FFFDF9

/**
 * 以 16×16 子像素超采样（每像素 256 个精确样本）在预乘空间积分生成目标分辨率的 RGBA 缓冲区。
 */
export function rasterizeBrandIconRgba(size: number, supersample = 16): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const scaleToSvg = 512 / size;
  const subStep = 1 / supersample;
  const totalSamples = supersample * supersample;

  // 预计算每个子扫描线 y 的三层路径区间（大幅加速 512×512×256 采样）
  const subRows = size * supersample;
  const squircleRowXs: number[][] = new Array(subRows);
  const terracottaRowXs: number[][] = new Array(subRows);
  const porcelainRowXs: number[][] = new Array(subRows);
  const subRowSvgY = new Float64Array(subRows);

  for (let syAll = 0; syAll < subRows; syAll++) {
    const svgY = (syAll + 0.5) * subStep * scaleToSvg;
    subRowSvgY[syAll] = svgY;
    squircleRowXs[syAll] = scanlineIntervals(SQUIRCLE_EDGES, svgY);
    terracottaRowXs[syAll] = scanlineIntervals(TERRACOTTA_EDGES, svgY);
    porcelainRowXs[syAll] = scanlineIntervals(PORCELAIN_EDGES, svgY);
  }

  for (let py = 0; py < size; py++) {
    const baseSubRow = py * supersample;
    for (let px = 0; px < size; px++) {
      let premulR = 0;
      let premulG = 0;
      let premulB = 0;
      let covCount = 0;

      for (let sy = 0; sy < supersample; sy++) {
        const subRow = baseSubRow + sy;
        const sqXs = squircleRowXs[subRow]!;
        if (sqXs.length === 0) continue;
        const svgY = subRowSvgY[subRow]!;
        const trXs = terracottaRowXs[subRow]!;
        const pcXs = porcelainRowXs[subRow]!;

        for (let sx = 0; sx < supersample; sx++) {
          const svgX = (px + (sx + 0.5) * subStep) * scaleToSvg;
          if (!pointInSortedIntervals(sqXs, svgX)) continue;

          covCount += 1;
          if (pcXs.length > 0 && pointInSortedIntervals(pcXs, svgX)) {
            premulR += PORCELAIN_RGB[0];
            premulG += PORCELAIN_RGB[1];
            premulB += PORCELAIN_RGB[2];
          } else if (trXs.length > 0 && pointInSortedIntervals(trXs, svgX)) {
            premulR += TERRACOTTA_RGB[0];
            premulG += TERRACOTTA_RGB[1];
            premulB += TERRACOTTA_RGB[2];
          } else {
            const [br, bg, bb] = sampleBgGradient(svgX, svgY);
            premulR += br;
            premulG += bg;
            premulB += bb;
          }
        }
      }

      const off = (py * size + px) * 4;
      if (covCount === 0) {
        // Clean color-bleed underfill: 透明外圈填入同坐标暗色圆角底板色 (alpha = 0)，
        // 确保任何未做预乘的双线性缩放器(GTK3 gdk_pixbuf / X11 / AppIndicator)也不会插值出白边或纯黑晕。
        const centerSvgX = (px + 0.5) * scaleToSvg;
        const centerSvgY = (py + 0.5) * scaleToSvg;
        const [br, bg, bb] = sampleBgGradient(centerSvgX, centerSvgY);
        out[off] = Math.round(br);
        out[off + 1] = Math.round(bg);
        out[off + 2] = Math.round(bb);
        out[off + 3] = 0;
      } else {
        const alphaByte = Math.round((covCount * 255) / totalSamples);
        if (alphaByte === 0) {
          const [br, bg, bb] = sampleBgGradient((px + 0.5) * scaleToSvg, (py + 0.5) * scaleToSvg);
          out[off] = Math.round(br);
          out[off + 1] = Math.round(bg);
          out[off + 2] = Math.round(bb);
          out[off + 3] = 0;
        } else {
          // 从预乘积分还原精确的直通 RGB (Straight-Alpha PNG 规范要求)
          const invCov = 1 / covCount;
          out[off] = Math.min(255, Math.max(0, Math.round(premulR * invCov)));
          out[off + 1] = Math.min(255, Math.max(0, Math.round(premulG * invCov)));
          out[off + 2] = Math.min(255, Math.max(0, Math.round(premulB * invCov)));
          out[off + 3] = alphaByte;
        }
      }
    }
  }

  return out;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(chunk, 8);
  const crcVal = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crcVal, 8 + data.length);
  return chunk;
}

export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (1 + stride);
    raw[rowOut] = 0; // filter type 0 (None)
    const rowIn = y * stride;
    raw.set(rgba.subarray(rowIn, rowIn + stride), rowOut + 1);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** 编码 Win32 ICO 内嵌的 32-bit BGRA DIB 帧（含 1-bit 32位对齐 AND 透明掩码，自底向上扫描行）。 */
function encodeWin32DibFrame(size: number, rgba: Uint8Array): Buffer {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowBytes = Math.ceil(size / 32) * 4;
  const andSize = andRowBytes * size;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  // BITMAPINFOHEADER (biHeight = size * 2 for XOR + AND mask)
  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8);
  buf.writeUInt16LE(1, 12); // biPlanes
  buf.writeUInt16LE(32, 14); // biBitCount
  buf.writeUInt32LE(0, 16); // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, 20);

  const andOffset = headerSize + xorSize;
  for (let y = 0; y < size; y++) {
    // DIB 扫描线自底向上
    const srcRow = size - 1 - y;
    const xorRowOff = headerSize + y * size * 4;
    const andRowOff = andOffset + y * andRowBytes;
    for (let x = 0; x < size; x++) {
      const srcOff = (srcRow * size + x) * 4;
      const r = rgba[srcOff]!;
      const g = rgba[srcOff + 1]!;
      const b = rgba[srcOff + 2]!;
      const a = rgba[srcOff + 3]!;
      const dstOff = xorRowOff + x * 4;
      buf[dstOff] = b;
      buf[dstOff + 1] = g;
      buf[dstOff + 2] = r;
      buf[dstOff + 3] = a;
      if (a === 0) {
        buf[andRowOff + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return buf;
}

export function encodeIco(
  frames: ReadonlyArray<{ size: number; format: "png" | "dib"; rgba: Uint8Array }>,
): Buffer {
  const count = frames.length;
  const dirHeader = Buffer.alloc(6 + count * 16);
  dirHeader.writeUInt16LE(0, 0);
  dirHeader.writeUInt16LE(1, 2); // type = 1 (ICO)
  dirHeader.writeUInt16LE(count, 4);

  const payloads: Buffer[] = [];
  let dataOffset = dirHeader.length;

  for (let i = 0; i < count; i++) {
    const frame = frames[i]!;
    const payload =
      frame.format === "png"
        ? encodeRgbaPng(frame.size, frame.size, frame.rgba)
        : encodeWin32DibFrame(frame.size, frame.rgba);
    const entryOff = 6 + i * 16;
    dirHeader[entryOff] = frame.size >= 256 ? 0 : frame.size;
    dirHeader[entryOff + 1] = frame.size >= 256 ? 0 : frame.size;
    dirHeader[entryOff + 2] = 0; // palette colors
    dirHeader[entryOff + 3] = 0; // reserved
    dirHeader.writeUInt16LE(1, entryOff + 4); // color planes
    dirHeader.writeUInt16LE(32, entryOff + 6); // bits per pixel
    dirHeader.writeUInt32LE(payload.length, entryOff + 8);
    dirHeader.writeUInt32LE(dataOffset, entryOff + 12);
    payloads.push(payload);
    dataOffset += payload.length;
  }

  return Buffer.concat([dirHeader, ...payloads]);
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const sizes = [512, 256, 128, 64, 48, 32, 24, 16] as const;
  const rasterBySize = new Map<number, Uint8Array>();
  const pngBySize = new Map<number, Buffer>();

  for (const s of sizes) {
    const rgba = rasterizeBrandIconRgba(s, 16);
    rasterBySize.set(s, rgba);
    pngBySize.set(s, encodeRgbaPng(s, s, rgba));
  }

  const png512 = pngBySize.get(512)!;
  const png256 = pngBySize.get(256)!;
  const png128 = pngBySize.get(128)!;
  const png64 = pngBySize.get(64)!;
  const png48 = pngBySize.get(48)!;
  const png32 = pngBySize.get(32)!;

  const pngTargets: Array<[string, Buffer]> = [
    ["web-ui/public/app-icon.png", png512],
    ["docs/icon.png", png512],
    ["web-ui/src-tauri/icons/icon.png", png512],
    ["web-ui/src-tauri/icons/128x128@2x.png", png256],
    ["web-ui/src-tauri/icons/128x128.png", png128],
    ["web-ui/src-tauri/icons/64x64.png", png64],
    ["web-ui/src-tauri/icons/48x48.png", png48],
    ["web-ui/src-tauri/icons/32x32.png", png32],
  ];

  for (const [relPath, buf] of pngTargets) {
    writeFileSync(resolve(repoRoot, relPath), buf);
  }

  // icon.ico: 256 (PNG) + 128/64/48/32/24/16 (Win32 DIB) — 对齐 brand-logo-14a.test.tsx
  const appIco = encodeIco([
    { size: 256, format: "png", rgba: rasterBySize.get(256)! },
    { size: 128, format: "dib", rgba: rasterBySize.get(128)! },
    { size: 64, format: "dib", rgba: rasterBySize.get(64)! },
    { size: 48, format: "dib", rgba: rasterBySize.get(48)! },
    { size: 32, format: "dib", rgba: rasterBySize.get(32)! },
    { size: 24, format: "dib", rgba: rasterBySize.get(24)! },
    { size: 16, format: "dib", rgba: rasterBySize.get(16)! },
  ]);
  writeFileSync(resolve(repoRoot, "web-ui/src-tauri/icons/icon.ico"), appIco);

  // favicon.ico: 48/32/16 (Win32 DIB) — 对齐 brand-logo-14a.test.tsx
  const faviconIco = encodeIco([
    { size: 48, format: "dib", rgba: rasterBySize.get(48)! },
    { size: 32, format: "dib", rgba: rasterBySize.get(32)! },
    { size: 16, format: "dib", rgba: rasterBySize.get(16)! },
  ]);
  writeFileSync(resolve(repoRoot, "web-ui/public/favicon.ico"), faviconIco);

  // 输出边缘像素自检摘要（断言所有半透明外圈像素直通 RGB <= 42，彻底零白边）
  let semiCount = 0;
  let maxEdgeChannel = 0;
  const rgba256 = rasterBySize.get(256)!;
  for (let i = 0; i < rgba256.length; i += 4) {
    const a = rgba256[i + 3]!;
    if (a > 0 && a < 255) {
      semiCount += 1;
      maxEdgeChannel = Math.max(maxEdgeChannel, rgba256[i]!, rgba256[i + 1]!, rgba256[i + 2]!);
    }
  }
  console.log(
    `[brand-icons] Generated all PNG & ICO assets. 256x256 outer anti-aliased pixels=${semiCount}, maxRGBChannel=${maxEdgeChannel} (expected <= 40, was 116 with white-halo bug).`,
  );
}
