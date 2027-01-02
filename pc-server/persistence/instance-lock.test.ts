// persistence/instance-lock.test.ts — 数据目录跨平台 OS 内核级文件锁与启动生命周期回归测试。
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

import { waitForServerReady } from "../test-utils/e2e-server";
import {
  DataDirLockedError,
  LOCK_FILENAME,
  acquireDataDirLockIn,
  isDataDirLockHeldByCurrentProcessIn,
  readDataDirLockMetadataIn,
  releaseDataDirLockIn,
  updateDataDirLockMetadataIn,
} from "./instance-lock";

const probeScript = resolve(import.meta.dir, "..", "test-utils", "probe-data-dir-lock.ts");
const serverEntry = resolve(import.meta.dir, "..", "server.ts");

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), "rikka-os-lock-"));
}

function cleanupDir(dir: string): void {
  releaseDataDirLockIn(dir);
  rmSync(dir, { recursive: true, force: true });
}

function isPidCurrentlyAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

async function runProbeOnce(dir: string, extraArgs: string[] = []): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  payload: Record<string, any> | null;
}> {
  const proc = Bun.spawn([process.execPath, probeScript, `--dir=${dir}`, ...extraArgs], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const line = stdout.trim().split(/\r?\n/).find(Boolean) ?? "";
  let payload: Record<string, any> | null = null;
  try {
    payload = line ? (JSON.parse(line) as Record<string, any>) : null;
  } catch {
    payload = null;
  }
  return { code, stdout, stderr, payload };
}

async function spawnHoldingProbe(
  dir: string,
  extraArgs: string[] = [],
): Promise<{
  proc: ReturnType<typeof Bun.spawn>;
  ready: { pid: number; lockPath: string; grandchildPid: number | null };
}> {
  const proc = Bun.spawn(
    [process.execPath, probeScript, `--dir=${dir}`, "--mode=hold-until-killed", ...extraArgs],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = "";

  try {
    const ready = await Promise.race([
      (async () => {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            const firstLine = buf.slice(0, nl).trim();
            if (firstLine.startsWith("LOCK_READY:")) {
              return JSON.parse(firstLine.slice("LOCK_READY:".length)) as {
                pid: number;
                lockPath: string;
                grandchildPid: number | null;
              };
            }
          }
        }
        const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
        throw new Error(`Probe exited before LOCK_READY. stdout=${buf} stderr=${stderr}`);
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for LOCK_READY")), 10_000),
      ),
    ]);
    return { proc, ready };
  } finally {
    reader.releaseLock();
  }
}

describe("dataDir OS 内核级文件锁 (persistence/instance-lock)", () => {
  test("无锁时获取成功、支持原地增量更新端口元数据,干净释放后截断为 0 字节且保留文件不 unlink", () => {
    const dir = makeDir();
    try {
      const lockPath = acquireDataDirLockIn(dir, {
        waitMs: 0,
        metadata: { version: "2.0.0-preview-v10", mode: "desktop" },
      });
      expect(isDataDirLockHeldByCurrentProcessIn(dir)).toBe(true);

      const initial = readDataDirLockMetadataIn(dir);
      expect(initial).not.toBeNull();
      expect(initial!.v).toBe(2);
      expect(initial!.pid).toBe(process.pid);
      expect(initial!.version).toBe("2.0.0-preview-v10");
      expect(initial!.mode).toBe("desktop");
      expect(initial!.port).toBeUndefined();

      expect(
        updateDataDirLockMetadataIn(dir, {
          port: 17455,
          uiOrigin: "http://localhost:17455",
        }),
      ).toBe(true);

      const updated = readDataDirLockMetadataIn(dir);
      expect(updated!.pid).toBe(process.pid);
      expect(updated!.mode).toBe("desktop");
      expect(updated!.port).toBe(17455);
      expect(updated!.uiOrigin).toBe("http://localhost:17455");

      releaseDataDirLockIn(dir);
      expect(isDataDirLockHeldByCurrentProcessIn(dir)).toBe(false);
      // 干净释放仅截断为 0 字节而不删除文件,从根源避免 POSIX unlink Inode 竞态
      expect(existsSync(lockPath)).toBe(true);
      expect(statSync(lockPath).size).toBe(0);
      expect(readDataDirLockMetadataIn(dir)).toBeNull();
      // 未持锁时重复 release / update 均安全无副作用
      expect(() => releaseDataDirLockIn(dir)).not.toThrow();
      expect(updateDataDirLockMetadataIn(dir, { port: 19999 })).toBe(false);
    } finally {
      cleanupDir(dir);
    }
  });

  test("同进程重复获取幂等不自锁,释放未由本进程持有的目录绝不触碰他人文件", () => {
    const dirA = makeDir();
    const dirB = makeDir();
    try {
      const path1 = acquireDataDirLockIn(dirA, { waitMs: 0, metadata: { mode: "cli" } });
      const path2 = acquireDataDirLockIn(dirA, {
        waitMs: 0,
        metadata: { port: 8080 },
      });
      expect(path2).toBe(path1);
      expect(readDataDirLockMetadataIn(dirA)!.mode).toBe("cli");
      expect(readDataDirLockMetadataIn(dirA)!.port).toBe(8080);

      // dirB 并未由当前进程 acquire,即便磁盘上有内容,调用 releaseDataDirLockIn(dirB) 也绝不截断或删除它
      const foreignLock = join(dirB, LOCK_FILENAME);
      const rawContent = JSON.stringify({ v: 2, pid: 99999, startedAt: 123 });
      writeFileSync(foreignLock, rawContent);
      releaseDataDirLockIn(dirB);
      expect(readFileSync(foreignLock, "utf8")).toBe(rawContent);
    } finally {
      cleanupDir(dirA);
      cleanupDir(dirB);
    }
  });

  test("开机 PID 复用回归:旧锁文件中的 PID 已被其它活进程占用(无内核锁)或文件损坏时,0ms 直接接管绝不误锁", async () => {
    const dir = makeDir();
    // 拉起一个真实存活但与 pc-server.lock 无关的普通进程,模拟开机后复用昨日 PID 的 svchost.exe / 浏览器进程
    const bystander = Bun.spawn([process.execPath, "-e", "await Bun.sleep(15000);"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      expect(isPidCurrentlyAlive(bystander.pid)).toBe(true);
      const lockFile = join(dir, LOCK_FILENAME);

      // 场景 A:旧版 v1 格式锁文件,PID 指向真实活着的旁观进程
      writeFileSync(lockFile, JSON.stringify({ pid: bystander.pid, startedAt: 1700000000000 }));
      acquireDataDirLockIn(dir, { waitMs: 0, metadata: { mode: "desktop" } });
      expect(readDataDirLockMetadataIn(dir)!.pid).toBe(process.pid);
      releaseDataDirLockIn(dir);

      // 场景 B:v2 格式残留锁文件(模拟关机/断电未截断),PID 指向真实活着的旁观进程
      writeFileSync(
        lockFile,
        JSON.stringify({
          v: 2,
          pid: bystander.pid,
          startedAt: 1700000000000,
          mode: "desktop",
          port: 17455,
        }),
      );
      const res = await runProbeOnce(dir, ["--wait-ms=0"]);
      expect(res.code).toBe(0);
      expect(res.payload?.ok).toBe(true);

      // 场景 C:损坏的非 JSON 乱码内容
      writeFileSync(lockFile, "\u0000corrupted-lock{{{");
      acquireDataDirLockIn(dir, { waitMs: 0 });
      expect(readDataDirLockMetadataIn(dir)!.pid).toBe(process.pid);
    } finally {
      bystander.kill();
      await bystander.exited;
      cleanupDir(dir);
    }
  });

  test("跨进程排他互斥与精准诊断文案:桌面实例与 CLI 服务模式均准确报告活持有者 PID 与端口,且不再误导手动删锁", async () => {
    const dir = makeDir();
    try {
      acquireDataDirLockIn(dir, {
        waitMs: 0,
        metadata: { version: "2.0.0-preview-v10", mode: "desktop" },
      });
      updateDataDirLockMetadataIn(dir, {
        port: 17455,
        uiOrigin: "http://localhost:17455",
      });

      const desktopBlocked = await runProbeOnce(dir, ["--wait-ms=0"]);
      expect(desktopBlocked.code).toBe(3);
      expect(desktopBlocked.payload?.kind).toBe("locked");
      expect(desktopBlocked.payload?.holderPid).toBe(process.pid);
      expect(desktopBlocked.payload?.holder?.port).toBe(17455);
      expect(desktopBlocked.payload?.message).toContain(`PID ${process.pid}`);
      expect(desktopBlocked.payload?.message).toContain("端口 17455");
      expect(desktopBlocked.payload?.message).toContain("系统托盘或任务管理器");
      expect(desktopBlocked.payload?.message).not.toContain("删除");

      // 切换为 CLI 服务形态元数据,验证差异化提示文案
      updateDataDirLockMetadataIn(dir, {
        mode: "cli",
        port: 18080,
        uiOrigin: "http://localhost:18080",
      });
      const cliBlocked = await runProbeOnce(dir, ["--wait-ms=0"]);
      expect(cliBlocked.code).toBe(3);
      expect(cliBlocked.payload?.message).toContain("服务进程");
      expect(cliBlocked.payload?.message).toContain("端口 18080");
      expect(cliBlocked.payload?.message).toContain("命令行或后台服务");
    } finally {
      cleanupDir(dir);
    }
  });

  test("强杀 / 崩溃自愈回归:持锁进程被硬杀(不跑 JS exit 钩子、磁盘残留旧 JSON)后,内核立即放锁、新实例 0ms 接管", async () => {
    const dir = makeDir();
    try {
      const { proc, ready } = await spawnHoldingProbe(dir, [
        "--wait-ms=0",
        "--port=17455",
        "--no-release",
      ]);

      // 存活期间本进程 waitMs:0 必被内核锁挡住
      expect(() => acquireDataDirLockIn(dir, { waitMs: 0 })).toThrow(DataDirLockedError);

      // 硬杀子进程(Windows TerminateProcess / Unix SIGKILL)
      proc.kill();
      await proc.exited;

      // 此时磁盘上仍残留被杀子进程的明文 JSON(因为硬杀未执行 0 字节截断)
      const leftoverBeforeTakeover = readDataDirLockMetadataIn(dir);
      expect(leftoverBeforeTakeover?.pid).toBe(ready.pid);

      // 新实例首次尝试(waitMs: 0)立即穿过陈旧 JSON 成功拿到内核锁并覆写自身身份
      acquireDataDirLockIn(dir, { waitMs: 0, metadata: { mode: "desktop", port: 17456 } });
      const current = readDataDirLockMetadataIn(dir);
      expect(current?.pid).toBe(process.pid);
      expect(current?.port).toBe(17456);
    } finally {
      cleanupDir(dir);
    }
  }, 20_000);

  test("子进程句柄零继承回归:持锁进程拉起后台 detached 孙进程后被强杀,孙进程仍存活期间锁已 100% 释放", async () => {
    const dir = makeDir();
    let grandchildPid: number | null = null;
    try {
      const { proc, ready } = await spawnHoldingProbe(dir, [
        "--wait-ms=0",
        "--spawn-grandchild-sleep-ms=15000",
        "--no-release",
      ]);
      grandchildPid = ready.grandchildPid;
      expect(typeof grandchildPid).toBe("number");
      expect(grandchildPid! > 0).toBe(true);

      // 强杀持锁父进程,保留后台孙进程继续存活(模拟用户打开了外部浏览器或后台 detached 工具进程)
      proc.kill();
      await proc.exited;

      expect(isPidCurrentlyAlive(grandchildPid!)).toBe(true);

      // 若锁句柄发生任何泄漏继承,此处 waitMs:0 将抛出 DataDirLockedError!
      acquireDataDirLockIn(dir, { waitMs: 0 });
      expect(readDataDirLockMetadataIn(dir)?.pid).toBe(process.pid);
    } finally {
      if (grandchildPid && grandchildPid > 0) {
        try {
          process.kill(grandchildPid);
        } catch {
          /* ignore */
        }
      }
      cleanupDir(dir);
    }
  }, 20_000);

  test("退场交接有界退避回归:前序实例正处于 ~220ms 退场收尾期时,新实例按需退避无缝接棒零报错", async () => {
    const dir = makeDir();
    try {
      const { proc, ready } = await spawnHoldingProbe(dir, [
        "--wait-ms=0",
        "--hold-ms=220",
      ]);
      expect(ready.pid).toBeGreaterThan(0);

      const t0 = Date.now();
      acquireDataDirLockIn(dir, {
        waitMs: 2_500,
        pollMs: 30,
        metadata: { mode: "desktop", port: 17455 },
      });
      const elapsed = Date.now() - t0;

      await proc.exited;
      expect(elapsed).toBeGreaterThanOrEqual(120);
      expect(readDataDirLockMetadataIn(dir)?.pid).toBe(process.pid);
    } finally {
      cleanupDir(dir);
    }
  }, 20_000);

  test("8 进程并发争抢原子性压力测试:同一时刻严格只有 1 个实例获胜,其余 7 个全部以退出码 3 被拒", async () => {
    const dir = makeDir();
    try {
      // 预置陈旧锁文件模拟崩溃后多进程同时冷启动争抢
      writeFileSync(join(dir, LOCK_FILENAME), JSON.stringify({ pid: process.pid, startedAt: 1 }));

      const contenders = Array.from({ length: 8 }, (_, idx) =>
        Bun.spawn(
          [
            process.execPath,
            probeScript,
            `--dir=${dir}`,
            "--mode=hold-until-killed",
            "--wait-ms=0",
            "--hold-ms=350",
            `--port=${19100 + idx}`,
          ],
          { stdout: "pipe", stderr: "pipe" },
        ),
      );

      const results = await Promise.all(
        contenders.map(async (proc) => {
          const [stdout, stderr, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          return { code, stdout, stderr };
        }),
      );

      const winners = results.filter((r) => r.code === 0);
      const lockedLosers = results.filter((r) => r.code === 3);
      expect(winners.length).toBe(1);
      expect(lockedLosers.length).toBe(7);
    } finally {
      cleanupDir(dir);
    }
  }, 30_000);

  test("文件系统故障分流回归:pc-server.lock 被建为同名目录时不误判为实例冲突,server.ts 在绑端口前发 RIKKAHUB_FATAL:1", async () => {
    const dir = makeDir();
    try {
      mkdirSync(join(dir, LOCK_FILENAME), { recursive: true });

      let caught: unknown = null;
      try {
        acquireDataDirLockIn(dir, { waitMs: 0 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(DataDirLockedError);

      const proc = Bun.spawn([process.execPath, serverEntry, "--port", "0", "--no-open"], {
        env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      expect(code).toBe(1);
      expect(stdout).toContain("RIKKAHUB_FATAL:1:无法锁定数据目录");
      expect(stdout).not.toContain("RIKKAHUB_PORT:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("撞锁实例对活实例 dataDir/logs 零字节污染回归:被拒的第二实例绝不写入伪崩溃 pending 文件", async () => {
    const dir = makeDir();
    const procA = Bun.spawn(
      [process.execPath, serverEntry, "--port", "0", "--no-open", "--ui-shell"],
      {
        env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const portA = await waitForServerReady(procA);

      // 确认活实例 A 的锁文件已回填真实监听端口与 desktop 模式
      const liveMeta = readDataDirLockMetadataIn(dir);
      expect(liveMeta?.pid).toBe(procA.pid);
      expect(liveMeta?.port).toBe(portA);
      expect(liveMeta?.mode).toBe("desktop");

      const logsPath = join(dir, "logs");
      const logsBefore = existsSync(logsPath) ? readdirSync(logsPath).sort() : [];
      expect(logsBefore).toEqual([`server.boot.pending.${procA.pid}.log`]);

      // 启动第二个真实 server.ts 指向同一 dataDir
      const procB = Bun.spawn(
        [process.execPath, serverEntry, "--port", "0", "--no-open", "--ui-shell"],
        {
          env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dir },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdoutB, codeB] = await Promise.all([
        new Response(procB.stdout).text(),
        procB.exited,
      ]);

      expect(codeB).toBe(3);
      expect(stdoutB).toContain("RIKKAHUB_FATAL:3:");
      expect(stdoutB).toContain(`PID ${procA.pid}`);
      expect(stdoutB).toContain(`端口 ${portA}`);
      expect(stdoutB).not.toContain("RIKKAHUB_PORT:");

      // 核心不变量:被拒的第二实例对 logs/ 0 字节污染,绝不留下 server.boot.pending.<pidB>.log
      const logsAfter = existsSync(logsPath) ? readdirSync(logsPath).sort() : [];
      expect(logsAfter).toEqual([`server.boot.pending.${procA.pid}.log`]);

      // 优雅停机实例 A,验证退出后 pending 删净且 pc-server.lock 截断为 0 字节
      const res = await fetch(`http://127.0.0.1:${portA}/api/app/shutdown`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(await procA.exited).toBe(0);
      expect(statSync(join(dir, LOCK_FILENAME)).size).toBe(0);
      const logsFinal = existsSync(logsPath) ? readdirSync(logsPath) : [];
      expect(logsFinal).toEqual([]);
    } finally {
      try {
        procA.kill();
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
