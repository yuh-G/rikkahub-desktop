// files/image-cache.ts — 图像物理缩略图与上游视觉线规衍生图的父侧并发调度 + 256MB LRU 旁车缓存管理
//
// 核心职责：
//   1. 快路径零进程开销：先经 inspectImageHeaderFromFile 仅读 64KB 文件头，90%+ 合规图像发给模型时
//      根本无需启动子进程或写 model-images 旁车；<=256×256 & <=32KB 极小图标无需写 thumbs 旁车。
//   2. 受控并发与在途合并：最多并行 2 个 "image-worker" 子进程；上传后台预热（低优先级队尾）与
//      前台发消息 / 首屏缩略图请求（高优先级队首）共享同一个在途 Promise，绝不重复解码同一文件。
//   3. 256 MB 磁盘 LRU 自动淘汰：model-images/ 超水位按清单访问时间从老到新整组回收，且天然与
//      files/ 隔离不污染备份导出包；附件删除或孤儿回收时同步精确清理。

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

import {
  IMAGE_WIRE_POLICY_VERSION,
  canHeaderPassthroughModelWire,
  canHeaderPassthroughThumbnail,
  inspectImageHeaderFromFile,
  isWireSafeImageMime,
  sniffImageHeader,
} from "../foundation/image-wire";
import { modelImagesCacheDir, thumbsCacheDir } from "../foundation/paths";
import { spawnSelf } from "../foundation/process-roles";
import type { StoredFile } from "../foundation/types";
import type { ImageWorkerTaskKind, WireImageCacheManifest } from "./image-worker";

export const MODEL_IMAGES_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const THUMBS_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const THUMB_CACHE_VERSION = 1;
const MAX_CONCURRENT_IMAGE_WORKERS = 2;
const IMAGE_WORKER_TIMEOUT_MS = 60_000;
const LRU_TOUCH_MIN_INTERVAL_MS = 60_000;
const STALE_TMP_MAX_AGE_MS = 10 * 60_000;
const MAX_WORKER_STDERR_BYTES = 8 * 1024;

export function computeThumbnailCacheKey(filePath: string): string | null {
  try {
    const resolved = resolve(filePath);
    const st = statSync(resolved);
    if (!st.isFile() || st.size <= 0) return null;
    const raw = `thumb-v${THUMB_CACHE_VERSION}|${resolved}|${Math.trunc(st.mtimeMs)}|${st.size}`;
    return createHash("sha256").update(raw).digest("hex").slice(0, 32);
  } catch {
    return null;
  }
}

export function thumbnailCachePath(fileId: number, filePath?: string | null): string {
  if (filePath) {
    const key = computeThumbnailCacheKey(filePath);
    if (key) return join(thumbsCacheDir, `${key}.bin`);
  }
  return join(thumbsCacheDir, `${fileId}.bin`);
}

function wireManifestPath(wireKey: string): string {
  return join(modelImagesCacheDir, `${wireKey}.json`);
}

export function computeModelImageCacheKey(filePath: string): string | null {
  try {
    const resolved = resolve(filePath);
    const st = statSync(resolved);
    if (!st.isFile() || st.size <= 0) return null;
    const raw = `v${IMAGE_WIRE_POLICY_VERSION}|${resolved}|${Math.trunc(st.mtimeMs)}|${st.size}`;
    return createHash("sha256").update(raw).digest("hex").slice(0, 32);
  } catch {
    return null;
  }
}

/** 识别纯矢量 XML SVG（浏览器原生无损光栅化，无需且不能进位图 WASM 解码器）。 */
function isLikelySvgFile(filePath: string, declaredMime?: string): boolean {
  if (declaredMime?.toLowerCase().includes("svg")) return true;
  if (filePath.toLowerCase().endsWith(".svg")) return true;
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return false;
  }
  try {
    const buf = new Uint8Array(512);
    const n = readSync(fd, buf, 0, 512, 0);
    if (n <= 0) return false;
    const head = Buffer.from(buf.buffer, 0, n).toString("utf8").trimStart().toLowerCase();
    return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

export function needsModelWireWorker(filePath: string, declaredMime?: string): boolean {
  if (!existsSync(filePath)) return false;
  if (isLikelySvgFile(filePath, declaredMime)) return false;
  const header = inspectImageHeaderFromFile(filePath);
  if (!header) return Boolean(declaredMime?.toLowerCase().startsWith("image/"));
  return !canHeaderPassthroughModelWire(header, header.byteLength);
}

function readValidWireManifest(wireKey: string, touchLru = false): WireImageCacheManifest | null {
  const manifestFile = wireManifestPath(wireKey);
  if (!existsSync(manifestFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(manifestFile, "utf8")) as WireImageCacheManifest;
    if (!raw || raw.version !== IMAGE_WIRE_POLICY_VERSION || !Array.isArray(raw.slices)) {
      return null;
    }
    if (!raw.passthrough) {
      if (raw.slices.length === 0) return null;
      for (const slice of raw.slices) {
        if (!slice?.file || !existsSync(join(modelImagesCacheDir, slice.file))) {
          return null;
        }
      }
    }
    if (touchLru) {
      try {
        const st = statSync(manifestFile);
        const now = Date.now();
        if (now - st.mtimeMs >= LRU_TOUCH_MIN_INTERVAL_MS) {
          const nowSec = now / 1000;
          utimesSync(manifestFile, nowSec, nowSec);
        }
      } catch {
        /* ignore */
      }
    }
    return raw;
  } catch {
    return null;
  }
}

// ── 受控并发队列 + 在途 Promise 合并 ─────────────────────────────────────────

interface QueuedWorkerJob {
  kind: ImageWorkerTaskKind;
  srcPath: string;
  srcMime: string;
  thumbOut?: string;
  wireKey?: string;
  resolve: (ok: boolean) => void;
}

const jobQueue: QueuedWorkerJob[] = [];
let activeWorkers = 0;
const inflightThumbs = new Map<string, { promise: Promise<boolean>; job: QueuedWorkerJob }>();
const inflightWires = new Map<string, { promise: Promise<boolean>; job: QueuedWorkerJob }>();

function promoteQueuedJob(target: QueuedWorkerJob): void {
  const idx = jobQueue.indexOf(target);
  if (idx > 0) {
    jobQueue.splice(idx, 1);
    jobQueue.unshift(target);
  }
}

function pumpImageWorkers(): void {
  while (activeWorkers < MAX_CONCURRENT_IMAGE_WORKERS && jobQueue.length > 0) {
    const job = jobQueue.shift();
    if (!job) break;
    activeWorkers += 1;
    void executeWorkerJob(job)
      .then((ok) => job.resolve(ok))
      .catch(() => job.resolve(false))
      .finally(() => {
        activeWorkers -= 1;
        pumpImageWorkers();
      });
  }
}

async function drainStderrBounded(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && total < MAX_WORKER_STDERR_BYTES) {
        const slice = value.subarray(0, MAX_WORKER_STDERR_BYTES - total);
        chunks.push(slice);
        total += slice.byteLength;
      }
    }
  } catch {
    /* ignore broken pipe on kill */
  } finally {
    reader.releaseLock();
  }
  return total > 0 ? Buffer.concat(chunks, total).toString("utf8").trim() : "";
}

async function executeWorkerJob(job: QueuedWorkerJob): Promise<boolean> {
  const child = spawnSelf("image-worker", {
    env: {
      ...process.env,
      RIKKAHUB_IMAGE_TASK_KIND: job.kind,
      RIKKAHUB_IMAGE_SRC_PATH: job.srcPath,
      RIKKAHUB_IMAGE_SRC_MIME: job.srcMime,
      ...(job.thumbOut ? { RIKKAHUB_IMAGE_THUMB_OUT: job.thumbOut } : {}),
      ...(job.wireKey
        ? {
            RIKKAHUB_IMAGE_WIRE_DIR: modelImagesCacheDir,
            RIKKAHUB_IMAGE_WIRE_KEY: job.wireKey,
          }
        : {}),
    },
    stdout: "ignore",
    stderr: "pipe",
  });

  const stderrPromise = drainStderrBounded(
    child.stderr && typeof child.stderr !== "number" ? child.stderr : null,
  );

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }, IMAGE_WORKER_TIMEOUT_MS);

  try {
    const [exitCode, stderrText] = await Promise.all([child.exited, stderrPromise]);
    if (timedOut || exitCode !== 0) {
      const detail = timedOut
        ? `image-worker timed out after ${IMAGE_WORKER_TIMEOUT_MS}ms`
        : stderrText || `image-worker exited with code ${exitCode}`;
      console.warn(`[image-cache] worker fallback (${job.kind}): ${detail}`);
      return false;
    }
    if (job.kind === "thumb" || job.kind === "both") {
      pruneThumbsCacheLru();
    }
    if (job.kind === "wire" || job.kind === "both") {
      pruneModelImagesCacheLru();
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

function scheduleWorkerJob(
  job: Omit<QueuedWorkerJob, "resolve">,
  highPriority: boolean,
): { promise: Promise<boolean>; queuedJob: QueuedWorkerJob } {
  let queuedJob!: QueuedWorkerJob;
  const promise = new Promise<boolean>((resolveJob) => {
    queuedJob = { ...job, resolve: resolveJob };
    if (highPriority) jobQueue.unshift(queuedJob);
    else jobQueue.push(queuedJob);
    pumpImageWorkers();
  });
  return { promise, queuedJob };
}

function enqueueThumbTask(thumbOut: string, srcPath: string, srcMime: string, highPriority: boolean): Promise<boolean> {
  const existing = inflightThumbs.get(thumbOut);
  if (existing) {
    if (highPriority) promoteQueuedJob(existing.job);
    return existing.promise;
  }
  const { promise: rawPromise, queuedJob } = scheduleWorkerJob(
    { kind: "thumb", srcPath, srcMime, thumbOut },
    highPriority,
  );
  const promise = rawPromise.finally(() => {
    inflightThumbs.delete(thumbOut);
  });
  inflightThumbs.set(thumbOut, { promise, job: queuedJob });
  return promise;
}

function enqueueWireTask(wireKey: string, srcPath: string, srcMime: string, highPriority: boolean): Promise<boolean> {
  const existing = inflightWires.get(wireKey);
  if (existing) {
    if (highPriority) promoteQueuedJob(existing.job);
    return existing.promise;
  }
  const { promise: rawPromise, queuedJob } = scheduleWorkerJob(
    { kind: "wire", srcPath, srcMime, wireKey },
    highPriority,
  );
  const promise = rawPromise.finally(() => {
    inflightWires.delete(wireKey);
  });
  inflightWires.set(wireKey, { promise, job: queuedJob });
  return promise;
}

// ── 上传 / 生图落盘后的异步后台预热 ──────────────────────────────────────────

export function warmImageCachesAsync(entry: Pick<StoredFile, "id" | "path" | "mime">): void {
  if (!entry.path || !existsSync(entry.path)) return;
  const mimeLower = (entry.mime || "").toLowerCase();
  const header = inspectImageHeaderFromFile(entry.path);
  if (!header && !mimeLower.startsWith("image/")) return;
  if (isLikelySvgFile(entry.path, entry.mime)) return;

  const thumbOut = thumbnailCachePath(entry.id, entry.path);
  const wantThumb =
    !existsSync(thumbOut) &&
    !inflightThumbs.has(thumbOut) &&
    !canHeaderPassthroughThumbnail(header, header?.byteLength ?? 0);

  const wireKey = computeModelImageCacheKey(entry.path);
  const wantWire =
    Boolean(wireKey) &&
    !canHeaderPassthroughModelWire(header, header?.byteLength ?? 0) &&
    readValidWireManifest(wireKey!) === null &&
    !inflightWires.has(wireKey!);

  if (wantThumb && wantWire && wireKey) {
    // 合并为单次 image-worker 调用：一张 15MB 原图只解码一次同时产出 128×128 缩略图与模型衍生图
    const { promise: rawCombined, queuedJob } = scheduleWorkerJob(
      {
        kind: "both",
        srcPath: entry.path,
        srcMime: entry.mime,
        thumbOut,
        wireKey,
      },
      false,
    );
    const combined = rawCombined.finally(() => {
      inflightThumbs.delete(thumbOut);
      inflightWires.delete(wireKey);
    });
    inflightThumbs.set(thumbOut, { promise: combined, job: queuedJob });
    inflightWires.set(wireKey, { promise: combined, job: queuedJob });
    return;
  }

  if (wantThumb) {
    void enqueueThumbTask(thumbOut, entry.path, entry.mime, false);
  }
  if (wantWire && wireKey) {
    void enqueueWireTask(wireKey, entry.path, entry.mime, false);
  }
}

// ── 物理缩略图读取与按需自愈（供 GET /api/files/:id/content?thumb=1 消费） ───

function detectThumbFileMime(filePath: string, fallbackMime: string): string {
  const header = inspectImageHeaderFromFile(filePath);
  return header?.mime ?? (fallbackMime || "image/jpeg");
}

export async function getOrCreateThumbnailFile(
  entry: Pick<StoredFile, "id" | "path" | "mime">,
): Promise<{ path: string; mime: string; cacheTag: string }> {
  const fallback = {
    path: entry.path,
    mime: entry.mime || "application/octet-stream",
    cacheTag: `${entry.id}:orig`,
  };
  if (!entry.path || !existsSync(entry.path)) return fallback;
  if (isLikelySvgFile(entry.path, entry.mime)) return fallback;

  const thumbKey = computeThumbnailCacheKey(entry.path);
  const thumbOut = thumbnailCachePath(entry.id, entry.path);
  const cacheTag = thumbKey ? `${thumbKey}:thumb` : `${entry.id}:thumb`;
  if (existsSync(thumbOut)) {
    try {
      const st = statSync(thumbOut);
      const now = Date.now();
      if (now - st.mtimeMs >= LRU_TOUCH_MIN_INTERVAL_MS) {
        const nowSec = now / 1000;
        utimesSync(thumbOut, nowSec, nowSec);
      }
    } catch {
      /* ignore */
    }
    return { path: thumbOut, mime: detectThumbFileMime(thumbOut, "image/jpeg"), cacheTag };
  }

  const header = inspectImageHeaderFromFile(entry.path);
  if (!header) return fallback;
  if (canHeaderPassthroughThumbnail(header, header.byteLength)) {
    return { path: entry.path, mime: header.mime, cacheTag };
  }

  const ok = await enqueueThumbTask(thumbOut, entry.path, entry.mime, true);
  if (ok && existsSync(thumbOut)) {
    return { path: thumbOut, mime: detectThumbFileMime(thumbOut, "image/jpeg"), cacheTag };
  }
  return { path: entry.path, mime: header.mime, cacheTag };
}

// ── 模型出站异步就绪保障与同步读取（供编排器与 message-builder 消费） ────────

export async function ensureModelImageFileReady(
  filePath: string,
  declaredMime?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!filePath || !existsSync(filePath) || signal?.aborted) return;
  if (!needsModelWireWorker(filePath, declaredMime)) return;
  const wireKey = computeModelImageCacheKey(filePath);
  if (!wireKey) return;
  if (readValidWireManifest(wireKey, true) !== null) return;

  const workerPromise = enqueueWireTask(wireKey, filePath, declaredMime ?? "", true);
  if (!signal) {
    await workerPromise;
    return;
  }
  await new Promise<void>((resolveWait) => {
    const onAbort = () => resolveWait();
    signal.addEventListener("abort", onAbort, { once: true });
    void workerPromise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolveWait();
    });
  });
}

export interface ModelWirePreparedReadResult {
  urls: string[];
  originalWidth?: number;
  originalHeight?: number;
}

/**
 * 同步读取本地图像文件对应的 1..N 条合规模型出站 data: URL 及原始视觉宽高：
 *   - 若存在 model-images 旁车清单（超限大图 / EXIF 旋转 / 极小图补白 / 极长图多片切片），直接读旁车分片；
 *   - 否则直接读原始文件字节（并用真实头部 MIME 校准 Content-Type）。
 */
export function readModelWirePreparedFromFile(
  filePath: string,
  fallbackMime?: string,
): ModelWirePreparedReadResult {
  if (!filePath || !existsSync(filePath)) return { urls: [] };
  const wireKey = computeModelImageCacheKey(filePath);
  if (wireKey) {
    const manifest = readValidWireManifest(wireKey, true);
    if (manifest && !manifest.passthrough && manifest.slices.length > 0) {
      const urls: string[] = [];
      for (const slice of manifest.slices) {
        const slicePath = join(modelImagesCacheDir, slice.file);
        const data = readFileSync(slicePath).toString("base64");
        urls.push(`data:${slice.mime};base64,${data}`);
      }
      return {
        urls,
        originalWidth: manifest.originalWidth,
        originalHeight: manifest.originalHeight,
      };
    }
  }

  const rawBytes = readFileSync(filePath);
  const sniffed = sniffImageHeader(rawBytes);
  const mime: string =
    (sniffed && isWireSafeImageMime(sniffed.mime) ? sniffed.mime : fallbackMime) || "image/png";
  return {
    urls: [`data:${mime};base64,${rawBytes.toString("base64")}`],
    ...(sniffed ? { originalWidth: sniffed.width, originalHeight: sniffed.height } : {}),
  };
}

export function readModelWireDataUrlsFromFile(filePath: string, fallbackMime?: string): string[] {
  return readModelWirePreparedFromFile(filePath, fallbackMime).urls;
}

/**
 * 零大内存分配估算一张本地图片的出站 Base64 字节数（供 24 MiB 历史总载荷水位裁决消费）。
 */
export function estimateModelWireBase64BytesFromFile(filePath: string, knownSize?: number): number {
  if (!filePath) return 0;
  const wireKey = computeModelImageCacheKey(filePath);
  if (wireKey) {
    const manifest = readValidWireManifest(wireKey, false);
    if (manifest && !manifest.passthrough && manifest.slices.length > 0) {
      let total = 0;
      for (const slice of manifest.slices) {
        total += Math.ceil(slice.bytes / 3) * 4;
      }
      return total;
    }
  }
  let rawBytes = knownSize ?? 0;
  if (rawBytes <= 0) {
    try {
      rawBytes = statSync(filePath).size;
    } catch {
      return 0;
    }
  }
  return Math.ceil(rawBytes / 3) * 4;
}

// ── 删除联动与 256 MB LRU 自动淘汰 ───────────────────────────────────────────

function removeWireCacheGroup(wireKey: string): void {
  const manifestFile = wireManifestPath(wireKey);
  try {
    if (existsSync(manifestFile)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as Partial<WireImageCacheManifest>;
        for (const slice of parsed.slices ?? []) {
          if (slice?.file) {
            try {
              unlinkSync(join(modelImagesCacheDir, slice.file));
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* ignore */
      }
      unlinkSync(manifestFile);
    }
  } catch {
    /* ignore */
  }
  // 兜底扫前缀 <wireKey>-*.bin，防清单损坏时残留分片
  try {
    if (existsSync(modelImagesCacheDir)) {
      const prefix = `${wireKey}-`;
      for (const name of readdirSync(modelImagesCacheDir)) {
        if (name.startsWith(prefix) && name.endsWith(".bin")) {
          try {
            unlinkSync(join(modelImagesCacheDir, name));
          } catch {
            /* ignore */
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * 附件被物理删除或孤儿回收时同步清除其缩略图与模型衍生缓存。
 * 注意：须在 unlinkSync(filePath) 删除原文件之前调用，以便通过原文件 stat 精确定位 wireKey。
 */
export function purgeCachedImageArtifactsForFile(fileId: number, filePath?: string | null): void {
  const candidates = new Set<string>([thumbnailCachePath(fileId)]);
  if (filePath) {
    candidates.add(thumbnailCachePath(fileId, filePath));
  }
  for (const thumbPath of candidates) {
    try {
      if (existsSync(thumbPath)) unlinkSync(thumbPath);
    } catch {
      /* ignore */
    }
  }
  if (filePath) {
    const wireKey = computeModelImageCacheKey(filePath);
    if (wireKey) removeWireCacheGroup(wireKey);
  }
}

export function pruneThumbsCacheLru(maxBytes: number = THUMBS_CACHE_MAX_BYTES): number {
  if (!existsSync(thumbsCacheDir)) return 0;
  let names: string[];
  try {
    names = readdirSync(thumbsCacheDir);
  } catch {
    return 0;
  }
  const now = Date.now();
  const entries: Array<{ full: string; mtimeMs: number; size: number }> = [];
  let totalBytes = 0;
  for (const name of names) {
    const full = join(thumbsCacheDir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (name.endsWith(".tmp")) {
      if (now - st.mtimeMs >= STALE_TMP_MAX_AGE_MS) {
        try {
          unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
      continue;
    }
    entries.push({ full, mtimeMs: st.mtimeMs, size: st.size });
    totalBytes += st.size;
  }
  if (totalBytes <= maxBytes) return 0;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let freed = 0;
  for (const entry of entries) {
    if (totalBytes - freed <= maxBytes) break;
    try {
      unlinkSync(entry.full);
      freed += entry.size;
    } catch {
      /* ignore */
    }
  }
  return freed;
}

export function pruneModelImagesCacheLru(maxBytes: number = MODEL_IMAGES_CACHE_MAX_BYTES): number {
  if (!existsSync(modelImagesCacheDir)) return 0;
  mkdirSync(modelImagesCacheDir, { recursive: true });
  let names: string[];
  try {
    names = readdirSync(modelImagesCacheDir);
  } catch {
    return 0;
  }

  const now = Date.now();
  const groups = new Map<string, { mtimeMs: number; hasManifest: boolean; size: number; files: string[] }>();
  let totalBytes = 0;

  for (const name of names) {
    const full = join(modelImagesCacheDir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    if (name.endsWith(".tmp")) {
      if (now - st.mtimeMs > STALE_TMP_MAX_AGE_MS) {
        try {
          unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
      continue;
    }

    const keyMatch = name.match(/^([0-9a-f]{32})(?:-\d+\.bin|\.json)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1]!;
    const group = groups.get(key) ?? { mtimeMs: 0, hasManifest: false, size: 0, files: [] };
    group.size += st.size;
    group.files.push(full);
    if (name.endsWith(".json")) {
      group.mtimeMs = st.mtimeMs;
      group.hasManifest = true;
    } else if (!group.hasManifest) {
      group.mtimeMs = Math.max(group.mtimeMs, st.mtimeMs);
    }
    groups.set(key, group);
    totalBytes += st.size;
  }

  if (totalBytes <= maxBytes) return 0;

  const sorted = [...groups.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  let evictedGroups = 0;
  for (const [, group] of sorted) {
    if (totalBytes <= maxBytes) break;
    for (const file of group.files) {
      try {
        unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
    totalBytes -= group.size;
    evictedGroups += 1;
  }
  return evictedGroups;
}
