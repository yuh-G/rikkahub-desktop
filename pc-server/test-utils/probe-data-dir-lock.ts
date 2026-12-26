// 在独立进程中探测真实的目录锁，避开同进程重复获取的幂等分支。
import { acquireDataDirLock, DataDirLockedError } from "../persistence/instance-lock";

if (import.meta.main) {
  try {
    acquireDataDirLock();
    // 故意不调用 release，验证进程退出后系统自动放锁。
  } catch (err) {
    if (err instanceof DataDirLockedError) process.exit(3);
    throw err;
  }
}

export function isDataDirLocked(dir: string): boolean {
  const child = Bun.spawnSync([process.execPath, import.meta.path], {
    env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dir },
    windowsHide: true,
    timeout: 10_000,
  });
  if (child.exitCode === 3) return true;
  if (child.exitCode === 0) return false;
  throw new Error(`检查目录锁失败 (${child.exitCode}): ${child.stderr.toString()}`);
}
