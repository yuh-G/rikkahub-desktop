// backup/archive/remote-storage.ts — WebDAV & S3 纯流式远端存储传输层（零全局 state / export / import 耦合）
//
// 核心契约（第四章 §4.2，修复 P1-1 & D-11）：
//   1. `S3Config.path` 与 `WebDavConfig.path` 完整支持自定义目录与空串 `""`（直指存储桶根 / WebDAV 根）；
//   2. 云端备份统一命名为 `backup_<timestamp>.zip`，100% 兼容 Android `S3Sync.kt:55` / `WebDavSync.kt:57`
//      的 `startsWith("${prefix}backup_") && endsWith(".zip")` 列表过滤，同时识别历史 `rikkahub-backup-*.zip`；
//   3. S3 `ListObjectsV2` 严格使用单遍 XML 实体反转义（`&amp;` / `&#...;` 等），保留原始空格，且仅枚举当前层级文件；
//   4. 上传与下载流全程搭载 180 秒字节空闲看门狗（`StreamIdleTimeoutError`）：持续传输 10 GB 大包永不误杀，
//      断网半开连接无字节进展满 180s 自动 abort，杜绝永久挂死占锁；
//   5. 原生支持 HTTP `Range` 尾块零内存探针（`webDavProbeArchive` / `s3ProbeArchive`），无需下载数 GB 包体
//      即可在恢复确认前探测远端包格式与所含数据域。

import { createHash, createHmac } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { s3BackupPrefix, webDavPathSegments } from "../../app-config/backup-config";
import type { S3Config, WebDavConfig } from "../../foundation/types";
import { backupStamp } from "../../foundation/utils";
import type { ArchiveInspection, BackupProgressCallback, RemoteBackupObject } from "../types";
import {
  type ArchiveProbeSlice,
  classifyAndRefineFromSlices,
  DEFAULT_HEAD_PROBE_BYTES,
  DEFAULT_TAIL_PROBE_BYTES,
  probeCentralDirectoryTail,
} from "./inspect";
import { parseCentralDirectoryEntries } from "./zip-reader";

export const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const MAX_S3_LIST_PAGES = 50;
const MAX_PROBE_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;

/** 双端互通文件名匹配（导出恒用 `backup_<stamp>.zip`；列表兼容 `backup_*.zip` 与 `rikkahub-backup-*.zip`）。 */
export const CLOUD_BACKUP_FILENAME_RE = /^(?:backup_|rikkahub-backup-).*\.zip$/i;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RemoteRequestOptions {
  /** 控制面请求（PROPFIND / MKCOL / ListObjects / DELETE）总超时，默认 30s。 */
  timeoutMs?: number;
  /** 可选外部取消信号。 */
  signal?: AbortSignal;
  /** 单测注入自定义 fetch 实现（默认全局 `fetch`）。 */
  fetchImpl?: FetchLike;
}

export interface RemoteTransferOptions extends RemoteRequestOptions {
  /** 流式上传/下载的字节空闲超时（连续无字节流动才触发），默认 180s。 */
  idleTimeoutMs?: number;
  onProgress?: BackupProgressCallback;
}

export class StreamIdleTimeoutError extends Error {
  readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs: number, operation = "远端备份传输") {
    super(`${operation}超时：连续 ${Math.round(idleTimeoutMs / 1000)} 秒无任何数据响应`);
    this.name = "StreamIdleTimeoutError";
    this.idleTimeoutMs = idleTimeoutMs;
  }
}

export function makeCloudBackupFileName(date: Date = new Date()): string {
  return `backup_${backupStamp(date)}.zip`;
}

/**
 * 单遍无损 XML 实体反转义（绝不折叠连续空白符，确保 S3 `<Key>` 与 `<NextContinuationToken>` 逐字节精确）。
 */
export function unescapeXmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|quot|apos|amp));/g,
    (full, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
      }
      switch (named) {
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return "\"";
        case "apos":
          return "'";
        case "amp":
          return "&";
        default:
          return full;
      }
    },
  );
}

/**
 * 校验单层远端备份文件名（禁止空名、斜杠、".." 与控制字符）。
 */
export function validateCloudBackupFileName(rawFileName: string): string {
  const trimmed = rawFileName.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`非法的远端备份文件名：${JSON.stringify(rawFileName)}`);
  }
  return trimmed;
}

function compareRemoteBackupsDesc(a: RemoteBackupObject, b: RemoteBackupObject): number {
  const ta = Date.parse(a.lastModified || "");
  const tb = Date.parse(b.lastModified || "");
  const aValid = Number.isFinite(ta);
  const bValid = Number.isFinite(tb);
  if (aValid && bValid && tb !== ta) return tb - ta;
  if (aValid !== bValid) return bValid ? 1 : -1;
  return b.displayName.localeCompare(a.displayName);
}

export interface IdleWatchdog {
  readonly signal: AbortSignal;
  touch(): void;
  clear(): void;
  unwrapError(err: unknown): Error;
}

export function createIdleWatchdog(
  idleTimeoutMs: number,
  operationLabel: string,
  externalSignal?: AbortSignal,
): IdleWatchdog {
  const controller = new AbortController();
  let timedOutError: StreamIdleTimeoutError | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error(`${operationLabel}已取消`));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const arm = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (idleTimeoutMs <= 0 || controller.signal.aborted) return;
    timer = setTimeout(() => {
      timedOutError = new StreamIdleTimeoutError(idleTimeoutMs, operationLabel);
      controller.abort(timedOutError);
    }, idleTimeoutMs);
  };

  arm();

  return {
    signal: controller.signal,
    touch() {
      arm();
    },
    clear() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
    unwrapError(err: unknown): Error {
      if (timedOutError) return timedOutError;
      return err instanceof Error ? err : new Error(String(err));
    },
  };
}

function writeAllSync(fd: number, buf: Uint8Array, position: number): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset, position + offset);
    if (written <= 0) throw new Error("Failed to write downloaded archive chunk to disk");
    offset += written;
  }
}

function computeFileSha256HexSync(filePath: string): string {
  const fd = openSync(filePath, "r");
  try {
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES);
    let pos = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

function createFileUploadStream(
  localZipPath: string,
  totalSize: number,
  watchdog: IdleWatchdog,
  onProgress?: BackupProgressCallback,
): { stream: ReadableStream<Uint8Array>; closeFileHandle: () => void } {
  let fd: number | null = openSync(localZipPath, "r");
  let uploaded = 0;

  const closeFileHandle = () => {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
      fd = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (fd === null) {
        ctrl.close();
        return;
      }
      try {
        const buf = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES);
        const n = readSync(fd, buf, 0, buf.length, uploaded);
        watchdog.touch();
        if (n <= 0) {
          closeFileHandle();
          ctrl.close();
          return;
        }
        const chunk = new Uint8Array(buf.buffer, buf.byteOffset, n);
        ctrl.enqueue(chunk);
        uploaded += n;
        watchdog.touch();
        if (totalSize > 0) {
          const pct = Math.min(100, Math.round((uploaded / totalSize) * 100));
          onProgress?.(`正在上传 (${pct}%)`, pct);
        }
      } catch (err) {
        closeFileHandle();
        ctrl.error(err);
      }
    },
    cancel() {
      closeFileHandle();
    },
  });

  return { stream, closeFileHandle };
}

async function streamResponseBodyToFile(
  response: Response,
  destZipPath: string,
  watchdog: IdleWatchdog,
  onProgress?: BackupProgressCallback,
): Promise<number> {
  const body = response.body;
  if (!body) {
    throw new Error("远端服务器返回了空的响应体");
  }
  const declaredTotal = Number(response.headers.get("Content-Length") || "0");
  mkdirSync(dirname(destZipPath), { recursive: true });
  const fd = openSync(destZipPath, "w");
  let fdClosed = false;
  const reader = body.getReader();
  let downloaded = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      watchdog.touch();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      writeAllSync(fd, value, downloaded);
      downloaded += value.byteLength;
      if (declaredTotal > 0) {
        const pct = Math.min(100, Math.round((downloaded / declaredTotal) * 100));
        onProgress?.(`正在下载 (${pct}%)`, pct);
      }
    }
    closeSync(fd);
    fdClosed = true;
    return downloaded;
  } catch (err) {
    if (!fdClosed) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (existsSync(destZipPath)) rmSync(destZipPath, { force: true });
    } catch { /* ignore */ }
    throw watchdog.unwrapError(err);
  } finally {
    reader.releaseLock();
  }
}

// ============================================================================
// WebDAV 客户端
// ============================================================================

function webDavAuthHeader(config: Pick<WebDavConfig, "username" | "password">): Record<string, string> {
  return config.username || config.password
    ? { Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64")}` }
    : {};
}

export function webDavBuildUrl(config: Pick<WebDavConfig, "url" | "path">, ...subSegments: string[]): string {
  const base = config.url.trim().replace(/\/+$/, "");
  if (!base) throw new Error("WebDAV URL 为空");
  const allSegments = [
    ...webDavPathSegments(config),
    ...subSegments
      .map((s) => s.trim().replace(/^\/+|\/+$/g, ""))
      .filter(Boolean),
  ];
  if (allSegments.length === 0) return base;
  const encoded = allSegments.map((seg) => encodeURIComponent(seg)).join("/");
  return `${base}/${encoded}`;
}

async function webDavControlRequest(
  config: WebDavConfig,
  method: string,
  targetUrl: string,
  init: RequestInit = {},
  options?: RemoteRequestOptions,
): Promise<Response> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(timeoutMs, `WebDAV ${method}`, options?.signal);
  const headers: Record<string, string> = {
    ...webDavAuthHeader(config),
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  try {
    return await fetchFn(targetUrl, {
      ...init,
      method,
      headers,
      signal: watchdog.signal,
    });
  } catch (err) {
    throw watchdog.unwrapError(err);
  } finally {
    watchdog.clear();
  }
}

/**
 * 确保 WebDAV 目标备份集合目录存在：
 * - 当 `config.path === ""` 时仅用 `PROPFIND Depth: 0` 校验根端点连通性；
 * - 当多层子目录（如 `backups/rikkahub/pc`）尚不存在且直接 `MKCOL` 返回 `409 Conflict` 时，
 *   自动逐级补建父集合目录（遵循 RFC 4918 §9.3.1）。
 */
export async function webDavEnsureCollection(
  config: WebDavConfig,
  options?: RemoteRequestOptions,
): Promise<void> {
  const propfindBody =
    "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
    "<D:propfind xmlns:D=\"DAV:\"><D:prop><D:resourcetype/></D:prop></D:propfind>";
  const targetUrl = webDavBuildUrl(config);
  const check = await webDavControlRequest(
    config,
    "PROPFIND",
    targetUrl,
    {
      headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
      body: propfindBody,
    },
    options,
  );
  if (check.ok || check.status === 207) return;
  if (check.status === 401 || check.status === 403) {
    const body = (await check.text()).slice(0, 500);
    throw new Error(`WebDAV 鉴权失败：${check.status} ${body}`);
  }

  const segments = webDavPathSegments(config);
  if (segments.length === 0) {
    const body = (await check.text()).slice(0, 500);
    throw new Error(`WebDAV 根目录访问失败：${check.status} ${body}`);
  }

  const directMkcol = await webDavControlRequest(config, "MKCOL", targetUrl, {}, options);
  if (directMkcol.ok || directMkcol.status === 405) return;

  if (directMkcol.status === 409 && segments.length > 1) {
    const rootOnlyConfig: WebDavConfig = { ...config, path: "" };
    const prefixSegs: string[] = [];
    for (const seg of segments) {
      prefixSegs.push(seg);
      const stepUrl = webDavBuildUrl(rootOnlyConfig, ...prefixSegs);
      const res = await webDavControlRequest(config, "MKCOL", stepUrl, {}, options);
      if (!res.ok && res.status !== 405) {
        const text = (await res.text()).slice(0, 500);
        throw new Error(`WebDAV 创建目录失败：${res.status} ${text}`);
      }
    }
    return;
  }

  const errText = (await directMkcol.text()).slice(0, 500);
  throw new Error(`WebDAV 创建目录失败：${directMkcol.status} ${errText}`);
}

function extractXmlTagText(block: string, localTagName: string): string {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localTagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localTagName}>`,
    "i",
  );
  const match = block.match(re);
  if (!match) return "";
  return unescapeXmlEntities(match[1].replace(/<[^>]+>/g, "")).trim();
}

function parseWebDavPropfindItems(xml: string): Array<RemoteBackupObject & { isCollection: boolean }> {
  const blocks = xml.match(/<(?:[A-Za-z0-9_-]+:)?response\b[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) ?? [];
  return blocks.map((block) => {
    const href = extractXmlTagText(block, "href");
    const rawSegment = href.replace(/\/+$/, "").split("/").pop() ?? "";
    let decodedSegment = rawSegment;
    try {
      decodedSegment = decodeURIComponent(rawSegment);
    } catch {
      /* 保留原文防畸形 % 炸裂整个列表 */
    }
    const explicitDisplayName = extractXmlTagText(block, "displayname");
    // 部分 WebDAV 服务端（如 Nextcloud/Apache）displayname 可能为空或返回完整子路径，始终收敛到纯文件名校验
    const candidateName = explicitDisplayName && !explicitDisplayName.includes("/")
      ? explicitDisplayName
      : decodedSegment;
    return {
      href,
      displayName: candidateName,
      size: Number(extractXmlTagText(block, "getcontentlength")) || 0,
      lastModified: extractXmlTagText(block, "getlastmodified"),
      isCollection: /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block),
    };
  });
}

export async function webDavListBackups(
  config: WebDavConfig,
  options?: RemoteRequestOptions,
): Promise<RemoteBackupObject[]> {
  await webDavEnsureCollection(config, options);
  const propfindBody =
    "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
    "<D:propfind xmlns:D=\"DAV:\"><D:prop>" +
    "<D:displayname/><D:getcontentlength/><D:getlastmodified/><D:resourcetype/>" +
    "</D:prop></D:propfind>";
  const response = await webDavControlRequest(
    config,
    "PROPFIND",
    webDavBuildUrl(config),
    {
      headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
      body: propfindBody,
    },
    options,
  );
  const text = await response.text();
  if (!response.ok && response.status !== 207) {
    throw new Error(`WebDAV 列表失败：${response.status} ${text.slice(0, 500)}`);
  }
  return parseWebDavPropfindItems(text)
    .filter((item) => !item.isCollection && CLOUD_BACKUP_FILENAME_RE.test(item.displayName))
    .map(({ href, displayName, size, lastModified }) => ({ href, displayName, size, lastModified }))
    .sort(compareRemoteBackupsDesc);
}

export async function webDavUploadFile(
  config: WebDavConfig,
  rawFileName: string,
  localZipPath: string,
  options?: RemoteTransferOptions,
): Promise<{ fileName: string; size: number }> {
  const fileName = validateCloudBackupFileName(rawFileName);
  const size = statSync(localZipPath).size;
  await webDavEnsureCollection(config, options);

  const fetchFn = options?.fetchImpl ?? fetch;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(idleTimeoutMs, "WebDAV 备份上传", options?.signal);
  let closeUploadFd: (() => void) | null = null;
  try {
    options?.onProgress?.("正在上传...", 0);
    const { stream: bodyStream, closeFileHandle } = createFileUploadStream(
      localZipPath,
      size,
      watchdog,
      options?.onProgress,
    );
    closeUploadFd = closeFileHandle;
    const response = await fetchFn(webDavBuildUrl(config, fileName), {
      method: "PUT",
      headers: {
        ...webDavAuthHeader(config),
        "Content-Type": "application/zip",
        "Content-Length": String(size),
      },
      body: bodyStream as unknown as BodyInit,
      signal: watchdog.signal,
    });
    watchdog.touch();
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`WebDAV 备份失败：${response.status} ${text.slice(0, 500)}`);
    }
    return { fileName, size };
  } catch (err) {
    throw watchdog.unwrapError(err);
  } finally {
    closeUploadFd?.();
    watchdog.clear();
  }
}

export async function webDavDownloadToFile(
  config: WebDavConfig,
  rawFileName: string,
  destZipPath: string,
  options?: RemoteTransferOptions,
): Promise<{ size: number }> {
  const fileName = validateCloudBackupFileName(rawFileName);
  const fetchFn = options?.fetchImpl ?? fetch;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(idleTimeoutMs, "WebDAV 备份下载", options?.signal);
  try {
    options?.onProgress?.("正在下载...", 0);
    const response = await fetchFn(webDavBuildUrl(config, fileName), {
      method: "GET",
      headers: webDavAuthHeader(config),
      signal: watchdog.signal,
    });
    watchdog.touch();
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`WebDAV 下载失败：${response.status} ${text.slice(0, 500)}`);
    }
    const size = await streamResponseBodyToFile(response, destZipPath, watchdog, options?.onProgress);
    return { size };
  } catch (err) {
    throw watchdog.unwrapError(err);
  } finally {
    watchdog.clear();
  }
}

export async function webDavDeleteBackup(
  config: WebDavConfig,
  rawFileName: string,
  options?: RemoteRequestOptions,
): Promise<void> {
  const fileName = validateCloudBackupFileName(rawFileName);
  const response = await webDavControlRequest(config, "DELETE", webDavBuildUrl(config, fileName), {}, options);
  const text = await response.text();
  if (!response.ok && response.status !== 204) {
    throw new Error(`WebDAV 删除失败：${response.status} ${text.slice(0, 500)}`);
  }
}

// ============================================================================
// S3 (AWS Signature Version 4) 客户端
// ============================================================================

function sha256Hex(payload: string | Uint8Array): string {
  return createHash("sha256").update(payload).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function awsUriEncode(value: string, encodeSlash: boolean): string {
  let result = "";
  for (const ch of value) {
    if (/[A-Za-z0-9_.~-]/.test(ch)) {
      result += ch;
    } else if (ch === "/") {
      result += encodeSlash ? "%2F" : "/";
    } else {
      const buf = Buffer.from(ch, "utf8");
      for (const byte of buf) {
        result += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    }
  }
  return result;
}

function effectiveS3Region(config: Pick<S3Config, "endpoint" | "region">): string {
  const region = config.region.trim();
  if (!config.endpoint.trim() && (region === "" || region.toLowerCase() === "auto")) {
    return "us-east-1";
  }
  return region || "us-east-1";
}

function s3EndpointHost(config: Pick<S3Config, "endpoint" | "region">): {
  protocol: string;
  host: string;
  base: string;
} {
  const explicit = config.endpoint.trim().replace(/\/+$/, "");
  if (explicit) {
    const parsed = new URL(/^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`);
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return {
      protocol: parsed.protocol,
      host: parsed.host,
      base: `${parsed.protocol}//${parsed.host}${basePath}`,
    };
  }
  const host = `s3.${effectiveS3Region(config)}.amazonaws.com`;
  return { protocol: "https:", host, base: `https://${host}` };
}

function normalizeEncodedUrlPathname(rawPathname: string): string {
  const clean = rawPathname.replace(/\/+$/, "");
  if (!clean) return "";
  return clean
    .split("/")
    .map((seg) => {
      if (!seg) return "";
      try {
        return awsUriEncode(decodeURIComponent(seg), true);
      } catch {
        return awsUriEncode(seg, true);
      }
    })
    .join("/");
}

function s3RequestUrl(
  config: Pick<S3Config, "endpoint" | "region" | "bucket" | "pathStyle">,
  key: string,
  query: Record<string, string>,
): {
  requestUrl: string;
  canonicalUri: string;
  canonicalQuery: string;
  host: string;
} {
  const cleanBucket = config.bucket.trim();
  const explicit = config.endpoint.trim().replace(/\/+$/, "");
  const parsedPathname = explicit
    ? new URL(/^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`).pathname
    : "";
  const baseUriPrefix = normalizeEncodedUrlPathname(parsedPathname);
  const { protocol, host } = s3EndpointHost(config);
  const base = `${protocol}//${host}${baseUriPrefix}`;
  const pathStyle = config.pathStyle;
  const cleanKey = key.replace(/^\/+/, "");
  const encodedKeyPath = cleanKey ? `/${awsUriEncode(cleanKey, false)}` : "/";
  const bucketEncoded = awsUriEncode(cleanBucket, true);

  // 对齐 Android AwsSignatureV4.kt:177：阿里云 OSS / 腾讯云 COS 用户可能直接粘贴已带 `<bucket>.` 前缀的虚拟主机 Endpoint
  const hostAlreadyHasBucketPrefix =
    !pathStyle && host.toLowerCase().startsWith(`${cleanBucket.toLowerCase()}.`);
  const finalHost = pathStyle || hostAlreadyHasBucketPrefix ? host : `${cleanBucket}.${host}`;
  const url = pathStyle
    ? `${base}/${bucketEncoded}${encodedKeyPath}`
    : `${protocol}//${finalHost}${baseUriPrefix}${encodedKeyPath}`;

  const sortedQuery = Object.entries(query).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQuery = sortedQuery
    .map(([k, v]) => `${awsUriEncode(k, true)}=${awsUriEncode(v, true)}`)
    .join("&");
  const canonicalUri = pathStyle
    ? `${baseUriPrefix}/${bucketEncoded}${encodedKeyPath}`
    : `${baseUriPrefix}${encodedKeyPath}` || "/";

  return {
    requestUrl: canonicalQuery ? `${url}?${canonicalQuery}` : url,
    canonicalUri,
    canonicalQuery,
    host: finalHost,
  };
}

export function s3SignRequest(
  config: S3Config,
  method: string,
  key: string,
  query: Record<string, string>,
  payload: Uint8Array,
  options?: {
    payloadHashOverride?: string;
    extraSignedHeaders?: Record<string, string>;
    now?: Date;
  },
): { requestUrl: string; headers: Record<string, string> } {
  const accessKeyId = config.accessKeyId.trim();
  const secretAccessKey = config.secretAccessKey.trim();
  const bucket = config.bucket.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("S3 凭据未配置");
  }
  if (!bucket) {
    throw new Error("S3 bucket 未配置");
  }
  const { requestUrl, canonicalUri, canonicalQuery, host } = s3RequestUrl(
    { ...config, bucket },
    key,
    query,
  );
  const now = options?.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = options?.payloadHashOverride ?? sha256Hex(payload);

  const headersToSign: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (options?.extraSignedHeaders) {
    for (const [k, v] of Object.entries(options.extraSignedHeaders)) {
      headersToSign[k.toLowerCase()] = v;
    }
  }

  const sortedHeaderKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((name) => `${name}:${headersToSign[name].trim()}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const region = effectiveS3Region(config);
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    requestUrl,
    headers: {
      ...headersToSign,
      Authorization: authorization,
    },
  };
}

/**
 * 解析 S3 备份对象的安全 Key：同时兼容传入裸 `displayName`（如 `backup_xxx.zip`）或已带当前前缀的 `href`，
 * 并严格阻断跨目录 `/`、`\`、`..` 逃逸。
 */
export function resolveS3BackupKey(
  config: Pick<S3Config, "path">,
  fileNameOrKey: string,
): { key: string; fileName: string } {
  const prefix = s3BackupPrefix(config);
  const trimmed = fileNameOrKey.trim();
  const relative = prefix && trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  const fileName = validateCloudBackupFileName(relative);
  return {
    key: `${prefix}${fileName}`,
    fileName,
  };
}

async function s3ControlRequest(
  config: S3Config,
  method: string,
  key: string,
  options?: RemoteRequestOptions & {
    query?: Record<string, string>;
    extraHeaders?: Record<string, string>;
  },
): Promise<Response> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(timeoutMs, `S3 ${method}`, options?.signal);
  try {
    const { requestUrl, headers } = s3SignRequest(
      config,
      method,
      key,
      options?.query ?? {},
      Buffer.alloc(0),
    );
    return await fetchFn(requestUrl, {
      method,
      headers: {
        ...headers,
        ...(options?.extraHeaders ?? {}),
      },
      signal: watchdog.signal,
    });
  } catch (err) {
    throw watchdog.unwrapError(err);
  } finally {
    watchdog.clear();
  }
}

export async function s3TestConnection(
  config: S3Config,
  options?: RemoteRequestOptions,
): Promise<void> {
  const prefix = s3BackupPrefix(config);
  const query: Record<string, string> = { "list-type": "2", "max-keys": "1" };
  if (prefix) query.prefix = prefix;
  const response = await s3ControlRequest(config, "GET", "", { ...options, query });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`S3 测试失败：${response.status} ${text.slice(0, 500)}`);
  }
}

/**
 * 解析 S3 `ListObjectsV2` XML 响应（支持 XML 实体反转义与当前目录层级过滤）。
 */
export function parseS3ListXmlPage(
  xml: string,
  prefix: string,
): {
  items: RemoteBackupObject[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  const items: RemoteBackupObject[] = [];
  const blocks = xml.match(/<Contents\b[^>]*>[\s\S]*?<\/Contents>/gi) ?? [];
  for (const block of blocks) {
    const keyMatch = block.match(/<Key>([\s\S]*?)<\/Key>/i);
    if (!keyMatch) continue;
    const fileKey = unescapeXmlEntities(keyMatch[1]);
    if (!fileKey.startsWith(prefix)) continue;
    const relName = fileKey.slice(prefix.length);
    // 严格只取当前配置目录下的直接备份文件，排除更深子目录（如 prefix="" 时排除 other_dir/backup_1.zip）
    if (!relName || relName.includes("/") || !CLOUD_BACKUP_FILENAME_RE.test(relName)) {
      continue;
    }
    const sizeMatch = block.match(/<Size>(\d+)<\/Size>/i);
    const lastMatch = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/i);
    items.push({
      href: fileKey,
      displayName: relName,
      size: Number(sizeMatch?.[1] ?? 0),
      lastModified: lastMatch ? unescapeXmlEntities(lastMatch[1]).trim() : "",
    });
  }

  const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const tokenMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/i);
  const nextContinuationToken = isTruncated && tokenMatch
    ? unescapeXmlEntities(tokenMatch[1]).trim()
    : null;

  return { items, isTruncated, nextContinuationToken };
}

export async function s3ListBackups(
  config: S3Config,
  options?: RemoteRequestOptions,
): Promise<RemoteBackupObject[]> {
  const prefix = s3BackupPrefix(config);
  const collected: RemoteBackupObject[] = [];
  let continuationToken: string | null = null;

  for (let page = 0; page < MAX_S3_LIST_PAGES; page += 1) {
    const query: Record<string, string> = {
      "list-type": "2",
      "max-keys": "1000",
      delimiter: "/",
    };
    // 与 Android S3Client.kt:279 对齐：path 为 "" 时不附带空 prefix 参数
    if (prefix !== "") {
      query.prefix = prefix;
    }
    if (continuationToken) {
      query["continuation-token"] = continuationToken;
    }

    const response = await s3ControlRequest(config, "GET", "", { ...options, query });
    const xml = await response.text();
    if (!response.ok) {
      throw new Error(`S3 列表失败：${response.status} ${xml.slice(0, 500)}`);
    }
    const parsed = parseS3ListXmlPage(xml, prefix);
    collected.push(...parsed.items);
    if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
    continuationToken = parsed.nextContinuationToken;
  }

  collected.sort(compareRemoteBackupsDesc);
  return collected;
}

export async function s3UploadFile(
  config: S3Config,
  rawFileName: string,
  localZipPath: string,
  options?: RemoteTransferOptions,
): Promise<{ key: string; fileName: string; size: number }> {
  const { key, fileName } = resolveS3BackupKey(config, rawFileName);
  const size = statSync(localZipPath).size;
  const fetchFn = options?.fetchImpl ?? fetch;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(idleTimeoutMs, "S3 备份上传", options?.signal);
  let closeUploadFd: (() => void) | null = null;

  try {
    options?.onProgress?.("正在上传...", 0);
    const payloadSha256 = computeFileSha256HexSync(localZipPath);
    const { stream: bodyStream, closeFileHandle } = createFileUploadStream(
      localZipPath,
      size,
      watchdog,
      options?.onProgress,
    );
    closeUploadFd = closeFileHandle;
    const { requestUrl, headers } = s3SignRequest(config, "PUT", key, {}, Buffer.alloc(0), {
      payloadHashOverride: payloadSha256,
    });
    const response = await fetchFn(requestUrl, {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": "application/zip",
        "Content-Length": String(size),
      },
      body: bodyStream as unknown as BodyInit,
      signal: watchdog.signal,
    });
    watchdog.touch();
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`S3 备份失败：${response.status} ${text.slice(0, 500)}`);
    }
    return { key, fileName, size };
  } catch (err) {
    throw watchdog.unwrapError(err);
  } finally {
    closeUploadFd?.();
    watchdog.clear();
  }
}

export async function s3DownloadToFile(
  config: S3Config,
  fileNameOrKey: string,
  destZipPath: string,
  options?: RemoteTransferOptions,
): Promise<{ size: number }> {
  const { key } = resolveS3BackupKey(config, fileNameOrKey);
  const fetchFn = options?.fetchImpl ?? fetch;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(idleTimeoutMs, "S3 备份下载", options?.signal);

  try {
    options?.onProgress?.("正在下载...", 0);
    const { requestUrl, headers } = s3SignRequest(config, "GET", key, {}, Buffer.alloc(0));
    const response = await fetchFn(requestUrl, {
      method: "GET",
      headers,
      signal: watchdog.signal,
    });
    watchdog.touch();
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`S3 下载失败：${response.status} ${text.slice(0, 500)}`);
    }
    const size = await streamResponseBodyToFile(response, destZipPath, watchdog, options?.onProgress);
    return { size };
  } catch (err) {
    throw watchdog.unwrapError(err);
  } finally {
    watchdog.clear();
  }
}

export async function s3DeleteBackup(
  config: S3Config,
  fileNameOrKey: string,
  options?: RemoteRequestOptions,
): Promise<void> {
  const { key } = resolveS3BackupKey(config, fileNameOrKey);
  const response = await s3ControlRequest(config, "DELETE", key, options);
  const text = await response.text();
  if (!response.ok && response.status !== 204) {
    throw new Error(`S3 删除失败：${response.status} ${text.slice(0, 500)}`);
  }
}

// ============================================================================
// HTTP Range 零内存远端归档尾块探针（WebDAV & S3 共用引擎）
// ============================================================================

async function fetchExactRangeBytes(
  fetchRange: (start: number, endInclusive: number, signal: AbortSignal) => Promise<Response>,
  start: number,
  endInclusive: number,
  options?: RemoteRequestOptions,
): Promise<Uint8Array | null> {
  const expectedLen = endInclusive - start + 1;
  if (expectedLen <= 0) return new Uint8Array(0);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const watchdog = createIdleWatchdog(timeoutMs, "远端备份预检", options?.signal);
  try {
    const res = await fetchRange(start, endInclusive, watchdog.signal);
    // 若服务端忽略 Range 直接返回 200 全量数 GB 流，立即取消连接不拉取正文！
    if (res.status !== 206) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      return null;
    }
    const contentLenHeader = res.headers.get("Content-Length");
    if (contentLenHeader !== null) {
      const declaredLen = Number(contentLenHeader);
      if (!Number.isFinite(declaredLen) || declaredLen > expectedLen) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return null;
      }
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength !== expectedLen) return null;
    return buf;
  } catch {
    return null;
  } finally {
    watchdog.clear();
  }
}

async function probeRemoteArchiveByRange(
  totalSize: number,
  fetchRange: (start: number, endInclusive: number, signal: AbortSignal) => Promise<Response>,
  options?: RemoteRequestOptions,
): Promise<ArchiveInspection | null> {
  if (!Number.isFinite(totalSize) || totalSize < 22) return null;

  // 小于等于探针窗口的轻量包：一次 Range 拿全包即可（自动含首部 pc-backup.json）
  if (totalSize <= DEFAULT_TAIL_PROBE_BYTES) {
    const allBytes = await fetchExactRangeBytes(fetchRange, 0, totalSize - 1, options);
    if (!allBytes) return null;
    const outcome = probeCentralDirectoryTail(allBytes, allBytes, totalSize);
    return outcome.complete ? outcome.inspection : (outcome.preliminaryInspection ?? null);
  }

  const headEnd = Math.min(totalSize - 1, DEFAULT_HEAD_PROBE_BYTES - 1);
  const tailStart = totalSize - DEFAULT_TAIL_PROBE_BYTES;
  const [headBytes, tailBytes] = await Promise.all([
    fetchExactRangeBytes(fetchRange, 0, headEnd, options),
    fetchExactRangeBytes(fetchRange, tailStart, totalSize - 1, options),
  ]);
  if (!headBytes || !tailBytes) return null;

  const extraSlices: ArchiveProbeSlice[] = [];
  let outcome = probeCentralDirectoryTail(headBytes, tailBytes, totalSize, extraSlices);
  if (outcome.complete) return outcome.inspection;

  if (outcome.eocd64Slice) {
    const eocd64Bytes = await fetchExactRangeBytes(
      fetchRange,
      outcome.eocd64Slice.offset,
      outcome.eocd64Slice.offset + outcome.eocd64Slice.length - 1,
      options,
    );
    if (!eocd64Bytes) return null;
    extraSlices.push({ offset: outcome.eocd64Slice.offset, bytes: eocd64Bytes });
    outcome = probeCentralDirectoryTail(headBytes, tailBytes, totalSize, extraSlices);
    if (outcome.complete) return outcome.inspection;
  }

  if (outcome.manifestSlice) {
    const manifestBytes = await fetchExactRangeBytes(
      fetchRange,
      outcome.manifestSlice.offset,
      outcome.manifestSlice.offset + outcome.manifestSlice.length - 1,
      options,
    );
    if (manifestBytes) {
      extraSlices.push({ offset: outcome.manifestSlice.offset, bytes: manifestBytes });
      const refined = probeCentralDirectoryTail(headBytes, tailBytes, totalSize, extraSlices);
      if (refined.complete) return refined.inspection;
    }
    if (outcome.preliminaryInspection) return outcome.preliminaryInspection;
  }

  // 超多文件归档（Central Directory > 128 KiB）：按 EOCD 指明的精确区间补拉一段中央目录
  if (
    outcome.centralDirOffset < 0 ||
    outcome.centralDirSize <= 0 ||
    outcome.centralDirSize > MAX_PROBE_CENTRAL_DIR_BYTES
  ) {
    return null;
  }
  const cdBytes = await fetchExactRangeBytes(
    fetchRange,
    outcome.centralDirOffset,
    outcome.centralDirOffset + outcome.centralDirSize - 1,
    options,
  );
  if (!cdBytes) return null;
  extraSlices.push({ offset: outcome.centralDirOffset, bytes: cdBytes });
  const entries = parseCentralDirectoryEntries(cdBytes, outcome.entryCount);
  const allSlices: ArchiveProbeSlice[] = [
    { offset: 0, bytes: headBytes },
    { offset: tailStart, bytes: tailBytes },
    ...extraSlices,
  ];
  const refined = classifyAndRefineFromSlices(entries, allSlices, totalSize);
  if (refined.complete) return refined.inspection;
  const manifestBytes = await fetchExactRangeBytes(
    fetchRange,
    refined.manifestSlice.offset,
    refined.manifestSlice.offset + refined.manifestSlice.length - 1,
    options,
  );
  if (manifestBytes) {
    allSlices.push({ offset: refined.manifestSlice.offset, bytes: manifestBytes });
    const second = classifyAndRefineFromSlices(entries, allSlices, totalSize);
    if (second.complete) return second.inspection;
  }
  return refined.preliminaryInspection;
}

export async function webDavProbeArchive(
  config: WebDavConfig,
  rawFileName: string,
  totalSize: number,
  options?: RemoteRequestOptions,
): Promise<ArchiveInspection | null> {
  const fileName = validateCloudBackupFileName(rawFileName);
  const url = webDavBuildUrl(config, fileName);
  const fetchFn = options?.fetchImpl ?? fetch;
  const auth = webDavAuthHeader(config);
  return probeRemoteArchiveByRange(
    totalSize,
    (start, end, signal) =>
      fetchFn(url, {
        method: "GET",
        headers: {
          ...auth,
          Range: `bytes=${start}-${end}`,
        },
        signal,
      }),
    options,
  );
}

export async function s3ProbeArchive(
  config: S3Config,
  fileNameOrKey: string,
  totalSize: number,
  options?: RemoteRequestOptions,
): Promise<ArchiveInspection | null> {
  const { key } = resolveS3BackupKey(config, fileNameOrKey);
  const fetchFn = options?.fetchImpl ?? fetch;
  return probeRemoteArchiveByRange(
    totalSize,
    (start, end, signal) => {
      const { requestUrl, headers } = s3SignRequest(config, "GET", key, {}, Buffer.alloc(0));
      return fetchFn(requestUrl, {
        method: "GET",
        headers: {
          ...headers,
          Range: `bytes=${start}-${end}`,
        },
        signal,
      });
    },
    options,
  );
}
