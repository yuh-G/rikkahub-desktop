// persistence/instance-lock.ts — 数据目录跨平台操作系统内核级单实例排他锁。
//
// 为什么必须用 OS 内核级文件锁而非 PID 文件 (`process.kill(pid, 0)`) 或 SQLite 悬空事务:
//   1. Windows 默认最小化到托盘后关机/重启、任务管理器强杀或安装器覆盖升级时,内核 Job Object 直接对
//      sidecar 执行 TerminateProcess,用户态 release 钩子不运行,`pc-server.lock` 必然残留在磁盘;
//   2. 次日开机 Windows 在 1000~14000 低号段拉起上百个独立 svchost.exe 系统服务,极高概率复用昨日 PID,
//      `process.kill(pid, 0)` 对 SYSTEM 进程返回 EPERM 被旧逻辑误判为"RikkaHub 仍存活",导致开机即永久锁死;
//   3. 借道 SQLite 未提交事务会产生 `.guard` + `.guard-journal` 双文件及满盘/断电损坏风险,且 POSIX `fcntl`
//      锁在同进程任意二次 open+close 时会被内核静默释放,同时丢失全部占用者诊断元数据。
//
// 本模块直接在单一 `<dataDir>/pc-server.lock` 上绑定操作系统内核句柄锁 + 明文 JSON 诊断头:
//   - Windows (`kernel32.dll` via `bun:ffi`):
//       CreateFileW(GENERIC_READ|GENERIC_WRITE, FILE_SHARE_READ|FILE_SHARE_WRITE [禁 DELETE],
//       lpSecurityAttributes=NULL [bInheritHandle=FALSE 零子进程继承], OPEN_ALWAYS)
//       + LockFileEx(LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY) 锁定 1 GiB 高偏移哨兵位
//       (0x40000000, 1 byte, 零额外磁盘占用,且文件头部 0..N 字节允许竞争进程并发只读诊断元数据)。
//   - Linux / macOS (`libc` / `libSystem.B.dylib` via `bun:ffi`):
//       openSync(O_RDWR | O_CREAT | O_CLOEXEC, 0o600) + flock(LOCK_EX | LOCK_NB)
//       + fstat(fd)==stat(path) Inode 同一性防脑裂校验。
//   - 生命周期:
//       * 崩溃 / 强杀 / 断电 / 重启:内核在进程句柄表销毁瞬间 0ms 自动释放锁,彻底免疫任何 PID 复用;
//       * 干净退出:原地将 `pc-server.lock` 截断为 0 字节后解锁关闭句柄(绝不 unlink 文件,杜绝 POSIX Inode 竞态);
//       * 退场交接:无锁冷启动首次即成功(~0.03ms 零等待);撞锁时默认按 50ms 步进有界退避至多 2000ms,
//         平滑吸收「立即重启 / 快速关窗重开」时前序进程在内核异步销毁句柄的百毫秒窗口。

import { dlopen, FFIType, ptr, read, type Pointer } from "bun:ffi";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { join, resolve, toNamespacedPath } from "node:path";
import process from "node:process";
import { dataDir } from "../foundation/paths";

export const LOCK_FILENAME = "pc-server.lock";

const DEFAULT_WAIT_MS = 2_000;
const DEFAULT_POLL_MS = 50;

/**
 * Win32 强制字节范围锁的高偏移哨兵位 (1 GiB = 0x40000000, 长度 1 字节, 同 SQLite PENDING_BYTE 设计):
 * - Win32 允许锁定超出 EOF 的任意逻辑偏移,磁盘上不会分配任何额外字节;
 * - 避开文件头部偏移 0..N,使竞争实例在锁被占用时仍能用普通 readFileSync 读取持有者 JSON 诊断信息。
 */
const WIN32_SENTINEL_LOCK_OFFSET = 0x4000_0000;

export type ServerRuntimeMode = "desktop" | "container" | "cli";

export interface DataDirLockMetadata {
  /** 锁文件元数据版本(v2 = OS 内核句柄锁 + 明文持有者身份)。 */
  v: 2;
  pid: number;
  startedAt: number;
  version?: string;
  mode?: ServerRuntimeMode;
  port?: number;
  uiOrigin?: string;
}

export type DataDirLockMetadataPatch = Partial<Omit<DataDirLockMetadata, "v" | "pid" | "startedAt">>;

export interface AcquireDataDirLockOptions {
  /**
   * 遇到内核锁已被另一进程持有时的最大退避等待毫秒数。
   * - 默认 2000ms(步进 50ms):冷启动或陈旧残留锁首次尝试即成功,零等待开销;
   *   仅在前序实例正处于退场收尾的瞬态重叠期按需轮询接棒。
   * - 传 0 则遇锁立即抛出 DataDirLockedError(适用于单测快速断言)。
   */
  waitMs?: number;
  pollMs?: number;
  metadata?: DataDirLockMetadataPatch;
}

export interface DataDirLockedErrorInit {
  dataDir: string;
  lockPath: string;
  holder: DataDirLockMetadata | null;
}

function formatLockedMessage(info: DataDirLockedErrorInit): string {
  const { dataDir: dir, holder } = info;
  if (holder && holder.pid > 0) {
    const endpoint =
      typeof holder.port === "number" && holder.port > 0
        ? `，端口 ${holder.port}`
        : holder.uiOrigin
          ? `，地址 ${holder.uiOrigin}`
          : "";
    if (holder.mode === "cli" || holder.mode === "container") {
      return (
        `数据目录 ${dir} 正被另一个运行中的 RikkaHub 服务进程（PID ${holder.pid}${endpoint}）使用。` +
        `请先停止该命令行或后台服务后重试。`
      );
    }
    return (
      `数据目录 ${dir} 正被另一个运行中的 RikkaHub 实例（PID ${holder.pid}${endpoint}）使用。` +
      `请检查系统托盘或任务管理器，先退出该实例后重试。`
    );
  }
  return `数据目录 ${dir} 正被另一个运行中的 RikkaHub 实例使用。请检查系统托盘或任务管理器，先退出该实例后重试。`;
}

export class DataDirLockedError extends Error {
  readonly holderPid: number | null;
  readonly lockPath: string;
  readonly dataDir: string;
  readonly holder: DataDirLockMetadata | null;

  constructor(info: DataDirLockedErrorInit) {
    super(formatLockedMessage(info));
    this.name = "DataDirLockedError";
    this.dataDir = info.dataDir;
    this.lockPath = info.lockPath;
    this.holder = info.holder;
    this.holderPid = info.holder?.pid ?? null;
  }
}

const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
    Bun.sleepSync(ms);
    return;
  }
  Atomics.wait(SLEEP_SAB, 0, 0, ms);
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function serializeMetadata(meta: DataDirLockMetadata): Uint8Array {
  return Buffer.from(`${JSON.stringify(meta)}\n`, "utf8");
}

const EMPTY_BYTES = new Uint8Array(0);

// ==================== Win32 内核锁后端 (kernel32.dll) ====================

const GENERIC_READ_WRITE = 0xc000_0000 >>> 0; // GENERIC_READ (0x80000000) | GENERIC_WRITE (0x40000000)
const FILE_SHARE_READ_WRITE = 0x0000_0001 | 0x0000_0002; // 刻意不含 FILE_SHARE_DELETE(0x04),防运行期被误删
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x0000_0080;
const FILE_BEGIN = 0;
const LOCKFILE_FAIL_IMMEDIATELY = 0x0000_0001;
const LOCKFILE_EXCLUSIVE_LOCK = 0x0000_0002;
const INVALID_HANDLE_VALUE = -1n;

const ERROR_SHARING_VIOLATION = 32;
const ERROR_LOCK_VIOLATION = 33;
const ERROR_IO_PENDING = 997;

function createKernel32Bindings() {
  const lib = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [
        FFIType.ptr, // lpFileName
        FFIType.u32, // dwDesiredAccess
        FFIType.u32, // dwShareMode
        FFIType.ptr, // lpSecurityAttributes (null => bInheritHandle = FALSE)
        FFIType.u32, // dwCreationDisposition
        FFIType.u32, // dwFlagsAndAttributes
        FFIType.ptr, // hTemplateFile
      ],
      returns: FFIType.i64, // 用 64-bit 有符号整数精确承载 HANDLE,保证 INVALID_HANDLE_VALUE === -1n
    },
    LockFileEx: {
      args: [
        FFIType.i64, // hFile
        FFIType.u32, // dwFlags
        FFIType.u32, // dwReserved
        FFIType.u32, // nNumberOfBytesToLockLow
        FFIType.u32, // nNumberOfBytesToLockHigh
        FFIType.ptr, // lpOverlapped
      ],
      returns: FFIType.i32,
    },
    UnlockFileEx: {
      args: [
        FFIType.i64, // hFile
        FFIType.u32, // dwReserved
        FFIType.u32, // nNumberOfBytesToUnlockLow
        FFIType.u32, // nNumberOfBytesToUnlockHigh
        FFIType.ptr, // lpOverlapped
      ],
      returns: FFIType.i32,
    },
    SetFilePointerEx: {
      args: [
        FFIType.i64, // hFile
        FFIType.i64, // liDistanceToMove
        FFIType.ptr, // lpNewFilePointer
        FFIType.u32, // dwMoveMethod
      ],
      returns: FFIType.i32,
    },
    WriteFile: {
      args: [
        FFIType.i64, // hFile
        FFIType.ptr, // lpBuffer
        FFIType.u32, // nNumberOfBytesToWrite
        FFIType.ptr, // lpNumberOfBytesWritten
        FFIType.ptr, // lpOverlapped
      ],
      returns: FFIType.i32,
    },
    SetEndOfFile: {
      args: [FFIType.i64],
      returns: FFIType.i32,
    },
    CloseHandle: {
      args: [FFIType.i64],
      returns: FFIType.i32,
    },
    GetLastError: {
      args: [],
      returns: FFIType.u32,
    },
  });
  // 预热 GetLastError FFI 跳板,避免首次故障路径发生惰性符号解析干扰线程 LastError
  lib.symbols.GetLastError();
  return lib;
}

let cachedKernel32: ReturnType<typeof createKernel32Bindings> | null = null;

function getKernel32() {
  return (cachedKernel32 ??= createKernel32Bindings());
}

/**
 * 构造指向高偏移哨兵位的 Win32 OVERLAPPED 结构体:
 * - 64 位架构(x64 / arm64): Internal(8) + InternalHigh(8) + Offset(4) + OffsetHigh(4) + hEvent(8) = 32 字节, Offset 在 16;
 * - 32 位架构(ia32): Internal(4) + InternalHigh(4) + Offset(4) + OffsetHigh(4) + hEvent(4) = 20 字节, Offset 在 8。
 */
function makeWin32SentinelOverlapped(): Uint8Array {
  const ptrBytes = process.arch === "ia32" ? 4 : 8;
  const buf = new Uint8Array(ptrBytes * 3 + 8);
  new DataView(buf.buffer).setUint32(ptrBytes * 2, WIN32_SENTINEL_LOCK_OFFSET, true);
  return buf;
}

function win32WriteAllAndTruncate(handle: bigint, bytes: Uint8Array): void {
  const k32 = getKernel32();
  if (k32.symbols.SetFilePointerEx(handle, 0n, null, FILE_BEGIN) === 0) {
    throw new Error(`定位锁文件头部失败 (Win32 error ${k32.symbols.GetLastError()})`);
  }
  if (bytes.byteLength > 0) {
    const writtenBuf = new Uint32Array(1);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const slice = offset === 0 ? bytes : bytes.subarray(offset);
      const ok = k32.symbols.WriteFile(handle, ptr(slice), slice.byteLength, ptr(writtenBuf), null);
      if (ok === 0) {
        throw new Error(`写入锁文件元数据失败 (Win32 error ${k32.symbols.GetLastError()})`);
      }
      const written = writtenBuf[0] ?? 0;
      if (written <= 0) break;
      offset += written;
    }
  }
  if (k32.symbols.SetEndOfFile(handle) === 0) {
    throw new Error(`截断锁文件尾部失败 (Win32 error ${k32.symbols.GetLastError()})`);
  }
}

function tryAcquireWin32LockOnce(
  resolvedDir: string,
  lockPath: string,
  metadata: DataDirLockMetadata,
): TryAcquireResult {
  const k32 = getKernel32();
  const widePath = Buffer.from(`${toNamespacedPath(lockPath)}\0`, "utf16le");
  const handle = k32.symbols.CreateFileW(
    ptr(widePath),
    GENERIC_READ_WRITE,
    FILE_SHARE_READ_WRITE,
    null, // bInheritHandle = FALSE:任何子进程(engine-host / worker / bash / 浏览器)均不继承该句柄
    OPEN_ALWAYS,
    FILE_ATTRIBUTE_NORMAL,
    null,
  );

  if (handle === INVALID_HANDLE_VALUE || handle === 0n) {
    const err = k32.symbols.GetLastError();
    if (isExistingDirectory(lockPath)) {
      throw new Error(`锁文件路径 ${lockPath} 被异常创建为目录而非文件`);
    }
    if (err === ERROR_SHARING_VIOLATION) {
      return { kind: "contended" };
    }
    throw new Error(`无法打开数据目录锁文件 ${lockPath} (Win32 error ${err})`);
  }

  const overlapped = makeWin32SentinelOverlapped();
  const locked = k32.symbols.LockFileEx(
    handle,
    LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
    0,
    1,
    0,
    ptr(overlapped),
  );

  if (locked === 0) {
    const err = k32.symbols.GetLastError();
    k32.symbols.CloseHandle(handle);
    if (err === ERROR_LOCK_VIOLATION || err === ERROR_SHARING_VIOLATION || err === ERROR_IO_PENDING) {
      return { kind: "contended" };
    }
    throw new Error(`无法在数据目录锁文件 ${lockPath} 上建立内核排他锁 (Win32 error ${err})`);
  }

  try {
    win32WriteAllAndTruncate(handle, serializeMetadata(metadata));
  } catch (err) {
    const unlockOverlapped = makeWin32SentinelOverlapped();
    k32.symbols.UnlockFileEx(handle, 0, 1, 0, ptr(unlockOverlapped));
    k32.symbols.CloseHandle(handle);
    throw err;
  }

  return {
    kind: "acquired",
    handle: {
      backend: "win32",
      handle,
      resolvedDir,
      lockPath,
      metadata,
    },
  };
}

// ==================== POSIX 内核锁后端 (flock) ====================

const POSIX_LOCK_EX = 2;
const POSIX_LOCK_NB = 4;
const POSIX_LOCK_UN = 8;

const POSIX_EINTR = 4;
const POSIX_EACCES = 13;
const POSIX_EWOULDBLOCK_LINUX = 11; // Linux EAGAIN / EWOULDBLOCK
const POSIX_EWOULDBLOCK_DARWIN = 35; // macOS / BSD EAGAIN / EWOULDBLOCK

interface PosixFlockBindings {
  flock: (fd: number, operation: number) => number;
  getErrnoPtr: () => Pointer | null;
}

function normalizePointer(raw: Pointer | bigint | null): Pointer | null {
  if (raw === null || raw === 0 || raw === 0n) return null;
  return (typeof raw === "bigint" ? Number(raw) : raw) as Pointer;
}

function createPosixFlockBindings(): PosixFlockBindings {
  if (process.platform === "darwin") {
    const lib = dlopen("libSystem.B.dylib", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    lib.symbols.__error();
    return {
      flock: (fd, op) => lib.symbols.flock(fd, op),
      getErrnoPtr: () => normalizePointer(lib.symbols.__error()),
    };
  }

  const candidates = [
    "libc.so.6",
    "libc.so",
    "libc.musl-x86_64.so.1",
    "libc.musl-aarch64.so.1",
  ];
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      const lib = dlopen(candidate, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      });
      lib.symbols.__errno_location();
      return {
        flock: (fd, op) => lib.symbols.flock(fd, op),
        getErrnoPtr: () => normalizePointer(lib.symbols.__errno_location()),
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `无法加载系统 C 标准库以绑定 flock(2): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

let cachedPosixFlock: PosixFlockBindings | null = null;

function getPosixFlock(): PosixFlockBindings {
  return (cachedPosixFlock ??= createPosixFlockBindings());
}

function posixWriteAllAndTruncate(fd: number, bytes: Uint8Array): void {
  if (bytes.byteLength > 0) {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset, offset);
      if (written <= 0) break;
      offset += written;
    }
  }
  ftruncateSync(fd, bytes.byteLength);
}

function tryAcquirePosixLockOnce(
  resolvedDir: string,
  lockPath: string,
  metadata: DataDirLockMetadata,
): TryAcquireResult {
  const posix = getPosixFlock();
  const oCloexec = "O_CLOEXEC" in fsConstants ? (fsConstants as { O_CLOEXEC: number }).O_CLOEXEC : 0;
  const openFlags = fsConstants.O_RDWR | fsConstants.O_CREAT | oCloexec;

  // Inode 同一性校验重试:若外部用户在 openSync 与 flock 之间的微秒窗口手动 rm 了锁文件,
  // 立即放弃孤儿 inode 重开新路径,杜绝双进程锁在不同 inode 上的脑裂。
  for (let inodeAttempt = 0; inodeAttempt < 4; inodeAttempt += 1) {
    const fd = openSync(lockPath, openFlags, 0o600);
    let fdStat;
    try {
      fdStat = fstatSync(fd);
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      throw err;
    }

    if (!fdStat.isFile()) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      throw new Error(`锁文件路径 ${lockPath} 不是常规文件`);
    }

    while (true) {
      const errnoPtr = posix.getErrnoPtr();
      const rc = posix.flock(fd, POSIX_LOCK_EX | POSIX_LOCK_NB);
      if (rc === 0) break;

      const err = errnoPtr ? read.i32(errnoPtr, 0) : 0;
      if (err === POSIX_EINTR) continue;

      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      if (
        err === POSIX_EWOULDBLOCK_LINUX ||
        err === POSIX_EWOULDBLOCK_DARWIN ||
        err === POSIX_EACCES
      ) {
        return { kind: "contended" };
      }
      throw new Error(`无法在数据目录锁文件 ${lockPath} 上建立 flock 排他锁 (errno ${err})`);
    }

    let pathStat = null;
    try {
      pathStat = statSync(lockPath);
    } catch {
      pathStat = null;
    }
    if (!pathStat || pathStat.ino !== fdStat.ino || pathStat.dev !== fdStat.dev) {
      try {
        posix.flock(fd, POSIX_LOCK_UN);
      } catch {
        /* ignore */
      }
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      continue;
    }

    try {
      posixWriteAllAndTruncate(fd, serializeMetadata(metadata));
    } catch (err) {
      try {
        posix.flock(fd, POSIX_LOCK_UN);
      } catch {
        /* ignore */
      }
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      throw err;
    }

    return {
      kind: "acquired",
      handle: {
        backend: "posix",
        fd,
        resolvedDir,
        lockPath,
        metadata,
      },
    };
  }

  return { kind: "contended" };
}

// ==================== 跨平台生命周期调度与元数据管理 ====================

type HeldOsLock =
  | {
      backend: "win32";
      handle: bigint;
      resolvedDir: string;
      lockPath: string;
      metadata: DataDirLockMetadata;
    }
  | {
      backend: "posix";
      fd: number;
      resolvedDir: string;
      lockPath: string;
      metadata: DataDirLockMetadata;
    };

type TryAcquireResult =
  | { kind: "acquired"; handle: HeldOsLock }
  | { kind: "contended" };

const heldLocks = new Map<string, HeldOsLock>();

function resolveLockTarget(dir: string): { resolvedDir: string; lockPath: string; key: string } {
  const resolvedDir = resolve(dir);
  const lockPath = join(resolvedDir, LOCK_FILENAME);
  const key = process.platform === "win32" ? lockPath.toLowerCase() : lockPath;
  return { resolvedDir, lockPath, key };
}

function buildLockMetadata(
  patch?: DataDirLockMetadataPatch,
  base?: DataDirLockMetadata,
): DataDirLockMetadata {
  const next: DataDirLockMetadata = {
    v: 2,
    pid: process.pid,
    startedAt: base?.startedAt ?? Date.now(),
  };
  const version = patch?.version ?? base?.version;
  const mode = patch?.mode ?? base?.mode;
  const port = patch?.port ?? base?.port;
  const uiOrigin = patch?.uiOrigin ?? base?.uiOrigin;
  if (typeof version === "string" && version.length > 0) next.version = version;
  if (mode === "desktop" || mode === "container" || mode === "cli") next.mode = mode;
  if (typeof port === "number" && Number.isInteger(port) && port > 0) next.port = port;
  if (typeof uiOrigin === "string" && uiOrigin.length > 0) next.uiOrigin = uiOrigin;
  return next;
}

function writeHeldLockMetadata(held: HeldOsLock, nextMeta: DataDirLockMetadata): void {
  const bytes = serializeMetadata(nextMeta);
  if (held.backend === "win32") {
    win32WriteAllAndTruncate(held.handle, bytes);
  } else {
    posixWriteAllAndTruncate(held.fd, bytes);
  }
  held.metadata = nextMeta;
}

function tryAcquireOsLockOnce(
  resolvedDir: string,
  lockPath: string,
  metadata: DataDirLockMetadata,
): TryAcquireResult {
  if (process.platform === "win32") {
    return tryAcquireWin32LockOnce(resolvedDir, lockPath, metadata);
  }
  return tryAcquirePosixLockOnce(resolvedDir, lockPath, metadata);
}

/**
 * 只读解析 `<dir>/pc-server.lock` 中的持有者诊断元数据。
 * 注意:本函数仅用于观测/报错展示,绝不作为锁是否被占用的判据(锁活性完全以 OS 内核锁为准)。
 */
export function readDataDirLockMetadataIn(dir: string): DataDirLockMetadata | null {
  const { lockPath } = resolveLockTarget(dir);
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const pid = Number(parsed.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const startedAtRaw = Number(parsed.startedAt);
    const meta: DataDirLockMetadata = {
      v: 2,
      pid,
      startedAt: Number.isFinite(startedAtRaw) && startedAtRaw > 0 ? startedAtRaw : 0,
    };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      meta.version = parsed.version;
    }
    if (parsed.mode === "desktop" || parsed.mode === "container" || parsed.mode === "cli") {
      meta.mode = parsed.mode;
    }
    const port = Number(parsed.port);
    if (Number.isSafeInteger(port) && port > 0) {
      meta.port = port;
    }
    if (typeof parsed.uiOrigin === "string" && parsed.uiOrigin.length > 0) {
      meta.uiOrigin = parsed.uiOrigin;
    }
    return meta;
  } catch {
    return null;
  }
}

export function readDataDirLockMetadata(): DataDirLockMetadata | null {
  return readDataDirLockMetadataIn(dataDir);
}

export function isDataDirLockHeldByCurrentProcessIn(dir: string): boolean {
  const { key } = resolveLockTarget(dir);
  return heldLocks.has(key);
}

/**
 * 获取指定数据目录的操作系统内核排他锁。
 * - 同进程对同一目录重复调用幂等返回锁路径(若传入新 metadata 则原地更新);
 * - 陈旧锁(上次关机/强杀/崩溃残留,无论其中的 PID 是否已被系统服务复用)首次尝试即直接拿锁覆写;
 * - 真被另一活实例持有时,在 waitMs(默认 2000ms)内按 pollMs(默认 50ms)有界退避重试,超时抛出 DataDirLockedError;
 * - 目录无权限或锁路径为同名目录等文件系统故障直接抛出原生 Error,绝不误报为"被另一实例使用"。
 */
export function acquireDataDirLockIn(
  dir: string,
  options: AcquireDataDirLockOptions = {},
): string {
  const { resolvedDir, lockPath, key } = resolveLockTarget(dir);
  const existing = heldLocks.get(key);
  if (existing) {
    if (options.metadata) {
      writeHeldLockMetadata(existing, buildLockMetadata(options.metadata, existing.metadata));
    }
    return existing.lockPath;
  }

  mkdirSync(resolvedDir, { recursive: true });

  const waitMs = Math.max(0, Math.trunc(options.waitMs ?? DEFAULT_WAIT_MS));
  const pollMs = Math.max(5, Math.trunc(options.pollMs ?? DEFAULT_POLL_MS));
  const deadline = Date.now() + waitMs;

  while (true) {
    const metadata = buildLockMetadata(options.metadata);
    const attempt = tryAcquireOsLockOnce(resolvedDir, lockPath, metadata);
    if (attempt.kind === "acquired") {
      heldLocks.set(key, attempt.handle);
      return lockPath;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      let holder = readDataDirLockMetadataIn(resolvedDir);
      if (!holder) {
        // 极端并发现场:获胜进程刚拿到内核锁、尚在数微秒内写入头部 JSON,短暂让步 5ms 再读一次诊断头
        sleepSyncMs(5);
        holder = readDataDirLockMetadataIn(resolvedDir);
      }
      throw new DataDirLockedError({
        dataDir: resolvedDir,
        lockPath,
        holder,
      });
    }

    sleepSyncMs(Math.min(pollMs, remaining));
  }
}

export function acquireDataDirLock(options?: AcquireDataDirLockOptions): string {
  return acquireDataDirLockIn(dataDir, options);
}

/**
 * 在当前进程已持有的打开锁句柄上原地增量补齐元数据(例如端口绑定成功后回填 `{ port, uiOrigin }`),
 * 全程不断锁、不重开句柄。若当前进程未持有该目录锁则安全返回 false。
 */
export function updateDataDirLockMetadataIn(
  dir: string,
  patch: DataDirLockMetadataPatch,
): boolean {
  const { key } = resolveLockTarget(dir);
  const held = heldLocks.get(key);
  if (!held) return false;
  try {
    writeHeldLockMetadata(held, buildLockMetadata(patch, held.metadata));
    return true;
  } catch {
    return false;
  }
}

export function updateDataDirLockMetadata(patch: DataDirLockMetadataPatch): boolean {
  return updateDataDirLockMetadataIn(dataDir, patch);
}

/**
 * 释放当前进程持有的指定数据目录内核锁:
 * - 仅操作当前进程内存登记的自有锁句柄,绝不触碰其他进程持有的锁文件;
 * - 先在原句柄上将文件截断为 0 字节清空过时元数据,再解锁并关闭句柄;
 * - 刻意保留 0 字节 `pc-server.lock` 占位而不 unlink,彻底根除 POSIX 下删文件引发的 Inode 竞态。
 */
export function releaseDataDirLockIn(dir: string): void {
  const { key } = resolveLockTarget(dir);
  const held = heldLocks.get(key);
  if (!held) return;
  heldLocks.delete(key);

  if (held.backend === "win32") {
    const k32 = getKernel32();
    try {
      win32WriteAllAndTruncate(held.handle, EMPTY_BYTES);
    } catch {
      /* 退出期磁盘异常不阻断解锁与关句柄 */
    }
    try {
      const overlapped = makeWin32SentinelOverlapped();
      k32.symbols.UnlockFileEx(held.handle, 0, 1, 0, ptr(overlapped));
    } catch {
      /* CloseHandle 亦会由内核兜底释放 */
    }
    try {
      k32.symbols.CloseHandle(held.handle);
    } catch {
      /* ignore */
    }
    return;
  }

  const posix = getPosixFlock();
  try {
    posixWriteAllAndTruncate(held.fd, EMPTY_BYTES);
  } catch {
    /* ignore */
  }
  try {
    posix.flock(held.fd, POSIX_LOCK_UN);
  } catch {
    /* closeSync 亦会由内核兜底释放 */
  }
  try {
    closeSync(held.fd);
  } catch {
    /* ignore */
  }
}

export function releaseDataDirLock(): void {
  releaseDataDirLockIn(dataDir);
}
