// backup/index.ts — 四层解耦备份子系统统一门面与跨格式/云端调度器

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../foundation/platform";
import type { S3Config, WebDavConfig } from "../foundation/types";
import {
  readAndroidDbConversationsFallback,
  restoreAndroidBackupFromZipPath,
} from "./android-codec/room-reader";
import { inspectBackupArchive } from "./archive/inspect";
import {
  makeCloudBackupFileName,
  s3DownloadToFile,
  s3UploadFile,
  webDavDownloadToFile,
  webDavUploadFile,
  type RemoteTransferOptions,
} from "./archive/remote-storage";
import { executeBackupExportToPath } from "./commit/export-orchestrator";
import {
  restorePcBackupFromZipPath,
  type RestoreCommitEnvironmentOptions,
} from "./commit/restore-committer";
import { withBackupLock, type BackupOperationKind } from "./mutex";
import type { BackupItem, BackupProgressCallback, ExportResult, RestoreSummary } from "./types";

export * from "./types";
export * from "./mutex";
export * from "./archive";
export * from "./pc-snapshot";
export * from "./android-codec";
export * from "./commit";

export interface UnifiedRestoreOptions extends RestoreCommitEnvironmentOptions {
  source?: string;
  requestedItems?: readonly BackupItem[] | readonly string[] | null;
  onProgress?: BackupProgressCallback;
}

/**
 * 统一 `.zip` 恢复调度入口（无锁版，供已持有 `backupMutex` 的流程或隔离单测调用）：
 * 毫秒级预检中央目录自动分派 `pc-zip`（替换语义）与 `android-zip`（跨端七层合并语义），
 * 并对非 `.zip` 或 `v1.5.0` 之前已退役的裸 `.json` 抛出结构化 `InvalidBackupArchiveError`。
 */
export async function restoreBackupFromZipPath(
  zipPath: string,
  options?: UnifiedRestoreOptions,
): Promise<RestoreSummary> {
  const inspection = await inspectBackupArchive(zipPath);
  if (inspection.format === "pc-zip") {
    return restorePcBackupFromZipPath(zipPath, {
      ...options,
      fallbackAndroidDbReader: readAndroidDbConversationsFallback,
    });
  }
  return restoreAndroidBackupFromZipPath(zipPath, options);
}

/**
 * 在全局 `backupMutex` 保护下执行任意来源（`pc-zip` / `android-zip`）的本地 `.zip` 恢复。
 */
export async function restoreBackupFromZipPathWithLock(
  operationKind: BackupOperationKind,
  zipPath: string,
  options?: UnifiedRestoreOptions,
): Promise<RestoreSummary> {
  return withBackupLock(operationKind, () => restoreBackupFromZipPath(zipPath, options));
}

export interface CloudBackupResult extends ExportResult {
  fileName: string;
  key?: string;
}

/**
 * WebDAV 云端流式备份（全局互斥锁保护：本地临时生成双轨 `.zip` → 流式带看门狗 PUT 上传 → 必清临时目录）。
 */
export async function webDavBackupWithLock(
  config: WebDavConfig,
  options?: RemoteTransferOptions & {
    items?: readonly BackupItem[] | readonly string[] | null;
  },
): Promise<CloudBackupResult> {
  return withBackupLock("webdav-backup", async () => {
    const tmpDir = join(
      tempDir(),
      `rikkahub-webdav-exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const fileName = makeCloudBackupFileName();
    const localZip = join(tmpDir, fileName);
    try {
      const requestedItems = options?.items !== undefined ? options.items : config.items;
      const exported = await executeBackupExportToPath(localZip, {
        items: requestedItems,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
      const uploaded = await webDavUploadFile(config, fileName, localZip, {
        ...options,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? 50 + Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
      return {
        ...exported,
        fileName: uploaded.fileName,
        size: uploaded.size,
      };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}

/**
 * WebDAV 云端流式恢复（全局互斥锁保护：下载阶段在写闸门外，落库阶段进 6 阶段原子提交器并持久化报告）。
 */
export async function webDavRestoreWithLock(
  config: WebDavConfig,
  fileName: string,
  options?: RemoteTransferOptions & {
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    /** 仅作用于网络下载阶段的取消信号（一旦进入本地 6 阶段原子提交则不再响应客户端 SSE 断连，防止回滚破坏）。 */
    downloadSignal?: AbortSignal;
  },
): Promise<RestoreSummary> {
  return withBackupLock("webdav-restore", async () => {
    const tmpDir = join(
      tempDir(),
      `rikkahub-webdav-imp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const localZip = join(tmpDir, "download.zip");
    try {
      await webDavDownloadToFile(config, fileName, localZip, {
        ...options,
        signal: options?.downloadSignal ?? options?.signal,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
      const requestedItems =
        options?.requestedItems !== undefined ? options.requestedItems : config.items;
      return await restoreBackupFromZipPath(localZip, {
        source: `webdav:${fileName}`,
        requestedItems,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? 50 + Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}

/**
 * S3 云端流式备份（全局互斥锁保护，支持 `S3Config.path` 自定义子目录与空串桶根目录）。
 */
export async function s3BackupWithLock(
  config: S3Config,
  options?: RemoteTransferOptions & {
    items?: readonly BackupItem[] | readonly string[] | null;
  },
): Promise<CloudBackupResult> {
  return withBackupLock("s3-backup", async () => {
    const tmpDir = join(
      tempDir(),
      `rikkahub-s3-exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const fileName = makeCloudBackupFileName();
    const localZip = join(tmpDir, fileName);
    try {
      const requestedItems = options?.items !== undefined ? options.items : config.items;
      const exported = await executeBackupExportToPath(localZip, {
        items: requestedItems,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
      const uploaded = await s3UploadFile(config, fileName, localZip, {
        ...options,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? 50 + Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
      return {
        ...exported,
        fileName: uploaded.fileName,
        key: uploaded.key,
        size: uploaded.size,
      };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}

/**
 * S3 云端流式恢复（全局互斥锁保护）。
 */
export async function s3RestoreWithLock(
  config: S3Config,
  fileNameOrKey: string,
  options?: RemoteTransferOptions & {
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    /** 仅作用于网络下载阶段的取消信号（一旦进入本地 6 阶段原子提交则不再响应客户端 SSE 断连，防止回滚破坏）。 */
    downloadSignal?: AbortSignal;
  },
): Promise<RestoreSummary> {
  return withBackupLock("s3-restore", async () => {
    const tmpDir = join(
      tempDir(),
      `rikkahub-s3-imp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const localZip = join(tmpDir, "download.zip");
    try {
      await s3DownloadToFile(config, fileNameOrKey, localZip, {
        ...options,
        signal: options?.downloadSignal ?? options?.signal,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
      const requestedItems =
        options?.requestedItems !== undefined ? options.requestedItems : config.items;
      return await restoreBackupFromZipPath(localZip, {
        source: `s3:${fileNameOrKey}`,
        requestedItems,
        onProgress: (msg, pct) => {
          const scaled = pct !== undefined ? 50 + Math.round(pct * 0.5) : undefined;
          options?.onProgress?.(msg, scaled);
        },
      });
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}
