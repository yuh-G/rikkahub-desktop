import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  extractFileName,
  formatByteSize,
  formatTransferSpeed,
  formatVersionTag,
  resolveDisplayReleaseTitle,
  resolveUpdateStage,
  type UpdateInfo,
} from "~/components/update-dialog";

const BASE_INFO: UpdateInfo = {
  current: "2.0.0-preview-v7",
  latest: "2.0.0-preview-v8",
  isNewer: true,
  title: "v2.0.0-preview-v8",
  notes: "## Highlights\n\n- Improved update dialog",
  htmlUrl: "https://github.com/yuh-G/rikkahub-desktop/releases/tag/v2.0.0-preview-v8",
  downloadUrl: "https://example.r2.dev/Rikkahub_2.0.0-preview-v8_x64-setup.exe",
  fileName: "Rikkahub_2.0.0-preview-v8_x64-setup.exe",
  size: 71_722_598,
  platform: "win",
};

describe("UpdateDialog pure helpers & stage machine", () => {
  test("formatVersionTag normalizes leading v prefix", () => {
    expect(formatVersionTag("2.0.0-preview-v8")).toBe("v2.0.0-preview-v8");
    expect(formatVersionTag("v2.0.0")).toBe("v2.0.0");
    expect(formatVersionTag("V2.1.0")).toBe("V2.1.0");
    expect(formatVersionTag("   ")).toBe("");
  });

  test("formatByteSize & formatTransferSpeed format KB and MB cleanly", () => {
    expect(formatByteSize(0)).toBe("");
    expect(formatByteSize(512 * 1024)).toBe("512 KB");
    expect(formatByteSize(71_722_598)).toBe("68.4 MB");
    expect(formatTransferSpeed(0)).toBe("");
    expect(formatTransferSpeed(640 * 1024)).toBe("640 KB/s");
    expect(formatTransferSpeed(8.4 * 1024 * 1024)).toBe("8.4 MB/s");
  });

  test("extractFileName handles both Windows and POSIX paths", () => {
    expect(
      extractFileName(
        "C:\\Users\\WhizWiz\\AppData\\Local\\Temp\\rikkahub-updates\\Rikkahub_2.0.0-preview-v8_x64-setup.exe",
      ),
    ).toBe("Rikkahub_2.0.0-preview-v8_x64-setup.exe");
    expect(extractFileName("/tmp/rikkahub-updates/rikkahub-server")).toBe("rikkahub-server");
    expect(extractFileName("")).toBe("");
  });

  test("resolveDisplayReleaseTitle falls back when release title duplicates version tag", () => {
    expect(resolveDisplayReleaseTitle(BASE_INFO, "更新说明")).toBe("更新说明");
    expect(
      resolveDisplayReleaseTitle(
        { ...BASE_INFO, title: "RikkaHub v2.0.0-preview-v8 · 松林暖纸" },
        "更新说明",
      ),
    ).toBe("RikkaHub v2.0.0-preview-v8 · 松林暖纸");
  });

  test("resolveUpdateStage follows deterministic stage priority", () => {
    expect(
      resolveUpdateStage({
        isNewer: false,
        downloading: false,
        installerLaunching: false,
        installerPath: null,
        errorMessage: null,
      }),
    ).toBe("latest");

    expect(
      resolveUpdateStage({
        isNewer: true,
        downloading: false,
        installerLaunching: false,
        installerPath: null,
        errorMessage: null,
      }),
    ).toBe("overview");

    expect(
      resolveUpdateStage({
        isNewer: true,
        downloading: true,
        installerLaunching: false,
        installerPath: null,
        errorMessage: "stale error",
      }),
    ).toBe("downloading");

    expect(
      resolveUpdateStage({
        isNewer: true,
        downloading: false,
        installerLaunching: false,
        installerPath: "C:\\Temp\\setup.exe",
        errorMessage: null,
      }),
    ).toBe("ready");

    expect(
      resolveUpdateStage({
        isNewer: true,
        downloading: false,
        installerLaunching: true,
        installerPath: "C:\\Temp\\setup.exe",
        errorMessage: null,
      }),
    ).toBe("launching");

    expect(
      resolveUpdateStage({
        isNewer: true,
        downloading: false,
        installerLaunching: false,
        installerPath: "C:\\Temp\\setup.exe",
        errorMessage: "Launch failed",
      }),
    ).toBe("error");
  });

  test("Dialog centering & UpdateDialog release notes enforce subpixel-free crisp rendering invariants", () => {
    const appRoot = join(import.meta.dir, "..");
    const dialogSrc = readFileSync(join(appRoot, "components", "ui", "dialog.tsx"), "utf8");
    const settingsDialogSrc = readFileSync(
      join(appRoot, "components", "settings", "settings-dialog.tsx"),
      "utf8",
    );
    const cssSrc = readFileSync(join(appRoot, "app.css"), "utf8");

    // 1. DialogContent 走 CSS Positioned Layout 盒级居中(fixed inset-0 m-auto h-fit)，禁用百分比 translate(-50%,-50%)
    expect(dialogSrc).toContain("inset-0");
    expect(dialogSrc).toContain("m-auto");
    expect(dialogSrc).toContain("h-fit");
    expect(dialogSrc).not.toContain("translate-x-[-50%]");
    expect(dialogSrc).not.toContain("translate-y-[-50%]");
    expect(dialogSrc).not.toContain("-translate-x-1/2");
    expect(dialogSrc).not.toContain("-translate-y-1/2");
    expect(settingsDialogSrc).not.toContain('top: "50%"');

    // 2. .markdown.rk-update-notes 采用不透明高对比 color-mix 墨色、14px/22px 整数节律与 < 600 防伪粗体字重
    const notesStart = cssSrc.indexOf(".markdown.rk-update-notes {");
    expect(notesStart).toBeGreaterThan(-1);
    const notesBlock = cssSrc.slice(notesStart, notesStart + 1800);
    expect(notesBlock).toContain(
      "color: color-mix(in srgb, var(--ds-text-primary) 88%, var(--ds-surface-100));",
    );
    expect(notesBlock).toContain("font-size: 0.875rem;");
    expect(notesBlock).toContain("line-height: 1.375rem;");
    expect(notesBlock).not.toContain("font-weight: 600;");
    expect(notesBlock).not.toContain("0.78125rem");
    expect(notesBlock).not.toContain("0.90625rem");
    expect(notesBlock).not.toContain("0.84375rem");
  });
});
