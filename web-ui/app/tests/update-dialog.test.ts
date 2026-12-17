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
});
