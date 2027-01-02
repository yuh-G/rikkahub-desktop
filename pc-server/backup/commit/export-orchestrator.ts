// backup/commit/export-orchestrator.ts — 第 4 层双轨流式备份导出编排器
//
// 核心职责（第三章 & 第四章 §4.1~§4.3）：
//   1. 导出前统一对齐刷盘：`flushConvDirtyNow()` + `await flushSaveState()` + `await memoryStore.flush()`；
//   2. 先流式写同目录 `.part` 临时文件，`ZipWriter.finalize()` 完整落定后再原子 `renameSync` 为目标路径，
//      彻底杜绝中断或磁盘满时在用户目录留下半截损坏的 `.zip`；
//   3. 按 `BackupScope` (`DATABASE` / `FILES`) 驱动桌面端 `pc-snapshot` 无损轨与可选 Android `android-codec` 兼容轨
//      共享同一份附件命名计划 `PcUploadExportPlan` 直写单份归档，汇总条目数、字节数与结构化 `warnings`。

import { existsSync, mkdirSync, rmSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dirname } from "node:path";
import { flushConvDirtyNow } from "../../conversations";
import type { Settings } from "../../foundation/types/settings";
import { memoryStore } from "../../memory";
import { flushSaveState } from "../../persistence/json-store";
import { writeAndroidCompatTrackToZip } from "../android-codec/room-v36-builder";
import { ZipWriter, type ZipWriterOptions } from "../archive/zip-writer";
import { withBackupLock, type BackupOperationKind } from "../mutex";
import {
  writePcSnapshotTrackToZip,
  type PcSnapshotExportOptions,
  type PcUploadExportPlan,
} from "../pc-snapshot/snapshot-export";
import {
  scopeFromItems,
  type BackupItem,
  type BackupProgressCallback,
  type BackupScope,
  type ExportResult,
} from "../types";

export interface AndroidExportTrackContext {
  readonly writer: ZipWriter;
  readonly scope: BackupScope;
  /** 100% 未修改的原生 Settings 快照（android-codec 内部复制后按编译期白名单转换为 settings.json）。 */
  readonly nativeSettings: Settings;
  readonly uploadPlan: PcUploadExportPlan;
  readonly onProgress?: BackupProgressCallback;
}

export type AndroidExportTrackWriter = (
  ctx: AndroidExportTrackContext,
) => Promise<{ warnings: string[] }> | { warnings: string[] };

export interface ExportOrchestratorOptions extends PcSnapshotExportOptions {
  items?: readonly BackupItem[] | readonly string[] | null;
  onProgress?: BackupProgressCallback;
  zipOptions?: ZipWriterOptions;
  /**
   * 双轨导出中的 Android 兼容轨写入器（默认自动挂载 `writeAndroidCompatTrackToZip`，写入 `settings.json` 与 Room v36 `rikka_hub.db`；
   * 仅在纯 `pc-snapshot` 隔离单测需跳过时显式传 `null`）。
   */
  androidTrackWriter?: AndroidExportTrackWriter | null;
}

/**
 * 在调用方已持有备份锁（或单测无锁场景）下执行完整流式导出。
 */
export async function executeBackupExportToPath(
  targetZipPath: string,
  options?: ExportOrchestratorOptions,
): Promise<ExportResult> {
  let maxProgressPct = 0;
  const monotonicProgress: BackupProgressCallback | undefined = options?.onProgress
    ? (message, percent) => {
        if (typeof percent === "number" && Number.isFinite(percent)) {
          const clamped = Math.max(maxProgressPct, Math.min(100, Math.round(percent)));
          maxProgressPct = clamped;
          options.onProgress!(message, clamped);
        } else {
          options.onProgress!(message, maxProgressPct);
        }
      }
    : undefined;

  const scope = scopeFromItems(options?.items);
  monotonicProgress?.("正在同步内存状态到磁盘...", 2);
  flushConvDirtyNow();
  await flushSaveState();
  await memoryStore.flush();

  mkdirSync(dirname(targetZipPath), { recursive: true });
  const tempZipPath = `${targetZipPath}.${process.pid}.${Date.now()}.part`;
  const writer = new ZipWriter(tempZipPath, options?.zipOptions);
  const warnings: string[] = [];

  try {
    const pcTrack = await writePcSnapshotTrackToZip(writer, scope, {
      dataDirPath: options?.dataDirPath,
      filesDirPath: options?.filesDirPath,
      skillsDirPath: options?.skillsDirPath,
      fontsDirPath: options?.fontsDirPath,
      wallpapersDirPath: options?.wallpapersDirPath,
      mediaCreationDirPath: options?.mediaCreationDirPath,
      sidecarFilePath: options?.sidecarFilePath,
      onProgress: monotonicProgress,
    });
    warnings.push(...pcTrack.warnings);

    const trackWriter =
      options?.androidTrackWriter === undefined
        ? (ctx: AndroidExportTrackContext) =>
            writeAndroidCompatTrackToZip({
              ...ctx,
              sidecarFilePath: options?.sidecarFilePath,
            })
        : options.androidTrackWriter;

    if (trackWriter) {
      const androidResult = await trackWriter({
        writer,
        scope,
        nativeSettings: pcTrack.nativeSettings,
        uploadPlan: pcTrack.uploadPlan,
        onProgress: monotonicProgress,
      });
      warnings.push(...androidResult.warnings);
    }

    monotonicProgress?.("正在封存归档目录索引...", 96);
    const finalized = writer.finalize();
    // 原子重命名替换（含短退避重试，避免先 rmSync 旧包再撞上 Windows Defender 瞬时占锁导致新旧双丢）
    let lastRenameErr: unknown = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await fsPromises.rename(tempZipPath, targetZipPath);
        lastRenameErr = null;
        break;
      } catch (err) {
        lastRenameErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") {
          try {
            rmSync(targetZipPath, { force: true });
          } catch {
            /* retry below */
          }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
    if (lastRenameErr) {
      throw lastRenameErr;
    }
    monotonicProgress?.("备份导出完成", 100);

    return {
      size: finalized.size,
      entryCount: finalized.entryCount,
      includedItems: [...scope.items],
      warnings,
    };
  } catch (err) {
    writer.abort();
    try {
      if (existsSync(tempZipPath)) rmSync(tempZipPath, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * 在全局 `backupMutex` 保护下执行流式备份导出（并发冲突立即抛 409 `BackupConflictError`）。
 */
export async function exportBackupToPathWithLock(
  operationKind: BackupOperationKind,
  targetZipPath: string,
  options?: ExportOrchestratorOptions,
): Promise<ExportResult> {
  return withBackupLock(operationKind, () => executeBackupExportToPath(targetZipPath, options));
}
