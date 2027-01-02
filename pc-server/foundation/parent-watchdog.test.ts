import { describe, expect, test } from "bun:test";
import { consumeParentShellPid, startParentShellWatchdog } from "./parent-watchdog";

describe("consumeParentShellPid", () => {
  test("读取有效正整数后立即销毁环境变量，避免泄漏给子进程角色与工作区 shell", () => {
    const env: Record<string, string | undefined> = {
      RIKKAHUB_PARENT_PID: "42108",
      OTHER_VAR: "keep",
    };
    expect(consumeParentShellPid(env, 9999)).toBe(42108);
    expect("RIKKAHUB_PARENT_PID" in env).toBe(false);
    expect(env.OTHER_VAR).toBe("keep");
  });

  test("非法值、0、负数或等于自身 PID 时返回 null 且仍清除环境变量", () => {
    for (const bad of ["", "0", "-5", "abc", "12.5", "7777"]) {
      const env: Record<string, string | undefined> = { RIKKAHUB_PARENT_PID: bad };
      expect(consumeParentShellPid(env, 7777)).toBeNull();
      expect("RIKKAHUB_PARENT_PID" in env).toBe(false);
    }
  });
});

describe("startParentShellWatchdog", () => {
  test("win32 平台作为 Job Object 双保险同样启用 ESRCH 探活，且不因 ppid 静态不等而误触发停机", async () => {
    let alive = true;
    let called = 0;
    const timer = startParentShellWatchdog(1234, () => {
      called += 1;
    }, {
      platform: "win32",
      intervalMs: 15,
      // Windows 下进程 ppid 静态不变,即使后续不等于 parentPid 也绝不能单凭 ppid 误判父壳死亡
      getPpid: () => 9999,
      probe: () => {
        if (!alive) {
          const err = new Error("No such process") as Error & { code: string };
          err.code = "ESRCH";
          throw err;
        }
      },
    });
    expect(timer).not.toBeNull();
    await Bun.sleep(35);
    expect(called).toBe(0);

    alive = false;
    await Bun.sleep(45);
    if (timer) clearInterval(timer);
    expect(called).toBe(1);
  });

  test("kill(pid, 0) 抛出 ESRCH 时立即触发优雅停机回调且只触发一次", async () => {
    let alive = true;
    let lostCount = 0;
    const timer = startParentShellWatchdog(54321, () => {
      lostCount += 1;
    }, {
      platform: "linux",
      intervalMs: 15,
      getPpid: () => 1,
      probe: () => {
        if (!alive) {
          const err = new Error("No such process") as Error & { code: string };
          err.code = "ESRCH";
          throw err;
        }
      },
    });
    expect(timer).not.toBeNull();
    await Bun.sleep(35);
    expect(lostCount).toBe(0);

    alive = false;
    await Bun.sleep(45);
    if (timer) clearInterval(timer);
    expect(lostCount).toBe(1);
  });

  test("启动时 ppid 匹配父壳 PID，之后 ppid 改变时即便原 PID 已被复用也能立即识别父壳退出", async () => {
    let currentPpid = 30001;
    let lostCount = 0;
    const timer = startParentShellWatchdog(30001, () => {
      lostCount += 1;
    }, {
      platform: "linux",
      intervalMs: 15,
      getPpid: () => currentPpid,
      // 模拟极端情况:原 PID 30001 已被内核复用给另一个同用户新进程,probe 不报错
      probe: () => undefined,
    });
    await Bun.sleep(25);
    expect(lostCount).toBe(0);

    // 父壳退出后子进程被 init/systemd (pid=1) 收养
    currentPpid = 1;
    await Bun.sleep(40);
    if (timer) clearInterval(timer);
    expect(lostCount).toBe(1);
  });

  test("单次 EPERM 容忍不误杀，连续 3 次 EPERM 判定父进程失效", async () => {
    let throwEperm = true;
    let lostCount = 0;
    let checks = 0;
    const timer = startParentShellWatchdog(60001, () => {
      lostCount += 1;
    }, {
      platform: "linux",
      intervalMs: 12,
      getPpid: () => 1,
      probe: () => {
        checks += 1;
        if (checks === 1 || throwEperm) {
          const err = new Error("Operation not permitted") as Error & { code: string };
          err.code = "EPERM";
          throw err;
        }
      },
    });

    // 先让第 1 次 EPERM 发生，第 2 次恢复正常以验证计数清零
    throwEperm = false;
    await Bun.sleep(35);
    expect(lostCount).toBe(0);

    // 随后连续抛出 EPERM，满 3 次后触发停机
    throwEperm = true;
    await Bun.sleep(60);
    if (timer) clearInterval(timer);
    expect(lostCount).toBe(1);
  });
});
