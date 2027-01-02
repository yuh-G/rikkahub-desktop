// backup/mutex.ts — 跨通道全局备份互斥锁、恢复提交期 409 写闸门与单调代际计数器 (restoreEpoch)
//
// 三层并发防线（第七章 §7.1）：
//   1. backupMutex：本地/WebDAV/S3 导出、导入与缺失助手恢复统一非阻塞抢锁，冲突立即返回
//      HTTP 409 (code: "backup_in_progress")，绝不排队堆积多 GB 文件流；
//   2. restoreCommitActive：原子恢复落盘临界区期间开启全局写闸门，router.ts 拦截一切外部
//      非 GET/HEAD 写请求返回 HTTP 409 (code: "restore_in_progress")，且进程退出前等待其落定；
//   3. restoreEpoch：单调递增代际号，每次进入恢复提交即 +1；所有跨 await 的后台异步写任务
//      （自动标题、行内图外置、翻译、MCP 同步、OAuth 登录、插件重装）提交前校验代际号，过期静默丢弃。

export type BackupOperationKind =
  | "local-export"
  | "local-restore"
  | "webdav-backup"
  | "webdav-restore"
  | "s3-backup"
  | "s3-restore"
  | "assistant-recovery";

export type BackupConflictCode = "backup_in_progress" | "restore_in_progress";

export class BackupConflictError extends Error {
  readonly status = 409 as const;
  readonly code: BackupConflictCode;
  readonly activeOperation: BackupOperationKind | null;

  constructor(
    code: BackupConflictCode,
    message: string,
    activeOperation: BackupOperationKind | null = null,
  ) {
    super(message);
    this.name = "BackupConflictError";
    this.code = code;
    this.activeOperation = activeOperation;
  }
}

export interface ActiveBackupOperation {
  readonly kind: BackupOperationKind;
  readonly startedAt: number;
}

export interface BackupLockLease {
  readonly token: symbol;
  readonly kind: BackupOperationKind;
  readonly startedAt: number;
  release(): void;
}

interface InternalLockHolder extends ActiveBackupOperation {
  readonly token: symbol;
}

let activeHolder: InternalLockHolder | null = null;
let restoreCommitActive = false;
let restoreCommitDrainPromise: Promise<void> | null = null;
let resolveRestoreCommitDrain: (() => void) | null = null;
let restoreEpoch = 0;
let conversationRestoreEpoch = 0;

const OPERATION_LABELS: Record<BackupOperationKind, string> = {
  "local-export": "本地备份导出",
  "local-restore": "本地备份恢复",
  "webdav-backup": "WebDAV 云端备份",
  "webdav-restore": "WebDAV 云端恢复",
  "s3-backup": "S3 云端备份",
  "s3-restore": "S3 云端恢复",
  "assistant-recovery": "缺失助手恢复",
};

export function isBackupBusy(): boolean {
  return activeHolder !== null || restoreCommitActive;
}

export function getActiveBackupOperation(): ActiveBackupOperation | null {
  if (!activeHolder) return null;
  return { kind: activeHolder.kind, startedAt: activeHolder.startedAt };
}

/**
 * 非阻塞尝试获取全局备份锁。
 * 已被占用时立即返回 `{ ok: false, active }`，绝不排队阻塞请求线程。
 */
export function tryAcquireBackupLock(
  kind: BackupOperationKind,
): { ok: true; lease: BackupLockLease } | { ok: false; active: ActiveBackupOperation } {
  if (activeHolder !== null) {
    return {
      ok: false,
      active: { kind: activeHolder.kind, startedAt: activeHolder.startedAt },
    };
  }
  const token = Symbol(kind);
  const startedAt = Date.now();
  activeHolder = { token, kind, startedAt };
  let released = false;
  const lease: BackupLockLease = {
    token,
    kind,
    startedAt,
    release() {
      if (released) return;
      released = true;
      if (activeHolder?.token === token) {
        activeHolder = null;
      }
    },
  };
  return { ok: true, lease };
}

/**
 * 获取全局备份锁，冲突时抛出带 409 状态码与 `code: "backup_in_progress"` 的 `BackupConflictError`。
 */
export function acquireBackupLockOrThrow(kind: BackupOperationKind): BackupLockLease {
  const result = tryAcquireBackupLock(kind);
  if (!result.ok) {
    const activeLabel = OPERATION_LABELS[result.active.kind] ?? result.active.kind;
    throw new BackupConflictError(
      "backup_in_progress",
      `当前正在执行「${activeLabel}」，请等待完成后再试`,
      result.active.kind,
    );
  }
  return result.lease;
}

/**
 * 在全局备份互斥锁保护下执行同步或异步任务，异常安全释放。
 */
export async function withBackupLock<T>(
  kind: BackupOperationKind,
  fn: (lease: BackupLockLease) => T | Promise<T>,
): Promise<T> {
  const lease = acquireBackupLockOrThrow(kind);
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}

// ── 恢复提交临界区写闸门 & 进程退出排空等待 ──────────────────────────────────

export function isRestoreCommitActive(): boolean {
  return restoreCommitActive;
}

export interface RestoreCommitGateOptions {
  /**
   * 是否同时推进会话域代际计数器 `conversationRestoreEpoch`（默认 `true`）。
   * 当选择性恢复 `effectiveDb === false`（仅恢复设置或文件、完全不动 `conversations.db`）时传 `false`，
   * 确保未受影响的后台流式对话、翻译与压缩能正常落盘收尾，绝不出现半截卡死。
   */
  bumpConversationEpoch?: boolean;
}

/**
 * 进入恢复原子落盘临界区：
 * 1) 开启 `restoreCommitActive = true`（外部写 API 统一返回 409 `restore_in_progress`）；
 * 2) 自动推进 `restoreEpoch`（并在 `bumpConversationEpoch !== false` 时推进 `conversationRestoreEpoch`）；
 * 3) 登记排空 Promise 供进程退出 `waitForActiveRestoreCommit()` 等待事务收尾。
 */
export async function withRestoreCommitGate<T>(
  fn: (newEpoch: number) => T | Promise<T>,
  options?: RestoreCommitGateOptions,
): Promise<T> {
  if (restoreCommitActive) {
    throw new BackupConflictError(
      "restore_in_progress",
      "数据恢复正在落盘提交中，请稍候再试",
      activeHolder?.kind ?? null,
    );
  }
  restoreCommitActive = true;
  const epoch = bumpRestoreEpoch();
  if (options?.bumpConversationEpoch !== false) {
    bumpConversationRestoreEpoch();
  }
  restoreCommitDrainPromise = new Promise<void>((resolve) => {
    resolveRestoreCommitDrain = resolve;
  });
  try {
    return await fn(epoch);
  } finally {
    restoreCommitActive = false;
    const resolve = resolveRestoreCommitDrain;
    resolveRestoreCommitDrain = null;
    restoreCommitDrainPromise = null;
    resolve?.();
  }
}

/**
 * 供 `flushAllStateBeforeExit()` 在进程退出前调用：
 * 若当前没有活跃恢复提交立即返回 `true`；若有活跃提交则最多等待 `timeoutMs`（默认 5s），
 * 正常收尾返回 `true`，超时返回 `false`。
 */
export async function waitForActiveRestoreCommit(timeoutMs = 5_000): Promise<boolean> {
  if (!restoreCommitActive || !restoreCommitDrainPromise) return true;
  if (timeoutMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      restoreCommitDrainPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ── 单调代际计数器 restoreEpoch ──────────────────────────────────────────────

export function getRestoreEpoch(): number {
  return restoreEpoch;
}

export function bumpRestoreEpoch(): number {
  restoreEpoch += 1;
  return restoreEpoch;
}

export function isRestoreEpochCurrent(capturedEpoch: number): boolean {
  return capturedEpoch === restoreEpoch;
}

export function getConversationRestoreEpoch(): number {
  return conversationRestoreEpoch;
}

export function bumpConversationRestoreEpoch(): number {
  conversationRestoreEpoch += 1;
  return conversationRestoreEpoch;
}

export function isConversationRestoreEpochCurrent(capturedEpoch: number): boolean {
  return capturedEpoch === conversationRestoreEpoch;
}

/** 仅供隔离单元测试重置模块状态；生产代码严禁调用。 */
export function resetBackupMutexForTests(): void {
  activeHolder = null;
  restoreCommitActive = false;
  const resolve = resolveRestoreCommitDrain;
  resolveRestoreCommitDrain = null;
  restoreCommitDrainPromise = null;
  resolve?.();
  restoreEpoch = 0;
  conversationRestoreEpoch = 0;
}
