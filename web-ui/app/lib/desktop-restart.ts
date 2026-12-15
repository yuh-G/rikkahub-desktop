// lib/desktop-restart.ts — Tauri 桌面壳无损重启入口。
//
// 优先调用 Rust 侧 `restart_app` 命令(内部顺序执行 shutdown_sidecar → single_instance::destroy →
// 以启动期固化的干净 exe 路径 spawn 新进程 → exit(0)),一次性解决:
//   1. Linux 原地热更新后 /proc/self/exe 变为 "... (deleted)" 导致标准 relaunch() 报 ENOENT;
//   2. 新实例在旧实例释放 D-Bus / Win32 单实例锁之前拉起,导致新实例误判已有实例存活而立即自退("点重启变闪退")。
// 若运行在尚未注册 restart_app 命令的旧壳中,平滑回退到 app/shutdown + plugin-process relaunch()。

import api from "~/services/api";

export async function restartDesktopApp(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("restart_app");
    return;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Failed to relaunch/i.test(msg)) {
      throw err;
    }
  }

  const { relaunch } = await import("@tauri-apps/plugin-process");
  try {
    await api.post("app/shutdown", {});
  } catch {
    // 停机请求可能因服务端立即退出而断开——属预期,继续重启。
  }
  await new Promise((resolve) => globalThis.setTimeout(resolve, 600));
  await relaunch();
}
