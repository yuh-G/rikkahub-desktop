import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyzeWallpaperRgbaPixels,
  applyWallpaperVariablesToRoot,
  clearWallpaperVariablesFromRoot,
  computeWallpaperCssVariables,
  contrastRatio,
  DEFAULT_WALLPAPER_CARD_OPACITY,
  DEFAULT_WALLPAPER_TINT_STRENGTH,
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

describe("V3 全窗口连续光学壁纸引擎 (wallpaper-engine)", () => {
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
    const darkText = solveAccessibleColor(0.012, 230, lightSurface, 12.8, false);
    expect(contrastRatio(darkText, lightSurface)).toBeGreaterThanOrEqual(8.0);

    const darkSurface: [number, number, number] = [28, 34, 42];
    const lightText = solveAccessibleColor(0.012, 230, darkSurface, 12.8, true);
    expect(contrastRatio(lightText, darkSurface)).toBeGreaterThanOrEqual(8.0);
  });

  test("3D 体素聚类杜绝青红互补色均值相消成水泥灰，并精准检测中央高频线稿反差极差 centerSpread", () => {
    // 模拟图 1:70% 深曜黑底 [16, 20, 26] + 15% 青蓝光波 [95, 225, 238] + 15% 珊瑚红光波 [242, 112, 126]
    const w = 48;
    const h = 48;
    const wavePixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const rgb: [number, number, number] =
          x < 8 ? [95, 225, 238] : x >= 40 ? [242, 112, 126] : [16, 20, 26];
        wavePixels[idx] = rgb[0];
        wavePixels[idx + 1] = rgb[1];
        wavePixels[idx + 2] = rgb[2];
        wavePixels[idx + 3] = 255;
      }
    }
    const wavePalette = analyzeWallpaperRgbaPixels(wavePixels, w, h);
    // 主底色簇应为深曜黑而非被青红拉高的灰泥，且点睛色色度保持高饱和(> 0.1)
    expect(wavePalette.avgRgb[0]).toBeLessThan(30);
    expect(wavePalette.accentChroma).toBeGreaterThan(0.1);

    // 模拟图 2:中央区域黑白高频线稿交替(白发 [248, 248, 250] 与黑眼线 [20, 22, 28] 棋盘交替)
    const animePixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const rgb: [number, number, number] =
          (x + y) % 2 === 0 ? [248, 248, 250] : [20, 22, 28];
        animePixels[idx] = rgb[0];
        animePixels[idx + 1] = rgb[1];
        animePixels[idx + 2] = rgb[2];
        animePixels[idx + 3] = 255;
      }
    }
    const animePalette = analyzeWallpaperRgbaPixels(animePixels, w, h);
    expect(animePalette.centerSpread).toBeGreaterThan(0.7);
  });

  test("默认配置契约:新配置默认采用「通透画境」(pane) +「智能同调」(autoThemeSync=true) + 24..86 琉璃浓度区间", () => {
    const sanitized = sanitizeWallpaperSetting({
      id: "wp-defaults",
      sharpFile: "wp-defaults-sharp.webp",
      blurFile: "wp-defaults-blur.jpg",
      palette: {
        avgRgb: [20, 26, 34],
        hue: 210,
        chroma: 0.04,
        accentHue: 195,
        accentChroma: 0.13,
        globalLuminance: 0.06,
        centerLuminance: 0.06,
        centerStd: 0.08,
      },
    })!;
    expect(sanitized).toBeTruthy();
    expect(sanitized.mode).toBe("pane");
    expect(sanitized.autoThemeSync).toBe(true);
    expect(sanitized.cardOpacity).toBe(DEFAULT_WALLPAPER_CARD_OPACITY);
    expect(sanitized.tintStrength).toBe(DEFAULT_WALLPAPER_TINT_STRENGTH);
  });

  test("范式 ①「通透画境」(pane):侧栏与顶栏共享全窗口半透流光底座(破除死白 L 框)，智能同调下暗图会话采用深曜薄烟纱零泛白", () => {
    const darkWavePane: WallpaperSetting = {
      id: "wp-wave",
      name: "Dark Silk Wave",
      enabled: true,
      mode: "pane",
      sharpFile: "wp-wave-sharp.webp",
      blurFile: "wp-wave-blur.jpg",
      tintStrength: 68,
      cardOpacity: 52,
      autoThemeSync: true,
      palette: {
        avgRgb: [16, 22, 28],
        hue: 196,
        chroma: 0.055,
        accentHue: 192,
        accentChroma: 0.14,
        globalLuminance: 0.055,
        centerLuminance: 0.06,
        centerStd: 0.09,
        centerSpread: 0.24,
      },
    };

    const { effectiveDark, vars } = computeWallpaperCssVariables(darkWavePane, false, "tok_v3");
    // 智能同调自动识别暗图切入深色玻璃基调
    expect(effectiveDark).toBe(true);
    // 全窗口底壳在 pane 模式下同样挂载预烘焙绸缎图且底壳透明，侧边栏为半透 rgba 而非死白/死灰不透明块
    expect(vars["--ds-wallpaper-underlay-image"]).toContain(
      "/api/wallpapers/wp-wave-blur.jpg?access_token=tok_v3",
    );
    expect(vars["--ds-wallpaper-pane-image"]).toContain(
      "/api/wallpapers/wp-wave-sharp.webp?access_token=tok_v3",
    );
    expect(vars["--ds-app-shell-surface"]).toBe("transparent");
    expect(vars["--ds-primary-pane-surface"]).toBe("transparent");
    expect(vars["--ds-sidebar-surface"]!.startsWith("rgba(")).toBe(true);
    // 会话阅读带为同极性深曜薄烟纱(RGB 通道 < 30)，绝不出现 86% 泛白白墙
    const scrimRgbMatch = vars["--ds-wallpaper-reading-scrim"]!.match(
      /rgba\((\d+),\s*(\d+),\s*(\d+),/,
    );
    expect(scrimRgbMatch).toBeTruthy();
    expect(Number(scrimRgbMatch![1])).toBeLessThan(35);
    expect(vars["--ds-hero-text"]).toBe("#f7f9fb");
    expect(vars["--ds-hero-pill-bg"]).not.toBe("transparent");
    // 微晶助手气泡表面为半透 rgba(配合「显示助手气泡」开关实现微晶浮岛)
    expect(vars["--ds-assistant-bubble-surface"]!.startsWith("rgba(")).toBe(true);
  });

  test("范式 ②「全景琉璃」(glass):主卡与侧栏均为高透有色琉璃且不挂载重复高清内景图", () => {
    const brightSatin: WallpaperSetting = {
      id: "wp-anime",
      name: "Sunlit Illustration",
      enabled: true,
      mode: "glass",
      sharpFile: "wp-anime-sharp.webp",
      blurFile: "wp-anime-blur.jpg",
      tintStrength: 70,
      cardOpacity: 48,
      autoThemeSync: true,
      palette: {
        avgRgb: [218, 220, 226],
        hue: 235,
        chroma: 0.06,
        accentHue: 208,
        accentChroma: 0.15,
        globalLuminance: 0.62,
        centerLuminance: 0.68,
        centerStd: 0.22,
        centerSpread: 0.64,
      },
    };

    const { effectiveDark, vars } = computeWallpaperCssVariables(brightSatin, false, null);
    expect(effectiveDark).toBe(false);
    expect(vars["--ds-wallpaper-pane-image"]).toBe("none");
    expect(vars["--ds-primary-pane-surface"]!.startsWith("rgba(")).toBe(true);
    expect(vars["--ds-sidebar-surface"]!.startsWith("rgba(")).toBe(true);
    const bodyRgb = parseHexToRgb(vars["--ds-text-primary"]!);
    expect(bodyRgb[0]).toBeLessThan(48);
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
      mode: "pane",
      sharpFile: "wp-1-sharp.webp",
      blurFile: "wp-1-blur.jpg",
      tintStrength: 68,
      cardOpacity: 52,
      autoThemeSync: true,
      palette: {
        avgRgb: [210, 220, 215],
        hue: 152,
        chroma: 0.04,
        accentHue: 150,
        accentChroma: 0.1,
        globalLuminance: 0.72,
        centerLuminance: 0.7,
        centerStd: 0.05,
        centerSpread: 0.18,
      },
    })!;

    const paneVars = Object.keys(computeWallpaperCssVariables(sample, false, null).vars).sort();
    const glassVars = Object.keys(
      computeWallpaperCssVariables({ ...sample, mode: "glass" }, true, null).vars,
    ).sort();
    const managed = [...WALLPAPER_MANAGED_CSS_VARS].sort();
    expect(paneVars).toEqual(managed);
    expect(glassVars).toEqual(managed);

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
    expect(fakeRoot.dataset.wallpaperMode).toBe("pane");
    expect(map.size).toBe(WALLPAPER_MANAGED_CSS_VARS.length);

    clearWallpaperVariablesFromRoot(fakeRoot);
    expect(fakeRoot.dataset.wallpaperMode).toBeUndefined();
    expect(map.size).toBe(0);
  });
});
