// web-ui/src-tauri/nsis/pack-payload.ts
//
// Build-time NSIS !finalize payload packer for RikkaHub Windows installer (RKPK v1).
// Appends a single Zstandard-compressed stream + 72-byte RkpkFooter (with SHA-256 digest)
// as a PE overlay to the lightweight NSIS installer shell.
//
// Binary layout is locked byte-for-byte with web-ui/src-tauri/nsis/ui-plugin/rkpk_format.h
// and verified by pc-server/scripts/installer-payload.test.ts.

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { resolve } from "node:path";

export const RKPK_MAGIC = "RIKKAHUB_RKPK_V1";
export const RKPK_FORMAT_VERSION = 1;
export const RKPK_FOOTER_SIZE = 72;
export const RKPK_ENTRY_HEADER_SIZE = 18;
export const RKPK_MAX_PATH_BYTES = 4096;
export const RKPK_DEFAULT_ZSTD_LEVEL = 19;
const MIN_PROD_BINARY_BYTES = 1024 * 1024; // 1 MB guard against empty stub executables

export interface ManifestItem {
  destRelPath: string;
  srcAbsPath: string;
}

export interface RkpkFooterInfo {
  compressedSize: number;
  uncompressedSize: number;
  fileCount: number;
  formatVersion: number;
  sha256: Uint8Array;
  sha256Hex: string;
  magic: string;
}

export interface BuildRkpkOptions {
  zstdLevel?: number;
  enforceProductionBinarySize?: boolean;
}

export interface BuildRkpkResult {
  overlay: Buffer;
  compressedStream: Buffer;
  footerBuffer: Buffer;
  footer: RkpkFooterInfo;
  orderedPaths: string[];
}

export interface UnpackedRkpkEntry {
  destRelPath: string;
  mtimeUnixMs: number;
  data: Uint8Array;
}

interface BunZstdApi {
  zstdCompressSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
  zstdDecompressSync(data: Uint8Array): Uint8Array;
}

function getBunZstd(): BunZstdApi {
  const bunGlobal = (globalThis as { Bun?: BunZstdApi }).Bun;
  if (!bunGlobal || typeof bunGlobal.zstdCompressSync !== "function") {
    throw new Error("pack-payload.ts requires the Bun runtime (Bun.zstdCompressSync)");
  }
  return bunGlobal;
}

/**
 * Normalizes path separators to '\' and rejects empty paths, control characters,
 * drive letters / NTFS alternate data streams (':'), rooted paths, and '..' traversal.
 */
export function normalizeDestRelPath(rawPath: string): string {
  if (!rawPath || rawPath.trim().length === 0) {
    throw new Error("RKPK manifest entry has empty destination path");
  }
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`RKPK destination path contains control character: ${JSON.stringify(rawPath)}`);
    }
  }
  if (rawPath.includes(":")) {
    throw new Error(`RKPK destination path must be relative without ':' drive/stream: ${rawPath}`);
  }
  if (rawPath.startsWith("\\") || rawPath.startsWith("/") || rawPath.endsWith("\\") || rawPath.endsWith("/")) {
    throw new Error(`RKPK destination path must not start or end with a slash: ${rawPath}`);
  }

  const normalized = rawPath.replaceAll("/", "\\");
  const segments = normalized.split("\\");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`RKPK destination path contains invalid segment '${seg}': ${rawPath}`);
    }
  }

  const utf8Bytes = Buffer.byteLength(normalized, "utf8");
  if (utf8Bytes < 1 || utf8Bytes > RKPK_MAX_PATH_BYTES) {
    throw new Error(`RKPK destination path UTF-8 length (${utf8Bytes}) out of range 1..${RKPK_MAX_PATH_BYTES}`);
  }
  return normalized;
}

export function parseManifestText(manifestContent: string): ManifestItem[] {
  const clean = manifestContent.startsWith("\uFEFF") ? manifestContent.slice(1) : manifestContent;
  const lines = clean.split(/\r?\n/);
  const items: ManifestItem[] = [];
  const seenLower = new Set<string>();

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (line.trim().length === 0) continue;

    const parts = line.split("\t");
    if (parts.length !== 2) {
      throw new Error(`Invalid RKPK manifest line ${idx + 1} (expected '<destRelPath>\\t<srcAbsPath>'): ${line}`);
    }

    const destRelPath = normalizeDestRelPath(parts[0]!);
    const srcAbsPath = parts[1]!.trim();
    if (!srcAbsPath) {
      throw new Error(`Empty source path on RKPK manifest line ${idx + 1} for '${destRelPath}'`);
    }

    const lowerKey = destRelPath.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Duplicate destination path in RKPK manifest (case-insensitive): ${destRelPath}`);
    }
    seenLower.add(lowerKey);
    items.push({ destRelPath, srcAbsPath });
  }

  if (items.length === 0) {
    throw new Error("RKPK manifest contains zero files");
  }
  return items;
}

function classifySortBucket(destRelPath: string): number {
  const lower = destRelPath.replaceAll("/", "\\").toLowerCase();
  if (lower.startsWith("icons\\")) return 0;
  if (lower.startsWith("web-ui\\build\\client\\")) return 1;
  if (lower.startsWith("fonts\\")) return 2;
  if (lower === "rikkahub.exe") return 4;
  if (lower === "rikkahub-server.exe") return 5;
  return 3;
}

/**
 * Groups similar file types adjacently to maximize Zstandard window locality while extracting
 * UI assets first and large PE binaries last.
 */
export function sortManifestItems(items: readonly ManifestItem[]): ManifestItem[] {
  const normalized = items.map((item) => ({
    destRelPath: normalizeDestRelPath(item.destRelPath),
    srcAbsPath: item.srcAbsPath,
  }));
  return normalized.sort((a, b) => {
    const ba = classifySortBucket(a.destRelPath);
    const bb = classifySortBucket(b.destRelPath);
    if (ba !== bb) return ba - bb;
    return a.destRelPath < b.destRelPath ? -1 : a.destRelPath > b.destRelPath ? 1 : 0;
  });
}

export function resolveZstdLevel(rawEnv: string | undefined = process.env.RIKKAHUB_INSTALLER_ZSTD_LEVEL): number {
  if (rawEnv === undefined || rawEnv.trim() === "") {
    return RKPK_DEFAULT_ZSTD_LEVEL;
  }
  const parsed = Number(rawEnv.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 22) {
    throw new Error(`Invalid RIKKAHUB_INSTALLER_ZSTD_LEVEL='${rawEnv}' (must be an integer 1..22)`);
  }
  return parsed;
}

export function encodeRkpkFooter(info: {
  compressedSize: number;
  uncompressedSize: number;
  fileCount: number;
  sha256: Uint8Array;
}): Buffer {
  if (info.sha256.byteLength !== 32) {
    throw new Error(`Invalid SHA-256 digest length: ${info.sha256.byteLength}`);
  }
  const footer = Buffer.alloc(RKPK_FOOTER_SIZE);
  footer.writeBigUInt64LE(BigInt(info.compressedSize), 0);
  footer.writeBigUInt64LE(BigInt(info.uncompressedSize), 8);
  footer.writeUInt32LE(info.fileCount >>> 0, 16);
  footer.writeUInt32LE(RKPK_FORMAT_VERSION, 20);
  Buffer.from(info.sha256).copy(footer, 24);
  footer.write(RKPK_MAGIC, 56, RKPK_MAGIC.length, "ascii");
  return footer;
}

export function parseRkpkFooter(containerOrFooter: Uint8Array): RkpkFooterInfo {
  if (containerOrFooter.byteLength < RKPK_FOOTER_SIZE) {
    throw new Error(`Buffer too small for RkpkFooter (${containerOrFooter.byteLength} < ${RKPK_FOOTER_SIZE})`);
  }
  const view = Buffer.from(
    containerOrFooter.buffer,
    containerOrFooter.byteOffset + containerOrFooter.byteLength - RKPK_FOOTER_SIZE,
    RKPK_FOOTER_SIZE,
  );

  const magic = view.subarray(56, 72).toString("ascii");
  if (magic !== RKPK_MAGIC) {
    throw new Error(`Invalid RKPK magic: ${JSON.stringify(magic)}`);
  }

  const formatVersion = view.readUInt32LE(20);
  if (formatVersion !== RKPK_FORMAT_VERSION) {
    throw new Error(`Unsupported RKPK format version: ${formatVersion}`);
  }

  const compressedSize = Number(view.readBigUInt64LE(0));
  const uncompressedSize = Number(view.readBigUInt64LE(8));
  const fileCount = view.readUInt32LE(16);
  const sha256 = new Uint8Array(view.subarray(24, 56));
  const sha256Hex = Buffer.from(sha256).toString("hex");

  return {
    compressedSize,
    uncompressedSize,
    fileCount,
    formatVersion,
    sha256,
    sha256Hex,
    magic,
  };
}

export function buildRkpkOverlayFromFiles(
  items: readonly ManifestItem[],
  options: BuildRkpkOptions = {},
): BuildRkpkResult {
  if (items.length === 0) {
    throw new Error("Cannot build RKPK payload from empty item list");
  }

  const zstdLevel = options.zstdLevel ?? resolveZstdLevel();
  const enforceBinarySize = options.enforceProductionBinarySize ?? true;
  const ordered = sortManifestItems(items);

  interface PreparedFile {
    destRelPath: string;
    pathBytes: Buffer;
    dataBytes: Buffer;
    mtimeUnixMs: bigint;
  }

  const prepared: PreparedFile[] = [];
  const seenLower = new Set<string>();
  let totalUncompressed = 0;

  for (const item of ordered) {
    const destRelPath = normalizeDestRelPath(item.destRelPath);
    const lower = destRelPath.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate destination path in RKPK item list: ${destRelPath}`);
    }
    seenLower.add(lower);

    const resolvedSrc = resolve(item.srcAbsPath);
    if (!existsSync(resolvedSrc)) {
      throw new Error(`RKPK source file does not exist for '${destRelPath}': ${resolvedSrc}`);
    }
    const st = statSync(resolvedSrc);
    if (!st.isFile()) {
      throw new Error(`RKPK source path is not a regular file for '${destRelPath}': ${resolvedSrc}`);
    }
    if (enforceBinarySize && (lower === "rikkahub.exe" || lower === "rikkahub-server.exe")) {
      if (st.size < MIN_PROD_BINARY_BYTES) {
        throw new Error(
          `Refusing to pack stub binary '${destRelPath}' (${st.size} bytes < ${MIN_PROD_BINARY_BYTES} bytes)`,
        );
      }
    }

    const pathBytes = Buffer.from(destRelPath, "utf8");
    const dataBytes = readFileSync(resolvedSrc);
    const mtimeUnixMs = BigInt(Math.trunc(st.mtimeMs));

    totalUncompressed += RKPK_ENTRY_HEADER_SIZE + pathBytes.byteLength + dataBytes.byteLength;
    prepared.push({ destRelPath, pathBytes, dataBytes, mtimeUnixMs });
  }

  const rawStream = Buffer.allocUnsafe(totalUncompressed);
  let cursor = 0;
  for (const entry of prepared) {
    rawStream.writeUInt16LE(entry.pathBytes.byteLength, cursor);
    rawStream.writeBigUInt64LE(BigInt(entry.dataBytes.byteLength), cursor + 2);
    rawStream.writeBigInt64LE(entry.mtimeUnixMs, cursor + 10);
    cursor += RKPK_ENTRY_HEADER_SIZE;

    entry.pathBytes.copy(rawStream, cursor);
    cursor += entry.pathBytes.byteLength;

    entry.dataBytes.copy(rawStream, cursor);
    cursor += entry.dataBytes.byteLength;
  }

  if (cursor !== totalUncompressed) {
    throw new Error(`Internal RKPK stream cursor mismatch (${cursor} !== ${totalUncompressed})`);
  }

  const compressedU8 = getBunZstd().zstdCompressSync(rawStream, { level: zstdLevel });
  const compressedStream = Buffer.from(
    compressedU8.buffer,
    compressedU8.byteOffset,
    compressedU8.byteLength,
  );
  const sha256Buf = createHash("sha256").update(compressedStream).digest();
  const sha256 = new Uint8Array(sha256Buf);

  const footerBuffer = encodeRkpkFooter({
    compressedSize: compressedStream.byteLength,
    uncompressedSize: totalUncompressed,
    fileCount: prepared.length,
    sha256,
  });

  const overlay = Buffer.concat([compressedStream, footerBuffer]);
  const footer = parseRkpkFooter(footerBuffer);

  return {
    overlay,
    compressedStream,
    footerBuffer,
    footer,
    orderedPaths: prepared.map((p) => p.destRelPath),
  };
}

/**
 * Reference RKPK v1 decoder used by unit tests to verify round-trip parity,
 * PE overlay slicing, and SHA-256 tamper detection against the C++ implementation.
 */
export function unpackRkpkOverlay(containerBytes: Uint8Array): UnpackedRkpkEntry[] {
  const footer = parseRkpkFooter(containerBytes);
  const payloadEnd = containerBytes.byteLength - RKPK_FOOTER_SIZE;
  if (footer.compressedSize <= 0 || footer.compressedSize > payloadEnd) {
    throw new Error(
      `Invalid RKPK compressedSize (${footer.compressedSize}) for container length ${containerBytes.byteLength}`,
    );
  }

  const payloadStart = payloadEnd - footer.compressedSize;
  const compressedSlice = containerBytes.subarray(payloadStart, payloadEnd);

  const actualShaHex = createHash("sha256").update(compressedSlice).digest("hex");
  if (actualShaHex !== footer.sha256Hex) {
    throw new Error(`RKPK SHA-256 mismatch: expected ${footer.sha256Hex}, got ${actualShaHex}`);
  }

  const decompressedU8 = getBunZstd().zstdDecompressSync(compressedSlice);
  if (decompressedU8.byteLength !== footer.uncompressedSize) {
    throw new Error(
      `RKPK uncompressed size mismatch: expected ${footer.uncompressedSize}, got ${decompressedU8.byteLength}`,
    );
  }

  const view = Buffer.from(
    decompressedU8.buffer,
    decompressedU8.byteOffset,
    decompressedU8.byteLength,
  );

  const entries: UnpackedRkpkEntry[] = [];
  let offset = 0;
  for (let i = 0; i < footer.fileCount; i++) {
    if (offset + RKPK_ENTRY_HEADER_SIZE > view.byteLength) {
      throw new Error(`Truncated RKPK entry header at index ${i}`);
    }
    const pathLen = view.readUInt16LE(offset);
    const fileSize = Number(view.readBigUInt64LE(offset + 2));
    const mtimeUnixMs = Number(view.readBigInt64LE(offset + 10));
    offset += RKPK_ENTRY_HEADER_SIZE;

    if (pathLen < 1 || pathLen > RKPK_MAX_PATH_BYTES || offset + pathLen > view.byteLength) {
      throw new Error(`Invalid RKPK pathLen (${pathLen}) at index ${i}`);
    }
    const rawPath = view.subarray(offset, offset + pathLen).toString("utf8");
    const destRelPath = normalizeDestRelPath(rawPath);
    offset += pathLen;

    if (fileSize < 0 || offset + fileSize > view.byteLength) {
      throw new Error(`Truncated RKPK file payload for '${destRelPath}' at index ${i}`);
    }
    const data = new Uint8Array(view.subarray(offset, offset + fileSize));
    offset += fileSize;

    entries.push({ destRelPath, mtimeUnixMs, data });
  }

  if (offset !== view.byteLength) {
    throw new Error(`Trailing unparsed bytes in RKPK stream (${view.byteLength - offset} bytes remaining)`);
  }
  return entries;
}

export function appendRkpkPayloadToInstaller(
  exePath: string,
  manifestPath: string,
  options: BuildRkpkOptions = {},
): RkpkFooterInfo {
  const t0 = performance.now();
  try {
    if (!existsSync(exePath)) {
      throw new Error(`Target NSIS executable does not exist: ${exePath}`);
    }
    const exeStat = statSync(exePath);
    if (!exeStat.isFile() || exeStat.size <= 0) {
      throw new Error(`Target NSIS executable is empty or invalid: ${exePath}`);
    }
    if (!existsSync(manifestPath)) {
      throw new Error(`RKPK manifest file does not exist: ${manifestPath}`);
    }

    const manifestText = readFileSync(manifestPath, "utf8");
    const items = parseManifestText(manifestText);
    const zstdLevel = options.zstdLevel ?? resolveZstdLevel();
    const built = buildRkpkOverlayFromFiles(items, { ...options, zstdLevel });

    const fd = openSync(exePath, "a");
    try {
      writeSync(fd, built.compressedStream);
      writeSync(fd, built.footerBuffer);
    } finally {
      closeSync(fd);
    }

    const elapsedMs = Math.round(performance.now() - t0);
    const rawMb = (built.footer.uncompressedSize / (1024 * 1024)).toFixed(2);
    const compMb = (built.footer.compressedSize / (1024 * 1024)).toFixed(2);
    console.log(
      `[rkpk] Appended ${built.footer.fileCount} files (${rawMb} MB -> ${compMb} MB, zstd-${zstdLevel}, sha256=${built.footer.sha256Hex.slice(0, 12)}...) to ${exePath} in ${elapsedMs}ms`,
    );
    return built.footer;
  } finally {
    // Always remove the makensis !tempfile manifest (never use compile-time !delfile in NSIS).
    rmSync(manifestPath, { force: true });
  }
}

if (import.meta.main) {
  const [exePath, manifestPath] = process.argv.slice(2);
  if (!exePath || !manifestPath) {
    console.error("Usage: bun pack-payload.ts <nsisOutputExePath> <manifestTempFilePath>");
    process.exit(1);
  }
  appendRkpkPayloadToInstaller(exePath, manifestPath);
}
