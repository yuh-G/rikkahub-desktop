// backup/archive/zip-writer.ts — Bun 原生自适应 32-bit / Zip64 流式归档写入器
//
// 核心规范（第四章 §4.1）：
//   1. 零外部进程耦合：彻底告别 Windows `powershell.exe` 与 Linux `zip` CLI；
//   2. 100% 跨平台兼容：所有条目强制正斜杠 `/`、置 Bit 11 (`0x0800` UTF-8 EFS)、Unix `0644` 外部属性；
//      严禁置 Bit 3 Data Descriptor —— 先写 Local Header 占位，流式压缩并增量计算 `Bun.hash.crc32`，
//      随后通过 `writeSync(fd, ..., pos)` 原地回填精确 `crc32 / compressedSize / uncompressedSize`，
//      同时兼容 `java.util.zip.ZipFile`、`ZipInputStream`、`.NET ZipFile` 与 macOS/Linux `unzip`；
//   3. 自适应 32-bit (`v2.0`) / Zip64 (`v4.5`)：常规包写标准 32 位头；一旦单文件 >= ~4 GiB、偏移 >= 4 GiB
//      或总条目 >= 65,535，自动挂载 `0x0001` Zip64 扩展字段与文件尾 Zip64 EOCD + Locator；
//   4. 智能算法分流：已熵编码媒体（PNG/JPG/WebP/MP4/MP3/WOFF2/TGZ 等）走 `STORE (0)` 零 CPU 直写，
//      JSON / SQLite `.db` / `.md` / `.txt` / `.ttf` 走 `DEFLATE (8, level 6)` 流式高比压缩，峰值堆仅 ~512 KiB。

import { once } from "node:events";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { dirname, extname } from "node:path";
import { createDeflateRaw, deflateRawSync } from "node:zlib";
import { assertAndroidAttachmentTopology, normalizeArchiveEntryPath } from "./path-safety";

const LOC_SIG = 0x04034b50;
const CEN_SIG = 0x02014b50;
const EOCD64_SIG = 0x06064b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD_SIG = 0x06054b50;

const UTF8_EFS_FLAG = 0x0800;
const VERSION_STD = 20;
const VERSION_ZIP64 = 45;
const UNIX_REGULAR_FILE_ATTR = ((0o100644 << 16) >>> 0);

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
/** 预留 64 MiB 安全裕度（远超 zlib DEFLATE 在 4 GiB 高熵数据下约 1.25 MiB 的最坏 stored-block 头膨胀）。 */
const LOCAL_32BIT_SAFE_LIMIT = 0xfc00_0000;
const STREAM_CHUNK_BYTES = 256 * 1024;

const STORE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".heic", ".heif",
  ".mp4", ".webm", ".mkv", ".mov",
  ".mp3", ".ogg", ".opus", ".flac", ".aac", ".m4a",
  ".woff2", ".woff",
  ".zip", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".zst",
]);

export type ZipCompressionStrategy = "auto" | "store" | "deflate";

export interface ZipWriterOptions {
  /** 默认 true：写入期即校验 `upload/` 与 `fonts/` 等 Android 附件目录拓扑合规性。 */
  validateAndroidTopology?: boolean;
  /** 仅供单元测试强制启用 Zip64 头与 Zip64 EOCD，免去在磁盘生成 >4 GiB 文件。 */
  forceZip64?: boolean;
}

export interface ZipEntryWriteOptions {
  compression?: ZipCompressionStrategy;
  mtime?: Date;
  onChunkBytes?: (rawChunkBytes: number) => void;
}

export interface ZipWrittenEntry {
  name: string;
  compression: 0 | 8;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
}

interface CentralRecordMeta extends ZipWrittenEntry {
  nameBytes: Buffer;
  dosTime: number;
  dosDate: number;
  localHeaderOffset: number;
  usedLocalZip64: boolean;
}

export function shouldStoreUncompressed(entryName: string): boolean {
  const ext = extname(entryName).toLowerCase();
  return STORE_EXTENSIONS.has(ext);
}

function resolveCompressionMethod(entryName: string, strategy: ZipCompressionStrategy = "auto"): 0 | 8 {
  if (strategy === "store") return 0;
  if (strategy === "deflate") return 8;
  return shouldStoreUncompressed(entryName) ? 0 : 8;
}

function encodeDosDateTime(date: Date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = Math.min(12, Math.max(1, date.getMonth() + 1));
  const day = Math.min(31, Math.max(1, date.getDate()));
  const hours = Math.min(23, Math.max(0, date.getHours()));
  const minutes = Math.min(59, Math.max(0, date.getMinutes()));
  const seconds = Math.min(59, Math.max(0, date.getSeconds()));
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

function writeAllSync(fd: number, buf: Uint8Array, position: number): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset, position + offset);
    if (written <= 0) {
      throw new Error(`Failed to write ZIP bytes at position ${position + offset}`);
    }
    offset += written;
  }
}

export class ZipWriter {
  private readonly targetPath: string;
  private readonly validateTopology: boolean;
  private readonly forceZip64: boolean;
  private fd: number | null;
  private currentOffset = 0;
  private finalized = false;
  private aborted = false;
  private usedAnyZip64 = false;
  private readonly seenNames = new Set<string>();
  private readonly entries: CentralRecordMeta[] = [];

  constructor(targetZipPath: string, options?: ZipWriterOptions) {
    this.targetPath = targetZipPath;
    this.validateTopology = options?.validateAndroidTopology ?? true;
    this.forceZip64 = options?.forceZip64 === true;
    mkdirSync(dirname(targetZipPath), { recursive: true });
    this.fd = openSync(targetZipPath, "w+");
  }

  get entryCount(): number {
    return this.entries.length;
  }

  get bytesWritten(): number {
    return this.currentOffset;
  }

  private ensureOpen(): number {
    if (this.aborted) throw new Error("ZipWriter has been aborted");
    if (this.finalized) throw new Error("ZipWriter has already been finalized");
    if (this.fd === null) throw new Error("ZipWriter file descriptor is closed");
    return this.fd;
  }

  private prepareEntryName(rawEntryName: string): { name: string; nameBytes: Buffer } {
    const name = normalizeArchiveEntryPath(rawEntryName, { allowBackslash: false });
    if (this.validateTopology) {
      assertAndroidAttachmentTopology(name);
    }
    if (this.seenNames.has(name)) {
      throw new Error(`Duplicate backup entry: ${name}`);
    }
    const nameBytes = Buffer.from(name, "utf8");
    if (nameBytes.length > UINT16_MAX) {
      throw new Error(`ZIP entry name exceeds 65535 UTF-8 bytes: ${name}`);
    }
    this.seenNames.add(name);
    return { name, nameBytes };
  }

  private writeLocalHeaderPlaceholder(
    fd: number,
    nameBytes: Buffer,
    method: 0 | 8,
    dosTime: number,
    dosDate: number,
    useLocalZip64: boolean,
  ): { localHeaderOffset: number; crcPatchPos: number; zip64ExtraDataPos: number } {
    const localHeaderOffset = this.currentOffset;
    const extraLen = useLocalZip64 ? 20 : 0;
    const header = Buffer.alloc(30 + nameBytes.length + extraLen);
    header.writeUInt32LE(LOC_SIG, 0);
    header.writeUInt16LE(useLocalZip64 ? VERSION_ZIP64 : VERSION_STD, 4);
    header.writeUInt16LE(UTF8_EFS_FLAG, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(0, 14); // crc32 placeholder
    header.writeUInt32LE(useLocalZip64 ? UINT32_MAX : 0, 18); // compressed size
    header.writeUInt32LE(useLocalZip64 ? UINT32_MAX : 0, 22); // uncompressed size
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(extraLen, 28);
    nameBytes.copy(header, 30);
    const zip64ExtraPos = 30 + nameBytes.length;
    if (useLocalZip64) {
      header.writeUInt16LE(0x0001, zip64ExtraPos);
      header.writeUInt16LE(16, zip64ExtraPos + 2);
      this.usedAnyZip64 = true;
    }
    writeAllSync(fd, header, localHeaderOffset);
    this.currentOffset += header.length;
    return {
      localHeaderOffset,
      crcPatchPos: localHeaderOffset + 14,
      zip64ExtraDataPos: localHeaderOffset + zip64ExtraPos + 4,
    };
  }

  private patchLocalHeader(
    fd: number,
    positions: { crcPatchPos: number; zip64ExtraDataPos: number },
    useLocalZip64: boolean,
    crc32: number,
    compressedSize: number,
    uncompressedSize: number,
  ): void {
    const unsignedCrc = crc32 >>> 0;
    if (useLocalZip64) {
      const crcPatch = Buffer.alloc(12);
      crcPatch.writeUInt32LE(unsignedCrc, 0);
      crcPatch.writeUInt32LE(UINT32_MAX, 4);
      crcPatch.writeUInt32LE(UINT32_MAX, 8);
      writeAllSync(fd, crcPatch, positions.crcPatchPos);

      const sizes64 = Buffer.alloc(16);
      sizes64.writeBigUInt64LE(BigInt(uncompressedSize), 0);
      sizes64.writeBigUInt64LE(BigInt(compressedSize), 8);
      writeAllSync(fd, sizes64, positions.zip64ExtraDataPos);
      return;
    }

    if (compressedSize >= UINT32_MAX || uncompressedSize >= UINT32_MAX) {
      throw new Error(
        `Entry exceeded 32-bit ZIP limit without Local Zip64 reservation (comp=${compressedSize}, uncomp=${uncompressedSize})`,
      );
    }
    const patch = Buffer.alloc(12);
    patch.writeUInt32LE(unsignedCrc, 0);
    patch.writeUInt32LE(compressedSize >>> 0, 4);
    patch.writeUInt32LE(uncompressedSize >>> 0, 8);
    writeAllSync(fd, patch, positions.crcPatchPos);
  }

  /**
   * 同步写入内存字节条目（适合 `settings.json`、`pc-backup.json`、`AGENTS.md` 等小型元数据）。
   */
  addBuffer(rawEntryName: string, data: Uint8Array | Buffer, options?: ZipEntryWriteOptions): ZipWrittenEntry {
    const fd = this.ensureOpen();
    const { name, nameBytes } = this.prepareEntryName(rawEntryName);
    try {
      const uncompressedSize = data.byteLength;
      const effectiveMethod: 0 | 8 = uncompressedSize === 0
        ? 0
        : resolveCompressionMethod(name, options?.compression);
      const { dosTime, dosDate } = encodeDosDateTime(options?.mtime);
      const useLocalZip64 = this.forceZip64 || uncompressedSize >= LOCAL_32BIT_SAFE_LIMIT;

      const positions = this.writeLocalHeaderPlaceholder(fd, nameBytes, effectiveMethod, dosTime, dosDate, useLocalZip64);
      const crc32 = uncompressedSize > 0 ? (Bun.hash.crc32(data) >>> 0) : 0;
      const payload = effectiveMethod === 8
        ? deflateRawSync(data, { level: 6 })
        : data;

      if (payload.byteLength > 0) {
        writeAllSync(fd, payload, this.currentOffset);
        this.currentOffset += payload.byteLength;
      }
      options?.onChunkBytes?.(uncompressedSize);

      const compressedSize = payload.byteLength;
      this.patchLocalHeader(fd, positions, useLocalZip64, crc32, compressedSize, uncompressedSize);

      const meta: CentralRecordMeta = {
        name,
        nameBytes,
        compression: effectiveMethod,
        crc32,
        compressedSize,
        uncompressedSize,
        dosTime,
        dosDate,
        localHeaderOffset: positions.localHeaderOffset,
        usedLocalZip64: useLocalZip64,
      };
      this.entries.push(meta);
      return {
        name,
        compression: effectiveMethod,
        crc32,
        compressedSize,
        uncompressedSize,
      };
    } catch (err) {
      this.abort();
      throw err;
    }
  }

  addText(rawEntryName: string, text: string, options?: ZipEntryWriteOptions): ZipWrittenEntry {
    return this.addBuffer(rawEntryName, Buffer.from(text, "utf8"), options);
  }

  addJson(
    rawEntryName: string,
    value: unknown,
    options?: ZipEntryWriteOptions & { pretty?: boolean },
  ): ZipWrittenEntry {
    const serialized = options?.pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
    return this.addText(rawEntryName, serialized, options);
  }

  /**
   * 流式将磁盘文件写入归档（恒定 ~512 KiB 峰值内存，支持数 GB 附件与 SQLite 数据库）。
   */
  async addFile(
    rawEntryName: string,
    sourceFilePath: string,
    options?: ZipEntryWriteOptions,
  ): Promise<ZipWrittenEntry> {
    const fd = this.ensureOpen();
    const srcFd = openSync(sourceFilePath, "r");
    let archiveWriteStarted = false;
    try {
      const stat = fstatSync(srcFd);
      const fileSize = stat.size;
      const mtime = options?.mtime ?? stat.mtime;
      const { name, nameBytes } = this.prepareEntryName(rawEntryName);
      const effectiveMethod: 0 | 8 = fileSize === 0
        ? 0
        : resolveCompressionMethod(name, options?.compression);
      const { dosTime, dosDate } = encodeDosDateTime(mtime);
      const useLocalZip64 = this.forceZip64 || fileSize >= LOCAL_32BIT_SAFE_LIMIT;
      archiveWriteStarted = true;
      const positions = this.writeLocalHeaderPlaceholder(fd, nameBytes, effectiveMethod, dosTime, dosDate, useLocalZip64);

      let crc32 = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;
      const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

      if (effectiveMethod === 0) {
        let srcPos = 0;
        while (true) {
          const n = readSync(srcFd, readBuf, 0, readBuf.length, srcPos);
          if (n <= 0) break;
          srcPos += n;
          const slice = n === readBuf.length ? readBuf : readBuf.subarray(0, n);
          crc32 = Bun.hash.crc32(slice, crc32) >>> 0;
          writeAllSync(fd, slice, this.currentOffset);
          this.currentOffset += n;
          uncompressedSize += n;
          compressedSize += n;
          options?.onChunkBytes?.(n);
        }
      } else {
        const result = await this.streamDeflateFromFd(fd, srcFd, readBuf, options?.onChunkBytes);
        crc32 = result.crc32;
        uncompressedSize = result.uncompressedSize;
        compressedSize = result.compressedSize;
      }

      this.patchLocalHeader(fd, positions, useLocalZip64, crc32, compressedSize, uncompressedSize);
      const meta: CentralRecordMeta = {
        name,
        nameBytes,
        compression: effectiveMethod,
        crc32,
        compressedSize,
        uncompressedSize,
        dosTime,
        dosDate,
        localHeaderOffset: positions.localHeaderOffset,
        usedLocalZip64: useLocalZip64,
      };
      this.entries.push(meta);
      return {
        name,
        compression: effectiveMethod,
        crc32,
        compressedSize,
        uncompressedSize,
      };
    } catch (err) {
      if (archiveWriteStarted) {
        this.abort();
      }
      throw err;
    } finally {
      try { closeSync(srcFd); } catch { /* ignore */ }
    }
  }

  /**
   * 流式将任意 `ReadableStream<Uint8Array>` 写入归档。
   * 当 `sizeHint` 未提供或可能接近 4 GiB 时自动预留 20 字节 Local Zip64 槽位以支持任意长度回填。
   */
  async addStream(
    rawEntryName: string,
    stream: ReadableStream<Uint8Array>,
    options?: ZipEntryWriteOptions & { sizeHint?: number },
  ): Promise<ZipWrittenEntry> {
    const fd = this.ensureOpen();
    const { name, nameBytes } = this.prepareEntryName(rawEntryName);
    const reader = stream.getReader();

    try {
      const effectiveMethod = resolveCompressionMethod(name, options?.compression);
      const { dosTime, dosDate } = encodeDosDateTime(options?.mtime);
      const sizeHint = options?.sizeHint;
      const useLocalZip64 =
        this.forceZip64 ||
        sizeHint === undefined ||
        !Number.isFinite(sizeHint) ||
        sizeHint >= LOCAL_32BIT_SAFE_LIMIT;
      const positions = this.writeLocalHeaderPlaceholder(fd, nameBytes, effectiveMethod, dosTime, dosDate, useLocalZip64);

      let crc32 = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;

      if (effectiveMethod === 0) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          crc32 = Bun.hash.crc32(value, crc32) >>> 0;
          writeAllSync(fd, value, this.currentOffset);
          this.currentOffset += value.byteLength;
          uncompressedSize += value.byteLength;
          compressedSize += value.byteLength;
          options?.onChunkBytes?.(value.byteLength);
        }
      } else {
        const deflate = createDeflateRaw({ level: 6, chunkSize: STREAM_CHUNK_BYTES });
        let streamError: unknown = null;
        const endPromise = new Promise<void>((resolve, reject) => {
          deflate.on("data", (outChunk: Buffer) => {
            try {
              writeAllSync(fd, outChunk, this.currentOffset);
              this.currentOffset += outChunk.length;
              compressedSize += outChunk.length;
            } catch (writeErr) {
              streamError = writeErr;
              deflate.destroy(writeErr as Error);
              reject(writeErr);
            }
          });
          deflate.once("end", () => resolve());
          deflate.once("error", (err) => {
            if (!streamError) streamError = err;
            reject(streamError);
          });
        });
        endPromise.catch(() => {});

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (streamError) throw streamError;
            crc32 = Bun.hash.crc32(value, crc32) >>> 0;
            uncompressedSize += value.byteLength;
            options?.onChunkBytes?.(value.byteLength);
            if (!deflate.write(value)) {
              await once(deflate, "drain");
            }
          }
          if (streamError) throw streamError;
          deflate.end();
          await endPromise;
        } finally {
          if (!deflate.destroyed) deflate.destroy();
        }
      }

      this.patchLocalHeader(fd, positions, useLocalZip64, crc32, compressedSize, uncompressedSize);
      const meta: CentralRecordMeta = {
        name,
        nameBytes,
        compression: effectiveMethod,
        crc32,
        compressedSize,
        uncompressedSize,
        dosTime,
        dosDate,
        localHeaderOffset: positions.localHeaderOffset,
        usedLocalZip64: useLocalZip64,
      };
      this.entries.push(meta);
      return {
        name,
        compression: effectiveMethod,
        crc32,
        compressedSize,
        uncompressedSize,
      };
    } catch (err) {
      this.abort();
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  private async streamDeflateFromFd(
    targetFd: number,
    srcFd: number,
    readBuf: Buffer,
    onChunkBytes?: (bytes: number) => void,
  ): Promise<{ crc32: number; uncompressedSize: number; compressedSize: number }> {
    const deflate = createDeflateRaw({ level: 6, chunkSize: STREAM_CHUNK_BYTES });
    let crc32 = 0;
    let uncompressedSize = 0;
    let compressedSize = 0;
    let streamError: unknown = null;

    const endPromise = new Promise<void>((resolve, reject) => {
      deflate.on("data", (outChunk: Buffer) => {
        try {
          writeAllSync(targetFd, outChunk, this.currentOffset);
          this.currentOffset += outChunk.length;
          compressedSize += outChunk.length;
        } catch (writeErr) {
          streamError = writeErr;
          deflate.destroy(writeErr as Error);
          reject(writeErr);
        }
      });
      deflate.once("end", () => resolve());
      deflate.once("error", (err) => {
        if (!streamError) streamError = err;
        reject(streamError);
      });
    });
    endPromise.catch(() => {});

    let srcPos = 0;
    try {
      while (true) {
        if (streamError) throw streamError;
        const n = readSync(srcFd, readBuf, 0, readBuf.length, srcPos);
        if (n <= 0) break;
        srcPos += n;
        const slice = Buffer.from(readBuf.subarray(0, n));
        crc32 = Bun.hash.crc32(slice, crc32) >>> 0;
        uncompressedSize += n;
        onChunkBytes?.(n);
        if (!deflate.write(slice)) {
          await once(deflate, "drain");
        }
      }
      if (streamError) throw streamError;
      deflate.end();
      await endPromise;
      return { crc32, uncompressedSize, compressedSize };
    } finally {
      if (!deflate.destroyed) deflate.destroy();
    }
  }

  /**
   * 写入 Central Directory、（按需）Zip64 EOCD + Locator 与标准 EOCD，关闭文件句柄。
   */
  finalize(): { size: number; entryCount: number } {
    const fd = this.ensureOpen();
    try {
      const centralDirOffset = this.currentOffset;
      for (const entry of this.entries) {
        const needUncomp64 = this.forceZip64 || entry.uncompressedSize >= UINT32_MAX;
        const needComp64 = this.forceZip64 || entry.compressedSize >= UINT32_MAX;
        const needOffset64 = this.forceZip64 || entry.localHeaderOffset >= UINT32_MAX;
        const needEntryZip64 = needUncomp64 || needComp64 || needOffset64;
        if (needEntryZip64) this.usedAnyZip64 = true;

        const extraPayloadBytes =
          (needUncomp64 ? 8 : 0) + (needComp64 ? 8 : 0) + (needOffset64 ? 8 : 0);
        const extraLen = needEntryZip64 ? 4 + extraPayloadBytes : 0;
        const versionNeeded = needEntryZip64 || entry.usedLocalZip64 ? VERSION_ZIP64 : VERSION_STD;
        const versionMadeBy = (3 << 8) | versionNeeded;

        const rec = Buffer.alloc(46 + entry.nameBytes.length + extraLen);
        rec.writeUInt32LE(CEN_SIG, 0);
        rec.writeUInt16LE(versionMadeBy, 4);
        rec.writeUInt16LE(versionNeeded, 6);
        rec.writeUInt16LE(UTF8_EFS_FLAG, 8);
        rec.writeUInt16LE(entry.compression, 10);
        rec.writeUInt16LE(entry.dosTime, 12);
        rec.writeUInt16LE(entry.dosDate, 14);
        rec.writeUInt32LE(entry.crc32 >>> 0, 16);
        rec.writeUInt32LE(needComp64 ? UINT32_MAX : (entry.compressedSize >>> 0), 20);
        rec.writeUInt32LE(needUncomp64 ? UINT32_MAX : (entry.uncompressedSize >>> 0), 24);
        rec.writeUInt16LE(entry.nameBytes.length, 28);
        rec.writeUInt16LE(extraLen, 30);
        rec.writeUInt16LE(0, 32); // comment length
        rec.writeUInt16LE(0, 34); // disk number start
        rec.writeUInt16LE(0, 36); // internal attrs
        rec.writeUInt32LE(UNIX_REGULAR_FILE_ATTR, 38);
        rec.writeUInt32LE(needOffset64 ? UINT32_MAX : (entry.localHeaderOffset >>> 0), 42);
        entry.nameBytes.copy(rec, 46);

        if (needEntryZip64) {
          let cursor = 46 + entry.nameBytes.length;
          rec.writeUInt16LE(0x0001, cursor);
          rec.writeUInt16LE(extraPayloadBytes, cursor + 2);
          cursor += 4;
          if (needUncomp64) {
            rec.writeBigUInt64LE(BigInt(entry.uncompressedSize), cursor);
            cursor += 8;
          }
          if (needComp64) {
            rec.writeBigUInt64LE(BigInt(entry.compressedSize), cursor);
            cursor += 8;
          }
          if (needOffset64) {
            rec.writeBigUInt64LE(BigInt(entry.localHeaderOffset), cursor);
          }
        }

        writeAllSync(fd, rec, this.currentOffset);
        this.currentOffset += rec.length;
      }

      const centralDirSize = this.currentOffset - centralDirOffset;
      const entryCount = this.entries.length;
      const needZip64Eocd =
        this.forceZip64 ||
        this.usedAnyZip64 ||
        entryCount >= UINT16_MAX ||
        centralDirSize >= UINT32_MAX ||
        centralDirOffset >= UINT32_MAX;

      if (needZip64Eocd) {
        const eocd64Offset = this.currentOffset;
        const eocd64 = Buffer.alloc(56);
        eocd64.writeUInt32LE(EOCD64_SIG, 0);
        eocd64.writeBigUInt64LE(44n, 4); // size of remaining Zip64 EOCD record
        eocd64.writeUInt16LE((3 << 8) | VERSION_ZIP64, 12);
        eocd64.writeUInt16LE(VERSION_ZIP64, 14);
        eocd64.writeUInt32LE(0, 16); // disk number
        eocd64.writeUInt32LE(0, 20); // disk with central dir
        eocd64.writeBigUInt64LE(BigInt(entryCount), 24);
        eocd64.writeBigUInt64LE(BigInt(entryCount), 32);
        eocd64.writeBigUInt64LE(BigInt(centralDirSize), 40);
        eocd64.writeBigUInt64LE(BigInt(centralDirOffset), 48);
        writeAllSync(fd, eocd64, this.currentOffset);
        this.currentOffset += eocd64.length;

        const locator = Buffer.alloc(20);
        locator.writeUInt32LE(EOCD64_LOCATOR_SIG, 0);
        locator.writeUInt32LE(0, 4); // disk with Zip64 EOCD
        locator.writeBigUInt64LE(BigInt(eocd64Offset), 8);
        locator.writeUInt32LE(1, 16); // total number of disks
        writeAllSync(fd, locator, this.currentOffset);
        this.currentOffset += locator.length;
      }

      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(EOCD_SIG, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      const count16 = this.forceZip64 || entryCount >= UINT16_MAX ? UINT16_MAX : entryCount;
      const cdSize32 = this.forceZip64 || centralDirSize >= UINT32_MAX ? UINT32_MAX : (centralDirSize >>> 0);
      const cdOffset32 = this.forceZip64 || centralDirOffset >= UINT32_MAX ? UINT32_MAX : (centralDirOffset >>> 0);
      eocd.writeUInt16LE(count16, 8);
      eocd.writeUInt16LE(count16, 10);
      eocd.writeUInt32LE(cdSize32, 12);
      eocd.writeUInt32LE(cdOffset32, 16);
      eocd.writeUInt16LE(0, 20);
      writeAllSync(fd, eocd, this.currentOffset);
      this.currentOffset += eocd.length;

      this.finalized = true;
      closeSync(fd);
      this.fd = null;
      return { size: this.currentOffset, entryCount };
    } catch (err) {
      this.abort();
      throw err;
    }
  }

  /**
   * 异常中止并删除未完成的残缺归档文件。
   */
  abort(): void {
    if (this.fd !== null) {
      try { closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
    if (!this.finalized) {
      this.aborted = true;
      try {
        if (existsSync(this.targetPath)) rmSync(this.targetPath, { force: true });
      } catch { /* ignore */ }
    }
  }
}
