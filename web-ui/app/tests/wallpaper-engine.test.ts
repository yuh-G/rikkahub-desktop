import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyzeWallpaperRgbaPixels,
  applyWallpaperVariablesToRoot,
  clearWallpaperVariablesFromRoot,
  computeWallpaperCssVariables,
  contrastRatio,
  oklchToRgb,
  rgbToOklch,
  sanitizeWallpaperSetting,
  solveAccessibleColor,
  WALLPAPER_MANAGED_CSS_VARS,
} from "~/lib/wallpaper-engine";
import type { WallpaperSetting } from "~/types";

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function makeSolidPixels(
  width: number,
  height: number,
  outer: [number, number, number],
  center?: [number, number, number],
): Uint8ClampedArray {
  const arr = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inCenter =
        center &&
        x >= Math.floor(width * 0.25) &&
        x <= Math.ceil(width * 0.75) &&
        y >= Math.floor(height * 0.28) &&
        y <= Math.ceil(height * 0.68);
      const [r, g, b] = inCenter ? center : outer;
      const idx = (y * width + x) * 4;
      arr[idx] = r;
      arr[idx + 1] = g;
      arr[idx + 2] = b;
      arr[idx + 3] = 255;
    }
  }
  return arr;
}

describe("零滤镜背景壁纸引擎 (wallpaper-engine)", () => {
  test("OKLCH 色彩空间往返精度与 WCAG 二分法对比度锁 >= 8.0:1", () => {
    const samples: Array<[number, number, number]> = [
      [45, 71, 57],
      [217, 119, 87],
      [28, 72, 136],
      [242, 236, 224],
    ];
    for (const [r, g, b] of samples) {
      const [L, C, H] = rgbToOklch(r, g, b);
      const [r2, g2, b2] = oklchToRgb(L, C, H);
      expect(Math.abs(r - r2)).toBeLessThanOrEqual(2);
      expect(Math.abs(g - g2)).toBeLessThanOrEqual(2);
      expect(Math.abs(b - b2)).toBeLessThanOrEqual(2);
    }

    const lightSurface: [number, number, number] = [238, 243, 248];
    const darkText = solveAccessibleColor(0.012, 230, lightSurface, 8.2, false);
    expect(contrastRatio(darkText, lightSurface)).toBeGreaterThanOrEqual(8.0);

    const darkSurface: [number, number, number] = [28, 34, 42];
    const lightText = solveAccessibleColor(0.012, 230, darkSurface, 8.2, true);
    expect(contrastRatio(lightText, darkSurface)).toBeGreaterThanOrEqual(8.0);
  });

  test("48x48 像素采样能精准分离全局亮度与中央欢迎标题区亮度", () => {
    // 外围明亮天空蓝、正中央深邃暗色剪影(复现浅色模式下深色中心导致黑字看不清的典型图片)
    const pixels = makeSolidPixels(48, 48, [210, 228, 245], [16, 20, 28]);
    const palette = analyzeWallpaperRgbaPixels(pixels, 48, 48);
    expect(palette.globalLuminance).toBeGreaterThan(0.5);
    expect(palette.centerLuminance).toBeLessThan(0.05);
  });

  test("范式 B+(glass):注入壁纸同源色相告别苍白纯白卡片，且浅色模式遇深色壁纸自动垫入柔光雾层", () => {
    const darkOceanWallpaper: WallpaperSetting = {
      id: "wp-ocean",
      name: "Midnight Ocean",
      enabled: true,
      mode: "glass",
      sharpFile: "wp-ocean-sharp.webp",
      blurFile: "wp-ocean-blur.jpg",
      tintStrength: 70,
      cardOpacity: 78,
      autoThemeSync: false,
      palette: {
        avgRgb: [16, 36, 62],
        hue: 245,
        chroma: 0.085,
        accentHue: 235,
        accentChroma: 0.14,
        globalLuminance: 0.045,
        centerLuminance: 0.04,
        centerStd: 0.06,
      },
    };

    const { effectiveDark, vars } = computeWallpaperCssVariables(
      darkOceanWallpaper,
      false,
      "tok_abc",
    );
    expect(effectiveDark).toBe(false);
    // 携带 Web 鉴权 token
    expect(vars["--ds-wallpaper-underlay-image"]).toContain(
      '/api/wallpapers/wp-ocean-blur.jpg?access_token=tok_abc',
    );
    // 浅色模式配深色壁纸:垫入非透明同色相提亮雾层，顶栏字样自动反白防隐形
    expect(vars["--ds-wallpaper-underlay-wash"]).not.toBe("rgba(255, 255, 255, 0.08)");
    expect(vars["--ds-titlebar-text"]).toBe("rgba(248, 250, 249, 0.94)");
    // 侧栏与主画布带有海洋蓝色相浸染(蓝色通道显著高于红色通道,绝非惨白 #ffffff)
    const match = vars["--ds-sidebar-surface"]!.match(/rgba\((\d+),\s*(\d+),\s*(\d+),/);
    expect(match).toBeTruthy();
    const r = Number(match![1]);
    const b = Number(match![3]);
    expect(b).toBeGreaterThan(r + 10);
    // 正文文字对比度锁死高可读
    const textRgb = parseHexToRgb(vars["--ds-text-primary"]!);
    expect(textRgb[0]).toBeLessThan(60);
  });

  test("范式 A+(pane):即使处于浅色模式，上传深色中心壁纸时欢迎大标题与工作区副标题也会自动反白", () => {
    const darkCenterPane: WallpaperSetting = {
      id: "wp-space",
      name: "Deep Cosmos",
      enabled: true,
      mode: "pane",
      sharpFile: "wp-space-sharp.webp",
      blurFile: "wp-space-blur.jpg",
      tintStrength: 62,
      cardOpacity: 80,
      autoThemeSync: false,
      palette: {
        avgRgb: [22, 24, 34],
        hue: 265,
        chroma: 0.05,
        accentHue: 260,
        accentChroma: 0.12,
        globalLuminance: 0.06,
        centerLuminance: 0.05,
        centerStd: 0.08,
      },
    };

    const { effectiveDark, vars } = computeWallpaperCssVariables(darkCenterPane, false, null);
    expect(effectiveDark).toBe(false);
    expect(vars["--ds-wallpaper-pane-image"]).toBe('url("/api/wallpapers/wp-space-sharp.webp")');
    // 核心验证:浅色模式下深色原图空态欢迎语反白为 #f7f9f8，而会话阅读正文(落在浅色阅读遮罩上)仍保持深色墨字
    expect(vars["--ds-hero-text"]).toBe("#f7f9f8");
    const bodyRgb = parseHexToRgb(vars["--ds-text-primary"]!);
    expect(bodyRgb[0]).toBeLessThan(55);

    // 若开启 autoThemeSync，暗壁纸自动切入深色基调
    const synced = computeWallpaperCssVariables(
      { ...darkCenterPane, autoThemeSync: true },
      false,
      null,
    );
    expect(synced.effectiveDark).toBe(true);
  });

  test("WALLPAPER_MANAGED_CSS_VARS 全集与输出键严格一一对应且全部在 app.css 声明，关闭后零内联残留", () => {
    const appCss = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    for (const token of WALLPAPER_MANAGED_CSS_VARS) {
      expect(appCss.includes(`${token}:`), `app.css 缺少声明 ${token}`).toBe(true);
    }

    const sample = sanitizeWallpaperSetting({
      id: "wp-1",
      name: "Sample",
      enabled: true,
      mode: "glass",
      sharpFile: "wp-1-sharp.webp",
      blurFile: "wp-1-blur.jpg",
      tintStrength: 60,
      cardOpacity: 78,
      autoThemeSync: false,
      palette: {
        avgRgb: [210, 220, 215],
        hue: 152,
        chroma: 0.04,
        accentHue: 150,
        accentChroma: 0.1,
        globalLuminance: 0.72,
        centerLuminance: 0.7,
        centerStd: 0.05,
      },
    })!;
    expect(sample).toBeTruthy();

    const glassVars = Object.keys(computeWallpaperCssVariables(sample, false, null).vars).sort();
    const paneVars = Object.keys(
      computeWallpaperCssVariables({ ...sample, mode: "pane" }, true, null).vars,
    ).sort();
    const managed = [...WALLPAPER_MANAGED_CSS_VARS].sort();
    expect(glassVars).toEqual(managed);
    expect(paneVars).toEqual(managed);

    // 模拟真实根元素 style 写入与清除
    const map = new Map<string, string>();
    const fakeRoot = {
      dataset: {} as DOMStringMap,
      style: {
        setProperty: (k: string, v: string) => {
          map.set(k, v);
        },
        removeProperty: (k: string) => {
          map.delete(k);
        },
      },
    } as unknown as HTMLElement;

    applyWallpaperVariablesToRoot(fakeRoot, sample, false);
    expect(fakeRoot.dataset.wallpaperMode).toBe("glass");
    expect(map.size).toBe(WALLPAPER_MANAGED_CSS_VARS.length);

    clearWallpaperVariablesFromRoot(fakeRoot);
    expect(fakeRoot.dataset.wallpaperMode).toBeUndefined();
    expect(map.size).toBe(0);
  });
});
