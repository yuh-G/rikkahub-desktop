// 每个数据目录只允许一个服务写入。独立的 SQLite 连接持有唯一写事务，不建表、不写业务数据。
// 进程退出即解锁。固定文件不能删除、替换或在本进程用普通文件 API 打开后关闭（Unix 会丢锁）。
import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { dataDir } from "../foundation/paths";

const LOCK_FILENAME = "pc-server.lock.guard";
const held = new Map<string, Database>();

export class DataDirLockedError extends Error {
  constructor(dir: string) {
    super(`数据目录 ${dir} 正被另一个 RikkaHub 实例使用。请先退出该实例后重试。`);
    this.name = "DataDirLockedError";
  }
}

export function acquireDataDirLock(dir = dataDir): void {
  const path = resolve(dir, LOCK_FILENAME);
  if (held.has(path)) return;
  mkdirSync(dir, { recursive: true });
  const db = new Database(path);
  try {
    db.run("BEGIN IMMEDIATE");
  } catch (err) {
    db.close();
    if (err instanceof SQLiteError && err.code === "SQLITE_BUSY") throw new DataDirLockedError(dir);
    throw err;
  }
  held.set(path, db);
}

export function releaseDataDirLock(dir = dataDir): void {
  const path = resolve(dir, LOCK_FILENAME);
  held.get(path)?.close();
  held.delete(path);
}
