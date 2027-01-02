// api/handlers/data.ts — 数据备份与恢复 API 路由（统一挂载四层解耦流式备份子系统）
//
// 核心契约（第四章、第七章、第八章 & 决策 4/5）：
//   1. 全局并发互斥：所有导出、导入、云端同步与 `POST data/assistant-recovery` 均经 `backupMutex` 保护，
//      并发冲突即刻返回 HTTP `409 Conflict` (`code: "backup_in_progress"`)；
//   2. 全面打通选择性作用域 `items` (`DATABASE` / `FILES`，允许空数组 `[]` 纯基础设置)：
//      本地 `GET data/export`、`POST data/export/to-path(/stream)`、`POST data/import`
//      以及 `data/webdav/*`、`data/s3/*` 全通道统一支持按需勾选；
//   3. 零内存归档预检 `POST data/inspect`：支持本地尾块切片探针与 WebDAV/S3 HTTP `Range` 远端探针；
//   4. 彻底退役 pre-v1.5.0 裸 `.json` 导入、`POST data/register-schema` 与 `rikka_hub_cached.db`（决策 5）。

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { updateSettings } from "../../app-config";
import {
  normalizeBackupItems,
  normalizeS3Config,
  normalizeWebDavConfig,
} from "../../app-config/backup-config";
import { recoverMissingAssistants, scanMissingAssistants } from "../../assistants/recovery";
import {
  type ArchiveProbeSlice,
  ArchiveCorruptError,
  ArchivePathError,
  BackupConflictError,
  createIdleWatchdog,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  exportBackupToPathWithLock,
  inspectBackupArchive,
  InvalidBackupArchiveError,
  probeCentralDirectoryTail,
  restoreBackupFromZipPath,
  restoreBackupFromZipPathWithLock,
  s3BackupWithLock,
  s3DeleteBackup,
  s3ListBackups,
  s3ProbeArchive,
  s3RestoreWithLock,
  s3TestConnection,
  webDavBackupWithLock,
  webDavDeleteBackup,
  webDavEnsureCollection,
  webDavListBackups,
  webDavProbeArchive,
  webDavRestoreWithLock,
  withBackupLock,
  type BackupItem,
  type RestoreSummary,
} from "../../backup";
import { friendlyRequestError } from "../../foundation/net";
import { dataDir } from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import type { S3Config, WebDavConfig } from "../../foundation/types";
import { backupStamp } from "../../foundation/utils";
import { isWindowsReservedName } from "../../foundation/windows-names";
import { state } from "../../persistence/json-store";
import { stripAuthSecrets } from "../auth";
import { isLoopbackRequest } from "../net-context";
import { error, json, readJson, sseHeaders } from "../request";
import { sseFrame } from "../sse";

function parseItemsParam(raw: unknown): BackupItem[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    return normalizeBackupItems(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "none") return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return normalizeBackupItems(parsed);
      } catch {
        /* fall through to comma split */
      }
    }
    return normalizeBackupItems(
      trimmed
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    );
  }
  return undefined;
}

function buildHumanRestoreMessages(summary: RestoreSummary): string[] {
  const messages: string[] = [];
  if (summary.settingsImported) {
    messages.push("已恢复设置（供应商、助手、搜索服务、MCP、提示注入、世界书、快捷消息）");
  } else {
    messages.push("未发现可恢复的设置文件");
  }
  if (summary.conversationsImported > 0) {
    messages.push(`已恢复 ${summary.conversationsImported} 条对话历史`);
  }
  if (summary.filesImported > 0) {
    messages.push(`已恢复 ${summary.filesImported} 个附件`);
  }
  if (summary.skillsImported > 0) {
    messages.push(`已恢复 ${summary.skillsImported} 个技能`);
  }
  if (summary.dbReadError) {
    messages.push(`对话历史导入失败：${summary.dbReadError}`);
  }
  return messages;
}

function combineRestoreWarnings(summary: RestoreSummary): string[] {
  return [
    ...(summary.customJsWarning ? [summary.customJsWarning] : []),
    ...summary.warnings,
  ];
}

function mapBackupRouteError(err: unknown, fallbackStatus: number): Response {
  if (err instanceof BackupConflictError) {
    return json({ error: err.message, code: err.code, errorCode: err.code }, { status: 409 });
  }
  if (err instanceof InvalidBackupArchiveError) {
    return json({ error: err.message, code: err.code, errorCode: err.code }, { status: 400 });
  }
  if (err instanceof ArchiveCorruptError) {
    return json({ error: err.message, code: "archive_corrupt", errorCode: "archive_corrupt" }, { status: 400 });
  }
  if (err instanceof ArchivePathError) {
    return json({ error: err.message, code: "unsafe_archive_path", errorCode: "unsafe_archive_path" }, { status: 400 });
  }
  return error(err instanceof Error ? err.message : String(err), fallbackStatus);
}

function formatBackupSseErrorPayload(err: unknown): Record<string, unknown> {
  if (err instanceof BackupConflictError || err instanceof InvalidBackupArchiveError) {
    return { error: err.message, code: err.code, errorCode: err.code };
  }
  if (err instanceof ArchiveCorruptError) {
    return { error: err.message, code: "archive_corrupt", errorCode: "archive_corrupt" };
  }
  if (err instanceof ArchivePathError) {
    return { error: err.message, code: "unsafe_archive_path", errorCode: "unsafe_archive_path" };
  }
  return { error: friendlyRequestError(err, state.settings.proxyConfig) };
}

/**
 * 构建断连安全的 SSE 流响应：
 * 客户端中途关闭页面或取消流后，`send()` 与 `close()` 静默短路永不外抛 `TypeError`，
 * 彻底杜绝进度观察者异常击穿 `executeRestorePlan` 或触发 `unhandledRejection`。
 */
function createSafeBackupSseResponse(
  runTask: (
    send: (event: string, payload: Record<string, unknown>) => void,
    transferSignal: AbortSignal,
  ) => Promise<void>,
): Response {
  const transferAbort = new AbortController();
  let streamClosed = false;
  let lastProgressPct: number | null = null;
  let lastProgressMsg = "";
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, payload: Record<string, unknown>) => {
        if (streamClosed) return;
        if (event === "progress") {
          const pct = typeof payload.percent === "number" ? payload.percent : -1;
          const msg = typeof payload.message === "string" ? payload.message : "";
          if (pct === lastProgressPct && msg === lastProgressMsg) {
            return;
          }
          lastProgressPct = pct;
          lastProgressMsg = msg;
        }
        try {
          controller.enqueue(sseFrame(event, payload));
        } catch {
          streamClosed = true;
        }
      };
      try {
        await runTask(send, transferAbort.signal);
      } finally {
        if (!streamClosed) {
          streamClosed = true;
          try {
            controller.close();
          } catch {
            /* client already closed */
          }
        }
      }
    },
    cancel(reason) {
      streamClosed = true;
      transferAbort.abort(reason ?? new Error("SSE client disconnected"));
    },
  });
  return new Response(stream, { headers: sseHeaders() });
}

/**
 * 将含中文告警的 JSON 数组转为 100% 纯 ASCII `\uXXXX` JSON 响应头，
 * 避免 WHATWG Fetch `Response` 因码点 > U+00FF 抛 `TypeError: Header 'X-Export-Warnings' has invalid value`。
 */
export function serializeAsciiJsonHeader(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function decodeUploadedFilenameHeader(rawHeader: string | null): string {
  if (!rawHeader || !rawHeader.trim()) return "backup.zip";
  let decoded = rawHeader.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* keep raw */
  }
  const clean = basename(decoded.replace(/\\/g, "/")).trim();
  return clean || "backup.zip";
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN32_DEVICE_NAMESPACE_RE = /^(?:\\\\|\/\/)[.?](?:\\|\/)/;
const WIN32_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/;
const WIN32_UNC_SHARE_ROOT_RE = /^(?:\\\\|\/\/)[^\\/?*:<>|]+[\\/][^\\/?*:<>|]+[\\/]/;

/**
 * 严格校验宿主机本地 `.zip` 文件绝对路径（纯函数，支持跨平台单测）：
 * - 拒绝控制字符、非 `.zip` 扩展名、Windows 设备命名空间（`\\.\pipe\...` / `\\?\...`）、
 *   无盘符根相对路径（`\foo.zip` / `/foo.zip`）、NTFS 备用数据流（`file.txt:stream.zip`）
 *   以及路径任一段命中 Windows 保留设备名。
 */
export function checkSafeHostZipFilePath(
  rawPath: unknown,
  fieldName: "targetPath" | "sourcePath",
  platform: NodeJS.Platform = process.platform,
): { ok: true; filePath: string } | { ok: false; message: string } {
  const filePath = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!filePath || CONTROL_CHAR_RE.test(filePath)) {
    return { ok: false, message: `${fieldName} must be an absolute path ending in .zip` };
  }
  if (!filePath.toLowerCase().endsWith(".zip")) {
    return { ok: false, message: `${fieldName} must be an absolute path ending in .zip` };
  }

  if (platform === "win32") {
    if (WIN32_DEVICE_NAMESPACE_RE.test(filePath)) {
      return { ok: false, message: `${fieldName} must not reference a Windows device namespace` };
    }
    const isDrivePath = WIN32_DRIVE_ROOT_RE.test(filePath);
    const isUncSharePath = WIN32_UNC_SHARE_ROOT_RE.test(filePath);
    if (!isDrivePath && !isUncSharePath) {
      return { ok: false, message: `${fieldName} must be an absolute path ending in .zip` };
    }
    // 禁止盘符冒号之后的任何冒号（拦截 NTFS Alternate Data Streams 如 `app.exe:hidden.zip`）
    const colonSearchFrom = isDrivePath ? 2 : 0;
    if (filePath.indexOf(":", colonSearchFrom) !== -1) {
      return { ok: false, message: `${fieldName} must not contain NTFS alternate data stream syntax` };
    }
    const tailAfterRoot = isDrivePath
      ? filePath.slice(3)
      : filePath.replace(WIN32_UNC_SHARE_ROOT_RE, "");
    const segments = tailAfterRoot.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) {
      return { ok: false, message: `${fieldName} must be an absolute path ending in .zip` };
    }
    for (const seg of segments) {
      if (isWindowsReservedName(seg)) {
        return { ok: false, message: `${fieldName} must not be a reserved Windows device name` };
      }
    }
    return { ok: true, filePath };
  }

  if (!isAbsolute(filePath)) {
    return { ok: false, message: `${fieldName} must be an absolute path ending in .zip` };
  }
  if (isWindowsReservedName(basename(filePath))) {
    return { ok: false, message: `${fieldName} must not be a reserved Windows device name` };
  }
  return { ok: true, filePath };
}

function validateTargetExportZipPath(rawPath: unknown): { ok: true; targetPath: string } | { ok: false; response: Response } {
  const checked = checkSafeHostZipFilePath(rawPath, "targetPath");
  if (!checked.ok) {
    return { ok: false, response: error(checked.message, 400) };
  }
  const targetPath = checked.filePath;
  const targetDir = dirname(targetPath);
  try {
    if (!statSync(targetDir).isDirectory()) {
      return { ok: false, response: error("Target directory does not exist", 400) };
    }
  } catch {
    return { ok: false, response: error("Target directory does not exist", 400) };
  }
  return { ok: true, targetPath };
}

function validateSourceImportZipPath(
  rawPath: unknown,
): { ok: true; sourcePath: string; sizeBytes: number } | { ok: false; response: Response } {
  const checked = checkSafeHostZipFilePath(rawPath, "sourcePath");
  if (!checked.ok) {
    return { ok: false, response: error(checked.message, 400) };
  }
  const sourcePath = checked.filePath;
  try {
    const st = statSync(sourcePath);
    if (!st.isFile()) {
      return { ok: false, response: error("Source backup file does not exist", 400) };
    }
    return { ok: true, sourcePath, sizeBytes: st.size };
  } catch {
    return { ok: false, response: error("Source backup file does not exist", 400) };
  }
}

async function receiveUploadedBackupToDisk(
  request: Request,
  url: URL,
  onDiskPath: string,
  onUploadProgress?: (bytesReceived: number) => void,
): Promise<{ originalFilename: string; requestedItems: BackupItem[] | undefined }> {
  const headerItems = parseItemsParam(
    request.headers.get("X-Backup-Items") ?? url.searchParams.get("items"),
  );
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  let originalFilename = decodeUploadedFilenameHeader(request.headers.get("X-Filename"));
  let requestedItems = headerItems;

  if (
    contentType.startsWith("application/octet-stream") ||
    contentType.startsWith("application/zip")
  ) {
    const body = request.body;
    if (!body) {
      throw new InvalidBackupArchiveError("not_a_zip", "No request body");
    }
    const watchdog = createIdleWatchdog(DEFAULT_STREAM_IDLE_TIMEOUT_MS, "本地备份上传");
    const writer = Bun.file(onDiskPath).writer();
    const reader = body.getReader();
    let bytesReceived = 0;
    const onAbort = () => {
      try {
        void reader.cancel(watchdog.signal.reason);
      } catch {
        /* ignore */
      }
    };
    watchdog.signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (watchdog.signal.aborted) {
          throw watchdog.unwrapError(watchdog.signal.reason);
        }
        watchdog.touch();
        if (done) break;
        if (value && value.byteLength > 0) {
          const writeRes = writer.write(value);
          if (writeRes instanceof Promise) {
            await writeRes;
          }
          bytesReceived += value.byteLength;
          onUploadProgress?.(bytesReceived);
        }
      }
      if (request.signal.aborted) {
        throw new Error("Backup upload aborted by client");
      }
    } catch (err) {
      throw watchdog.unwrapError(err);
    } finally {
      watchdog.signal.removeEventListener("abort", onAbort);
      watchdog.clear();
      reader.releaseLock();
      await writer.end();
    }
  } else {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new InvalidBackupArchiveError("not_a_zip", "No backup file uploaded");
    }
    originalFilename = file.name;
    const formItems = form.get("items");
    if (typeof formItems === "string" && requestedItems === undefined) {
      requestedItems = parseItemsParam(formItems);
    }
    writeFileSync(onDiskPath, Buffer.from(await file.arrayBuffer()));
  }

  return { originalFilename, requestedItems };
}

export async function handleDataRoutes(
  request: Request,
  url: URL,
  path: string,
): Promise<Response | null> {
  // ── 缺失助手扫描与占位恢复 ────────────────────────────────────────────────
  if (path === "data/assistant-recovery" && request.method === "GET") {
    return json({ missing: scanMissingAssistants() });
  }
  if (path === "data/assistant-recovery" && request.method === "POST") {
    try {
      return await withBackupLock("assistant-recovery", () => {
        const recovered = recoverMissingAssistants();
        return json({ status: "ok", recovered, missing: scanMissingAssistants() });
      });
    } catch (err) {
      return mapBackupRouteError(err, 500);
    }
  }

  // ── 零内存归档预检（本地尾块探针 / WebDAV & S3 HTTP Range 探针）────────────
  if (path === "data/inspect" && request.method === "POST") {
    try {
      const body = await readJson<{
        channel?: "local-tail" | "webdav" | "s3";
        headBase64?: string;
        tailBase64?: string;
        extraSlices?: Array<{ offset?: number; base64?: string }>;
        totalSize?: number;
        fileName?: string;
        size?: number;
      }>(request);

      if (body.channel === "webdav") {
        const fileName = String(body.fileName ?? "").trim();
        if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
          return error("Invalid WebDAV backup file name", 400);
        }
        const totalSize = Number(body.size ?? body.totalSize ?? 0);
        const inspection = await webDavProbeArchive(state.settings.webDavConfig, fileName, totalSize);
        return json({ status: "ok", inspection });
      }

      if (body.channel === "s3") {
        const fileName = String(body.fileName ?? "").trim();
        if (!fileName || fileName.includes("\\")) {
          return error("Invalid S3 backup file name", 400);
        }
        const totalSize = Number(body.size ?? body.totalSize ?? 0);
        const inspection = await s3ProbeArchive(state.settings.s3Config, fileName, totalSize);
        return json({ status: "ok", inspection });
      }

      const headBytes = new Uint8Array(Buffer.from(String(body.headBase64 ?? ""), "base64"));
      const tailBytes = new Uint8Array(Buffer.from(String(body.tailBase64 ?? ""), "base64"));
      const extraSlices: ArchiveProbeSlice[] = Array.isArray(body.extraSlices)
        ? body.extraSlices
            .filter(
              (s) =>
                s &&
                typeof s.offset === "number" &&
                Number.isFinite(s.offset) &&
                s.offset >= 0 &&
                typeof s.base64 === "string",
            )
            .map((s) => ({
              offset: Math.trunc(s.offset!),
              bytes: new Uint8Array(Buffer.from(s.base64!, "base64")),
            }))
        : [];
      const totalSize = Number(body.totalSize ?? tailBytes.byteLength);
      const outcome = probeCentralDirectoryTail(headBytes, tailBytes, totalSize, extraSlices);
      return json({
        status: "ok",
        complete: outcome.complete,
        inspection: outcome.complete ? outcome.inspection : null,
        ...(!outcome.complete
          ? {
              centralDirOffset: outcome.centralDirOffset,
              centralDirSize: outcome.centralDirSize,
              entryCount: outcome.entryCount,
              ...(outcome.eocd64Slice ? { eocd64Slice: outcome.eocd64Slice } : {}),
              ...(outcome.manifestSlice ? { manifestSlice: outcome.manifestSlice } : {}),
              ...(outcome.preliminaryInspection
                ? { preliminaryInspection: outcome.preliminaryInspection }
                : {}),
            }
          : {}),
      });
    } catch (err) {
      return mapBackupRouteError(err, 400);
    }
  }

  // ── WebDAV 云端备份与恢复 ────────────────────────────────────────────────
  if (path === "data/webdav/config" && request.method === "POST") {
    const body = await readJson<Partial<WebDavConfig>>(request);
    const webDavConfig = normalizeWebDavConfig(body);
    updateSettings({ ...state.settings, webDavConfig });
    return json({ status: "ok", config: webDavConfig });
  }
  if (path === "data/webdav/test" && request.method === "POST") {
    const body = await readJson<{ config?: Partial<WebDavConfig> }>(request).catch(() => ({}));
    const config = normalizeWebDavConfig(
      (body as { config?: Partial<WebDavConfig> }).config ?? state.settings.webDavConfig,
    );
    try {
      await webDavEnsureCollection(config);
      return json({ status: "ok" });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "data/webdav/list" && request.method === "GET") {
    try {
      return json({ items: await webDavListBackups(state.settings.webDavConfig) });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "data/webdav/backup" && request.method === "POST") {
    const body = await readJson<{ items?: unknown }>(request).catch(() => ({}));
    const requestedItems = parseItemsParam((body as { items?: unknown }).items);
    try {
      const result = await webDavBackupWithLock(state.settings.webDavConfig, {
        items: requestedItems,
      });
      const items = await webDavListBackups(state.settings.webDavConfig).catch(() => undefined);
      return json({
        status: "ok",
        fileName: result.fileName,
        size: result.size,
        includedItems: result.includedItems,
        warnings: result.warnings,
        ...(items !== undefined ? { items } : {}),
      });
    } catch (err) {
      return mapBackupRouteError(err, 502);
    }
  }
  if (path === "data/webdav/restore" && request.method === "POST") {
    const body = await readJson<{ fileName?: string; items?: unknown }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
      return error("Invalid WebDAV backup file name", 400);
    }
    const requestedItems = parseItemsParam(body.items);
    try {
      const summary = await webDavRestoreWithLock(state.settings.webDavConfig, fileName, {
        requestedItems,
      });
      return json({
        status: "restored",
        format: summary.format,
        appliedItems: summary.appliedItems,
        restoredAtTimestamp: summary.restoredAtTimestamp,
        summary: buildHumanRestoreMessages(summary),
        warnings: combineRestoreWarnings(summary),
        settings: stripAuthSecrets(state.settings),
      });
    } catch (err) {
      return mapBackupRouteError(err, 502);
    }
  }
  if (path === "data/webdav/delete" && request.method === "POST") {
    const body = await readJson<{ fileName?: string }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
      return error("Invalid WebDAV backup file name", 400);
    }
    try {
      await webDavDeleteBackup(state.settings.webDavConfig, fileName);
      return json({ status: "deleted", items: await webDavListBackups(state.settings.webDavConfig) });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "data/webdav/backup/stream" && request.method === "POST") {
    const body = await readJson<{ items?: unknown }>(request).catch(() => ({}));
    const requestedItems = parseItemsParam((body as { items?: unknown }).items);
    return createSafeBackupSseResponse(async (send, transferSignal) => {
      try {
        const result = await webDavBackupWithLock(state.settings.webDavConfig, {
          items: requestedItems,
          signal: transferSignal,
          onProgress: (message, percent) => {
            send("progress", { message, percent: percent ?? 0 });
          },
        });
        const items = await webDavListBackups(state.settings.webDavConfig).catch(() => undefined);
        send("done", {
          status: "ok",
          fileName: result.fileName,
          size: result.size,
          includedItems: result.includedItems,
          warnings: result.warnings,
          ...(items !== undefined ? { items } : {}),
        });
      } catch (err) {
        send("error", formatBackupSseErrorPayload(err));
      }
    });
  }
  if (path === "data/webdav/restore/stream" && request.method === "POST") {
    const body = await readJson<{ fileName?: string; items?: unknown }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
      return error("Invalid WebDAV backup file name", 400);
    }
    const requestedItems = parseItemsParam(body.items);
    return createSafeBackupSseResponse(async (send, transferSignal) => {
      try {
        const summary = await webDavRestoreWithLock(state.settings.webDavConfig, fileName, {
          requestedItems,
          downloadSignal: transferSignal,
          onProgress: (message, percent) => {
            send("progress", { message, percent: percent ?? 0 });
          },
        });
        send("done", {
          status: "restored",
          format: summary.format,
          appliedItems: summary.appliedItems,
          restoredAtTimestamp: summary.restoredAtTimestamp,
          summary: buildHumanRestoreMessages(summary),
          warnings: combineRestoreWarnings(summary),
          settings: stripAuthSecrets(state.settings),
        });
      } catch (err) {
        send("error", formatBackupSseErrorPayload(err));
      }
    });
  }

  // ── S3 云端备份与恢复 ────────────────────────────────────────────────────
  if (path === "data/s3/config" && request.method === "POST") {
    const body = await readJson<Partial<S3Config>>(request);
    const s3Config = normalizeS3Config(body);
    updateSettings({ ...state.settings, s3Config });
    return json({ status: "ok", config: s3Config });
  }
  if (path === "data/s3/test" && request.method === "POST") {
    const body = await readJson<{ config?: Partial<S3Config> }>(request).catch(() => ({}));
    const config = normalizeS3Config(
      (body as { config?: Partial<S3Config> }).config ?? state.settings.s3Config,
    );
    try {
      await s3TestConnection(config);
      return json({ status: "ok" });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "data/s3/list" && request.method === "GET") {
    try {
      return json({ items: await s3ListBackups(state.settings.s3Config) });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "data/s3/backup" && request.method === "POST") {
    const body = await readJson<{ items?: unknown }>(request).catch(() => ({}));
    const requestedItems = parseItemsParam((body as { items?: unknown }).items);
    try {
      const result = await s3BackupWithLock(state.settings.s3Config, {
        items: requestedItems,
      });
      const items = await s3ListBackups(state.settings.s3Config).catch(() => undefined);
      return json({
        status: "ok",
        key: result.key,
        fileName: result.fileName,
        size: result.size,
        includedItems: result.includedItems,
        warnings: result.warnings,
        ...(items !== undefined ? { items } : {}),
      });
    } catch (err) {
      return mapBackupRouteError(err, 502);
    }
  }
  if (path === "data/s3/restore" && request.method === "POST") {
    const body = await readJson<{ fileName?: string; items?: unknown }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("\\")) {
      return error("Invalid S3 backup file name", 400);
    }
    const requestedItems = parseItemsParam(body.items);
    try {
      const summary = await s3RestoreWithLock(state.settings.s3Config, fileName, {
        requestedItems,
      });
      return json({
        status: "restored",
        format: summary.format,
        appliedItems: summary.appliedItems,
        restoredAtTimestamp: summary.restoredAtTimestamp,
        summary: buildHumanRestoreMessages(summary),
        warnings: combineRestoreWarnings(summary),
        settings: stripAuthSecrets(state.settings),
      });
    } catch (err) {
      return mapBackupRouteError(err, 502);
    }
  }
  if (path === "data/s3/delete" && request.method === "POST") {
    const body = await readJson<{ fileName?: string }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("\\")) {
      return error("Invalid S3 backup file name", 400);
    }
    try {
      await s3DeleteBackup(state.settings.s3Config, fileName);
      return json({ status: "deleted", items: await s3ListBackups(state.settings.s3Config) });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "data/s3/backup/stream" && request.method === "POST") {
    const body = await readJson<{ items?: unknown }>(request).catch(() => ({}));
    const requestedItems = parseItemsParam((body as { items?: unknown }).items);
    return createSafeBackupSseResponse(async (send, transferSignal) => {
      try {
        const result = await s3BackupWithLock(state.settings.s3Config, {
          items: requestedItems,
          signal: transferSignal,
          onProgress: (message, percent) => {
            send("progress", { message, percent: percent ?? 0 });
          },
        });
        const items = await s3ListBackups(state.settings.s3Config).catch(() => undefined);
        send("done", {
          status: "ok",
          key: result.key,
          fileName: result.fileName,
          size: result.size,
          includedItems: result.includedItems,
          warnings: result.warnings,
          ...(items !== undefined ? { items } : {}),
        });
      } catch (err) {
        send("error", formatBackupSseErrorPayload(err));
      }
    });
  }
  if (path === "data/s3/restore/stream" && request.method === "POST") {
    const body = await readJson<{ fileName?: string; items?: unknown }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("\\")) {
      return error("Invalid S3 backup file name", 400);
    }
    const requestedItems = parseItemsParam(body.items);
    return createSafeBackupSseResponse(async (send, transferSignal) => {
      try {
        const summary = await s3RestoreWithLock(state.settings.s3Config, fileName, {
          requestedItems,
          downloadSignal: transferSignal,
          onProgress: (message, percent) => {
            send("progress", { message, percent: percent ?? 0 });
          },
        });
        send("done", {
          status: "restored",
          format: summary.format,
          appliedItems: summary.appliedItems,
          restoredAtTimestamp: summary.restoredAtTimestamp,
          summary: buildHumanRestoreMessages(summary),
          warnings: combineRestoreWarnings(summary),
          settings: stripAuthSecrets(state.settings),
        });
      } catch (err) {
        send("error", formatBackupSseErrorPayload(err));
      }
    });
  }

  // ── 清除持久化恢复报告 ──────────────────────────────────────────────────
  if (path === "data/restore-report" && request.method === "DELETE") {
    if (state.settings.lastRestoreReport) {
      updateSettings({ ...state.settings, lastRestoreReport: null });
    }
    return json({ status: "ok" });
  }

  // ── Tauri 本机直写路径导出（同步 JSON 版 + SSE 阶段进度流版）──────────────
  if (path === "data/export/to-path" && request.method === "POST") {
    if (!isLoopbackRequest(request)) {
      return error("Forbidden: this endpoint is loopback-only", 403);
    }
    const body = await readJson<{ targetPath?: unknown; items?: unknown }>(request).catch(() => null);
    const validated = validateTargetExportZipPath(body?.targetPath);
    if (!validated.ok) return validated.response;
    const requestedItems = parseItemsParam(body?.items);
    try {
      const result = await exportBackupToPathWithLock("local-export", validated.targetPath, {
        items: requestedItems,
      });
      return json({
        ok: true,
        size: result.size,
        includedItems: result.includedItems,
        warnings: result.warnings,
        fileName: basename(validated.targetPath),
      });
    } catch (err) {
      console.error("[export] to-path failed:", err);
      return mapBackupRouteError(err, 500);
    }
  }

  if (path === "data/export/to-path/stream" && request.method === "POST") {
    if (!isLoopbackRequest(request)) {
      return error("Forbidden: this endpoint is loopback-only", 403);
    }
    const body = await readJson<{ targetPath?: unknown; items?: unknown }>(request).catch(() => null);
    const validated = validateTargetExportZipPath(body?.targetPath);
    if (!validated.ok) return validated.response;
    const requestedItems = parseItemsParam(body?.items);

    return createSafeBackupSseResponse(async (send) => {
      try {
        const result = await exportBackupToPathWithLock("local-export", validated.targetPath, {
          items: requestedItems,
          onProgress: (message, percent) => {
            send("progress", { message, percent: percent ?? 0 });
          },
        });
        send("done", {
          ok: true,
          size: result.size,
          includedItems: result.includedItems,
          warnings: result.warnings,
          fileName: basename(validated.targetPath),
        });
      } catch (err) {
        send("error", {
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof BackupConflictError ? { code: err.code, errorCode: err.code } : {}),
        });
      }
    });
  }

  // ── Tauri 本机直读路径预检与流式恢复（零 HTTP 环回上传、零双份临时 .zip 落盘、源文件 100% 只读不删）──
  if (path === "data/inspect/from-path" && request.method === "POST") {
    if (!isLoopbackRequest(request)) {
      return error("Forbidden: this endpoint is loopback-only", 403);
    }
    const body = await readJson<{ sourcePath?: unknown }>(request).catch(() => null);
    const validated = validateSourceImportZipPath(body?.sourcePath);
    if (!validated.ok) return validated.response;
    try {
      const inspection = await inspectBackupArchive(validated.sourcePath);
      return json({
        status: "ok",
        inspection,
        sizeBytes: validated.sizeBytes,
        fileName: basename(validated.sourcePath),
      });
    } catch (err) {
      return mapBackupRouteError(err, 400);
    }
  }

  if (path === "data/import/from-path/stream" && request.method === "POST") {
    if (!isLoopbackRequest(request)) {
      return error("Forbidden: this endpoint is loopback-only", 403);
    }
    const body = await readJson<{ sourcePath?: unknown; items?: unknown }>(request).catch(() => null);
    const validated = validateSourceImportZipPath(body?.sourcePath);
    if (!validated.ok) return validated.response;
    const requestedItems = parseItemsParam(body?.items);
    const sourceName = basename(validated.sourcePath);

    return createSafeBackupSseResponse(async (send) => {
      const importStartedAt = Date.now();
      try {
        // 铁律：validated.sourcePath 是用户原始备份包，全程以只读描述符打开，严禁任何分支对其执行删除！
        const summary = await restoreBackupFromZipPathWithLock("local-restore", validated.sourcePath, {
          source: `local:${sourceName}`,
          requestedItems,
          onProgress: (message, percent) => {
            send("progress", { message, percent: percent ?? 0 });
          },
        });
        const elapsed = ((Date.now() - importStartedAt) / 1000).toFixed(1);
        console.log(
          `[import:from-path] ${summary.format} processed in ${elapsed}s: items=[${summary.appliedItems.join(",")}] settings=${summary.settingsImported} files=${summary.filesImported} skills=${summary.skillsImported} convs=${summary.conversationsImported} dbErr=${summary.dbReadError ?? "none"}`,
        );
        send("done", {
          status: "imported",
          source: summary.format,
          format: summary.format,
          appliedItems: summary.appliedItems,
          restoredAtTimestamp: summary.restoredAtTimestamp,
          summary: buildHumanRestoreMessages(summary),
          warnings: combineRestoreWarnings(summary),
          settings: stripAuthSecrets(state.settings),
        });
      } catch (err) {
        const elapsed = ((Date.now() - importStartedAt) / 1000).toFixed(1);
        console.error(`[import:from-path] failed after ${elapsed}s:`, err);
        send("error", formatBackupSseErrorPayload(err));
      }
    });
  }

  // ── 浏览器流式下载导出 (`GET /api/data/export?items=DATABASE,FILES`) ──────
  if (path === "data/export" && request.method === "GET") {
    const requestedItems = parseItemsParam(url.searchParams.get("items"));
    const exportFileName = `rikkahub-backup-${backupStamp()}.zip`;
    const tmpRoot = join(
      tempDir(),
      `rikkahub-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpRoot, { recursive: true });
    const zipPath = join(tmpRoot, exportFileName);
    let downloadFd: number | null = null;
    let cleanedUp = false;
    const cleanupExportTmp = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      request.signal.removeEventListener("abort", cleanupExportTmp);
      if (downloadFd !== null) {
        try {
          closeSync(downloadFd);
        } catch {
          /* ignore */
        }
        downloadFd = null;
      }
      try {
        rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    };
    try {
      const { size, warnings } = await exportBackupToPathWithLock("local-export", zipPath, {
        items: requestedItems,
      });
      if (request.signal.aborted) {
        cleanupExportTmp();
        return new Response(null, { status: 499 });
      }
      downloadFd = openSync(zipPath, "r");
      request.signal.addEventListener("abort", cleanupExportTmp, { once: true });
      let readPos = 0;
      const chunkBytes = 256 * 1024;
      const fileStream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (downloadFd === null) {
            ctrl.close();
            return;
          }
          try {
            const buf = Buffer.allocUnsafe(chunkBytes);
            const n = readSync(downloadFd, buf, 0, buf.length, readPos);
            if (n <= 0) {
              cleanupExportTmp();
              ctrl.close();
              return;
            }
            readPos += n;
            ctrl.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, n));
          } catch (readErr) {
            cleanupExportTmp();
            ctrl.error(readErr);
          }
        },
        cancel() {
          cleanupExportTmp();
        },
      });

      return new Response(fileStream, {
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(size),
          "Content-Disposition": `attachment; filename="${exportFileName}"`,
          "X-Export-Filename": exportFileName,
          ...(warnings.length > 0 ? { "X-Export-Warnings": serializeAsciiJsonHeader(warnings) } : {}),
        },
      });
    } catch (err) {
      console.error("[export] failed:", err);
      cleanupExportTmp();
      return mapBackupRouteError(err, 500);
    }
  }

  // ── 本地备份导入 (`POST /api/data/import` — 仅接受 v1.5.0+ PC 与 APP `.zip`) ──
  if (path === "data/import" && request.method === "POST") {
    const importStartedAt = Date.now();
    try {
      return await withBackupLock("local-restore", async () => {
        const tmpParent = join(dataDir, ".import-tmp");
        const tmpRoot = join(
          tmpParent,
          `run-${importStartedAt}-${Math.random().toString(36).slice(2, 8)}`,
        );
        try {
          if (existsSync(tmpParent)) {
            try {
              for (const entry of readdirSync(tmpParent)) {
                try {
                  rmSync(join(tmpParent, entry), { recursive: true, force: true });
                } catch {
                  /* ignore transient handle lock */
                }
              }
            } catch {
              /* ignore */
            }
          }
          mkdirSync(tmpRoot, { recursive: true });
          const onDiskPath = join(tmpRoot, "backup.zip");

          let lastLog = Date.now();
          const { originalFilename, requestedItems } = await receiveUploadedBackupToDisk(
            request,
            url,
            onDiskPath,
            (bytesReceived) => {
              if (Date.now() - lastLog > 5_000) {
                console.log(
                  `[import] streamed ${(bytesReceived / (1024 * 1024)).toFixed(1)} MB so far...`,
                );
                lastLog = Date.now();
              }
            },
          );

          const summary = await restoreBackupFromZipPath(onDiskPath, {
            source: `local:${originalFilename}`,
            requestedItems,
          });
          const elapsed = ((Date.now() - importStartedAt) / 1000).toFixed(1);
          console.log(
            `[import] ${summary.format} processed in ${elapsed}s: items=[${summary.appliedItems.join(",")}] settings=${summary.settingsImported} files=${summary.filesImported} skills=${summary.skillsImported} convs=${summary.conversationsImported} dbErr=${summary.dbReadError ?? "none"}`,
          );

          return json({
            status: "imported",
            source: summary.format,
            format: summary.format,
            appliedItems: summary.appliedItems,
            restoredAtTimestamp: summary.restoredAtTimestamp,
            summary: buildHumanRestoreMessages(summary),
            warnings: combineRestoreWarnings(summary),
            settings: stripAuthSecrets(state.settings),
          });
        } finally {
          try {
            rmSync(tmpRoot, { recursive: true, force: true });
          } catch {
            /* best-effort */
          }
          try {
            if (existsSync(tmpParent) && readdirSync(tmpParent).length === 0) {
              rmdirSync(tmpParent);
            }
          } catch {
            /* ignore */
          }
        }
      });
    } catch (err) {
      const elapsed = ((Date.now() - importStartedAt) / 1000).toFixed(1);
      console.error(`[import] failed after ${elapsed}s:`, err);
      return mapBackupRouteError(err, 400);
    }
  }

  return null;
}
