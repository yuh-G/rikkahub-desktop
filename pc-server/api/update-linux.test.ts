import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyLinuxInPlaceUpdate, resolveExtractedLinuxServerBinary } from "./handlers/update";

const scratch = mkdtempSync(join(tmpdir(), "rkh-linux-update-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("resolveExtractedLinuxServerBinary", () => {
  test("优先匹配新版 rikkahub-app/rikkahub-server，缺失时向下兼容 rikkahub-pc/rikkahub-pc", () => {
    const modernDir = join(scratch, "extract-modern");
    mkdirSync(join(modernDir, "rikkahub-app"), { recursive: true });
    writeFileSync(join(modernDir, "rikkahub-app", "rikkahub-server"), "new-server-bin");
    mkdirSync(join(modernDir, "rikkahub-pc"), { recursive: true });
    writeFileSync(join(modernDir, "rikkahub-pc", "rikkahub-pc"), "legacy-bin");
    expect(resolveExtractedLinuxServerBinary(modernDir)).toBe(join(modernDir, "rikkahub-app", "rikkahub-server"));

    const legacyDir = join(scratch, "extract-legacy");
    mkdirSync(join(legacyDir, "rikkahub-pc"), { recursive: true });
    writeFileSync(join(legacyDir, "rikkahub-pc", "rikkahub-pc"), "legacy-only-bin");
    expect(resolveExtractedLinuxServerBinary(legacyDir)).toBe(join(legacyDir, "rikkahub-pc", "rikkahub-pc"));

    const emptyDir = join(scratch, "extract-empty");
    mkdirSync(join(emptyDir, "rikkahub-app"), { recursive: true });
    writeFileSync(join(emptyDir, "rikkahub-app", "rikkahub-server"), "");
    expect(resolveExtractedLinuxServerBinary(emptyDir)).toBeNull();
  });
});

describe("applyLinuxInPlaceUpdate", () => {
  test("拒绝位于受信任 updatesDir 之外的更新源路径", () => {
    const appDir = join(scratch, "app-untrusted");
    const updatesDir = join(scratch, "updates-untrusted");
    const outsideDir = join(scratch, "outside-untrusted");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(updatesDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const currentExe = join(appDir, "rikkahub-server");
    const rogueExe = join(outsideDir, "rikkahub-server");
    writeFileSync(currentExe, "v1-server");
    writeFileSync(rogueExe, "rogue-bin");

    const res = applyLinuxInPlaceUpdate({
      currentExe,
      srcExe: rogueExe,
      updatesDir,
    });
    expect(res).toEqual({
      ok: false,
      status: 400,
      message: "更新文件路径不在受信任目录内",
    });
    expect(readFileSync(currentExe, "utf8")).toBe("v1-server");
  });

  test("双形态包原子替换 rikkahub-server、rikkahub 桌面壳、install-desktop.sh 与静态资产目录，并清理解压临时目录", () => {
    const appDir = join(scratch, "app-modern");
    const updatesDir = join(scratch, "updates-modern");
    const extractDir = join(updatesDir, "extracted-Rikkahub_2.0.1_linux_x64");
    const newAppDir = join(extractDir, "rikkahub-app");

    // 构造旧版安装目录
    mkdirSync(join(appDir, "web-ui", "build", "client"), { recursive: true });
    mkdirSync(join(appDir, "icons"), { recursive: true });
    const currentServer = join(appDir, "rikkahub-server");
    const currentShell = join(appDir, "rikkahub");
    writeFileSync(currentServer, "server-v1");
    writeFileSync(currentShell, "shell-v1");
    writeFileSync(join(appDir, "web-ui", "build", "client", "index.html"), "<html>v1</html>");
    writeFileSync(join(appDir, "icons", "brand.svg"), "<svg>v1</svg>");

    // 构造新版解压包
    mkdirSync(join(newAppDir, "web-ui", "build", "client"), { recursive: true });
    mkdirSync(join(newAppDir, "icons"), { recursive: true });
    mkdirSync(join(newAppDir, "fonts"), { recursive: true });
    const srcServer = join(newAppDir, "rikkahub-server");
    writeFileSync(srcServer, "server-v2");
    writeFileSync(join(newAppDir, "rikkahub"), "shell-v2");
    writeFileSync(join(newAppDir, "install-desktop.sh"), "#!/usr/bin/env bash\necho install\n");
    writeFileSync(join(newAppDir, "web-ui", "build", "client", "index.html"), "<html>v2</html>");
    writeFileSync(join(newAppDir, "icons", "brand.svg"), "<svg>v2</svg>");
    writeFileSync(join(newAppDir, "fonts", "font.ttf"), "ttf-v2");

    const res = applyLinuxInPlaceUpdate({
      currentExe: currentServer,
      srcExe: srcServer,
      updatesDir,
    });

    expect(res).toEqual({
      ok: true,
      exePath: currentServer,
      backupPath: `${currentServer}.bak`,
      shellUpdated: true,
      needRestart: true,
    });
    expect(readFileSync(currentServer, "utf8")).toBe("server-v2");
    expect(readFileSync(`${currentServer}.bak`, "utf8")).toBe("server-v1");
    expect(readFileSync(currentShell, "utf8")).toBe("shell-v2");
    expect(readFileSync(join(appDir, "install-desktop.sh"), "utf8")).toContain("echo install");
    expect(readFileSync(join(appDir, "web-ui", "build", "client", "index.html"), "utf8")).toBe("<html>v2</html>");
    expect(readFileSync(join(appDir, "icons", "brand.svg"), "utf8")).toBe("<svg>v2</svg>");
    expect(readFileSync(join(appDir, "fonts", "font.ttf"), "utf8")).toBe("ttf-v2");
    // 解压临时目录应在成功后自动清掉
    expect(existsSync(extractDir)).toBe(false);
  });

  test("旧版无头服务 rikkahub-pc 升级到新版双形态包时原地升级主二进制并顺带补齐 rikkahub 壳", () => {
    const appDir = join(scratch, "app-legacy-upgrade");
    const updatesDir = join(scratch, "updates-legacy-upgrade");
    const extractDir = join(updatesDir, "extracted-Rikkahub_2.0.1_linux_x64");
    const newAppDir = join(extractDir, "rikkahub-app");

    mkdirSync(appDir, { recursive: true });
    const legacyExe = join(appDir, "rikkahub-pc");
    writeFileSync(legacyExe, "legacy-v1");

    mkdirSync(join(newAppDir, "web-ui", "build", "client"), { recursive: true });
    const srcServer = join(newAppDir, "rikkahub-server");
    writeFileSync(srcServer, "server-v2");
    writeFileSync(join(newAppDir, "rikkahub"), "shell-v2");
    writeFileSync(join(newAppDir, "web-ui", "build", "client", "index.html"), "<html>v2</html>");

    const res = applyLinuxInPlaceUpdate({
      currentExe: legacyExe,
      srcExe: srcServer,
      updatesDir,
    });

    expect(res.ok).toBe(true);
    expect(readFileSync(legacyExe, "utf8")).toBe("server-v2");
    expect(readFileSync(join(appDir, "rikkahub"), "utf8")).toBe("shell-v2");
  });
});
