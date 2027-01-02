// 数据管理 › 备份与恢复的长任务状态(本地导出/导入、WebDAV/S3 备份/恢复/列表)与本地备份范围持久化。
// 放在模块级而非组件 state:任务进行中用户切到「Web 服务」或关掉设置,页面卸载但请求照常跑完;
// 重新进入时进度与禁用态仍在,且跨面板全局互斥(useIsAnyBackupBusy)防止并发发起第二个备份/恢复触发 409。
import { create } from "zustand";
import type { BackupItem } from "~/types";

export interface RemoteBackupItem {
  href: string;
  displayName: string;
  size: number;
  lastModified: string;
}

export interface BackupProgressState {
  message: string;
  percent: number;
}

export type ImportPhase = "idle" | "uploading" | "processing";

export type RemoteKind = "webdav" | "s3";

export interface RemoteTaskState {
  /** 进行中的操作:"" 空闲,否则 "list" | "test" | "backup" | "restore:<名>" | "delete:<名>"。 */
  busy: string;
  progress: BackupProgressState | null;
  items: RemoteBackupItem[];
}

const LOCAL_BACKUP_ITEMS_STORAGE_KEY = "rikkahub.local-backup-items.v1";
export const ALL_BACKUP_ITEMS: readonly BackupItem[] = ["DATABASE", "FILES"];

export function sanitizeBackupItems(raw: unknown, fallback: readonly BackupItem[] = ALL_BACKUP_ITEMS): BackupItem[] {
  if (!Array.isArray(raw)) return [...fallback];
  const set = new Set<BackupItem>();
  for (const item of raw) {
    if (item === "DATABASE" || item === "FILES") {
      set.add(item);
    }
  }
  return ALL_BACKUP_ITEMS.filter((item) => set.has(item));
}

function loadInitialLocalBackupItems(): BackupItem[] {
  if (typeof localStorage === "undefined") return [...ALL_BACKUP_ITEMS];
  try {
    const raw = localStorage.getItem(LOCAL_BACKUP_ITEMS_STORAGE_KEY);
    if (!raw) return [...ALL_BACKUP_ITEMS];
    return sanitizeBackupItems(JSON.parse(raw), ALL_BACKUP_ITEMS);
  } catch {
    return [...ALL_BACKUP_ITEMS];
  }
}

interface BackupTaskState {
  localItems: BackupItem[];
  exporting: boolean;
  /** 浏览器 XHR 流式下载已接收 / 总字节。 */
  exportLoaded: number;
  exportTotal: number;
  /** Tauri 本机直写路径 SSE 阶段进度（服务端流式打包阶段与百分比）。 */
  exportStageProgress: BackupProgressState | null;
  importing: boolean;
  importPhase: ImportPhase;
  importProgress: number;
  /** Tauri 本机直读路径 SSE 阶段进度（服务端流式解包/暂存/落库阶段与百分比）。 */
  importStageProgress: BackupProgressState | null;
  remote: Record<RemoteKind, RemoteTaskState>;
}

const IDLE_REMOTE: RemoteTaskState = { busy: "", progress: null, items: [] };

export const useBackupTaskStore = create<BackupTaskState>(() => ({
  localItems: loadInitialLocalBackupItems(),
  exporting: false,
  exportLoaded: 0,
  exportTotal: 0,
  exportStageProgress: null,
  importing: false,
  importPhase: "idle",
  importProgress: 0,
  importStageProgress: null,
  remote: { webdav: IDLE_REMOTE, s3: IDLE_REMOTE },
}));

export function setLocalBackupItems(items: readonly BackupItem[]): void {
  const normalized = sanitizeBackupItems(items, []);
  useBackupTaskStore.setState({ localItems: normalized });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LOCAL_BACKUP_ITEMS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      /* 隐私模式静默忽略 */
    }
  }
}

export function patchBackupTask(patch: Partial<Omit<BackupTaskState, "remote" | "localItems">>): void {
  useBackupTaskStore.setState(patch);
}

export function patchRemoteTask(kind: RemoteKind, patch: Partial<RemoteTaskState>): void {
  useBackupTaskStore.setState((state) => ({
    remote: { ...state.remote, [kind]: { ...state.remote[kind], ...patch } },
  }));
}

/** 备份恢复后清空旧云端服务器的文件列表缓存，防止连接目标已被恢复替换后界面仍展示旧桶列表。 */
export function clearRemoteBackupItemsForRestore(): void {
  useBackupTaskStore.setState((state) => ({
    remote: {
      webdav: { ...state.remote.webdav, items: [] },
      s3: { ...state.remote.s3, items: [] },
    },
  }));
}

function computeAnyBackupMutationBusy(state: BackupTaskState): boolean {
  if (state.exporting || state.importing) return true;
  for (const kind of ["webdav", "s3"] as const) {
    const busy = state.remote[kind].busy;
    if (busy === "backup" || busy.startsWith("restore:") || busy.startsWith("delete:")) {
      return true;
    }
  }
  return false;
}

/** 跨面板全局备份/恢复忙碌选择器：任一通道正在导出、导入、云端备份或恢复时锁定其余变更入口。 */
export function useIsAnyBackupBusy(): boolean {
  return useBackupTaskStore(computeAnyBackupMutationBusy);
}
