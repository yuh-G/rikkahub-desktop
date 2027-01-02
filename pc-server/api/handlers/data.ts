// api/handlers/data.ts — 数据备份与恢复 API 路由（统一挂载四层解耦流式备份子系统）
//
// 核心契约（第四章、第七章、第八章 & 决策 4/5）：
//   1. 全局并发互斥：所有导出、导入、云端同步与 `POST data/assistant-recovery` 均经 `backupMutex` 保护，
//      并发冲突即刻返回 HTTP `409 Conflict` (`code: "backup_in_progress"`)；
//   2. 全面打通选择性作用域 `items` (`DATABASE` / `FILES`，允许空数组 `[]` 纯基础设置)：
//      本地 `GET data/export`、`POST data/export/to-path(/stream)`、`POST data/import(/stream)`
//      以及 `data/webdav/*`、`data/s3/*` 全通道统一支持按需勾选；
//   3. 零内存归档预检 `POST data/inspect`：支持本地尾块切片探针与 WebDAV/S3 HTTP `Range` 远端探针；
//   4. 彻底退役 pre-v1.5.0 裸 `.json` 导入、`POST data/register-schema` 与 `rikka_hub_cached.db`（决策 5）。

import {
  existsSync,
  mkdirSync,
  readdirSync,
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
  BackupConflictError,
  exportBackupToPathWithLock,
  InvalidBackupArchiveError,
  probeCentralDirectoryTail,
  restoreBackupFromZipPath,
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
import { getConversationsDb } from "../../conversations";
import { countConversations } from "../../conversations/read-queries";
import { friendlyRequestError } from "../../foundation/net";
import { dataDir } from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import type { S3Config, WebDavConfig } from "../../foundation/types";
import {
  ANDROID_ROOM_IDENTITY_HASH,
  ANDROID_ROOM_SCHEMA_VERSION,
} from "../../foundation/types/android-contract";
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
    return json({ error: err.message, code: err.code }, { status: 409 });
  }
  if (err instanceof InvalidBackupArchiveError) {
    return json({ error: err.message, code: err.code }, { status: 400 });
  }
  return error(err instanceof Error ? err.message : String(err), fallbackStatus);
}

function validateTargetExportZipPath(rawPath: unknown): { ok: true; targetPath: string } | { ok: false; response: Response } {
  const targetPath = typeof rawPath === "string" ? rawPath : "";
  if (!isAbsolute(targetPath) || !targetPath.toLowerCase().endsWith(".zip")) {
    return { ok: false, response: error("targetPath must be an absolute path ending in .zip", 400) };
  }
  if (isWindowsReservedName(basename(targetPath))) {
    return { ok: false, response: error("targetPath must not be a reserved Windows device name", 400) };
  }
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
  let originalFilename = request.headers.get("X-Filename") ?? "backup.zip";
  let requestedItems = headerItems;

  if (
    contentType.startsWith("application/octet-stream") ||
    contentType.startsWith("application/zip")
  ) {
    const body = request.body;
    if (!body) {
      throw new InvalidBackupArchiveError("not_a_zip", "No request body");
    }
    const writer = Bun.file(onDiskPath).writer();
    const reader = body.getReader();
    let bytesReceived = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          writer.write(value);
          bytesReceived += value.byteLength;
          onUploadProgress?.(bytesReceived);
        }
      }
    } finally {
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
      const totalSize = Number(body.totalSize ?? tailBytes.byteLength);
      const outcome = probeCentralDirectoryTail(headBytes, tailBytes, totalSize);
      return json({
        status: "ok",
        complete: outcome.complete,
        inspection: outcome.complete ? outcome.inspection : null,
        ...(!outcome.complete
          ? {
              centralDirOffset: outcome.centralDirOffset,
              centralDirSize: outcome.centralDirSize,
              entryCount: outcome.entryCount,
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
      return json({
        status: "ok",
        fileName: result.fileName,
        size: result.size,
        includedItems: result.includedItems,
        warnings: result.warnings,
        items: await webDavListBackups(state.settings.webDavConfig),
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
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: Record<string, unknown>) =>
          controller.enqueue(sseFrame(event, payload));
        try {
          const result = await webDavBackupWithLock(state.settings.webDavConfig, {
            items: requestedItems,
            onProgress: (message, percent) => {
              send("progress", { message, percent: percent ?? 0 });
            },
          });
          const items = await webDavListBackups(state.settings.webDavConfig);
          send("done", {
            status: "ok",
            fileName: result.fileName,
            size: result.size,
            includedItems: result.includedItems,
            warnings: result.warnings,
            items,
          });
        } catch (err) {
          send("error", {
            error:
              err instanceof BackupConflictError
                ? err.message
                : friendlyRequestError(err, state.settings.proxyConfig),
            ...(err instanceof BackupConflictError ? { code: err.code } : {}),
          });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  }
  if (path === "data/webdav/restore/stream" && request.method === "POST") {
    const body = await readJson<{ fileName?: string; items?: unknown }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
      return error("Invalid WebDAV backup file name", 400);
    }
    const requestedItems = parseItemsParam(body.items);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: Record<string, unknown>) =>
          controller.enqueue(sseFrame(event, payload));
        try {
          const summary = await webDavRestoreWithLock(state.settings.webDavConfig, fileName, {
            requestedItems,
            onProgress: (message, percent) => {
              send("progress", { message, percent: percent ?? 0 });
            },
          });
          send("done", {
            status: "restored",
            format: summary.format,
            appliedItems: summary.appliedItems,
            summary: buildHumanRestoreMessages(summary),
            warnings: combineRestoreWarnings(summary),
            settings: stripAuthSecrets(state.settings),
          });
        } catch (err) {
          send("error", {
            error:
              err instanceof BackupConflictError || err instanceof InvalidBackupArchiveError
                ? err.message
                : friendlyRequestError(err, state.settings.proxyConfig),
            ...(err instanceof BackupConflictError || err instanceof InvalidBackupArchiveError
              ? { code: err.code }
              : {}),
          });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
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
      return json({
        status: "ok",
        key: result.key,
        fileName: result.fileName,
        size: result.size,
        includedItems: result.includedItems,
        warnings: result.warnings,
        items: await s3ListBackups(state.settings.s3Config),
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
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: Record<string, unknown>) =>
          controller.enqueue(sseFrame(event, payload));
        try {
          const result = await s3BackupWithLock(state.settings.s3Config, {
            items: requestedItems,
            onProgress: (message, percent) => {
              send("progress", { message, percent: percent ?? 0 });
            },
          });
          const items = await s3ListBackups(state.settings.s3Config);
          send("done", {
            status: "ok",
            key: result.key,
            fileName: result.fileName,
            size: result.size,
            includedItems: result.includedItems,
            warnings: result.warnings,
            items,
          });
        } catch (err) {
          send("error", {
            error:
              err instanceof BackupConflictError
                ? err.message
                : friendlyRequestError(err, state.settings.proxyConfig),
            ...(err instanceof BackupConflictError ? { code: err.code } : {}),
          });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  }
  if (path === "data/s3/restore/stream" && request.method === "POST") {
    const body = await readJson<{ fileName?: string; items?: unknown }>(request);
    const fileName = String(body.fileName ?? "").trim();
    if (!fileName || fileName.includes("\\")) {
      return error("Invalid S3 backup file name", 400);
    }
    const requestedItems = parseItemsParam(body.items);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: Record<string, unknown>) =>
          controller.enqueue(sseFrame(event, payload));
        try {
          const summary = await s3RestoreWithLock(state.settings.s3Config, fileName, {
            requestedItems,
            onProgress: (message, percent) => {
              send("progress", { message, percent: percent ?? 0 });
            },
          });
          send("done", {
            status: "restored",
            format: summary.format,
            appliedItems: summary.appliedItems,
            summary: buildHumanRestoreMessages(summary),
            warnings: combineRestoreWarnings(summary),
            settings: stripAuthSecrets(state.settings),
          });
        } catch (err) {
          send("error", {
            error:
              err instanceof BackupConflictError || err instanceof InvalidBackupArchiveError
                ? err.message
                : friendlyRequestError(err, state.settings.proxyConfig),
            ...(err instanceof BackupConflictError || err instanceof InvalidBackupArchiveError
              ? { code: err.code }
              : {}),
          });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  }

  // ── 清除持久化恢复报告 ──────────────────────────────────────────────────
  if (path === "data/restore-report" && request.method === "DELETE") {
    if (state.settings.lastRestoreReport) {
      updateSettings({ ...state.settings, lastRestoreReport: null });
    }
    return json({ status: "ok" });
  }

  // ── 备份状态（内置 Room v36 Schema 常驻就绪，零外部模板依赖）──────────────
  if (path === "data/export/status" && request.method === "GET") {
    return json({
      hasAndroidSchema: true,
      schemaInfo: {
        identityHash: ANDROID_ROOM_IDENTITY_HASH,
        version: ANDROID_ROOM_SCHEMA_VERSION,
      },
      conversationCount: getConversationsDb() ? countConversations(getConversationsDb()!) : 0,
    });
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

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: Record<string, unknown>) =>
          controller.enqueue(sseFrame(event, payload));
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
            ...(err instanceof BackupConflictError ? { code: err.code } : {}),
          });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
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
    try {
      const { size, warnings } = await exportBackupToPathWithLock("local-export", zipPath, {
        items: requestedItems,
      });
      const fileStream = Bun.file(zipPath).stream();
      setTimeout(() => {
        try {
          rmSync(tmpRoot, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }, 5 * 60 * 1000);

      return new Response(fileStream, {
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(size),
          "Content-Disposition": `attachment; filename="${exportFileName}"`,
          "X-Export-Filename": exportFileName,
          ...(warnings.length > 0 ? { "X-Export-Warnings": JSON.stringify(warnings) } : {}),
        },
      });
    } catch (err) {
      console.error("[export] failed:", err);
      try {
        rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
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
