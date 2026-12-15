import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUR_PKGNAME,
  buildAurBundle,
  toPacmanPkgver,
  writeAurBundleToDir,
} from "../../packaging/aur/render-aur";
import { resolveDefaultDataDir } from "../foundation/paths";
import { isSystemManagedInstall } from "../foundation/platform";

const scratch = mkdtempSync(join(tmpdir(), "rkh-aur-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("toPacmanPkgver", () => {
  test("剥离前导 v 并将预发布连字符转为下划线（符合 pacman pkgver 规范）", () => {
    expect(toPacmanPkgver("2.0.0")).toBe("2.0.0");
    expect(toPacmanPkgver("v2.0.1")).toBe("2.0.1");
    expect(toPacmanPkgver("v2.0.0-preview-v7")).toBe("2.0.0_preview_v7");
    expect(() => toPacmanPkgver("")).toThrow();
    expect(() => toPacmanPkgver("2.0:1")).toThrow();
    expect(() => toPacmanPkgver("2.0/1")).toThrow();
  });
});

describe("buildAurBundle & writeAurBundleToDir", () => {
  const sampleSha = "a".repeat(64);

  test("生成字节级对齐的 PKGBUILD 与 .SRCINFO，包含 !strip 防护与旧包冲突替换声明", () => {
    const outDir = join(scratch, "aur-out");
    const bundle = writeAurBundleToDir({
      upstreamVersion: "2.0.0-preview-v7",
      tarballSha256: sampleSha,
      outDir,
    });

    expect(bundle.pkgver).toBe("2.0.0_preview_v7");
    expect(bundle.upstreamTag).toBe("2.0.0-preview-v7");

    for (const file of ["PKGBUILD", ".SRCINFO", "rikkahub.sh", "rikkahub-server.sh", "rikkahub.desktop"]) {
      const fullPath = join(outDir, file);
      expect(existsSync(fullPath), `缺少生成文件 ${file}`).toBe(true);
      // 严禁混入 CRLF（AUR 钩子与 Linux /usr/bin/sh 严格要求 LF）
      expect(readFileSync(fullPath, "utf8")).not.toContain("\r\n");
    }

    // 关键防崩契约：Bun 单文件二进制禁止 strip
    expect(bundle.pkgbuild).toContain("options=('!strip' '!debug')");
    expect(bundle.srcinfo).toContain("\toptions = !strip\n\toptions = !debug");

    // 接管历史社区包 rikkahub-pc 与源码包名 rikkahub-desktop
    expect(bundle.pkgbuild).toContain("provides=('rikkahub-desktop' 'rikkahub-pc')");
    expect(bundle.pkgbuild).toContain("conflicts=('rikkahub-desktop' 'rikkahub-pc')");

    // .SRCINFO 严格以 pkgbase 开头、Tab 缩进、pkgname 收尾，且变量已展开为真实下载链接
    expect(bundle.srcinfo.startsWith(`pkgbase = ${AUR_PKGNAME}\n\t`)).toBe(true);
    expect(bundle.srcinfo.trimEnd().endsWith(`pkgname = ${AUR_PKGNAME}`)).toBe(true);
    expect(bundle.srcinfo).toContain(
      "\tsource = Rikkahub_2.0.0-preview-v7_linux_x64.tar.gz::https://github.com/yuh-G/rikkahub-desktop/releases/download/v2.0.0-preview-v7/Rikkahub_2.0.0-preview-v7_linux_x64.tar.gz",
    );

    // 校验本地随附脚本与 desktop 文件的真实 SHA-256 与 .SRCINFO 中记录的完全一致
    for (const localFile of ["rikkahub.sh", "rikkahub-server.sh", "rikkahub.desktop"] as const) {
      const digest = createHash("sha256")
        .update(readFileSync(join(outDir, localFile)))
        .digest("hex");
      expect(bundle.pkgbuild).toContain(`'${digest}'`);
      expect(bundle.srcinfo).toContain(`\tsha256sums = ${digest}`);
    }

    // 启动器必须标记 RIKKAHUB_PACKAGE_MANAGED=1
    expect(bundle.files["rikkahub.sh"]).toContain("export RIKKAHUB_PACKAGE_MANAGED=1");
    expect(bundle.files["rikkahub-server.sh"]).toContain("export RIKKAHUB_PACKAGE_MANAGED=1");
  });

  test("非法 SHA-256 摘要立即拒绝生成", () => {
    expect(() =>
      buildAurBundle({ upstreamVersion: "2.0.0", tarballSha256: "not-a-sha256" }),
    ).toThrow();
  });
});

describe("系统包管理器安装检测与 XDG 数据目录解析", () => {
  test("isSystemManagedInstall 精准区分 /opt /usr /nix/store 与便携目录 / Docker", () => {
    expect(isSystemManagedInstall("/opt/rikkahub-desktop/rikkahub-server", {}, "linux")).toBe(true);
    expect(isSystemManagedInstall("/usr/lib/rikkahub/rikkahub-server", {}, "linux")).toBe(true);
    expect(isSystemManagedInstall("/nix/store/abc-rikkahub/bin/rikkahub-server", {}, "linux")).toBe(true);
    expect(
      isSystemManagedInstall("/home/alice/rikkahub-app/rikkahub-server", { RIKKAHUB_PACKAGE_MANAGED: "1" }, "linux"),
    ).toBe(true);

    // 便携版与 Docker /app 不误判为系统包管理器托管
    expect(isSystemManagedInstall("/home/alice/rikkahub-app/rikkahub-server", {}, "linux")).toBe(false);
    expect(isSystemManagedInstall("/app/rikkahub-pc", {}, "linux")).toBe(false);
    expect(isSystemManagedInstall("C:\\Program Files\\Rikkahub\\rikkahub.exe", {}, "win32")).toBe(false);
  });

  test("resolveDefaultDataDir 在系统安装下自动落入 XDG 目录并保留旧版社区包用户数据", () => {
    // 1. 全新 AUR 安装 → ~/.local/share/rikkahub-desktop
    expect(
      resolveDefaultDataDir("/opt/rikkahub-desktop", { HOME: "/home/alice" }, "linux", () => false),
    ).toBe("/home/alice/.local/share/rikkahub-desktop");

    // 2. 老社区包用户已有 ~/.local/share/rikkahub-pc/pc-data/state.json → 无缝沿用不丢数据
    expect(
      resolveDefaultDataDir(
        "/opt/rikkahub-desktop",
        { HOME: "/home/alice" },
        "linux",
        (p) => p === "/home/alice/.local/share/rikkahub-pc/pc-data/state.json",
      ),
    ).toBe("/home/alice/.local/share/rikkahub-pc/pc-data");

    // 3. 便携目录与 Docker /app 保持原 <rootDir>/pc-data 不变
    expect(
      resolveDefaultDataDir("/home/alice/rikkahub-app", { HOME: "/home/alice" }, "linux", () => false),
    ).toContain("rikkahub-app");
    expect(
      resolveDefaultDataDir("/app", { HOME: "/root" }, "linux", () => false),
    ).toContain("pc-data");
  });
});
