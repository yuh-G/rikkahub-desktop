// backup/commit/restore-committer.ts — 第 4 层 6 阶段原子热状态移植提交器与全量异常回滚引擎
//
// 严格遵循第七章 §7.2 的 6 阶段热移植时序（根治 D-13、D-14、D-15、D-16）：
//   - Stage 1（加锁与升代）：`withRestoreCommitGate` 开启全局 409 写闸门（`restoreCommitActive = true`）并推进 `restoreEpoch`；
//   - Stage 2（运行时静默与进程回收）：取消供应商 OAuth / MCP OAuth / 系统 TTS；当 `effectiveDb === true` 时以
//     `GenerationAborted("deleted")` 中止在途生成与在途压缩，清空消息队列（唤醒语音等待者防死锁）、steering 通道、
//     工具审批等待者与免问表、插件交互对话框、编排器瞬态表、脏写与待发广播指纹，强杀残留子进程并 `await recycleEngineHosts()`；
//   - Stage 3（刷盘对齐与回滚锚点采集）：`flushSaveState` + `memoryStore.flush`，**在修改 `state.files` 前**完整快照
//     `priorFiles`、`priorState`、`priorMemory`、`priorAndroidSidecar`、活库 SQLite 行及同盘目录备份锚点，落盘 `.pre-import.bak`；
//   - Stage 4（按 `RestorePlan` 原子提交）：落盘新文件与提取旁车、同盘原子交换目录资产（`skills/`、`fonts/`、`wallpapers/`、
//     `media_creation/`、`pc-engine-uploads/`、`AGENTS.md` 去遮蔽）、单事务重灌 `conversationsDb` + `clearWorkingSet()`、
//     自动补建 `managed` 工作区空 `files/` 与 `tmp/` 目录、提交 `state.json` + `memoryStore` + `android-sidecar.json`、
//     按 `priorFiles` 精确物理回收不再存活的旧磁盘文件并异步预热缺旁车的文档提取；
//   - Stage 5（派生状态重建与 `backup_restored` 全通道广播）：失效上下文快照、清 MCP 会话缓存、`resetAndReconcileMcpHealth()`、
//     失效供应商用量、应用新代理、对账已打开会话 SSE 流、依次广播 `settings` / `memory` / `invalidate` / `backup_restored`
//     并触发带 `restoreEpoch` 守卫的后台插件自动补装；
//   - Stage 6（解锁与异常全量回滚）：Stage 4 任意环节抛错时按 Stage 3 锚点完整回滚文件、目录、SQLite、`state`、`memoryStore`
//     与 `androidSidecar`，并重发 Stage 5 广播确保前后端状态 100% 一致。

import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { GLOBAL_AGENTS_CANDIDATES } from "../../agents/global-agents";
import { reinstallMissingPlugins } from "../../api/handlers/plugins";
import {
  broadcastBackupRestored,
  broadcastList,
  broadcastMemoryUpdate,
  broadcastSettings,
  clearAllPendingBroadcasts,
  clearBroadcastFingerprints,
  reconcileOpenConversationStreams,
} from "../../api/sse";
import {
  clearConvDirtyState,
  flushConvDirtyNow,
  getConversation,
  getConversationsDb,
  snapshotConversationsDbBeforeImport,
} from "../../conversations";
import { closeAllEngineInteractions } from "../../conversations/engine-interaction";
import {
  abortAllCompressing,
  awaitingApproval,
  compressing,
  engineUnresponsive,
  generating,
  GenerationAborted,
} from "../../conversations/generation-state";
import { pruneDuplicatedChatImagesFromStudioLedger } from "../../conversations/image-projection";
import { clearAllMessageQueues } from "../../conversations/message-queue";
import { clearAllOrchestratorTransientState } from "../../conversations/orchestrator";
import { enginePluginsChanged, recycleEngineHosts, syncEngineProxyConfig } from "../../engines";
import { enginePluginUploadsDir, isSafeUploadSpec } from "../../engines/plugins";
import { extractedTextPath, isExtractableDocument, writeExtractedTextSidecar } from "../../files";
import {
  ensureExtractedTextAsync,
  resetExtractionRegistry,
  terminateAllExtractionsAndReset,
} from "../../files/extraction";
import { purgeCachedImageArtifactsForFile } from "../../files/image-cache";
import { resolveWallpapersDir, WALLPAPER_FILE_RE } from "../../files/wallpapers";
import { applyEffectiveProxy } from "../../foundation/net";
import {
  androidSidecarPath,
  customFontsDir,
  dataDir,
  filesDir,
  mediaCreationDir,
  skillsDir,
  statePath,
} from "../../foundation/paths";
import type {
  PcWorkspaceRow,
  State,
  StoredFile,
} from "../../foundation/types";
import { isRecord } from "../../foundation/utils";
import { clearAllToolApprovalState } from "../../inference-engine/approval-gate";
import { invalidateContextSnapshots } from "../../inference-engine/context-snapshots";
import { memoryStore } from "../../memory";
import { cancelAllProviderLogins } from "../../model-providers/auth";
import { invalidateAllProviderUsage } from "../../model-providers/usage/executor";
import { reportError } from "../../observability/app-errors";
import { flushSaveState, saveStateOrThrow, setState, state } from "../../persistence/json-store";
import { importSkills } from "../../tools";
import { clearMcpSessionCaches } from "../../tools/mcp";
import { resetAndReconcileMcpHealth } from "../../tools/mcp-health";
import { resetMcpOAuthRuntime } from "../../tools/mcp-oauth";
import { cancelAllSystemTts } from "../../tools/platform";
import { ensureRestoredWorkspaceDirectories } from "../../workspace";
import { killTrackedDetachedChildren } from "../../workspace/tools/shell";
import {
  readAndroidSidecar,
  writeAndroidSidecarSync,
  type AndroidSidecarData,
} from "../android-codec/sidecar-store";
import {
  bumpConversationRestoreEpoch,
  withBackupLock,
  withRestoreCommitGate,
  type BackupOperationKind,
} from "../mutex";
import { comparablePhysicalPath, resolveStoredFilePhysicalPath } from "../pc-snapshot/file-id-remap";
import {
  buildPcSnapshotRestorePlan,
  stagePcSnapshotFromZip,
  type PcRestoreLiveContext,
} from "../pc-snapshot/snapshot-import";
import type { BackupItem, BackupProgressCallback, RestorePlan, RestoreSummary } from "../types";
import {
  applyStagedConversationsDbToLive,
  createLiveConversationsRollbackSnapshot,
  restoreLiveConversationsFromRollbackSnapshot,
} from "./staged-conversations-db";

// ── Custom JS 搜索脚本社工安全检测（从旧 import.ts 提炼定型）──────────────────

export function customJsScriptSignatures(settings: unknown): Map<string, string> {
  const signatures = new Map<string, string>();
  if (!isRecord(settings) || !Array.isArray(settings.searchServices)) return signatures;
  for (const service of settings.searchServices) {
    if (!isRecord(service) || String(service.type ?? "") !== "custom_js") continue;
    const searchScript = String(service.searchScript ?? "").trim();
    const scrapeScript = String(service.scrapeScript ?? "").trim();
    if (!searchScript && !scrapeScript) continue;
    signatures.set(String(service.id ?? ""), String(Bun.hash(`${searchScript}\x00${scrapeScript}`)));
  }
  return signatures;
}

export function customJsImportWarning(
  beforeSignatures: ReadonlyMap<string, string>,
  settingsAfter: unknown,
): string | null {
  const afterSignatures = customJsScriptSignatures(settingsAfter);
  if (afterSignatures.size === 0 || !isRecord(settingsAfter) || !Array.isArray(settingsAfter.searchServices)) {
    return null;
  }
  const names: string[] = [];
  for (const service of settingsAfter.searchServices) {
    if (!isRecord(service)) continue;
    const id = String(service.id ?? "");
    const signature = afterSignatures.get(id);
    if (!signature || beforeSignatures.get(id) === signature) continue;
    names.push(String(service.name ?? "custom_js"));
  }
  if (names.length === 0) return null;
  return `安全提醒：本次导入包含 ${names.length} 个自定义 JS 搜索脚本（${names.join("、")}）。这类脚本会在本机执行，请确认备份来源可信；如不确定，请到 设置 → 网络 → 搜索引擎 中检查或删除对应服务。`;
}

// ── 目录与快照辅助 ────────────────────────────────────────────────────────────

export interface RestoreCommitEnvironmentOptions {
  dataDirPath?: string;
  stateFilePath?: string;
  filesDirPath?: string;
  skillsDirPath?: string;
  fontsDirPath?: string;
  wallpapersDirPath?: string;
  mediaCreationDirPath?: string;
  sidecarFilePath?: string;
  /** 云端恢复或流式恢复传 `true` 时，无论有无降级均将本次报告写入 `settings.lastRestoreReport`（有告警/安全提醒时始终自动写入）。 */
  alwaysPersistRestoreReport?: boolean;
  /** 仅供隔离单元测试跳过后台 npm/git 插件自动重装进程孵化。 */
  skipPluginReinstall?: boolean;
  /** 仅供隔离单元测试跳过恢复末尾后台 `extract-worker` 子进程预热（防止临时目录立即清理时 Windows 文件句柄占用）。 */
  skipBackgroundExtraction?: boolean;
  /** 仅供单元测试在 Stage 4 指定阶段注入故障验证全量原子回滚。 */
  faultInjectionHook?: (point: "after-files" | "after-dirs" | "after-db" | "after-state") => void;
}

interface DirectoryRollbackRecord {
  targetDir: string;
  backupDir: string;
  existed: boolean;
}

interface FileGroupRollbackRecord {
  dir: string;
  files: Array<{ name: string; backupPath: string }>;
}

function snapshotStateFileBeforeImport(targetStatePath: string): void {
  try {
    if (!existsSync(targetStatePath)) return;
    copyFileSync(targetStatePath, `${targetStatePath}.pre-import.bak`);
  } catch (err) {
    reportError(
      "backup",
      "warn",
      "导入前 state.json 快照失败，导入继续但无本地文件回退点",
      err,
      "pre_import_snapshot_failed",
    );
  }
}

function copyTreeFiltered(
  srcDir: string,
  destDir: string,
  options?: {
    skipHiddenRoot?: boolean;
    skipFile?: (fileName: string) => boolean;
  },
): void {
  mkdirSync(destDir, { recursive: true });
  const walk = (curSrc: string, curDest: string, isRoot: boolean) => {
    for (const entry of readdirSync(curSrc, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (isRoot && options?.skipHiddenRoot && entry.name.startsWith(".")) continue;
      const s = join(curSrc, entry.name);
      const d = join(curDest, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(d, { recursive: true });
        walk(s, d, false);
      } else if (entry.isFile()) {
        if (options?.skipFile?.(entry.name)) continue;
        copyFileSync(s, d);
      }
    }
  };
  walk(srcDir, destDir, true);
}

function copyFlatRegularFiles(
  srcDir: string,
  destDir: string,
  fileFilter?: (fileName: string) => boolean,
): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    if (fileFilter && !fileFilter(entry.name)) continue;
    copyFileSync(join(srcDir, entry.name), join(destDir, entry.name));
  }
}

function swapDirectoryWithRollbackAnchor(
  targetDir: string,
  populateNewDir: ((stagingNewDir: string) => void) | null,
  rollbackRoot: string,
  label: string,
  records: DirectoryRollbackRecord[],
): void {
  const backupDir = join(rollbackRoot, `bak-${label}`);
  const stagingNewDir = join(rollbackRoot, `new-${label}`);
  const existed = existsSync(targetDir);

  if (populateNewDir) {
    mkdirSync(stagingNewDir, { recursive: true });
    populateNewDir(stagingNewDir);
  }

  if (existed) {
    renameSync(targetDir, backupDir);
  }
  records.push({ targetDir, backupDir, existed });

  if (populateNewDir) {
    mkdirSync(dirname(targetDir), { recursive: true });
    renameSync(stagingNewDir, targetDir);
  }
}

function cloneDirectoryForMergeRollback(
  targetDir: string,
  rollbackRoot: string,
  label: string,
  records: DirectoryRollbackRecord[],
): void {
  const backupDir = join(rollbackRoot, `bak-${label}`);
  const existed = existsSync(targetDir);
  if (existed) {
    cpSync(targetDir, backupDir, { recursive: true });
  }
  records.push({ targetDir, backupDir, existed });
}

function queryLiveWorkspacesFromDb(): PcWorkspaceRow[] | undefined {
  const db = getConversationsDb();
  if (!db) return undefined;
  const hasTable = Boolean(
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='pc_workspace'").get(),
  );
  // 活库已打开但懒建表 `pc_workspace` 尚未创建时，必须返回明确空数组 `[]`（而非 `undefined`），
  // 确保 Stage 6 回滚能将恢复期间新建的 `pc_workspace` 表记录清空回原状。
  if (!hasTable) return [];
  return db.query("SELECT * FROM pc_workspace").all() as PcWorkspaceRow[];
}

async function quiesceRuntimeForRestore(effectiveDb: boolean, terminateExtractions = false): Promise<void> {
  cancelAllProviderLogins();
  resetMcpOAuthRuntime();
  cancelAllSystemTts();
  if (terminateExtractions) {
    await terminateAllExtractionsAndReset();
  }

  if (effectiveDb) {
    const activeConvIds = new Set<string>([
      ...generating.keys(),
      ...compressing.keys(),
      ...awaitingApproval.keys(),
      ...engineUnresponsive.keys(),
    ]);

    for (const controller of Array.from(generating.values())) {
      try {
        controller.abort(new GenerationAborted("deleted"));
      } catch {
        /* ignore */
      }
    }
    generating.clear();

    abortAllCompressing();
    awaitingApproval.clear();
    engineUnresponsive.clear();

    clearAllMessageQueues();
    clearAllToolApprovalState();
    closeAllEngineInteractions();
    clearAllOrchestratorTransientState(activeConvIds);

    clearConvDirtyState();
    clearAllPendingBroadcasts();
    clearBroadcastFingerprints();

    killTrackedDetachedChildren();
    await recycleEngineHosts();
  }

  // 排空一个事件循环 tick，确保被中止的旧异步微任务在进入 Stage 3 快照前彻底让出控制权
  await Bun.sleep(0);
}

function rebuildDerivedRuntimeAndBroadcast(
  summary: Pick<RestoreSummary, "source" | "format" | "appliedItems"> & {
    restoredAtTimestamp?: number;
  },
  options?: { effectiveDb: boolean; effectiveFiles: boolean; skipPluginReinstall?: boolean },
): number {
  invalidateContextSnapshots();
  clearMcpSessionCaches();
  resetAndReconcileMcpHealth();
  invalidateAllProviderUsage();
  applyEffectiveProxy(state.settings.proxyConfig);
  syncEngineProxyConfig(state.settings.proxyConfig);

  // 当 effectiveDb === false（纯设置 [] 或设置+文件 ["FILES"]）时，我们不强杀正在跑的流式会话，
  // 但必须标记 piHosts 空闲时优雅换进程（piHosts.recycle()），使新恢复的 AGENTS.md 与 enginePlugins 生效。
  if (options && !options.effectiveDb) {
    enginePluginsChanged();
  }

  if (!options || options.effectiveDb) {
    reconcileOpenConversationStreams((convId) => getConversation(convId));
  }

  const timestamp = summary.restoredAtTimestamp ?? Date.now();
  summary.restoredAtTimestamp = timestamp;
  // 先发 `backup_restored` 清空前端 `display-patch-guard` 待追平乐观补丁，再推最新 `settings`，
  // 防止恢复前 2.5s 内的旧主题/字号乐观补丁反向覆写备份包恢复出的 `displaySetting`。
  broadcastBackupRestored({
    type: "backup_restored",
    timestamp,
    source: summary.source,
    format: summary.format,
    appliedItems: [...summary.appliedItems],
  });
  broadcastSettings();
  broadcastMemoryUpdate();
  if (!options || options.effectiveDb) {
    broadcastList();
  }

  if (!options?.skipPluginReinstall) {
    void reinstallMissingPlugins({ forceUploadArchives: options?.effectiveFiles === true });
  }
  return timestamp;
}

/**
 * 核心 6 阶段原子热移植提交器：
 * 接受一个「在静默与刷盘对齐之后」基于最新冻结态生成 `RestorePlan` 的工厂（或直接给定的 `RestorePlan`），
 * 确保下载/解压耗时长达数分钟的大备份也不会与期间本机新增状态产生陈旧快照竞态！
 */
export async function executeRestoreWithFactory(
  effectiveDbHint: boolean,
  buildPlan: (liveContext: PcRestoreLiveContext) => RestorePlan | Promise<RestorePlan>,
  envOptions?: RestoreCommitEnvironmentOptions & {
    onProgress?: BackupProgressCallback;
  },
): Promise<RestoreSummary> {
  const dataDirPath = envOptions?.dataDirPath ?? dataDir;
  const targetStatePath = envOptions?.stateFilePath ?? statePath;
  const filesDirPath = envOptions?.filesDirPath ?? filesDir;
  const skillsDirPath = envOptions?.skillsDirPath ?? skillsDir;
  const fontsDirPath = envOptions?.fontsDirPath ?? customFontsDir;
  const wallpapersDirPath = envOptions?.wallpapersDirPath ?? resolveWallpapersDir();
  const mediaCreationDirPath = envOptions?.mediaCreationDirPath ?? mediaCreationDir;
  const sidecarFilePath = envOptions?.sidecarFilePath ?? androidSidecarPath;

  const safeProgress = (message: string, percent?: number) => {
    try {
      envOptions?.onProgress?.(message, percent);
    } catch {
      /* 观察者（如已断连的客户端 SSE controller）抛错绝不能影响本地恢复事务 */
    }
  };

  // ── Stage 1：进入恢复提交写闸门（外部写请求即刻返回 409 restore_in_progress，restoreEpoch++）──
  return withRestoreCommitGate(
    async () => {
      safeProgress("正在静默运行态会话与子进程...", 72);

      // ── Stage 2：运行时静默与常驻子进程回收 ──
      await quiesceRuntimeForRestore(effectiveDbHint, true);

      // ── Stage 3：刷盘对齐与全量回滚锚点采集（必须在修改 state.files 前采集 priorFiles！）──
      flushConvDirtyNow();
      await flushSaveState();
      await memoryStore.flush();

      const priorFiles: StoredFile[] = (state.files ?? []).map((f) => ({ ...f }));
      const priorStateSnapshot: State = structuredClone({
        ...state,
        conversations: undefined,
        pcWorkspaces: undefined,
        pcEngineTables: undefined,
      });
      const priorMemorySnapshot = memoryStore.exportThreeFileSnapshot();
      const priorAndroidSidecar: AndroidSidecarData | null = readAndroidSidecar(sidecarFilePath);
      const customJsBefore = customJsScriptSignatures(priorStateSnapshot.settings);

      const plan = await buildPlan({
        liveState: priorStateSnapshot,
        filesDirPath,
        wallpapersDirPath,
        onProgress: safeProgress,
      });

      // 若工厂产出的 plan 实际 effectiveDb 为 true 而入参 hint 为 false，补推会话代际并补做会话层静默
      if (plan.scope.effectiveDb && !effectiveDbHint) {
        bumpConversationRestoreEpoch();
        await quiesceRuntimeForRestore(true, false);
      }

      mkdirSync(dataDirPath, { recursive: true });
      const rollbackRoot = join(
        dataDirPath,
        `.restore-rollback-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      );
      mkdirSync(rollbackRoot, { recursive: true });

      const liveDb = getConversationsDb();
      let liveRollbackDbPath: string | null = null;
      try {
        if (plan.conversationsPlan !== null && liveDb) {
          snapshotConversationsDbBeforeImport();
          const snapPath = join(rollbackRoot, "live-conversations-rollback.db");
          createLiveConversationsRollbackSnapshot(liveDb, snapPath);
          liveRollbackDbPath = snapPath;
        }
        snapshotStateFileBeforeImport(targetStatePath);
      } catch (snapErr) {
        try {
          rmSync(rollbackRoot, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        throw snapErr;
      }

      const newlyCopiedFilePaths: string[] = [];
      const newlyCreatedWorkspaceDirs: string[] = [];
      const dirRollbackRecords: DirectoryRollbackRecord[] = [];
      let globalAgentsRollback: FileGroupRollbackRecord | null = null;
      let engineUploadsRollback: DirectoryRollbackRecord | null = null;
      let summary!: RestoreSummary;

      try {
        // ── Stage 4：按 RestorePlan 4×2 不变式原子落盘 ──
        safeProgress("正在写入附件与资产文件...", 80);

      // 4.1 落盘新增/治愈的附件字节与提取全文旁车
      if (plan.filesDomain.stagedFileCopies.length > 0) {
        mkdirSync(filesDirPath, { recursive: true });
        for (const op of plan.filesDomain.stagedFileCopies) {
          mkdirSync(dirname(op.destPath), { recursive: true });
          const existedBefore = existsSync(op.destPath);
          copyFileSync(op.srcPath, op.destPath);
          if (!existedBefore) {
            newlyCopiedFilePaths.push(op.destPath);
          }
        }
      }

      if (plan.filesDomain.extractedTextWrites.length > 0) {
        mkdirSync(filesDirPath, { recursive: true });
        for (const item of plan.filesDomain.extractedTextWrites) {
          const targetTxt = filesDirPath === filesDir
            ? extractedTextPath(item.fileId)
            : join(filesDirPath, `${item.fileId}.extracted.txt`);
          const existedBefore = existsSync(targetTxt);
          if (item.kind === "copy") {
            copyFileSync(item.srcPath, targetTxt);
          } else if (filesDirPath === filesDir) {
            writeExtractedTextSidecar(item.fileId, item.text);
          } else {
            await Bun.write(targetTxt, item.text);
          }
          if (!existedBefore) {
            newlyCopiedFilePaths.push(targetTxt);
          }
        }
      }

      envOptions?.faultInjectionHook?.("after-files");

      // 4.2 同盘原子替换/合并目录级资产（skills / fonts / wallpapers / media_creation / engine-uploads / AGENTS.md）
      const {
        skillsAction,
        fontsAction,
        wallpapersAction,
        mediaCreationAction,
        engineUploadsAction,
        globalAgentsAction,
      } = plan.filesDomain;

      if (skillsAction.kind === "replace-from-dir") {
        swapDirectoryWithRollbackAnchor(
          skillsDirPath,
          skillsAction.srcDir
            ? (stagingNew) => copyTreeFiltered(skillsAction.srcDir!, stagingNew, { skipHiddenRoot: true })
            : null,
          rollbackRoot,
          "skills",
          dirRollbackRecords,
        );
      } else if (skillsAction.kind === "merge-from-dir") {
        cloneDirectoryForMergeRollback(skillsDirPath, rollbackRoot, "skills", dirRollbackRecords);
        copyTreeFiltered(skillsAction.srcDir, skillsDirPath, { skipHiddenRoot: true });
      } else if (skillsAction.kind === "legacy-json-only") {
        if (skillsAction.clearExisting) {
          swapDirectoryWithRollbackAnchor(skillsDirPath, null, rollbackRoot, "skills", dirRollbackRecords);
        } else {
          cloneDirectoryForMergeRollback(skillsDirPath, rollbackRoot, "skills", dirRollbackRecords);
        }
        importSkills(skillsAction.skills, skillsDirPath);
      }

      if (fontsAction.kind === "replace-flat") {
        swapDirectoryWithRollbackAnchor(
          fontsDirPath,
          fontsAction.srcDir ? (stagingNew) => copyFlatRegularFiles(fontsAction.srcDir!, stagingNew) : null,
          rollbackRoot,
          "fonts",
          dirRollbackRecords,
        );
      } else if (fontsAction.kind === "merge-flat") {
        cloneDirectoryForMergeRollback(fontsDirPath, rollbackRoot, "fonts", dirRollbackRecords);
        copyFlatRegularFiles(fontsAction.srcDir, fontsDirPath);
      }

      if (wallpapersAction.kind === "replace") {
        swapDirectoryWithRollbackAnchor(
          wallpapersDirPath,
          wallpapersAction.srcDir
            ? (stagingNew) =>
                copyFlatRegularFiles(wallpapersAction.srcDir!, stagingNew, (name) =>
                  WALLPAPER_FILE_RE.test(name),
                )
            : null,
          rollbackRoot,
          "wallpapers",
          dirRollbackRecords,
        );
      }

      if (mediaCreationAction.kind === "replace") {
        swapDirectoryWithRollbackAnchor(
          mediaCreationDirPath,
          mediaCreationAction.srcDir
            ? (stagingNew) =>
                copyTreeFiltered(mediaCreationAction.srcDir!, stagingNew, {
                  skipFile: (name) => name.toLowerCase().endsWith(".part"),
                })
            : null,
          rollbackRoot,
          "media-creation",
          dirRollbackRecords,
        );
      } else if (mediaCreationAction.kind === "merge") {
        cloneDirectoryForMergeRollback(
          mediaCreationDirPath,
          rollbackRoot,
          "media-creation",
          dirRollbackRecords,
        );
        copyTreeFiltered(mediaCreationAction.srcDir, mediaCreationDirPath, {
          skipFile: (name) => name.toLowerCase().endsWith(".part"),
        });
      }

      if (engineUploadsAction.kind === "replace") {
        const enginesRoot = join(dataDirPath, "engines");
        // 备份现有 engines/<engine>/uploads 目录（在循环前即登记锚点，防止多引擎中途异常漏回滚）
        const uploadsBackupRoot = join(rollbackRoot, "bak-engine-uploads");
        const hadEnginesDir = existsSync(enginesRoot);
        engineUploadsRollback = {
          targetDir: enginesRoot,
          backupDir: uploadsBackupRoot,
          existed: false,
        };
        if (hadEnginesDir) {
          for (const eng of readdirSync(enginesRoot, { withFileTypes: true })) {
            if (!eng.isDirectory() || eng.isSymbolicLink()) continue;
            const upDir = join(enginesRoot, eng.name, "uploads");
            if (existsSync(upDir)) {
              const destBak = join(uploadsBackupRoot, eng.name);
              mkdirSync(dirname(destBak), { recursive: true });
              cpSync(upDir, destBak, { recursive: true });
              engineUploadsRollback.existed = true;
              rmSync(upDir, { recursive: true, force: true });
            }
          }
        }

        for (const item of engineUploadsAction.entries) {
          if (!isSafeUploadSpec(item.spec)) continue;
          const baseUploadsDir = dataDirPath === dataDir
            ? enginePluginUploadsDir(item.engine)
            : join(dataDirPath, "engines", item.engine, "uploads");
          const destUploadFile = join(baseUploadsDir, ...item.spec.split("/"));
          mkdirSync(dirname(destUploadFile), { recursive: true });
          copyFileSync(item.srcPath, destUploadFile);
        }
      }

      if (globalAgentsAction.kind === "replace") {
        const agentsBakDir = join(rollbackRoot, "bak-global-agents");
        mkdirSync(agentsBakDir, { recursive: true });
        const backedUpAgents: Array<{ name: string; backupPath: string }> = [];
        for (const candidate of GLOBAL_AGENTS_CANDIDATES) {
          const full = join(dataDirPath, candidate);
          try {
            if (existsSync(full) && statSync(full).isFile()) {
              const bak = join(agentsBakDir, candidate);
              // Windows 大小写不敏感文件系统下 AGENTS.md 与 AGENTS.MD 指向同一 inode，避免重复备份
              if (!existsSync(bak)) {
                copyFileSync(full, bak);
                backedUpAgents.push({ name: candidate, backupPath: bak });
              }
              unlinkSync(full);
            }
          } catch {
            /* ignore */
          }
        }
        globalAgentsRollback = { dir: dataDirPath, files: backedUpAgents };
        if (globalAgentsAction.fileName && globalAgentsAction.srcPath && existsSync(globalAgentsAction.srcPath)) {
          copyFileSync(globalAgentsAction.srcPath, join(dataDirPath, globalAgentsAction.fileName));
        }
      }

      envOptions?.faultInjectionHook?.("after-dirs");

      // 4.3 单事务纯 SQL ATTACH 提交 SQLite 活库（零 JS 内存展开）+ 清空 workingSet + 自动补建 managed 工作区空目录（修复 D-16）
      // 严守 4×2 冻结不变式：当 `plan.conversationsPlan === null` (`effectiveDb === false`) 时，
      // 绝不驱逐 `workingSet`，保护后台未受影响的流式会话单实例完整性！
      safeProgress("正在提交会话数据库与工作区...", 88);
      if (plan.conversationsPlan !== null && liveDb) {
        applyStagedConversationsDbToLive(liveDb, plan.conversationsPlan);
      }

      if (plan.conversationsPlan !== null) {
        const activeWorkspaces =
          (plan.conversationsPlan.replaceWorkspaces
            ? plan.conversationsPlan.workspacesForDirEnsure
            : undefined) ??
          queryLiveWorkspacesFromDb() ??
          [];
        if (activeWorkspaces.length > 0) {
          newlyCreatedWorkspaceDirs.push(...ensureRestoredWorkspaceDirectories(activeWorkspaces));
        }
      }

      envOptions?.faultInjectionHook?.("after-db");

      // 4.4 提交 state.json、三文件 memoryStore 与 android-sidecar.json
      safeProgress("正在提交配置与记忆账本...", 94);
      const customJsWarning = customJsImportWarning(customJsBefore, plan.nextSettings);
      const finishedAt = new Date().toISOString();
      summary = {
        source: plan.source,
        format: plan.format,
        appliedItems: [...plan.scope.appliedItems],
        settingsImported: plan.settingsImported,
        filesImported: plan.stats.filesImported,
        skillsImported: plan.stats.skillsImported,
        conversationsImported: plan.stats.conversationsImported,
        ...plan.counters,
        warnings: [...plan.warnings],
        customJsWarning,
        finishedAt,
      };

      const shouldPersistReport =
        envOptions?.alwaysPersistRestoreReport === true ||
        customJsWarning !== null ||
        plan.counters.dbReadError !== null ||
        plan.counters.messageNodesUnreadable > 0 ||
        plan.counters.placeholdersCreated > 0 ||
        plan.warnings.length > 0;

      const finalSettings = shouldPersistReport
        ? {
            ...plan.nextSettings,
            lastRestoreReport: {
              finishedAt,
              source: summary.source,
              format: summary.format,
              appliedItems: summary.appliedItems,
              filesDeduped: summary.filesDeduped,
              placeholdersCreated: summary.placeholdersCreated,
              placeholdersHealed: summary.placeholdersHealed,
              dbReadError: summary.dbReadError,
              messageNodesUnreadable: summary.messageNodesUnreadable,
              warnings: summary.warnings,
              customJsWarning,
            },
          }
        : plan.nextSettings;

      const nextState: State = {
        ...priorStateSnapshot,
        settings: finalSettings,
        appliedMigrations: [...plan.appliedMigrations],
        files: plan.filesDomain.nextFiles,
        nextFileId: Math.max(plan.filesDomain.nextFileId, priorStateSnapshot.nextFileId),
        ...(plan.studioPlan
          ? {
              generatedImages: plan.studioPlan.generatedImages,
              imageSessions: plan.studioPlan.imageSessions,
              nextGeneratedImageId: plan.studioPlan.nextGeneratedImageId,
            }
          : {}),
      };
      delete nextState.conversations;
      delete nextState.pcWorkspaces;
      delete nextState.pcEngineTables;
      delete nextState.memories;
      delete nextState.nextMemoryId;

      setState(nextState);
      if (plan.studioPlan && !plan.conversationsPlan) {
        pruneDuplicatedChatImagesFromStudioLedger(state, { persist: false });
      }
      await saveStateOrThrow(targetStatePath);

      if (plan.memoryPlan) {
        if (plan.memoryPlan.mode === "replace-three-files") {
          await memoryStore.replaceFromThreeFileSnapshot(
            plan.memoryPlan.snapshot,
            state.settings.assistants,
          );
        } else if (plan.memoryPlan.mode === "replace-flat") {
          memoryStore.importFlatMemories(plan.memoryPlan.entries, "replace", false);
          memoryStore.refreshAssistantNames(state.settings.assistants);
          await memoryStore.persistAllOrThrow();
        } else {
          memoryStore.importFlatMemories(plan.memoryPlan.entries, "merge", false);
          memoryStore.refreshAssistantNames(state.settings.assistants);
          await memoryStore.persistAllOrThrow();
        }
      } else if (memoryStore.loaded) {
        memoryStore.refreshAssistantNames(state.settings.assistants);
        await memoryStore.persistAllOrThrow();
      }

      if (plan.androidSidecarAction.kind === "write") {
        writeAndroidSidecarSync(plan.androidSidecarAction.data, sidecarFilePath);
      }

      envOptions?.faultInjectionHook?.("after-state");
    } catch (commitErr) {
      // ── Stage 6：异常全量回滚（回到 Stage 3 锚点，绝不留半截脏状态）──
      try {
        for (const p of newlyCopiedFilePaths) {
          try {
            if (existsSync(p)) unlinkSync(p);
          } catch {
            /* ignore */
          }
        }

        for (let i = newlyCreatedWorkspaceDirs.length - 1; i >= 0; i -= 1) {
          try {
            rmSync(newlyCreatedWorkspaceDirs[i]!, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }

        for (let i = dirRollbackRecords.length - 1; i >= 0; i -= 1) {
          const rec = dirRollbackRecords[i]!;
          try {
            if (existsSync(rec.targetDir)) rmSync(rec.targetDir, { recursive: true, force: true });
            if (rec.existed && existsSync(rec.backupDir)) {
              mkdirSync(dirname(rec.targetDir), { recursive: true });
              renameSync(rec.backupDir, rec.targetDir);
            }
          } catch {
            /* best-effort per dir */
          }
        }

        if (engineUploadsRollback) {
          try {
            const enginesRoot = engineUploadsRollback.targetDir;
            if (existsSync(enginesRoot)) {
              for (const eng of readdirSync(enginesRoot, { withFileTypes: true })) {
                if (!eng.isDirectory() || eng.isSymbolicLink()) continue;
                rmSync(join(enginesRoot, eng.name, "uploads"), { recursive: true, force: true });
              }
            }
            if (engineUploadsRollback.existed && existsSync(engineUploadsRollback.backupDir)) {
              for (const eng of readdirSync(engineUploadsRollback.backupDir, { withFileTypes: true })) {
                if (!eng.isDirectory()) continue;
                const targetUp = join(enginesRoot, eng.name, "uploads");
                mkdirSync(dirname(targetUp), { recursive: true });
                renameSync(join(engineUploadsRollback.backupDir, eng.name), targetUp);
              }
            }
          } catch {
            /* ignore */
          }
        }

        if (globalAgentsRollback) {
          for (const candidate of GLOBAL_AGENTS_CANDIDATES) {
            try {
              const p = join(globalAgentsRollback.dir, candidate);
              if (existsSync(p)) unlinkSync(p);
            } catch {
              /* ignore */
            }
          }
          for (const item of globalAgentsRollback.files) {
            try {
              if (existsSync(item.backupPath)) {
                copyFileSync(item.backupPath, join(globalAgentsRollback.dir, item.name));
              }
            } catch {
              /* ignore */
            }
          }
        }

        const domainRollbackErrors: unknown[] = [];

        if (liveRollbackDbPath && liveDb && existsSync(liveRollbackDbPath)) {
          try {
            bumpConversationRestoreEpoch();
            restoreLiveConversationsFromRollbackSnapshot(liveDb, liveRollbackDbPath);
            const restoredWorkspaces = queryLiveWorkspacesFromDb();
            if (restoredWorkspaces && restoredWorkspaces.length > 0) {
              ensureRestoredWorkspaceDirectories(restoredWorkspaces);
            }
          } catch (dbRollbackErr) {
            domainRollbackErrors.push(dbRollbackErr);
          }
        }

        try {
          setState(priorStateSnapshot);
          await saveStateOrThrow(targetStatePath);
        } catch (stateRollbackErr) {
          domainRollbackErrors.push(stateRollbackErr);
        }

        if (plan.memoryPlan !== null || memoryStore.loaded) {
          try {
            await memoryStore.replaceFromThreeFileSnapshot(
              priorMemorySnapshot,
              priorStateSnapshot.settings.assistants,
            );
          } catch (memRollbackErr) {
            domainRollbackErrors.push(memRollbackErr);
          }
        }

        try {
          writeAndroidSidecarSync(priorAndroidSidecar, sidecarFilePath);
        } catch (sidecarRollbackErr) {
          domainRollbackErrors.push(sidecarRollbackErr);
        }

        try {
          rebuildDerivedRuntimeAndBroadcast(
            {
              source: plan.source,
              format: plan.format,
              appliedItems: [],
            },
            {
              effectiveDb: plan.conversationsPlan !== null,
              effectiveFiles: true,
              skipPluginReinstall: true,
            },
          );
        } catch (broadcastRollbackErr) {
          domainRollbackErrors.push(broadcastRollbackErr);
        }

        if (domainRollbackErrors.length > 0) {
          throw domainRollbackErrors[0];
        }
        reportError(
          "backup",
          "error",
          "备份恢复失败，已完整回滚到导入前状态",
          commitErr,
          "restore_rolled_back",
        );
      } catch (rollbackErr) {
        reportError(
          "backup",
          "error",
          "备份恢复失败且回滚阶段发生异常，请重启应用核对数据",
          rollbackErr,
          "restore_rollback_failed",
        );
      } finally {
        try {
          rmSync(rollbackRoot, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      throw commitErr;
    }

    // ── Stage 4.5（提交点已不可逆落定，绝不再跳回 Stage 6 回滚）：清理回滚锚点 + 归一化路径孤儿文件物理回收 + 文档提取预热 ──
    try {
      rmSync(rollbackRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }

    if (plan.filesDomain.allowOrphanFileGc) {
      const survivingIds = new Set<number>();
      const survivingComparablePaths = new Set<string>();
      for (const f of state.files) {
        survivingIds.add(f.id);
        const phys = resolveStoredFilePhysicalPath(f, filesDirPath);
        if (phys) survivingComparablePaths.add(comparablePhysicalPath(phys));
      }
      for (const oldFile of priorFiles) {
        const oldPhys = resolveStoredFilePhysicalPath(oldFile, filesDirPath);
        const exclusiveDeadPath = Boolean(
          oldPhys && !survivingComparablePaths.has(comparablePhysicalPath(oldPhys)),
        );
        if (!survivingIds.has(oldFile.id)) {
          purgeCachedImageArtifactsForFile(oldFile.id, exclusiveDeadPath ? oldPhys : null);
        }
        if (exclusiveDeadPath && oldPhys) {
          try {
            unlinkSync(oldPhys);
          } catch {
            /* ignore */
          }
        }
        if (!survivingIds.has(oldFile.id)) {
          const oldTxt =
            filesDirPath === filesDir
              ? extractedTextPath(oldFile.id)
              : join(filesDirPath, `${oldFile.id}.extracted.txt`);
          try {
            if (existsSync(oldTxt)) unlinkSync(oldTxt);
          } catch {
            /* ignore */
          }
        }
      }
    }

    resetExtractionRegistry();
    if (!envOptions?.skipBackgroundExtraction) {
      for (const f of state.files) {
        const phys = resolveStoredFilePhysicalPath(f, filesDirPath);
        if (!phys || !isExtractableDocument(f)) continue;
        const txtPath =
          filesDirPath === filesDir
            ? extractedTextPath(f.id)
            : join(filesDirPath, `${f.id}.extracted.txt`);
        if (!existsSync(txtPath)) {
          ensureExtractedTextAsync({ ...f, path: phys });
        }
      }
    }

    // ── Stage 5：派生状态重建与 `backup_restored` 全通道广播 ──
    safeProgress("正在刷新运行时状态与通知前端...", 98);
    summary.restoredAtTimestamp = rebuildDerivedRuntimeAndBroadcast(summary, {
      effectiveDb: plan.scope.effectiveDb,
      effectiveFiles: plan.scope.effectiveFiles,
      skipPluginReinstall: envOptions?.skipPluginReinstall,
    });
    safeProgress("恢复完成", 100);
    return summary;
  },
  { bumpConversationEpoch: effectiveDbHint },
  );
}

/**
 * 直接提交一份预先构建好的 `RestorePlan`。
 */
export async function executeRestorePlan(
  plan: RestorePlan,
  envOptions?: RestoreCommitEnvironmentOptions & {
    onProgress?: BackupProgressCallback;
  },
): Promise<RestoreSummary> {
  return executeRestoreWithFactory(plan.scope.effectiveDb, () => plan, envOptions);
}

/**
 * 端到端从磁盘上的桌面端 `pc-zip` 归档执行两阶段恢复（提取在写闸门外，规划与提交在 6 阶段写闸门内）。
 */
export async function restorePcBackupFromZipPath(
  zipPath: string,
  options?: RestoreCommitEnvironmentOptions & {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    fallbackAndroidDbReader?: PcRestoreLiveContext["fallbackAndroidDbReader"];
    onProgress?: BackupProgressCallback;
  },
): Promise<RestoreSummary> {
  const staged = await stagePcSnapshotFromZip(zipPath, {
    source: options?.source,
    requestedItems: options?.requestedItems,
    hasCustomFallbackDbReader: Boolean(options?.fallbackAndroidDbReader),
    onProgress: options?.onProgress,
  });
  try {
    return await executeRestoreWithFactory(
      staged.scope.effectiveDb,
      (liveCtx) =>
        buildPcSnapshotRestorePlan(staged, {
          ...liveCtx,
          fallbackAndroidDbReader: options?.fallbackAndroidDbReader,
        }),
      options,
    );
  } finally {
    staged.cleanup();
  }
}

/**
 * 在全局 `backupMutex` 保护下执行桌面端 `pc-zip` 恢复。
 */
export async function restorePcBackupFromZipPathWithLock(
  operationKind: BackupOperationKind,
  zipPath: string,
  options?: RestoreCommitEnvironmentOptions & {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    fallbackAndroidDbReader?: PcRestoreLiveContext["fallbackAndroidDbReader"];
    onProgress?: BackupProgressCallback;
  },
): Promise<RestoreSummary> {
  return withBackupLock(operationKind, () => restorePcBackupFromZipPath(zipPath, options));
}
