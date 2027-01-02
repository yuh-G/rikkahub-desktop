import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rk-wallpapers-test-"));
process.env.RIKKAHUB_PC_DATA_DIR ??= isolatedDataDir;

const { handleFileRoutes } = await import("./handlers/files");
const { purgeWallpapersExcept, resolveWallpapersDir } = await import("../files/wallpapers");
const { buildNativeExportSettings, encodeSettingsForAndroid } = await import("../backup");
const { defaultState } = await import("../app-config/defaults");
const jsonStore = await import("../persistence/json-store");
const priorState = jsonStore.state;
jsonStore.setState({ ...defaultState(), files: [], nextFileId: 1 });

afterAll(() => {
  jsonStore.setState(priorState);
  try {
    rmSync(isolatedDataDir, { recursive: true, force: true });
  } catch {
    // ignore Windows handle cleanup delay
  }
});

describe("api/wallpapers & 跨端备份剥离保护", () => {
  test("导出至 APP 端备份时剥离 displaySetting.wallpaper，桌面端恢复方向保留", () => {
    const base = defaultState().settings;
    const sampleSettings = {
      ...base,
      displaySetting: {
        ...base.displaySetting,
        userNickname: "Mirsky",
        themeMode: "light",
        colorTheme: "default",
        wallpaper: {
          id: "wp-123",
          name: "Forest",
          enabled: true,
          mode: "glass",
          sharpFile: "wp-123-sharp.webp",
          blurFile: "wp-123-blur.jpg",
          tintStrength: 62,
          cardOpacity: 78,
          autoThemeSync: false,
          palette: {
            avgRgb: [40, 60, 50],
            hue: 150,
            chroma: 0.04,
            accentHue: 150,
            accentChroma: 0.09,
            globalLuminance: 0.2,
            centerLuminance: 0.2,
            centerStd: 0.05,
          },
        },
      },
    };

    const forApp = encodeSettingsForAndroid(sampleSettings) as { displaySetting: Record<string, unknown> };
    expect("wallpaper" in forApp.displaySetting).toBe(false);
    expect(forApp.displaySetting.userNickname).toBe("Mirsky");

    const forPc = buildNativeExportSettings(sampleSettings);
    expect((forPc.displaySetting.wallpaper as { id?: string })?.id).toBe("wp-123");
  });

  test("POST/GET/DELETE /api/wallpapers 与附件账本完全隔离、自动清扫旧文件并拦截路径穿越", async () => {
    const initialLedgerCount = jsonStore.state.files.length;

    const makeUploadReq = (sharpBytes: Uint8Array, blurBytes: Uint8Array) => {
      const form = new FormData();
      form.append("sharp", new File([Buffer.from(sharpBytes)], "wallpaper-sharp.webp", { type: "image/webp" }));
      form.append("blurred", new File([Buffer.from(blurBytes)], "wallpaper-blur.jpg", { type: "image/jpeg" }));
      return new Request("http://127.0.0.1:8710/api/wallpapers", {
        method: "POST",
        body: form,
      });
    };

    const url = new URL("http://127.0.0.1:8710/api/wallpapers");
    const res1 = await handleFileRoutes(
      makeUploadReq(new Uint8Array([1, 2, 3, 4]), new Uint8Array([9, 8, 7])),
      url,
      "wallpapers",
    );
    expect(res1?.status).toBe(200);
    const body1 = (await res1!.json()) as { id: string; sharpFile: string; blurFile: string };
    expect(body1.sharpFile).toEndWith("-sharp.webp");
    expect(body1.blurFile).toEndWith("-blur.jpg");
    // 不得污染聊天附件账本 state.files
    expect(jsonStore.state.files.length).toBe(initialLedgerCount);

    // GET 正常读取且带 immutable 强缓存头
    const getRes = await handleFileRoutes(
      new Request(`http://127.0.0.1:8710/api/wallpapers/${body1.sharpFile}`),
      new URL(`http://127.0.0.1:8710/api/wallpapers/${body1.sharpFile}`),
      `wallpapers/${body1.sharpFile}`,
    );
    expect(getRes?.status).toBe(200);
    expect(getRes?.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await getRes!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    // 路径穿越与非法扩展名拦截
    const traversalRes = await handleFileRoutes(
      new Request("http://127.0.0.1:8710/api/wallpapers/..%2Fstate.json"),
      new URL("http://127.0.0.1:8710/api/wallpapers/..%2Fstate.json"),
      "wallpapers/..%2Fstate.json",
    );
    expect(traversalRes?.status).toBe(400);

    // 上传第二张壁纸时自动清理第一张的磁盘残留文件
    const res2 = await handleFileRoutes(
      makeUploadReq(new Uint8Array([5, 6, 7, 8]), new Uint8Array([4, 3, 2])),
      url,
      "wallpapers",
    );
    expect(res2?.status).toBe(200);
    const body2 = (await res2!.json()) as { id: string; sharpFile: string; blurFile: string };
    const wallpapersDir = resolveWallpapersDir();
    expect(existsSync(wallpapersDir)).toBe(true);
    expect(readdirSync(wallpapersDir).sort()).toEqual([body2.blurFile, body2.sharpFile].sort());

    // DELETE 清空壁纸文件
    const delRes = await handleFileRoutes(
      new Request("http://127.0.0.1:8710/api/wallpapers", { method: "DELETE" }),
      url,
      "wallpapers",
    );
    expect(delRes?.status).toBe(200);
    expect(readdirSync(wallpapersDir)).toEqual([]);

    // PC→PC 备份替换恢复契约:purgeWallpapersExcept(Set) 仅保留备份中的新壁纸并清扫本机旧壁纸
    await Bun.write(join(wallpapersDir, "wp-old-sharp.webp"), new Uint8Array([1]));
    await Bun.write(join(wallpapersDir, "wp-old-blur.jpg"), new Uint8Array([2]));
    await Bun.write(join(wallpapersDir, "wp-restored-sharp.webp"), new Uint8Array([3]));
    purgeWallpapersExcept(new Set(["wp-restored-sharp.webp"]));
    expect(readdirSync(wallpapersDir)).toEqual(["wp-restored-sharp.webp"]);
    purgeWallpapersExcept(null);
    expect(readdirSync(wallpapersDir)).toEqual([]);
  });
});
