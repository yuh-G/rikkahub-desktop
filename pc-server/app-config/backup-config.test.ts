import { afterEach, describe, expect, test } from "bun:test";
import {
  normalizeBackupItems,
  normalizeBackupPath,
  normalizeS3Config,
  normalizeWebDavConfig,
  s3BackupPrefix,
  webDavPathSegments,
} from "./backup-config";
import {
  acquireBackupLockOrThrow,
  BackupConflictError,
  bumpRestoreEpoch,
  getActiveBackupOperation,
  getRestoreEpoch,
  isBackupBusy,
  isRestoreCommitActive,
  isRestoreEpochCurrent,
  resetBackupMutexForTests,
  tryAcquireBackupLock,
  waitForActiveRestoreCommit,
  withBackupLock,
  withRestoreCommitGate,
} from "../backup/mutex";
import { computeEffectiveRestoreScope, scopeFromItems } from "../backup/types";

afterEach(() => {
  resetBackupMutexForTests();
});

describe("backup-config: items & path normalization (D-11 & P1-1)", () => {
  test("normalizeBackupItems defaults to full selection only when non-array, and preserves explicit []", () => {
    expect(normalizeBackupItems(undefined)).toEqual(["DATABASE", "FILES"]);
    expect(normalizeBackupItems(null)).toEqual(["DATABASE", "FILES"]);
    expect(normalizeBackupItems("DATABASE")).toEqual(["DATABASE", "FILES"]);

    // 用户显式全不勾（仅基础设置备份）绝不能被篡改回全选
    expect(normalizeBackupItems([])).toEqual([]);
    expect(normalizeBackupItems(["UNKNOWN_ITEM"])).toEqual([]);

    // 去重并保持标准顺序 ["DATABASE", "FILES"]
    expect(normalizeBackupItems(["FILES", "DATABASE", "FILES"])).toEqual(["DATABASE", "FILES"]);
    expect(normalizeBackupItems(["DATABASE"])).toEqual(["DATABASE"]);
    expect(normalizeBackupItems(["FILES"])).toEqual(["FILES"]);
  });

  test("normalizeBackupPath preserves empty string bucket/server root and trailing slash during typing", () => {
    expect(normalizeBackupPath(undefined)).toBe("rikkahub_backups");
    expect(normalizeBackupPath(null)).toBe("rikkahub_backups");
    expect(normalizeBackupPath("")).toBe("");
    expect(normalizeBackupPath("   ")).toBe("");
    expect(normalizeBackupPath("team/pc/")).toBe("team/pc/");

    // 旧版 S3 prefix 自动迁移，但显式 path: "" 优先级更高
    expect(normalizeBackupPath(undefined, "/legacy/s3_dir/")).toBe("legacy/s3_dir");
    expect(normalizeBackupPath("", "/legacy/s3_dir/")).toBe("");
  });

  test("s3BackupPrefix matches Android S3Config.backupPrefix() character-for-character", () => {
    expect(s3BackupPrefix({ path: "rikkahub_backups" })).toBe("rikkahub_backups/");
    expect(s3BackupPrefix({ path: "  /team/pc/ " })).toBe("team/pc/");
    expect(s3BackupPrefix({ path: "" })).toBe("");
    expect(s3BackupPrefix({ path: " / " })).toBe("");
  });

  test("webDavPathSegments handles root empty path and nested paths", () => {
    expect(webDavPathSegments({ path: "" })).toEqual([]);
    expect(webDavPathSegments({ path: "///" })).toEqual([]);
    expect(webDavPathSegments({ path: "rikkahub_backups" })).toEqual(["rikkahub_backups"]);
    expect(webDavPathSegments({ path: "/backups/team/pc/" })).toEqual(["backups", "team", "pc"]);
  });

  test("normalizeWebDavConfig & normalizeS3Config round-trip [] items and '' root path", () => {
    const dav = normalizeWebDavConfig({
      url: "https://dav.example.com/root",
      username: "u",
      password: "p",
      path: "",
      items: [],
    });
    expect(dav).toEqual({
      url: "https://dav.example.com/root",
      username: "u",
      password: "p",
      path: "",
      items: [],
    });

    const s3Root = normalizeS3Config({
      endpoint: "https://s3.example.com",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      bucket: "bkt",
      region: "",
      forcePathStyle: false,
      path: "",
      items: ["DATABASE"],
    });
    expect(s3Root).toEqual({
      endpoint: "https://s3.example.com",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      bucket: "bkt",
      region: "auto",
      pathStyle: false,
      path: "",
      items: ["DATABASE"],
    });

    const s3Default = normalizeS3Config({});
    expect(s3Default.path).toBe("rikkahub_backups");
    expect(s3Default.pathStyle).toBe(true);
    expect(s3Default.items).toEqual(["DATABASE", "FILES"]);
  });
});

describe("backup/types: 4x4 selective scope matrix", () => {
  test("computeEffectiveRestoreScope computes exact intersection of requestedItems and archive contents", () => {
    expect(scopeFromItems(undefined)).toEqual({
      includeDatabase: true,
      includeFiles: true,
      items: ["DATABASE", "FILES"],
    });
    expect(scopeFromItems([])).toEqual({
      includeDatabase: false,
      includeFiles: false,
      items: [],
    });

    const dbOnlyArchive = { hasDatabase: true, hasFiles: false };
    expect(computeEffectiveRestoreScope(["DATABASE", "FILES"], dbOnlyArchive)).toEqual({
      requested: { includeDatabase: true, includeFiles: true, items: ["DATABASE", "FILES"] },
      effectiveDb: true,
      effectiveFiles: false,
      appliedItems: ["DATABASE"],
    });
    expect(computeEffectiveRestoreScope(["FILES"], dbOnlyArchive)).toEqual({
      requested: { includeDatabase: false, includeFiles: true, items: ["FILES"] },
      effectiveDb: false,
      effectiveFiles: false,
      appliedItems: [],
    });
    expect(computeEffectiveRestoreScope([], { hasDatabase: true, hasFiles: true })).toEqual({
      requested: { includeDatabase: false, includeFiles: false, items: [] },
      effectiveDb: false,
      effectiveFiles: false,
      appliedItems: [],
    });
  });
});

describe("backup/mutex: non-blocking mutex, commit gate, and restoreEpoch", () => {
  test("non-blocking lock rejects concurrent backup/restore with 409 and idempotent release is token-safe", async () => {
    expect(isBackupBusy()).toBe(false);
    const first = tryAcquireBackupLock("webdav-backup");
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");

    expect(isBackupBusy()).toBe(true);
    expect(getActiveBackupOperation()?.kind).toBe("webdav-backup");

    const second = tryAcquireBackupLock("s3-restore");
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unreachable");
    expect(second.active.kind).toBe("webdav-backup");

    let thrown: unknown = null;
    try {
      acquireBackupLockOrThrow("local-export");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BackupConflictError);
    expect((thrown as BackupConflictError).status).toBe(409);
    expect((thrown as BackupConflictError).code).toBe("backup_in_progress");

    // 释放 first 后获取新锁，再次调用旧 first.lease.release() 绝不能误释放新持有者！
    first.lease.release();
    const third = acquireBackupLockOrThrow("local-restore");
    first.lease.release();
    expect(getActiveBackupOperation()?.kind).toBe("local-restore");
    third.release();
    expect(isBackupBusy()).toBe(false);

    // withBackupLock 异常时也必须释放锁
    await expect(
      withBackupLock("s3-backup", async () => {
        throw new Error("network boom");
      }),
    ).rejects.toThrow("network boom");
    expect(isBackupBusy()).toBe(false);
  });

  test("withRestoreCommitGate bumps restoreEpoch, activates write gate, and resolves exit drain waiter", async () => {
    const initialEpoch = getRestoreEpoch();
    expect(isRestoreCommitActive()).toBe(false);
    expect(await waitForActiveRestoreCommit(50)).toBe(true);

    let releaseCommit!: () => void;
    const commitGateDone = withRestoreCommitGate(async (newEpoch) => {
      expect(newEpoch).toBe(initialEpoch + 1);
      expect(isRestoreCommitActive()).toBe(true);
      expect(isRestoreEpochCurrent(initialEpoch)).toBe(false);
      expect(isRestoreEpochCurrent(newEpoch)).toBe(true);
      await new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      return "committed";
    });

    // 超时时间极短时 waitForActiveRestoreCommit 返回 false
    expect(await waitForActiveRestoreCommit(15)).toBe(false);

    // 在超时前完成提交，waitForActiveRestoreCommit 立即返回 true
    const drainWait = waitForActiveRestoreCommit(1_000);
    releaseCommit();
    expect(await commitGateDone).toBe("committed");
    expect(await drainWait).toBe(true);
    expect(isRestoreCommitActive()).toBe(false);

    const next = bumpRestoreEpoch();
    expect(next).toBe(initialEpoch + 2);
  });
});
