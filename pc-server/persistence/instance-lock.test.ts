import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDataDirLocked } from "../test-utils/probe-data-dir-lock";
import { acquireDataDirLock, DataDirLockedError, releaseDataDirLock } from "./instance-lock";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rikka-lock-")); });
afterEach(() => {
  releaseDataDirLock(dir);
  rmSync(dir, { recursive: true, force: true });
});

describe("数据目录互斥", () => {
  test("同进程重复获取和释放均幂等，持锁时拒绝其他进程", () => {
    acquireDataDirLock(dir);
    acquireDataDirLock(dir);
    expect(isDataDirLocked(dir)).toBe(true);
    releaseDataDirLock(dir);
    releaseDataDirLock(dir);
    expect(isDataDirLocked(dir)).toBe(false);
  }, 30_000);

  test("进程未显式释放就退出，下一实例仍能获取", () => {
    expect(isDataDirLocked(dir)).toBe(false);
    expect(isDataDirLocked(dir)).toBe(false);
  }, 30_000);

  test("残留的旧 PID 已被活进程复用，不阻止启动也不改写旧文件", () => {
    const old = join(dir, "pc-server.lock");
    const content = JSON.stringify({ pid: process.pid, startedAt: 1 });
    writeFileSync(old, content);
    expect(isDataDirLocked(dir)).toBe(false);
    expect(readFileSync(old, "utf8")).toBe(content);
  }, 30_000);

  test("一个目录已锁定时其他目录仍可用", () => {
    const other = join(dir, "other");
    acquireDataDirLock(dir);
    try {
      expect(isDataDirLocked(other)).toBe(false);
      acquireDataDirLock(other);
      expect(isDataDirLocked(dir)).toBe(true);
      expect(isDataDirLocked(other)).toBe(true);
    } finally {
      releaseDataDirLock(other);
    }
  }, 30_000);

  test("锁路径不可用应报原始错误，不得当作实例占用", () => {
    mkdirSync(join(dir, "pc-server.lock.guard"));
    let error: unknown;
    try { acquireDataDirLock(dir); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DataDirLockedError);
  });

  test("无法打开锁文件时，服务在绑定端口前以启动失败退出并告知桌面端", () => {
    mkdirSync(join(dir, "pc-server.lock.guard"));
    const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "../server.ts"), "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dir, RIKKAHUB_ANALYTICS: "0" },
      windowsHide: true,
      timeout: 20_000,
    });
    const stdout = proc.stdout.toString();
    expect(proc.exitCode, proc.stderr.toString()).toBe(1);
    expect(stdout).toContain("RIKKAHUB_FATAL:1:");
    expect(stdout).toContain(dir);
    expect(stdout).not.toContain("RIKKAHUB_PORT:");
  }, 30_000);
});
