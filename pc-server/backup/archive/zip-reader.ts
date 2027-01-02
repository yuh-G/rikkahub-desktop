// backup/archive/zip-reader.ts — Bun 原生中央目录随机访问 + 流式 CRC32 强校验解包器
//
// 核心能力（第四章 §4.1）：
//   1. 中央目录随机定位（32-bit 与 Zip64 双支持）：打开归档仅读取尾部 EOCD + Central Directory（几十 KB），
//      按需选择性解包 —— 当 `effectiveFiles === false` 时 0 磁盘 IO 直接跳过数 GB 媒体块；
//   2. 逐块硬件 `Bun.hash.crc32` 校验 + 解压炸弹硬上限：所有内存读取与流式落盘均严验解压字节数与 CRC32，
//      任何位翻转、截断或谎报长度立即抛 `ArchiveCorruptError` 并清理半成品文件；
//   3. 严格安全防线：自动拒绝同名重复条目（对齐 Android `Duplicate backup entry`）、符号链接条目与路径穿越。

import { once } from "node:events";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { createInflateRaw, inflateRawSync } from "node:zlib";
import {
  ArchivePathError,
  isZipEntrySymlink,
  normalizeArchiveEntryPath,
  resolveSafeExtractPath,
} from "./path-safety";

const LOC_SIG = 0x04034b50;
const CEN_SIG = 0x02014b50;
const EOCD64_SIG = 0x06064b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD_SIG = 0x06054b50;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
/** EOCD 定长 22 字节 + 最大注释 65535 字节 + Zip64 Locator 20 字节 */
export const EOCD_MAX_TAIL_WINDOW = 22 + 65535 + 20;
const STREAM_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_BUFFER_READ_BYTES = 256 * 1024 * 1024;

export class ArchiveCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveCorruptError";
  }
}

/**
 * 尾块探针专用信号：当 Zip64 EOCD 记录位于初始尾块切片之外且当前无随机 `readSlice` 句柄时抛出，
 * 供本地 `File.slice` / 远端 HTTP `Range` 按 `eocd64Offset` 补读 56 字节后再定位中央目录。
 */
export class Zip64EocdOutOfTailError extends Error {
  readonly offset: number;
  readonly length: number;

  constructor(offset: number, length = 56) {
    super(`Zip64 EOCD record at offset ${offset} is outside the current tail slice`);
    this.name = "Zip64EocdOutOfTailError";
    this.offset = offset;
    this.length = length;
  }
}

export interface ZipArchiveEntry {
  /** 归一化后的正斜杠相对路径 */
  name: string;
  /** 0 = STORE, 8 = DEFLATE */
  compression: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  flags: number;
  unixMode: number;
}

export interface LocatedCentralDirectory {
  entryCount: number;
  centralDirSize: number;
  centralDirOffset: number;
  isZip64: boolean;
}

/**
 * 在文件尾窗口 Buffer 中逆向定位 EOCD（及可选 Zip64 Locator）。
 * 优先匹配 `commentLen` 与文件末尾精确闭合的 EOCD，防止注释文本内巧合出现 `PK\x05\x06` 假签名。
 */
export function locateEocdInTail(
  tail: Uint8Array,
  tailStartOffset: number,
  readSlice?: (offset: number, length: number) => Uint8Array,
): LocatedCentralDirectory {
  const buf = Buffer.isBuffer(tail) ? tail : Buffer.from(tail.buffer, tail.byteOffset, tail.byteLength);
  if (buf.length < 22) {
    throw new ArchiveCorruptError("Archive is too small to be a valid ZIP file");
  }
  let eocdInTail = -1;
  let fallbackEocd = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      if (fallbackEocd < 0) fallbackEocd = i;
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdInTail = i;
        break;
      }
    }
  }
  if (eocdInTail < 0) eocdInTail = fallbackEocd;
  if (eocdInTail < 0) {
    throw new ArchiveCorruptError("Invalid ZIP archive: End of Central Directory (EOCD) signature not found");
  }

  let entryCount: number = buf.readUInt16LE(eocdInTail + 10);
  let centralDirSize: number = buf.readUInt32LE(eocdInTail + 12);
  let centralDirOffset: number = buf.readUInt32LE(eocdInTail + 16);
  let isZip64 = false;

  const hasZip64Placeholder =
    entryCount === UINT16_MAX ||
    centralDirSize === UINT32_MAX ||
    centralDirOffset === UINT32_MAX;

  const locatorPosInTail = eocdInTail - 20;
  let locatorBuf: Buffer | null = null;
  if (locatorPosInTail >= 0) {
    const candidate = buf.subarray(locatorPosInTail, locatorPosInTail + 20);
    if (candidate.readUInt32LE(0) === EOCD64_LOCATOR_SIG) {
      locatorBuf = candidate;
    }
  } else if (hasZip64Placeholder) {
    const absLocatorOffset = tailStartOffset + eocdInTail - 20;
    if (absLocatorOffset >= 0) {
      if (readSlice) {
        const fetched = readSlice(absLocatorOffset, 20);
        const b = Buffer.from(fetched.buffer, fetched.byteOffset, fetched.byteLength);
        if (b.length === 20 && b.readUInt32LE(0) === EOCD64_LOCATOR_SIG) {
          locatorBuf = b;
        }
      } else {
        throw new Zip64EocdOutOfTailError(absLocatorOffset, 20);
      }
    }
  }

  if (hasZip64Placeholder || locatorBuf) {
    if (!locatorBuf) {
      throw new ArchiveCorruptError("Invalid Zip64 archive: Zip64 EOCD Locator missing");
    }
    const eocd64Offset = Number(locatorBuf.readBigUInt64LE(8));
    let eocd64Buf: Buffer | null = null;
    const relInTail = eocd64Offset - tailStartOffset;
    if (relInTail >= 0 && relInTail + 56 <= buf.length) {
      eocd64Buf = buf.subarray(relInTail, relInTail + 56);
    } else if (readSlice) {
      const fetched = readSlice(eocd64Offset, 56);
      eocd64Buf = Buffer.from(fetched.buffer, fetched.byteOffset, fetched.byteLength);
    } else if (hasZip64Placeholder && eocd64Offset >= 0) {
      throw new Zip64EocdOutOfTailError(eocd64Offset, 56);
    }
    if (!eocd64Buf || eocd64Buf.length < 56 || eocd64Buf.readUInt32LE(0) !== EOCD64_SIG) {
      if (hasZip64Placeholder) {
        throw new ArchiveCorruptError("Invalid Zip64 archive: Zip64 EOCD record missing or outside tail slice");
      }
    } else {
      entryCount = Number(eocd64Buf.readBigUInt64LE(32));
      centralDirSize = Number(eocd64Buf.readBigUInt64LE(40));
      centralDirOffset = Number(eocd64Buf.readBigUInt64LE(48));
      isZip64 = true;
    }
  }

  return { entryCount, centralDirSize, centralDirOffset, isZip64 };
}

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
let gb18030FallbackDecoder: TextDecoder | null | undefined;

function getLegacyCjkDecoder(): TextDecoder | null {
  if (gb18030FallbackDecoder !== undefined) return gb18030FallbackDecoder;
  try {
    gb18030FallbackDecoder = new TextDecoder("gb18030");
  } catch {
    gb18030FallbackDecoder = null;
  }
  return gb18030FallbackDecoder;
}

function decodeZipEntryFileName(
  nameBytes: Buffer,
  extraBytes: Buffer,
  flags: number,
): string {
  // 优先解析 Info-ZIP 0x7075 Unicode Path Extra Field（若存在且 CRC32 与原始名匹配）
  if (extraBytes.length >= 9) {
    let ep = 0;
    while (ep + 4 <= extraBytes.length) {
      const fieldId = extraBytes.readUInt16LE(ep);
      const fieldSize = extraBytes.readUInt16LE(ep + 2);
      const fieldEnd = ep + 4 + fieldSize;
      if (fieldEnd > extraBytes.length) break;
      if (fieldId === 0x7075 && fieldSize >= 5 && extraBytes[ep + 4] === 1) {
        const expectedNameCrc = extraBytes.readUInt32LE(ep + 5) >>> 0;
        const actualNameCrc = nameBytes.length > 0 ? (Bun.hash.crc32(nameBytes) >>> 0) : 0;
        if (expectedNameCrc === actualNameCrc) {
          return extraBytes.subarray(ep + 9, fieldEnd).toString("utf8");
        }
      }
      ep = fieldEnd;
    }
  }

  if ((flags & 0x0800) !== 0) {
    return nameBytes.toString("utf8");
  }

  try {
    return utf8FatalDecoder.decode(nameBytes);
  } catch {
    const legacyDecoder = getLegacyCjkDecoder();
    if (legacyDecoder) {
      return legacyDecoder.decode(nameBytes);
    }
    return nameBytes.toString("utf8");
  }
}

const MAX_CENTRAL_DIRECTORY_BYTES = 256 * 1024 * 1024;

/**
 * 解析中央目录字节块，校验路径合法性、符号链接与同名重复条目。
 */
export function parseCentralDirectoryEntries(
  cdBytes: Uint8Array,
  expectedEntryCount: number,
): ZipArchiveEntry[] {
  const cd = Buffer.isBuffer(cdBytes)
    ? cdBytes
    : Buffer.from(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
  const entries: ZipArchiveEntry[] = [];
  const seenNames = new Set<string>();
  let off = 0;

  for (let i = 0; i < expectedEntryCount; i += 1) {
    if (off + 46 > cd.length) {
      throw new ArchiveCorruptError(`Truncated ZIP Central Directory at record ${i}/${expectedEntryCount}`);
    }
    if (cd.readUInt32LE(off) !== CEN_SIG) {
      throw new ArchiveCorruptError(`Invalid Central Directory record signature at index ${i}`);
    }
    const madeBy = cd.readUInt16LE(off + 4);
    const flags = cd.readUInt16LE(off + 8);
    const compression = cd.readUInt16LE(off + 10);
    const crc32 = cd.readUInt32LE(off + 16) >>> 0;
    let compressedSize: number = cd.readUInt32LE(off + 20);
    let uncompressedSize: number = cd.readUInt32LE(off + 24);
    const nameLen = cd.readUInt16LE(off + 28);
    const extraLen = cd.readUInt16LE(off + 30);
    const commentLen = cd.readUInt16LE(off + 32);
    const externalAttributes = cd.readUInt32LE(off + 38);
    let localHeaderOffset: number = cd.readUInt32LE(off + 42);

    const recordEnd = off + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cd.length) {
      throw new ArchiveCorruptError(`Central Directory record ${i} overflows directory bounds`);
    }

    const nameBytes = cd.subarray(off + 46, off + 46 + nameLen);
    const extraBytes = cd.subarray(off + 46 + nameLen, off + 46 + nameLen + extraLen);
    const rawName = decodeZipEntryFileName(nameBytes, extraBytes, flags);
    const needUncomp64 = uncompressedSize === UINT32_MAX;
    const needComp64 = compressedSize === UINT32_MAX;
    const needOffset64 = localHeaderOffset === UINT32_MAX;

    if (needUncomp64 || needComp64 || needOffset64) {
      let ep = off + 46 + nameLen;
      const epEnd = ep + extraLen;
      let resolved64 = false;
      while (ep + 4 <= epEnd) {
        const fieldId = cd.readUInt16LE(ep);
        const fieldSize = cd.readUInt16LE(ep + 2);
        const fieldDataEnd = ep + 4 + fieldSize;
        if (fieldDataEnd > epEnd) break;
        if (fieldId === 0x0001) {
          let fp = ep + 4;
          const requiredBytes = (needUncomp64 ? 8 : 0) + (needComp64 ? 8 : 0) + (needOffset64 ? 8 : 0);
          if (fp + requiredBytes > fieldDataEnd) {
            throw new ArchiveCorruptError(`Truncated Zip64 extra field on entry '${rawName}'`);
          }
          if (needUncomp64) {
            uncompressedSize = Number(cd.readBigUInt64LE(fp));
            fp += 8;
          }
          if (needComp64) {
            compressedSize = Number(cd.readBigUInt64LE(fp));
            fp += 8;
          }
          if (needOffset64) {
            localHeaderOffset = Number(cd.readBigUInt64LE(fp));
          }
          resolved64 = true;
          break;
        }
        ep = fieldDataEnd;
      }
      if (!resolved64) {
        throw new ArchiveCorruptError(`Missing 0x0001 Zip64 extra field on entry '${rawName}'`);
      }
    }

    off = recordEnd;
    if (!rawName || rawName.endsWith("/") || rawName.endsWith("\\")) {
      continue;
    }

    const hostOs = madeBy >> 8;
    const unixMode = hostOs === 3 || hostOs === 19 ? (externalAttributes >>> 16) : 0;
    if (isZipEntrySymlink(unixMode)) {
      throw new ArchivePathError(`Symbolic link entries are forbidden in backup archives: ${rawName}`);
    }

    const normalizedName = normalizeArchiveEntryPath(rawName, { allowBackslash: true });
    if (seenNames.has(normalizedName)) {
      throw new ArchiveCorruptError(`Duplicate backup entry: ${normalizedName}`);
    }
    seenNames.add(normalizedName);

    entries.push({
      name: normalizedName,
      compression,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      flags,
      unixMode,
    });
  }

  return entries;
}

/**
 * 从覆盖 `[entry.localHeaderOffset, dataEnd]` 的原始内存切片中校验并提取单个小型文本条目（如 `pc-backup.json`）。
 * - 若切片尚未完整覆盖该条目的 Local Header + 压缩载荷，返回 `{ status: "incomplete", requiredLength }`；
 * - 若条目损坏/加密/CRC 失配，返回 `{ status: "invalid" }`（不阻断预检回退）；
 * - 成功解压并通过 CRC32 校验后返回 `{ status: "ok", text }`。
 */
export function tryExtractEntryTextFromRawSlice(
  entry: ZipArchiveEntry,
  sliceBytes: Uint8Array,
  sliceStartOffset: number,
  maxUncompressedBytes = 64 * 1024 * 1024,
):
  | { status: "ok"; text: string }
  | { status: "incomplete"; requiredOffset: number; requiredLength: number }
  | { status: "invalid" } {
  if ((entry.flags & 0x0001) !== 0) return { status: "invalid" };
  if (entry.compression !== 0 && entry.compression !== 8) return { status: "invalid" };
  if (entry.uncompressedSize > maxUncompressedBytes) return { status: "invalid" };

  const buf = Buffer.isBuffer(sliceBytes)
    ? sliceBytes
    : Buffer.from(sliceBytes.buffer, sliceBytes.byteOffset, sliceBytes.byteLength);
  const relHeader = entry.localHeaderOffset - sliceStartOffset;
  if (relHeader < 0 || relHeader + 30 > buf.length) {
    const guessLen = 30 + Buffer.byteLength(entry.name, "utf8") + 64 + entry.compressedSize;
    return {
      status: "incomplete",
      requiredOffset: entry.localHeaderOffset,
      requiredLength: guessLen,
    };
  }
  if (buf.readUInt32LE(relHeader) !== LOC_SIG) {
    return { status: "invalid" };
  }
  const localNameLen = buf.readUInt16LE(relHeader + 26);
  const localExtraLen = buf.readUInt16LE(relHeader + 28);
  const exactTotalLen = 30 + localNameLen + localExtraLen + entry.compressedSize;
  if (relHeader + exactTotalLen > buf.length) {
    return {
      status: "incomplete",
      requiredOffset: entry.localHeaderOffset,
      requiredLength: exactTotalLen,
    };
  }

  const rawPayload = buf.subarray(
    relHeader + 30 + localNameLen + localExtraLen,
    relHeader + exactTotalLen,
  );
  let output: Buffer;
  if (entry.compression === 0) {
    output = rawPayload;
  } else {
    try {
      output =
        entry.uncompressedSize === 0 && rawPayload.length === 0
          ? Buffer.alloc(0)
          : inflateRawSync(rawPayload, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } catch {
      return { status: "invalid" };
    }
  }

  if (output.length !== entry.uncompressedSize) return { status: "invalid" };
  const actualCrc = output.length > 0 ? (Bun.hash.crc32(output) >>> 0) : 0;
  if (actualCrc !== (entry.crc32 >>> 0)) return { status: "invalid" };
  return { status: "ok", text: output.toString("utf8") };
}

function writeAllSync(fd: number, buf: Uint8Array, position: number): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset, position + offset);
    if (written <= 0) {
      throw new Error(`Failed to write extracted file bytes at position ${position + offset}`);
    }
    offset += written;
  }
}

export class ZipReader {
  private fd: number | null;
  private readonly fileSize: number;
  private readonly entryList: ZipArchiveEntry[];
  private readonly byName = new Map<string, ZipArchiveEntry>();
  readonly isZip64: boolean;

  constructor(zipPath: string) {
    const fd = openSync(zipPath, "r");
    this.fd = fd;
    try {
      this.fileSize = fstatSync(fd).size;
      if (this.fileSize < 22) {
        throw new ArchiveCorruptError("Archive is smaller than minimum 22-byte ZIP header");
      }
      const tailLen = Math.min(this.fileSize, EOCD_MAX_TAIL_WINDOW);
      const tailStart = this.fileSize - tailLen;
      const tail = this.readExactAt(tailStart, tailLen);
      const located = locateEocdInTail(tail, tailStart, (off, len) => this.readExactAt(off, len));
      this.isZip64 = located.isZip64;

      if (
        located.centralDirOffset < 0 ||
        located.centralDirSize < 0 ||
        located.centralDirOffset + located.centralDirSize > this.fileSize
      ) {
        throw new ArchiveCorruptError("ZIP Central Directory offset/size exceeds file bounds");
      }
      if (located.centralDirSize > MAX_CENTRAL_DIRECTORY_BYTES) {
        throw new ArchiveCorruptError(
          `ZIP Central Directory size (${located.centralDirSize} bytes) exceeds 256 MiB safety limit`,
        );
      }

      const cdBytes = located.centralDirSize > 0
        ? this.readExactAt(located.centralDirOffset, located.centralDirSize)
        : Buffer.alloc(0);
      this.entryList = parseCentralDirectoryEntries(cdBytes, located.entryCount);
      for (const entry of this.entryList) {
        this.byName.set(entry.name, entry);
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private ensureFd(): number {
    if (this.fd === null) throw new Error("ZipReader is already closed");
    return this.fd;
  }

  private readExactAt(position: number, length: number): Buffer {
    const fd = this.ensureFd();
    if (position < 0 || position + length > this.fileSize) {
      throw new ArchiveCorruptError(`Out-of-bounds ZIP read (pos=${position}, len=${length}, size=${this.fileSize})`);
    }
    const buf = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const n = readSync(fd, buf, done, length - done, position + done);
      if (n <= 0) {
        throw new ArchiveCorruptError(`Unexpected EOF while reading ZIP at pos=${position + done}`);
      }
      done += n;
    }
    return buf;
  }

  entries(): readonly ZipArchiveEntry[] {
    return this.entryList;
  }

  entryNames(): string[] {
    return this.entryList.map((e) => e.name);
  }

  hasEntry(name: string): boolean {
    return this.byName.has(name);
  }

  getEntry(name: string): ZipArchiveEntry | undefined {
    return this.byName.get(name);
  }

  private resolveEntry(entryOrName: string | ZipArchiveEntry): ZipArchiveEntry {
    const entry = typeof entryOrName === "string" ? this.byName.get(entryOrName) : entryOrName;
    if (!entry) {
      throw new ArchiveCorruptError(`ZIP entry not found: ${String(entryOrName)}`);
    }
    if ((entry.flags & 0x0001) !== 0) {
      throw new ArchiveCorruptError(`Encrypted ZIP entries are not supported: ${entry.name}`);
    }
    if (entry.compression !== 0 && entry.compression !== 8) {
      throw new ArchiveCorruptError(
        `Unsupported ZIP compression method ${entry.compression} on entry '${entry.name}'`,
      );
    }
    return entry;
  }

  private resolvePayloadDataOffset(entry: ZipArchiveEntry): number {
    const localHeader = this.readExactAt(entry.localHeaderOffset, 30);
    if (localHeader.readUInt32LE(0) !== LOC_SIG) {
      throw new ArchiveCorruptError(`Invalid Local File Header signature on entry '${entry.name}'`);
    }
    const localNameLen = localHeader.readUInt16LE(26);
    const localExtraLen = localHeader.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + entry.compressedSize > this.fileSize) {
      throw new ArchiveCorruptError(`Compressed payload of '${entry.name}' exceeds archive file bounds`);
    }
    return dataOffset;
  }

  /**
   * 读取并校验单个小型元数据条目（如 `pc-backup.json`、`settings.json`、`AGENTS.md`）。
   * 完整执行解压上限拦截与 CRC32 校验。
   */
  readEntryBytes(
    entryOrName: string | ZipArchiveEntry,
    options?: { maxBytes?: number },
  ): Buffer {
    const entry = this.resolveEntry(entryOrName);
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BUFFER_READ_BYTES;
    if (entry.uncompressedSize > maxBytes) {
      throw new ArchiveCorruptError(
        `Entry '${entry.name}' (${entry.uncompressedSize} bytes) exceeds in-memory read limit (${maxBytes} bytes)`,
      );
    }
    const dataOffset = this.resolvePayloadDataOffset(entry);
    const raw = entry.compressedSize > 0
      ? this.readExactAt(dataOffset, entry.compressedSize)
      : Buffer.alloc(0);

    let output: Buffer;
    if (entry.compression === 0) {
      output = raw;
    } else {
      try {
        output = entry.uncompressedSize === 0 && raw.length === 0
          ? Buffer.alloc(0)
          : inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
      } catch (err) {
        throw new ArchiveCorruptError(
          `Decompression failed or exceeded declared size for '${entry.name}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (output.length !== entry.uncompressedSize) {
      throw new ArchiveCorruptError(
        `Uncompressed size mismatch on '${entry.name}': expected ${entry.uncompressedSize}, got ${output.length}`,
      );
    }
    const actualCrc = output.length > 0 ? (Bun.hash.crc32(output) >>> 0) : 0;
    if (actualCrc !== entry.crc32) {
      throw new ArchiveCorruptError(
        `CRC32 mismatch on '${entry.name}': expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}`,
      );
    }
    return output;
  }

  readEntryText(entryOrName: string | ZipArchiveEntry, options?: { maxBytes?: number }): string {
    return this.readEntryBytes(entryOrName, options).toString("utf8");
  }

  /**
   * 流式将条目提取至磁盘路径（恒定 ~512 KiB 峰值内存，逐块 `Bun.hash.crc32` 校验，损坏自动删残片）。
   */
  async extractEntryToFile(
    entryOrName: string | ZipArchiveEntry,
    destFilePath: string,
    options?: { onChunkBytes?: (bytes: number) => void },
  ): Promise<number> {
    const fd = this.ensureFd();
    const entry = this.resolveEntry(entryOrName);
    const dataOffset = this.resolvePayloadDataOffset(entry);
    mkdirSync(dirname(destFilePath), { recursive: true });
    const destFd = openSync(destFilePath, "w");
    let destClosed = false;

    try {
      let crc32 = 0;
      let written = 0;
      const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

      if (entry.compression === 0) {
        let remaining = entry.compressedSize;
        let pos = dataOffset;
        while (remaining > 0) {
          const toRead = Math.min(readBuf.length, remaining);
          const n = readSync(fd, readBuf, 0, toRead, pos);
          if (n <= 0) {
            throw new ArchiveCorruptError(`Unexpected EOF while extracting '${entry.name}'`);
          }
          pos += n;
          remaining -= n;
          const slice = n === readBuf.length ? readBuf : readBuf.subarray(0, n);
          if (written + n > entry.uncompressedSize) {
            throw new ArchiveCorruptError(`Extracted size exceeded declared uncompressedSize on '${entry.name}'`);
          }
          crc32 = Bun.hash.crc32(slice, crc32) >>> 0;
          writeAllSync(destFd, slice, written);
          written += n;
          options?.onChunkBytes?.(n);
        }
      } else if (entry.compressedSize > 0 || entry.uncompressedSize > 0) {
        const inflate = createInflateRaw({ chunkSize: STREAM_CHUNK_BYTES });
        let streamError: unknown = null;
        const endPromise = new Promise<void>((resolve, reject) => {
          inflate.on("data", (outChunk: Buffer) => {
            try {
              if (written + outChunk.length > entry.uncompressedSize) {
                throw new ArchiveCorruptError(
                  `ZIP bomb / size overflow detected on '${entry.name}' (> ${entry.uncompressedSize} bytes)`,
                );
              }
              crc32 = Bun.hash.crc32(outChunk, crc32) >>> 0;
              writeAllSync(destFd, outChunk, written);
              written += outChunk.length;
              options?.onChunkBytes?.(outChunk.length);
            } catch (err) {
              streamError = err;
              inflate.destroy(err as Error);
              reject(err);
            }
          });
          inflate.once("end", () => resolve());
          inflate.once("error", (err) => {
            if (!streamError) streamError = err;
            reject(streamError);
          });
        });
        endPromise.catch(() => {});

        let remaining = entry.compressedSize;
        let pos = dataOffset;
        try {
          while (remaining > 0) {
            if (streamError) throw streamError;
            const toRead = Math.min(readBuf.length, remaining);
            const n = readSync(fd, readBuf, 0, toRead, pos);
            if (n <= 0) {
              throw new ArchiveCorruptError(`Unexpected EOF while inflating '${entry.name}'`);
            }
            pos += n;
            remaining -= n;
            const copy = Buffer.from(readBuf.subarray(0, n));
            if (!inflate.write(copy)) {
              await once(inflate, "drain");
            }
          }
          if (streamError) throw streamError;
          inflate.end();
          await endPromise;
        } finally {
          if (!inflate.destroyed) inflate.destroy();
        }
      }

      if (written !== entry.uncompressedSize) {
        throw new ArchiveCorruptError(
          `Uncompressed size mismatch on '${entry.name}': expected ${entry.uncompressedSize}, got ${written}`,
        );
      }
      if ((crc32 >>> 0) !== entry.crc32) {
        throw new ArchiveCorruptError(
          `CRC32 mismatch on '${entry.name}': expected 0x${entry.crc32.toString(16)}, got 0x${(crc32 >>> 0).toString(16)}`,
        );
      }

      closeSync(destFd);
      destClosed = true;
      return written;
    } catch (err) {
      if (!destClosed) {
        try { closeSync(destFd); } catch { /* ignore */ }
      }
      try {
        if (existsSync(destFilePath)) rmSync(destFilePath, { force: true });
      } catch { /* ignore */ }
      if (err instanceof ArchiveCorruptError || err instanceof ArchivePathError) {
        throw err;
      }
      throw new ArchiveCorruptError(
        `Failed to extract '${entry.name}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 按谓词选择性提取归档条目至 `targetRoot`（中央目录直跳：未命中 `filter` 的大文件 0 磁盘 IO）。
   */
  async extractMatchingToDirectory(
    targetRoot: string,
    options?: {
      filter?: (entry: ZipArchiveEntry) => boolean;
      sanitizeWindowsReserved?: boolean;
      onProgress?: (extractedBytes: number, totalBytes: number, entry: ZipArchiveEntry) => void;
    },
  ): Promise<{ extractedCount: number; extractedBytes: number }> {
    mkdirSync(targetRoot, { recursive: true });
    const selected = options?.filter ? this.entryList.filter(options.filter) : this.entryList;
    const totalBytes = selected.reduce((sum, item) => sum + item.uncompressedSize, 0);
    let extractedBytes = 0;
    let extractedCount = 0;

    for (const entry of selected) {
      const { fullPath } = resolveSafeExtractPath(targetRoot, entry.name, {
        sanitizeWindowsReserved: options?.sanitizeWindowsReserved,
      });
      await this.extractEntryToFile(entry, fullPath, {
        onChunkBytes: (bytes) => {
          extractedBytes += bytes;
          options?.onProgress?.(extractedBytes, totalBytes, entry);
        },
      });
      if (entry.uncompressedSize === 0) {
        options?.onProgress?.(extractedBytes, totalBytes, entry);
      }
      extractedCount += 1;
    }
    return { extractedCount, extractedBytes };
  }

  close(): void {
    if (this.fd !== null) {
      try { closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
  }
}

export async function withZipReader<T>(zipPath: string, fn: (reader: ZipReader) => T | Promise<T>): Promise<T> {
  const reader = new ZipReader(zipPath);
  try {
    return await fn(reader);
  } finally {
    reader.close();
  }
}
