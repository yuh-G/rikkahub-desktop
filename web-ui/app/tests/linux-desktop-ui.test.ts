import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { LINUX_RESIZE_HANDLES } from "~/components/window-controls";

const ROOT = join(import.meta.dir, "..");

describe("Linux 原生桌面 GUI 前端交互闭环契约", () => {
  test("无边框窗口缩放热区完整覆盖 8 个方向且在 root.tsx 顶层挂载", () => {
    const directions = LINUX_RESIZE_HANDLES.map((item) => item.direction).sort();
    expect(directions).toEqual([
      "East",
      "North",
      "NorthEast",
      "NorthWest",
      "South",
      "SouthEast",
      "SouthWest",
      "West",
    ]);
    for (const handle of LINUX_RESIZE_HANDLES) {
      expect(handle.className).toMatch(/cursor-(ns|ew|nwse|nesw)-resize/);
    }

    const rootSrc = readFileSync(join(ROOT, "root.tsx"), "utf8");
    expect(rootSrc).toContain("<LinuxWindowResizeHandles />");
  });

  test("通用设置联动 is_tray_available，托盘不可用时展示禁用原因而非虚设开关", () => {
    const generalSrc = readFileSync(join(ROOT, "components", "settings", "general.tsx"), "utf8");
    expect(generalSrc).toContain('invoke<boolean>("is_tray_available")');
    expect(generalSrc).toContain('t("settings:general.tray_unavailable_hint")');
    expect(generalSrc).toContain("disabled={!trayAvailable || minimizeToTray === null}");
  });

  test("更新弹窗与端口重启共用 restartDesktopApp()，优先走 Rust 锁安全 restart_app 命令", () => {
    const restartSrc = readFileSync(join(ROOT, "lib", "desktop-restart.ts"), "utf8");
    const updateSrc = readFileSync(join(ROOT, "components", "update-dialog.tsx"), "utf8");
    const proxySrc = readFileSync(join(ROOT, "components", "settings", "proxy.tsx"), "utf8");

    expect(restartSrc).toContain('invoke("restart_app")');
    expect(updateSrc).toContain("await restartDesktopApp()");
    expect(updateSrc).toContain("update.linux_ready_desktop");
    expect(proxySrc).toContain("await restartDesktopApp()");
  });
});
