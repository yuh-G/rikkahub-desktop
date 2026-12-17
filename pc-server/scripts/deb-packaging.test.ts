// scripts/deb-packaging.test.ts — Debian/Ubuntu 官方 .deb 打包元数据与构建契约守卫。
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEB_PACKAGE,
  renderDebControl,
  toDebianVersion,
  writeDebMetadataToDir,
} from "../../packaging/deb/render-control";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "rkh-deb-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("toDebianVersion", () => {
  test("符合 Debian Policy §5.6.12：预发布连字符转为波浪号以确保正式版高于预览版", () => {
    expect(toDebianVersion("2.0.0")).toBe("2.0.0");
    expect(toDebianVersion("v2.0.1")).toBe("2.0.1");
    expect(toDebianVersion("v2.0.0-preview-v7")).toBe("2.0.0~preview.v7");
    expect(toDebianVersion("2.0.0-rc.1")).toBe("2.0.0~rc.1");
    expect(() => toDebianVersion("")).toThrow();
    expect(() => toDebianVersion("preview-only")).toThrow();
    expect(() => toDebianVersion("2.0:1")).toThrow();
  });
});

describe("renderDebControl & writeDebMetadataToDir", () => {
  test("生成 LF 换行的 control/postinst/postrm，兼容 t32/t64 依赖并接管旧社区包 rikkahub-pc", () => {
    const outDir = join(scratch, "DEBIAN");
    const res = writeDebMetadataToDir({
      upstreamVersion: "2.0.0-preview-v7",
      installedSizeKb: 215040,
      outDir,
    });

    expect(res.version).toBe("2.0.0~preview.v7");
    for (const file of ["control", "postinst", "postrm"] as const) {
      const fullPath = join(outDir, file);
      expect(existsSync(fullPath), `缺少 ${file}`).toBe(true);
      const raw = readFileSync(fullPath, "utf8");
      expect(raw).not.toContain("\r\n");
      expect(raw.endsWith("\n")).toBe(true);
    }

    expect(res.control).toContain(`Package: ${DEB_PACKAGE}`);
    expect(res.control).toContain("Version: 2.0.0~preview.v7");
    expect(res.control).toContain("Architecture: amd64");
    expect(res.control).toContain("Installed-Size: 215040");
    expect(res.control).toContain("libwebkit2gtk-4.1-0");
    expect(res.control).toContain("libgtk-3-0t64 | libgtk-3-0");
    expect(res.control).toContain("Recommends: libayatana-appindicator3-1 | libappindicator3-1");
    expect(res.control).toContain("Provides: rikkahub-pc\nConflicts: rikkahub-pc\nReplaces: rikkahub-pc");
    expect(res.postinst).toContain("update-desktop-database");
    expect(res.postinst).toContain("gtk-update-icon-cache");
    expect(res.postrm).toContain("update-desktop-database");
  });

  test("非法体积参数立即拒绝", () => {
    expect(() =>
      renderDebControl({ upstreamVersion: "2.0.0", installedSizeKb: -1 }),
    ).toThrow();
  });
});

describe("build-deb.sh 与 build-linux.yml 集成契约", () => {
  test("使用 -Zxz 压缩保证跨 Debian/Ubuntu 兼容，不剥离 Bun 负载并挂载到 Release", () => {
    const buildDeb = readFileSync(join(REPO_ROOT, "packaging/deb/build-deb.sh"), "utf8");
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/build-linux.yml"), "utf8");

    expect(buildDeb).not.toContain("\r\n");
    expect(buildDeb).toContain("dpkg-deb --root-owner-group -Zxz --build");
    expect(buildDeb).toContain("/opt/rikkahub-desktop");
    expect(buildDeb).toContain("/usr/share/applications/rikkahub.desktop");
    const activeLines = buildDeb
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(activeLines).not.toMatch(/\bstrip\b/);

    expect(workflow).toContain("bash packaging/deb/build-deb.sh");
    expect(workflow).toContain("dist/Rikkahub_${{ steps.ver.outputs.version }}_amd64.deb");
  });
});
