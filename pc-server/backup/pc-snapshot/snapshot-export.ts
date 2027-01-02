// backup/pc-snapshot/snapshot-export.ts — 桌面原生无损快照导出层 (pc-backup.json v3 + 目录级专属资产)
//
// 核心职责（第五章 §5.1~§5.2 & 第四章 §4.3）：
//   1. 100% 物理隔离原生 `state.settings`：严禁将给 Android 降级剥离后的 `sanitizedSettings` 写入
//      `pc-backup.json`（仅剔除瞬态 `lastRestoreReport`），完整保全多模态（AUDIO/VIDEO/DOCUMENT/PDF）、
//      OAuth 凭据、用量探针配置、`webPasswordHash`、`enginePlugins`、`pluginMarketSources`、壁纸与快捷键；
//   2. 严格遵守 `4×2` 选择性导出契约：
//      - `includeDatabase === true`：导出 `pc_conversations.db`（format 3）、三文件记忆无损快照（含 `source` 与 `pending`）、
//        画室账本 `generatedImages` & `imageSessions`、以及结构化 `androidSidecar`；
//      - `includeFiles === true`：按存活引用集流式写入 RFC-3986 纯 ASCII `upload/<backupName>`、
//        `pc-extracted/<id>.extracted.txt`、`skills/**`（排除原子暂存隐藏目录）、`fonts/*`（严格单层平铺）、
//        `wallpapers/*`、`media_creation/**`（排除 `*.part`）、`pc-engine-uploads/<engine>/<spec>`；
//      - `includeFiles === false`：绝不打包媒体目录，但在 `pc-backup.json` 内写入携带 `sha256` 的轻量 `filesMeta`
//        （`[true, false]` 覆盖全部存活引用，`[false, false]` 仅覆盖设置头像引用），供跨机恢复按内容认领或建防串号虚条目；
//   3. 全局指令 `AGENTS.md`：按 `GLOBAL_AGENTS_CANDIDATES` 优先级仅打包当前实际生效的首个文件，杜绝次选文件遮蔽。

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { GLOBAL_AGENTS_CANDIDATES } from "../../agents/global-agents";
import { exportPcConversationsDump, flushConvDirtyNow, getConversationsDb } from "../../conversations";
import { enginePluginUploadsDir, isSafeUploadSpec } from "../../engines/plugins";
import { extractedTextPath } from "../../files";
import { collectLiveReferencedFileIds } from "../../files/live-refs";
import { resolveWallpapersDir, WALLPAPER_FILE_RE, WALLPAPERS_SUBDIR } from "../../files/wallpapers";
import {
  androidSidecarPath,
  customFontsDir,
  dataDir,
  filesDir,
  mediaCreationDir,
  skillsDir,
} from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import type { StoredFile } from "../../foundation/types";
import type { Settings } from "../../foundation/types/settings";
import { reportError } from "../../observability/app-errors";
import { state } from "../../persistence/json-store";
import { BACKUP_CARRIED_MIGRATIONS } from "../../persistence/state-load";
import { memoryStore } from "../../memory";
import { readAndroidSidecar } from "../android-codec/sidecar-store";
import { allocateUniqueUploadName } from "../archive/path-safety";
import type { ZipWriter } from "../archive/zip-writer";
import { hashFileSha256 } from "../file-refs";
import type { BackupProgressCallback, BackupScope, PcBackupManifestV3 } from "../types";
import { collectAllPcFileRefs, resolveStoredFilePhysicalPath } from "./file-id-remap";

export interface StagedUploadAttachment {
  fileId: number;
  srcPath: string;
  backupName: string;
  fileName: string;
  mime: string;
  size: number;
  sha256?: string;
}

export interface PcUploadExportPlan {
  /** 每个存活实体 `fileId` 对应的主 `upload/<backupName>`（供 `pc-backup.json` 与 `android-codec` 共用）。 */
  primaryUploadNameById: Map<number, string>;
  /** 已占用的小写 `upload/` 文件名集合（供 `android-codec` 跨持有域派生 `<stem>_c<k>.<ext>` 副本不撞名）。 */
  usedUploadNamesLower: Set<string>;
  /** 需要写入 ZIP `upload/` 的物理附件列表（仅在 `scope.includeFiles === true` 时写入字节）。 */
  attachments: StagedUploadAttachment[];
  /** 写入 `pc-backup.json` `state.files` 的元数据（`includeFiles === false` 时为携带 `sha256` 的轻量 `filesMeta`）。 */
  manifestFiles: StoredFile[];
  totalFilesInState: number;
  missingSkipped: number;
  orphanSkipped: number;
}

export interface PcSnapshotExportOptions {
  dataDirPath?: string;
  filesDirPath?: string;
  skillsDirPath?: string;
  fontsDirPath?: string;
  wallpapersDirPath?: string;
  mediaCreationDirPath?: string;
  sidecarFilePath?: string;
}

const SAFE_PRESERVED_UPLOAD_NAME_RE = /^[A-Za-z0-9._-]+$/;

function tryPreserveExistingBackupName(
  rawBackupName: string | undefined,
  usedNamesLower: Set<string>,
): string | null {
  const trimmed = typeof rawBackupName === "string" ? rawBackupName.trim() : "";
  if (
    !trimmed ||
    trimmed.length > 180 ||
    trimmed.startsWith(".") ||
    trimmed.includes("..") ||
    !SAFE_PRESERVED_UPLOAD_NAME_RE.test(trimmed)
  ) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (usedNamesLower.has(lower)) return null;
  usedNamesLower.add(lower);
  return trimmed;
}
export function buildNativeExportSettings(rawSettings: Settings): Settings {
  const cloned = structuredClone(rawSettings);
  delete cloned.lastRestoreReport;
  return cloned;
}

/**
 * 分析当前存活附件引用并构造 `upload/` 命名与 `pc-backup.json` `state.files` 清单。
 * - 取消跨 `fileId` 的 SHA-256 合并（每个独立 `fileId` 拥有独立纯 ASCII `backupName`，保护 Copy-on-Edit 与跨端独立删图）；
 * - 为每个可读文件补齐 `sha256`，支撑跨机去重与 `[true, false] → [false, true]` 两步裂图原地治愈。
 */
export function planPcUploadExport(
  scope: BackupScope,
  nativeSettings: Settings,
  options?: PcSnapshotExportOptions,
): PcUploadExportPlan {
  const filesDirPath = options?.filesDirPath ?? filesDir;
  const liveRefs = scope.includeDatabase || scope.includeFiles
    ? collectLiveReferencedFileIds()
    : collectAllPcFileRefs(nativeSettings);

  const primaryUploadNameById = new Map<number, string>();
  const usedUploadNamesLower = new Set<string>();
  const attachments: StagedUploadAttachment[] = [];
  const manifestFiles: StoredFile[] = [];
  let missingSkipped = 0;
  let orphanSkipped = 0;

  for (const file of state.files) {
    if (!liveRefs.has(file.id)) {
      orphanSkipped += 1;
      continue;
    }

    const physicalPath = resolveStoredFilePhysicalPath(file, filesDirPath);
    if (!physicalPath) {
      // 若本身是此前 `[true, false]` 恢复留下的 `path: ""` 待补齐虚条目，原样保留其元数据与 sha256，不计入意外源文件丢失
      if (!file.path && file.sha256) {
        manifestFiles.push({
          id: file.id,
          path: "",
          fileName: file.fileName,
          mime: file.mime,
          size: file.size,
          sha256: file.sha256,
        });
      } else {
        missingSkipped += 1;
      }
      continue;
    }

    let diskSize = file.size;
    try {
      diskSize = statSync(physicalPath).size;
    } catch {
      missingSkipped += 1;
      continue;
    }

    const sha256 =
      (typeof file.sha256 === "string" && file.sha256.trim() ? file.sha256.trim().toLowerCase() : null) ??
      hashFileSha256(physicalPath)?.toLowerCase() ??
      undefined;

    const fallbackName = file.fileName?.trim() || `${file.id}${extname(physicalPath) || ""}`;
    // 当不打包物理文件（`[true, false]` / `[false, false]`）且该文件源自 APP 端导入已记录原物理名 `backupName` 时，
    // 优先沿用原 `backupName`（如 `<uuid>.png`），确保仅数据库导回同一台手机时仍能命中手机本地既有 `upload/<uuid>.png`！
    const backupName =
      (!scope.includeFiles
        ? tryPreserveExistingBackupName(file.backupName, usedUploadNamesLower)
        : null) ?? allocateUniqueUploadName(file.id, fallbackName, file.mime, usedUploadNamesLower);
    primaryUploadNameById.set(file.id, backupName);

    if (scope.includeFiles) {
      attachments.push({
        fileId: file.id,
        srcPath: physicalPath,
        backupName,
        fileName: file.fileName || fallbackName,
        mime: file.mime,
        size: diskSize,
        ...(sha256 ? { sha256 } : {}),
      });
      manifestFiles.push({
        id: file.id,
        path: file.path,
        fileName: file.fileName || fallbackName,
        mime: file.mime,
        size: diskSize,
        backupName,
        ...(sha256 ? { sha256 } : {}),
      });
    } else {
      // 轻量 filesMeta（无字节落包，path 置空，携带 sha256 与 backupName 供目标机认领或建防串号虚条目）
      manifestFiles.push({
        id: file.id,
        path: "",
        fileName: file.fileName || fallbackName,
        mime: file.mime,
        size: diskSize,
        backupName,
        ...(sha256 ? { sha256 } : {}),
      });
    }
  }

  return {
    primaryUploadNameById,
    usedUploadNamesLower,
    attachments,
    manifestFiles,
    totalFilesInState: state.files.length,
    missingSkipped,
    orphanSkipped,
  };
}

export function buildPcBackupManifestV3(
  scope: BackupScope,
  nativeSettings: Settings,
  uploadPlan: PcUploadExportPlan,
  options?: PcSnapshotExportOptions,
): PcBackupManifestV3 {
  const sidecarPath = options?.sidecarFilePath ?? androidSidecarPath;
  const carriedMigrations = (state?.appliedMigrations ?? []).filter((marker) =>
    BACKUP_CARRIED_MIGRATIONS.includes(marker),
  );

  const manifest: PcBackupManifestV3 = {
    version: 3,
    app: "RikkaHub PC",
    exportedAt: new Date().toISOString(),
    includedItems: [...scope.items],
    state: {
      settings: nativeSettings,
      appliedMigrations: carriedMigrations,
      files: uploadPlan.manifestFiles,
      ...(scope.includeDatabase
        ? {
            generatedImages: structuredClone(state?.generatedImages ?? []),
            imageSessions: structuredClone(state?.imageSessions ?? []),
          }
        : {}),
    },
    ...(scope.includeDatabase
      ? {
          pcMemory: memoryStore.exportThreeFileSnapshot(),
          androidSidecar: readAndroidSidecar(sidecarPath),
        }
      : {}),
  };

  return manifest;
}

async function addDirectoryRecursiveToZip(
  writer: ZipWriter,
  srcRootDir: string,
  zipPrefix: string,
  options?: {
    skipHiddenRootEntries?: boolean;
    skipFilePredicate?: (fileName: string, relPosixPath: string) => boolean;
  },
): Promise<number> {
  if (!existsSync(srcRootDir)) return 0;
  let count = 0;

  const walk = async (currentDir: string, relParts: string[]): Promise<void> => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (relParts.length === 0 && options?.skipHiddenRootEntries && entry.name.startsWith(".")) {
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(currentDir, entry.name);
      const nextRel = [...relParts, entry.name];
      const relPosix = nextRel.join("/");
      if (entry.isDirectory()) {
        await walk(fullPath, nextRel);
      } else if (entry.isFile()) {
        if (options?.skipFilePredicate?.(entry.name, relPosix)) continue;
        await writer.addFile(`${zipPrefix}/${relPosix}`, fullPath);
        count += 1;
      }
    }
  };

  await walk(srcRootDir, []);
  return count;
}

async function addFlatDirectoryFilesToZip(
  writer: ZipWriter,
  srcDir: string,
  zipPrefix: string,
  fileFilter?: (fileName: string) => boolean,
): Promise<number> {
  if (!existsSync(srcDir)) return 0;
  let entries;
  try {
    entries = readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".")) continue;
    if (fileFilter && !fileFilter(entry.name)) continue;
    await writer.addFile(`${zipPrefix}/${entry.name}`, join(srcDir, entry.name));
    count += 1;
  }
  return count;
}

/**
 * 将桌面端原生快照轨（`pc-backup.json`、`AGENTS.md`、按需 `pc_conversations.db` 与 6 类文件资产目录）
 * 直接流式写入已打开的 `ZipWriter`（零全量 staging 磁盘双份拷贝）。
 */
export async function writePcSnapshotTrackToZip(
  writer: ZipWriter,
  scope: BackupScope,
  options?: PcSnapshotExportOptions & {
    onProgress?: BackupProgressCallback;
  },
): Promise<{
  nativeSettings: Settings;
  uploadPlan: PcUploadExportPlan;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const dataDirPath = options?.dataDirPath ?? dataDir;
  const filesDirPath = options?.filesDirPath ?? filesDir;
  const skillsDirPath = options?.skillsDirPath ?? skillsDir;
  const fontsDirPath = options?.fontsDirPath ?? customFontsDir;
  const wallpapersDirPath = options?.wallpapersDirPath ?? resolveWallpapersDir();
  const mediaCreationDirPath = options?.mediaCreationDirPath ?? mediaCreationDir;

  options?.onProgress?.("正在分析桌面端数据与附件引用...", 5);
  flushConvDirtyNow();

  const nativeSettings = buildNativeExportSettings(state.settings);
  const uploadPlan = planPcUploadExport(scope, nativeSettings, options);
  const manifest = buildPcBackupManifestV3(scope, nativeSettings, uploadPlan, options);

  options?.onProgress?.("正在写入桌面端快照清单...", 10);
  writer.addJson("pc-backup.json", manifest);

  // 全局工作区指令：按候选优先级只写首个实际生效文件（防止次选文件随包跨机产生遮蔽）
  for (const candidate of GLOBAL_AGENTS_CANDIDATES) {
    const candidatePath = join(dataDirPath, candidate);
    try {
      if (existsSync(candidatePath) && statSync(candidatePath).isFile()) {
        await writer.addFile(candidate, candidatePath);
        break;
      }
    } catch {
      /* ignore */
    }
  }

  // DATABASE 域：导出原生 pc_conversations.db (format 3)
  if (scope.includeDatabase && getConversationsDb()) {
    options?.onProgress?.("正在导出桌面端会话数据库...", 16);
    const tmpDumpDir = join(
      tempDir(),
      `rikkahub-pcdump-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDumpDir, { recursive: true });
    const tmpDumpPath = join(tmpDumpDir, "pc_conversations.db");
    try {
      flushConvDirtyNow();
      const dumped = exportPcConversationsDump(tmpDumpPath);
      if (dumped >= 0 && existsSync(tmpDumpPath)) {
        await writer.addFile("pc_conversations.db", tmpDumpPath);
      }
    } catch (dumpErr) {
      reportError(
        "backup",
        "error",
        "桌面端会话数据库(pc_conversations.db)导出失败",
        dumpErr,
        "pc_db_export_failed",
      );
      warnings.push("桌面端会话数据库(pc_conversations.db)导出失败，本备份可能不含桌面端完整会话");
    } finally {
      try {
        rmSync(tmpDumpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // FILES 域：流式写入全部 6 类文件资产（恒定 ~512KiB 内存峰值，绝不打包托管工作区 workspaces/<id>/files/）
  if (scope.includeFiles) {
    const totalAttachments = uploadPlan.attachments.length;
    let packedAttachments = 0;
    let failedAttachments = 0;
    let firstAttachmentErr = "";

    for (let i = 0; i < totalAttachments; i += 1) {
      const att = uploadPlan.attachments[i]!;
      const pct = 24 + Math.round(((i + 1) / Math.max(1, totalAttachments)) * 42);
      options?.onProgress?.(`正在流式打包附件 (${i + 1}/${totalAttachments})...`, pct);
      if (!existsSync(att.srcPath)) {
        failedAttachments += 1;
        if (!firstAttachmentErr) firstAttachmentErr = `${att.backupName}: file vanished before streaming`;
        continue;
      }
      await writer.addFile(`upload/${att.backupName}`, att.srcPath);
      packedAttachments += 1;

      // 打包文档提取全文旁车 pc-extracted/<fileId>.extracted.txt（修复 P1-6）
      const sidecarTxt = filesDirPath === filesDir
        ? extractedTextPath(att.fileId)
        : join(filesDirPath, `${att.fileId}.extracted.txt`);
      if (existsSync(sidecarTxt)) {
        try {
          if (statSync(sidecarTxt).isFile()) {
            await writer.addFile(`pc-extracted/${att.fileId}.extracted.txt`, sidecarTxt);
          }
        } catch {
          /* ignore optional sidecar failure */
        }
      }
    }

    if (failedAttachments > 0) {
      reportError(
        "backup",
        "error",
        `${failedAttachments}/${totalAttachments} 个附件未能打入备份；首个原因：${firstAttachmentErr}`,
        undefined,
        "staging_failed",
        { failed: failedAttachments, total: totalAttachments, firstError: firstAttachmentErr },
      );
      warnings.push(`${failedAttachments}/${totalAttachments} 个附件在打包前丢失，未包含在备份中`);
    }
    if (uploadPlan.missingSkipped > 0) {
      reportError(
        "backup",
        "warn",
        `${uploadPlan.missingSkipped}/${uploadPlan.totalFilesInState} 个附件源文件缺失，未包含在备份中`,
        undefined,
        "attachments_missing",
        { missing: uploadPlan.missingSkipped, total: uploadPlan.totalFilesInState },
      );
      warnings.push(`${uploadPlan.missingSkipped} 个历史附件源文件在本地已缺失，已跳过`);
    }
    if (packedAttachments > 0 || uploadPlan.orphanSkipped > 0) {
      console.log(
        `[backup] pc-snapshot upload: 打包 ${packedAttachments} 个存活附件, 跳过 ${uploadPlan.orphanSkipped} 个无引用孤儿条目`,
      );
    }

    options?.onProgress?.("正在打包技能、字体、壁纸与扩展资产...", 72);
    // 1) skills/**（跳过原子替换留下的 `.xxx.staging.tmp` 顶层隐藏临时目录）
    await addDirectoryRecursiveToZip(writer, skillsDirPath, "skills", {
      skipHiddenRootEntries: true,
    });

    // 2) fonts/*（强制单层平铺普通字体文件，严禁子目录，修复 P0-3④）
    await addFlatDirectoryFilesToZip(writer, fontsDirPath, "fonts");

    // 3) wallpapers/*（仅合法图像文件名）
    await addFlatDirectoryFilesToZip(writer, wallpapersDirPath, WALLPAPERS_SUBDIR, (name) =>
      WALLPAPER_FILE_RE.test(name),
    );

    // 4) media_creation/**（手机端多轮画室透传媒体，排除 *.part 未完成残片，修复 P1-2）
    await addDirectoryRecursiveToZip(writer, mediaCreationDirPath, "media_creation", {
      skipFilePredicate: (fileName) => fileName.toLowerCase().endsWith(".part"),
    });

    // 5) pc-engine-uploads/<engine>/<spec>（上传型 .tgz 与 scripts/* 插件包存档，修复 P1-5）
    const seenUploads = new Set<string>();
    for (const plugin of nativeSettings.enginePlugins ?? []) {
      if (!plugin || plugin.source?.kind !== "upload" || !isSafeUploadSpec(plugin.source.spec)) {
        continue;
      }
      const key = `${plugin.engine}\u0000${plugin.source.spec}`;
      if (seenUploads.has(key)) continue;
      seenUploads.add(key);

      const uploadsBase = dataDirPath === dataDir
        ? enginePluginUploadsDir(plugin.engine)
        : join(dataDirPath, "engines", plugin.engine, "uploads");
      const srcUploadPath = join(uploadsBase, ...plugin.source.spec.split("/"));
      try {
        if (existsSync(srcUploadPath) && statSync(srcUploadPath).isFile()) {
          await writer.addFile(`pc-engine-uploads/${plugin.engine}/${plugin.source.spec}`, srcUploadPath);
        }
      } catch {
        /* ignore missing local upload archive */
      }
    }
  }

  return {
    nativeSettings,
    uploadPlan,
    warnings,
  };
}
