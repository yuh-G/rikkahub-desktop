// foundation/parent-watchdog.ts — Unix/Linux 桌面壳父进程看门狗。
//
// 背景:Windows 上 Tauri 壳通过内核 Job Object(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)保证壳异常崩溃或被强杀时
// 连带回收 sidecar;Unix 没有跨进程树自动消失的等价 Job Object,因此壳启动 sidecar 时注入 RIKKAHUB_PARENT_PID,
// 主程序(server 角色)在启动首拍消费并立即从 process.env 删除该变量(防止泄漏给 extract-worker / engine-host / bash 子进程),
// 随后周期性探测父壳是否存活,一旦父壳消失即触发主程序优雅停机链(刷写 SQLite WAL、释放实例锁、清理引擎宿主)。

export interface ParentWatchdogOptions {
  intervalMs?: number;
  platform?: NodeJS.Platform;
  getPpid?: () => number;
  probe?: (pid: number) => void;
}

/**
 * 读取并立即销毁 env 中的 RIKKAHUB_PARENT_PID(读取即焚,确保后续任何子进程不继承)。
 * 非正整数、NaN 或等于自身 PID 时返回 null。
 */
export function consumeParentShellPid(
  env: Record<string, string | undefined> = process.env,
  selfPid: number = process.pid,
): number | null {
  const raw = env.RIKKAHUB_PARENT_PID;
  if ("RIKKAHUB_PARENT_PID" in env) {
    delete env.RIKKAHUB_PARENT_PID;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed === selfPid) {
    return null;
  }
  return parsed;
}

/**
 * 启动父壳存活看门狗。Windows 默认跳过(由内核 Job Object 兜底)。
 * 同时结合 ppid 变更检测(彻底防御 PID 瞬间回绕复用)与 kill(pid, 0) ESRCH 探测。
 */
export function startParentShellWatchdog(
  parentPid: number,
  onParentLost: () => void,
  options: ParentWatchdogOptions = {},
): ReturnType<typeof setInterval> | null {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return null;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return null;

  const intervalMs = options.intervalMs ?? 1500;
  const getPpid = options.getPpid ?? (() => process.ppid);
  const probe = options.probe ?? ((pid: number) => {
    process.kill(pid, 0);
  });

  const initialPpidMatches = getPpid() === parentPid;
  let epermStreak = 0;
  let triggered = false;

  const timer = setInterval(() => {
    if (triggered) return;

    if (initialPpidMatches && getPpid() !== parentPid) {
      triggered = true;
      clearInterval(timer);
      console.log(`[parent-watchdog] Parent shell (pid=${parentPid}) exited (ppid changed), shutting down...`);
      onParentLost();
      return;
    }

    try {
      probe(parentPid);
      epermStreak = 0;
    } catch (err) {
      const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
      if (code === "ESRCH") {
        triggered = true;
        clearInterval(timer);
        console.log(`[parent-watchdog] Parent shell (pid=${parentPid}) no longer exists, shutting down...`);
        onParentLost();
        return;
      }
      if (code === "EPERM") {
        // 沙箱/权限波动容忍单次 EPERM;若连续 3 次 EPERM(例如原父进程已死且 PID 被跨用户进程复用),视为原父进程已消失。
        if (++epermStreak >= 3) {
          triggered = true;
          clearInterval(timer);
          console.log(`[parent-watchdog] Parent shell (pid=${parentPid}) inaccessible (EPERM x3), shutting down...`);
          onParentLost();
        }
      }
    }
  }, intervalMs);

  timer.unref?.();
  return timer;
}
