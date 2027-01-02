// test-utils/probe-data-dir-lock.ts — 独立子进程内核锁对抗探针。
// 供 persistence/instance-lock.test.ts 实跑跨进程互斥、强杀自愈、孙进程零句柄继承、退场退避交接与并发争抢测试。

import process from "node:process";
import {
  DataDirLockedError,
  acquireDataDirLockIn,
  releaseDataDirLockIn,
  updateDataDirLockMetadataIn,
  type ServerRuntimeMode,
} from "../persistence/instance-lock";

function readArg(prefix: string): string | undefined {
  const hit = Bun.argv.slice(2).find((arg) => arg.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1) : undefined;
}

const hasFlag = (flag: string): boolean => Bun.argv.slice(2).includes(flag);

const dir = readArg("--dir");
if (!dir) {
  console.error("Missing --dir=<path>");
  process.exit(2);
}

const action = readArg("--mode") ?? "try-once";
const waitMs = Number(readArg("--wait-ms") ?? "0");
const pollMs = Number(readArg("--poll-ms") ?? "25");
const holdMs = Number(readArg("--hold-ms") ?? "60000");
const runtimeMode = (readArg("--runtime-mode") as ServerRuntimeMode | undefined) ?? "desktop";
const initialPort = readArg("--port") ? Number(readArg("--port")) : undefined;
const updatePort = readArg("--update-port") ? Number(readArg("--update-port")) : undefined;
const grandchildSleepMs = readArg("--spawn-grandchild-sleep-ms")
  ? Number(readArg("--spawn-grandchild-sleep-ms"))
  : 0;
const noRelease = hasFlag("--no-release");

async function main(): Promise<void> {
  try {
    const lockPath = acquireDataDirLockIn(dir!, {
      waitMs,
      pollMs,
      metadata: {
        version: "2.0.0-preview-v10",
        mode: runtimeMode,
        ...(initialPort ? { port: initialPort, uiOrigin: `http://localhost:${initialPort}` } : {}),
      },
    });

    if (updatePort && updatePort > 0) {
      updateDataDirLockMetadataIn(dir!, {
        port: updatePort,
        uiOrigin: `http://localhost:${updatePort}`,
      });
    }

    if (action === "try-once") {
      console.log(JSON.stringify({ ok: true, pid: process.pid, lockPath }));
      if (!noRelease) {
        releaseDataDirLockIn(dir!);
      }
      process.exit(0);
    }

    let grandchildPid: number | null = null;
    if (grandchildSleepMs > 0) {
      const grandchild = Bun.spawn(
        [process.execPath, "-e", `await Bun.sleep(${Math.trunc(grandchildSleepMs)});`],
        {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      grandchild.unref();
      grandchildPid = grandchild.pid;
    }

    console.log(`LOCK_READY:${JSON.stringify({ pid: process.pid, lockPath, grandchildPid })}`);
    await Bun.sleep(holdMs);
    if (!noRelease) {
      releaseDataDirLockIn(dir!);
    }
    process.exit(0);
  } catch (err) {
    if (err instanceof DataDirLockedError) {
      console.log(
        JSON.stringify({
          ok: false,
          kind: "locked",
          holderPid: err.holderPid,
          holder: err.holder,
          message: err.message,
        }),
      );
      process.exit(3);
    }
    const message = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({ ok: false, kind: "error", message }));
    process.exit(1);
  }
}

void main();
