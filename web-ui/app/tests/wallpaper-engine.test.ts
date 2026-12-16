import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyzeWallpaperRgbaPixels,
  applySoftwareBlurAndSaturate,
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
  WALLPAPER_SCHEMA_VERSION,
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

function parseRgbaChannels(css: string): [number, number, number, number] {
  const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
  if (!m) throw new Error(`Expected rgb/rgba string, got: ${css}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
}

describe("V3.1 全窗口连续空间光学壁纸引擎 (wallpaper-engine)", () => {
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
    const darkText = solveAccessibleColor(0.01, 230, lightSurface, 13.0, false);
    expect(contrastRatio(darkText, lightSurface)).toBeGreaterThanOrEqual(8.0);

    const darkSurface: [number, number, number] = [24, 28, 34];
    const lightText = solveAccessibleColor(0.01, 230, darkSurface, 13.0, true);
    expect(contrastRatio(lightText, darkSurface)).toBeGreaterThanOrEqual(8.0);
  });

  test("3D 体素聚类分离环境底色与点睛色:深曜青红光波壁纸绝不被珊瑚红点睛色劫持染成粉红色板", () => {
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
    expect(wavePalette.avgRgb[0]).toBeLessThan(30);
    // 环境玻璃色度保持低饱和中性(< 0.025)，而点睛色保留高饱和(> 0.1)
    expect(wavePalette.chroma).toBeLessThan(0.025);
    expect(wavePalette.accentChroma).toBeGreaterThan(0.1);

    // 即使用户在深曜青红壁纸上手动强制浅色模式，侧边栏玻璃也必须是纯净中性磨砂白(R-G 差值 <= 6)，绝不染成粉红猪肝色
    const forcedLightCfg: WallpaperSetting = {
      schemaVersion: WALLPAPER_SCHEMA_VERSION,
      id: "wp-wave-light",
      name: "Wave Forced Light",
      enabled: true,
      mode: "pane",
      sharpFile: "a.webp",
      blurFile: "b.jpg",
      tintStrength: 68,
      cardOpacity: 48,
      autoThemeSync: false,
      palette: wavePalette,
    };
    const { vars: lightVars } = computeWallpaperCssVariables(forcedLightCfg, false, null);
    const [sr, sg, sb, sa] = parseRgbaChannels(lightVars["--ds-sidebar-surface"]!);
    expect(Math.abs(sr - sg)).toBeLessThanOrEqual(6);
    expect(Math.abs(sg - sb)).toBeLessThanOrEqual(8);
    expect(sa).toBeCloseTo(0.48, 2);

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

  test("旧版 S12/S13 存档平滑迁移锁:无 schemaVersion=3 的旧配置自动激活智能同调、48% 高透浓度并清洗虚高粉染色度", () => {
    const migrated = sanitizeWallpaperSetting({
      id: "wp-legacy-s13",
      name: "Legacy Dark Wave",
      enabled: true,
      mode: "pane",
      sharpFile: "legacy-sharp.webp",
      blurFile: "legacy-blur.jpg",
      tintStrength: 68,
      cardOpacity: 78,
      autoThemeSync: false,
      palette: {
        avgRgb: [16, 20, 26],
        hue: 10,
        chroma: 0.056,
        accentHue: 10,
        accentChroma: 0.16,
        globalLuminance: 0.06,
        centerLuminance: 0.06,
        centerStd: 0.08,
      },
    })!;
    expect(migrated.schemaVersion).toBe(WALLPAPER_SCHEMA_VERSION);
    expect(migrated.autoThemeSync).toBe(true);
    expect(migrated.cardOpacity).toBe(48);
    expect(migrated.palette.chroma).toBeLessThan(0.02);

    // 已带 schemaVersion=3 的新版配置完全尊重用户主动调节的滑块与智能同调开关
    const explicitV3 = sanitizeWallpaperSetting({
      ...migrated,
      schemaVersion: WALLPAPER_SCHEMA_VERSION,
      autoThemeSync: false,
      cardOpacity: 72,
    })!;
    expect(explicitV3.autoThemeSync).toBe(false);
    expect(explicitV3.cardOpacity).toBe(72);
  });

  test("范式 ①「通透画境」(pane):智能同调切入暗色黑曜玻璃、无纯白死块、无泛白雾墙且零白色发光字晕", () => {
    const darkWavePane: WallpaperSetting = {
      schemaVersion: WALLPAPER_SCHEMA_VERSION,
      id: "wp-wave",
      name: "Dark Silk Wave",
      enabled: true,
      mode: "pane",
      sharpFile: "wp-wave-sharp.webp",
      blurFile: "wp-wave-blur.jpg",
      tintStrength: 68,
      cardOpacity: DEFAULT_WALLPAPER_CARD_OPACITY,
      autoThemeSync: true,
      palette: {
        avgRgb: [16, 22, 28],
        hue: 215,
        chroma: 0.012,
        accentHue: 14,
        accentChroma: 0.15,
        globalLuminance: 0.055,
        centerLuminance: 0.06,
        centerStd: 0.09,
        centerSpread: 0.24,
      },
    };

    const { effectiveDark, vars } = computeWallpaperCssVariables(darkWavePane, false, "tok_v31");
    expect(effectiveDark).toBe(true);
    expect(vars["--ds-wallpaper-underlay-image"]).toContain(
      "/api/wallpapers/wp-wave-blur.jpg?access_token=tok_v31",
    );
    expect(vars["--ds-wallpaper-pane-image"]).toContain(
      "/api/wallpapers/wp-wave-sharp.webp?access_token=tok_v31",
    );
    expect(vars["--ds-app-shell-surface"]).toBe("transparent");
    expect(vars["--ds-primary-pane-surface"]).toBe("transparent");

    // 侧栏选中药丸、思考链内联卡、回底悬浮钮均为半透 rgba，绝无 #ffffff 纯白死块
    expect(vars["--ds-wallpaper-sidebar-active-bg"]!.startsWith("rgba(")).toBe(true);
    expect(vars["--ds-wallpaper-inline-card-bg"]!.startsWith("rgba(")).toBe(true);
    expect(vars["--ds-wallpaper-floating-btn-bg"]!.startsWith("rgba(")).toBe(true);
    // 交互悬停洗层保持纯净中性，不被珊瑚红点睛色染红
    expect(vars["--ds-on-surface"]).toBe("rgba(255, 255, 255, 0.075)");
    // 次级文字与图标为不透明高对比 Hex，杜绝 text-muted-foreground/50 双重乘算后隐形
    expect(vars["--muted-foreground"]!.startsWith("#")).toBe(true);
    expect(vars["--ds-icon"]!.startsWith("#")).toBe(true);

    // 会话阅读带两侧 0% 透明留白、中段为低浓度深曜薄烟纱(峰值 ~0.40, RGB < 30)，零泛白
    const scrim = vars["--ds-wallpaper-reading-scrim"]!;
    expect(scrim.includes("transparent 0%")).toBe(true);
    const scrimRgbMatch = scrim.match(/rgba\((\d+),\s*(\d+),\s*(\d+),\s*([0-9.]+)\)/);
    expect(scrimRgbMatch).toBeTruthy();
    expect(Number(scrimRgbMatch![1])).toBeLessThan(30);
    expect(vars["--ds-hero-text"]).toBe("#f7f9fb");
    expect(vars["--ds-assistant-bubble-surface"]!.startsWith("rgba(")).toBe(true);
  });

  test("范式 ②「全景琉璃」(glass)、斜向阴阳顶栏独立对比锁与零白色发光字晕", () => {
    const brightSatin: WallpaperSetting = {
      schemaVersion: WALLPAPER_SCHEMA_VERSION,
      id: "wp-anime",
      name: "Sunlit Illustration",
      enabled: true,
      mode: "glass",
      sharpFile: "wp-anime-sharp.webp",
      blurFile: "wp-anime-blur.jpg",
      tintStrength: DEFAULT_WALLPAPER_TINT_STRENGTH,
      cardOpacity: 48,
      autoThemeSync: true,
      palette: {
        avgRgb: [222, 224, 228],
        hue: 235,
        chroma: 0.01,
        accentHue: 208,
        accentChroma: 0.15,
        globalLuminance: 0.62,
        centerLuminance: 0.68,
        centerStd: 0.22,
        centerSpread: 0.64,
        topLeftLuminance: 0.03,
        topRightLuminance: 0.74,
      },
    };

    const { effectiveDark, vars } = computeWallpaperCssVariables(brightSatin, false, null);
    expect(effectiveDark).toBe(false);
    expect(vars["--ds-wallpaper-pane-image"]).toBe("none");
    const [, , , paneAlpha] = parseRgbaChannels(vars["--ds-primary-pane-surface"]!);
    expect(paneAlpha).toBeCloseTo(0.48 * 0.84, 2);
    expect(vars["--ds-wallpaper-bare-text-shadow"]).toBe("none");
    // 斜向阴阳分割壁纸:左上暗影区品牌名自动反白，右上高光区窗控钮自动深墨
    expect(vars["--ds-titlebar-text"]).toBe("rgba(246, 249, 251, 0.94)");
    expect(vars["--ds-window-controls-text"]).toBe("rgba(22, 26, 29, 0.9)");

    const brightPaneVars = computeWallpaperCssVariables(
      { ...brightSatin, mode: "pane" },
      false,
      null,
    ).vars;
    expect(brightPaneVars["--ds-wallpaper-bare-text-shadow"]).toBe("none");

    const bodyRgb = parseHexToRgb(vars["--ds-text-primary"]!);
    expect(bodyRgb[0]).toBeLessThan(40);
  });

  test("WALLPAPER_MANAGED_CSS_VARS 全集与输出键严格一一对应且全部在 app.css 声明，关闭后零内联残留", () => {
    const appCss = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    expect(appCss.includes("[data-bare-assistant-prose]")).toBe(false);
    for (const token of WALLPAPER_MANAGED_CSS_VARS) {
      expect(appCss.includes(`${token}:`), `app.css 缺少声明 ${token}`).toBe(true);
    }

    const sample = sanitizeWallpaperSetting({
      schemaVersion: WALLPAPER_SCHEMA_VERSION,
      id: "wp-1",
      name: "Sample",
      enabled: true,
      mode: "pane",
      sharpFile: "wp-1-sharp.webp",
      blurFile: "wp-1-blur.jpg",
      tintStrength: 68,
      cardOpacity: 48,
      autoThemeSync: true,
      palette: {
        avgRgb: [210, 220, 215],
        hue: 152,
        chroma: 0.03,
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

  test("Linux WebKitGTK 软件模糊与饱和度补偿兜底:阶跃边缘平滑扩散且提升色度", () => {
    const w = 16;
    const h = 8;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const bright = x >= 8;
        pixels[idx] = bright ? 220 : 20;
        pixels[idx + 1] = bright ? 100 : 20;
        pixels[idx + 2] = bright ? 80 : 20;
        pixels[idx + 3] = 255;
      }
    }
    applySoftwareBlurAndSaturate(pixels, w, h, 3, 1.32);
    // 边界两侧(x=7 与 x=8)应形成平滑过渡梯度，不再是 20 -> 220 阶跃断崖
    const leftEdgeR = pixels[(4 * w + 7) * 4]!;
    const rightEdgeR = pixels[(4 * w + 8) * 4]!;
    expect(leftEdgeR).toBeGreaterThan(60);
    expect(rightEdgeR).toBeLessThan(195);
    expect(rightEdgeR).toBeGreaterThan(leftEdgeR);
  });
});
