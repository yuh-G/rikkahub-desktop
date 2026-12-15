// lib/wallpaper-engine.ts — 零实时滤镜背景壁纸引擎:
// 1. 上传时一次性通过离屏 Canvas 生成高清主图(<=2048px)与 480p 高斯预模糊底图(~20KB),运行时 0 backdrop-filter / 0 CSS blur;
// 2. 感知色彩空间 OKLCH 取色 + 二分法 WCAG 对比度锁,实现范式 B+(全域浸染云母)与范式 A+(主卡画框内景 + 暗图标题反白护眼)。

import api, { getWebAuthToken } from "~/services/api";
import type { WallpaperMode, WallpaperPalette, WallpaperSetting } from "~/types";

export const DEFAULT_WALLPAPER_TINT_STRENGTH = 62;
export const DEFAULT_WALLPAPER_CARD_OPACITY = 78;

const SHARP_MAX_SIDE = 2048;
const BLUR_MAX_SIDE = 480;
const BLUR_OVERSCAN_PX = 28;
const BLUR_RADIUS_PX = 16;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function srgbToLinear(channel: number): number {
  const c = clamp(channel, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(linear: number): number {
  const v = Math.max(0, Math.min(1, linear));
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(clamp(c * 255, 0, 255));
}

export function relLuminance(rgb: readonly [number, number, number]): number {
  return (
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  );
}

export function contrastRatio(
  rgbA: readonly [number, number, number],
  rgbB: readonly [number, number, number],
): number {
  const la = relLuminance(rgbA);
  const lb = relLuminance(rgbB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function rgbToOklch(r: number, g: number, b: number): [number, number, number] {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl);
  const m = Math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl);
  const s = Math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bk = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.sqrt(a * a + bk * bk);
  const H = ((Math.atan2(bk, a) * 180) / Math.PI + 360) % 360;
  return [L, C, H];
}

export function oklchToRgb(L: number, C: number, H: number): [number, number, number] {
  const rad = (H * Math.PI) / 180;
  const a = C * Math.cos(rad);
  const b = C * Math.sin(rad);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export function rgbaCss(rgb: readonly [number, number, number], alpha = 1): string {
  const r = Math.round(clamp(rgb[0], 0, 255));
  const g = Math.round(clamp(rgb[1], 0, 255));
  const b = Math.round(clamp(rgb[2], 0, 255));
  if (alpha >= 0.999) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${Number(clamp(alpha, 0, 1).toFixed(3))})`;
}

export function rgbToHex(rgb: readonly [number, number, number]): string {
  return (
    "#" +
    [rgb[0], rgb[1], rgb[2]]
      .map((channel) => Math.round(clamp(channel, 0, 255)).toString(16).padStart(2, "0"))
      .join("")
  );
}

export function compositeRgb(
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
  alpha: number,
): [number, number, number] {
  const a = clamp(alpha, 0, 1);
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

/** 在 OKLCH 明度轴上二分搜索满足目标 WCAG 对比度且最保留原色韵味的色彩。 */
export function solveAccessibleColor(
  chroma: number,
  hue: number,
  surfaceRgb: readonly [number, number, number],
  targetContrast: number,
  preferLight: boolean,
): [number, number, number] {
  let lo = preferLight ? 0.54 : 0.05;
  let hi = preferLight ? 0.99 : 0.48;
  let best = oklchToRgb(preferLight ? 0.97 : 0.13, chroma, hue);
  for (let step = 0; step < 16; step++) {
    const mid = (lo + hi) / 2;
    const candidate = oklchToRgb(mid, chroma, hue);
    const cr = contrastRatio(candidate, surfaceRgb);
    if (preferLight) {
      if (cr >= targetContrast) {
        best = candidate;
        hi = mid;
      } else {
        lo = mid;
      }
    } else if (cr >= targetContrast) {
      best = candidate;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return best;
}

/** 分析 48x48 采样像素阵列:提取全局主色相/色度、高饱和强调色、全局亮度以及中心欢迎标题区亮度与方差。 */
export function analyzeWallpaperRgbaPixels(
  data: Uint8ClampedArray | readonly number[],
  width: number,
  height: number,
): WallpaperPalette {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  let lumSum = 0;
  const centerLums: number[] = [];
  let bestAccentScore = -1;
  let bestAccent: [number, number, number] = [45, 71, 57];

  const xMin = Math.floor(width * 0.25);
  const xMax = Math.ceil(width * 0.75);
  const yMin = Math.floor(height * 0.28);
  const yMax = Math.ceil(height * 0.68);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const alpha = data[idx + 3] ?? 255;
      if (alpha < 64) continue;
      const r = data[idx] ?? 0;
      const g = data[idx + 1] ?? 0;
      const b = data[idx + 2] ?? 0;

      rSum += r;
      gSum += g;
      bSum += b;
      count += 1;

      const yLum = relLuminance([r, g, b]);
      lumSum += yLum;

      if (x >= xMin && x <= xMax && y >= yMin && y <= yMax) {
        centerLums.push(yLum);
      }

      const [, c] = rgbToOklch(r, g, b);
      const score = c * (1 - Math.abs(yLum - 0.36));
      if (score > bestAccentScore && c > 0.035) {
        bestAccentScore = score;
        bestAccent = [r, g, b];
      }
    }
  }

  if (count === 0) {
    return {
      avgRgb: [236, 234, 228],
      hue: 150,
      chroma: 0.02,
      accentHue: 152,
      accentChroma: 0.08,
      globalLuminance: 0.78,
      centerLuminance: 0.78,
      centerStd: 0.05,
    };
  }

  const avgRgb: [number, number, number] = [
    Math.round(rSum / count),
    Math.round(gSum / count),
    Math.round(bSum / count),
  ];
  const [, bgC, bgH] = rgbToOklch(avgRgb[0], avgRgb[1], avgRgb[2]);
  const [, accC, accH] =
    bestAccentScore > 0
      ? rgbToOklch(bestAccent[0], bestAccent[1], bestAccent[2])
      : [0.45, Math.max(0.06, bgC), bgH];

  const globalLuminance = Number((lumSum / count).toFixed(4));
  const centerMean =
    centerLums.length > 0
      ? centerLums.reduce((sum, item) => sum + item, 0) / centerLums.length
      : globalLuminance;
  const centerVar =
    centerLums.length > 0
      ? centerLums.reduce((sum, item) => sum + (item - centerMean) ** 2, 0) / centerLums.length
      : 0;

  return {
    avgRgb,
    hue: Number(bgH.toFixed(2)),
    chroma: Number(clamp(bgC, 0.012, 0.24).toFixed(4)),
    accentHue: Number(accH.toFixed(2)),
    accentChroma: Number(clamp(accC, 0.075, 0.19).toFixed(4)),
    globalLuminance,
    centerLuminance: Number(centerMean.toFixed(4)),
    centerStd: Number(Math.sqrt(centerVar).toFixed(4)),
  };
}

export function sanitizeWallpaperSetting(raw: unknown): WallpaperSetting | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.id !== "string" ||
    !item.id ||
    typeof item.sharpFile !== "string" ||
    !item.sharpFile ||
    typeof item.blurFile !== "string" ||
    !item.blurFile ||
    !item.palette ||
    typeof item.palette !== "object"
  ) {
    return null;
  }
  const pal = item.palette as Record<string, unknown>;
  const avg = Array.isArray(pal.avgRgb) && pal.avgRgb.length === 3
    ? ([
        clamp(Number(pal.avgRgb[0]), 0, 255),
        clamp(Number(pal.avgRgb[1]), 0, 255),
        clamp(Number(pal.avgRgb[2]), 0, 255),
      ] as [number, number, number])
    : ([230, 230, 226] as [number, number, number]);

  const mode: WallpaperMode = item.mode === "pane" ? "pane" : "glass";
  return {
    id: item.id,
    name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "Wallpaper",
    enabled: item.enabled !== false,
    mode,
    sharpFile: item.sharpFile,
    blurFile: item.blurFile,
    tintStrength: clamp(Number(item.tintStrength ?? DEFAULT_WALLPAPER_TINT_STRENGTH), 0, 100),
    cardOpacity: clamp(Number(item.cardOpacity ?? DEFAULT_WALLPAPER_CARD_OPACITY), 58, 94),
    autoThemeSync: item.autoThemeSync === true,
    palette: {
      avgRgb: avg,
      hue: clamp(Number(pal.hue ?? 150), 0, 360),
      chroma: clamp(Number(pal.chroma ?? 0.03), 0, 0.35),
      accentHue: clamp(Number(pal.accentHue ?? pal.hue ?? 150), 0, 360),
      accentChroma: clamp(Number(pal.accentChroma ?? 0.09), 0.03, 0.3),
      globalLuminance: clamp(Number(pal.globalLuminance ?? 0.5), 0, 1),
      centerLuminance: clamp(Number(pal.centerLuminance ?? 0.5), 0, 1),
      centerStd: clamp(Number(pal.centerStd ?? 0.1), 0, 1),
    },
  };
}

export function buildWallpaperAssetUrl(fileName: string, authToken?: string | null): string {
  const token = authToken === undefined ? getWebAuthToken() : authToken;
  const base = `/api/wallpapers/${encodeURIComponent(fileName)}`;
  return token ? `${base}?access_token=${encodeURIComponent(token)}` : base;
}

/** 每次应用/清除壁纸时受控写入或移除的根级 CSS 变量全集(确保关闭壁纸后 100% 干净回退原主题零残留)。 */
export const WALLPAPER_MANAGED_CSS_VARS = [
  "--ds-wallpaper-underlay-image",
  "--ds-wallpaper-underlay-wash",
  "--ds-wallpaper-pane-image",
  "--ds-wallpaper-hero-cushion",
  "--ds-wallpaper-reading-scrim",
  "--ds-app-shell-surface",
  "--ds-sidebar-surface",
  "--ds-primary-pane-surface",
  "--ds-active-tab-surface",
  "--ds-workbench-right-surface",
  "--ds-chat-composer-surface",
  "--ds-user-bubble-surface",
  "--ds-tab-band-bg",
  "--ds-brand-primary",
  "--ds-brand-primary-text",
  "--primary",
  "--primary-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--ds-switch-thumb-on",
  "--popover",
  "--ds-popover",
  "--ds-menu-bg",
  "--ds-text-primary",
  "--ds-text-secondary",
  "--foreground",
  "--ds-titlebar-text",
  "--ds-hero-text",
  "--ds-hero-subtext",
  "--ds-hero-text-shadow",
  "--ds-on-surface",
  "--ds-on-surface-hover",
  "--ds-on-surface-active",
  "--sidebar-accent",
] as const;

export function resolveWallpaperEffectiveDark(
  config: WallpaperSetting,
  baseThemeDark: boolean,
): boolean {
  if (config.autoThemeSync) {
    return config.palette.globalLuminance < 0.34;
  }
  return baseThemeDark;
}

export function computeWallpaperCssVariables(
  config: WallpaperSetting,
  baseThemeDark: boolean,
  authToken?: string | null,
): { effectiveDark: boolean; vars: Record<string, string> } {
  const isDark = resolveWallpaperEffectiveDark(config, baseThemeDark);
  const p = config.palette;
  const tint = clamp(config.tintStrength, 0, 100) / 100;
  const opacity = clamp(config.cardOpacity, 58, 94) / 100;

  const sideChroma = Math.min(0.052, (0.01 + p.chroma * 0.65) * tint * 1.32);
  const paneChroma = Math.min(0.036, (0.007 + p.chroma * 0.45) * tint * 1.22);
  const compChroma = Math.min(0.022, paneChroma * 0.65);

  const sideRgb = isDark
    ? oklchToRgb(0.205, sideChroma * 0.85, p.hue)
    : oklchToRgb(0.938 - tint * 0.026, sideChroma, p.hue);

  const paneRgb = isDark
    ? oklchToRgb(0.232, paneChroma * 0.8, p.hue)
    : oklchToRgb(0.965 - tint * 0.02, paneChroma, p.hue);

  const frameRgb = isDark
    ? oklchToRgb(0.165, sideChroma * 0.9, p.hue)
    : oklchToRgb(0.908 - tint * 0.03, Math.min(0.058, sideChroma * 1.15), p.hue);

  const workbenchRgb = isDark
    ? oklchToRgb(0.215, sideChroma * 0.82, p.hue)
    : oklchToRgb(0.946 - tint * 0.022, Math.min(0.045, sideChroma * 0.95), p.hue);

  const compRgb = isDark
    ? oklchToRgb(0.272, compChroma, p.hue)
    : oklchToRgb(0.986 - tint * 0.012, compChroma, p.hue);

  const bubbleRgb = isDark
    ? oklchToRgb(0.298, Math.min(0.044, sideChroma), p.accentHue)
    : oklchToRgb(0.922 - tint * 0.02, Math.min(0.042, sideChroma), p.hue);

  const brandRgb = solveAccessibleColor(p.accentChroma, p.accentHue, paneRgb, 3.8, isDark);
  const brandHex = rgbToHex(brandRgb);
  const brandTextHex = relLuminance(brandRgb) > 0.36 ? "#141816" : "#ffffff";
  const popoverHex = rgbToHex(compRgb);
  const sharpUrl = buildWallpaperAssetUrl(config.sharpFile, authToken);
  const blurUrl = buildWallpaperAssetUrl(config.blurFile, authToken);

  const vars: Record<string, string> = {
    "--ds-brand-primary": brandHex,
    "--ds-brand-primary-text": brandTextHex,
    "--primary": brandHex,
    "--primary-foreground": brandTextHex,
    "--sidebar-primary": brandHex,
    "--sidebar-primary-foreground": brandTextHex,
    "--ds-switch-thumb-on": brandTextHex,
    "--popover": popoverHex,
    "--ds-popover": popoverHex,
    "--ds-menu-bg": popoverHex,
    "--ds-workbench-right-surface": rgbToHex(workbenchRgb),
    "--ds-on-surface": rgbaCss(brandRgb, isDark ? 0.11 : 0.07),
    "--ds-on-surface-hover": rgbaCss(brandRgb, isDark ? 0.15 : 0.1),
    "--ds-on-surface-active": rgbaCss(brandRgb, isDark ? 0.2 : 0.135),
    "--sidebar-accent": rgbaCss(brandRgb, isDark ? 0.16 : 0.095),
  };

  if (config.mode === "glass") {
    // ===== 范式 B+:全域预模糊底壳 + OKLCH 色相浸染分级云母卡 =====
    let underRgb: [number, number, number] = [...p.avgRgb];
    let washCss = isDark ? "rgba(10, 12, 14, 0.28)" : "rgba(255, 255, 255, 0.08)";

    if (!isDark && p.globalLuminance < 0.35) {
      // 浅色模式配深色壁纸:垫入同色相柔光提亮雾层,杜绝浅色半透明卡片透出黑底变脏发灰
      const liftAlpha = Math.min(0.62, (0.38 - p.globalLuminance) * 1.45);
      const liftTint = oklchToRgb(0.86, Math.min(0.068, p.chroma * 1.35), p.hue);
      washCss = rgbaCss(liftTint, liftAlpha);
      underRgb = compositeRgb(liftTint, p.avgRgb, liftAlpha);
    } else if (isDark && p.globalLuminance > 0.45) {
      const dimAlpha = Math.min(0.68, (p.globalLuminance - 0.3) * 0.95);
      const dimTint = oklchToRgb(0.15, Math.min(0.04, p.chroma), p.hue);
      washCss = rgbaCss(dimTint, dimAlpha);
      underRgb = compositeRgb(dimTint, p.avgRgb, dimAlpha);
    }

    const sideAlpha = Math.max(0.52, opacity - 0.08);
    const paneAlpha = opacity;
    const effectivePaneRgb = compositeRgb(paneRgb, underRgb, paneAlpha);
    const preferLightText = relLuminance(effectivePaneRgb) < 0.42;
    const bodyTextRgb = solveAccessibleColor(
      Math.min(0.012, sideChroma * 0.4),
      p.hue,
      effectivePaneRgb,
      12.8,
      preferLightText,
    );
    const bodyTextHex = rgbToHex(bodyTextRgb);
    const titlebarPreferLight = relLuminance(underRgb) < 0.36;

    vars["--ds-wallpaper-underlay-image"] = `url("${blurUrl}")`;
    vars["--ds-wallpaper-underlay-wash"] = washCss;
    vars["--ds-wallpaper-pane-image"] = "none";
    vars["--ds-wallpaper-hero-cushion"] = "transparent";
    vars["--ds-wallpaper-reading-scrim"] = "transparent";
    vars["--ds-app-shell-surface"] = "transparent";
    vars["--ds-sidebar-surface"] = rgbaCss(sideRgb, sideAlpha);
    vars["--ds-primary-pane-surface"] = rgbaCss(paneRgb, paneAlpha);
    vars["--ds-active-tab-surface"] = rgbaCss(paneRgb, paneAlpha);
    vars["--ds-workbench-right-surface"] = rgbaCss(workbenchRgb, sideAlpha);
    vars["--ds-tab-band-bg"] = isDark ? "rgba(0, 0, 0, 0.2)" : "rgba(255, 255, 255, 0.24)";
    vars["--ds-chat-composer-surface"] = rgbaCss(compRgb, Math.min(0.95, paneAlpha + 0.11));
    vars["--ds-user-bubble-surface"] = rgbaCss(bubbleRgb, 0.9);
    vars["--ds-text-primary"] = bodyTextHex;
    vars["--foreground"] = bodyTextHex;
    vars["--ds-text-secondary"] = rgbaCss(bodyTextRgb, preferLightText ? 0.72 : 0.68);
    vars["--ds-titlebar-text"] = titlebarPreferLight ? "rgba(248, 250, 249, 0.94)" : "rgba(24, 27, 26, 0.9)";
    vars["--ds-hero-text"] = bodyTextHex;
    vars["--ds-hero-subtext"] = rgbaCss(bodyTextRgb, 0.78);
    vars["--ds-hero-text-shadow"] = "none";
  } else {
    // ===== 范式 A+:主卡画框清晰内景 + 同源实体外框 + 中心亮度标题反白护眼 =====
    const bodyTextRgb = solveAccessibleColor(
      Math.min(0.012, sideChroma * 0.4),
      p.hue,
      paneRgb,
      13.2,
      isDark,
    );
    const bodyTextHex = rgbToHex(bodyTextRgb);

    const effectiveCenterY = isDark ? p.centerLuminance * 0.48 : p.centerLuminance;
    const needLightHeroText = effectiveCenterY < 0.36;
    const cushionAlpha = Math.min(0.56, 0.18 + p.centerStd * 1.1 + (isDark ? 0.28 : 0));
    const cushionColor = needLightHeroText
      ? `rgba(10, 13, 18, ${cushionAlpha.toFixed(2)})`
      : `rgba(250, 249, 246, ${Math.min(0.76, cushionAlpha + 0.18).toFixed(2)})`;

    const heroCushion = isDark
      ? `radial-gradient(ellipse 68% 48% at 50% 45%, ${cushionColor} 0%, rgba(10, 12, 15, 0.48) 100%)`
      : `radial-gradient(ellipse 64% 44% at 50% 45%, ${cushionColor} 0%, rgba(255, 255, 255, 0.05) 85%)`;

    const centerScrim = rgbaCss(paneRgb, Math.max(0.78, opacity + 0.06));
    const edgeScrim = rgbaCss(paneRgb, Math.max(0.24, opacity * 0.34));
    const readingScrim = `linear-gradient(to right, ${edgeScrim} 0%, ${centerScrim} 18%, ${centerScrim} 82%, ${edgeScrim} 100%)`;

    vars["--ds-wallpaper-underlay-image"] = "none";
    vars["--ds-wallpaper-underlay-wash"] = "transparent";
    vars["--ds-wallpaper-pane-image"] = `url("${sharpUrl}")`;
    vars["--ds-wallpaper-hero-cushion"] = heroCushion;
    vars["--ds-wallpaper-reading-scrim"] = readingScrim;
    vars["--ds-app-shell-surface"] = rgbToHex(frameRgb);
    vars["--ds-sidebar-surface"] = rgbToHex(sideRgb);
    vars["--ds-primary-pane-surface"] = rgbToHex(paneRgb);
    vars["--ds-active-tab-surface"] = rgbToHex(paneRgb);
    vars["--ds-tab-band-bg"] = isDark ? "rgba(255, 255, 255, 0.045)" : "rgba(0, 0, 0, 0.045)";
    vars["--ds-chat-composer-surface"] = rgbaCss(compRgb, 0.89);
    vars["--ds-user-bubble-surface"] = rgbaCss(bubbleRgb, 0.92);
    vars["--ds-text-primary"] = bodyTextHex;
    vars["--foreground"] = bodyTextHex;
    vars["--ds-text-secondary"] = rgbaCss(bodyTextRgb, isDark ? 0.72 : 0.68);
    vars["--ds-titlebar-text"] = bodyTextHex;
    vars["--ds-hero-text"] = needLightHeroText ? "#f7f9f8" : "#171a19";
    vars["--ds-hero-subtext"] = needLightHeroText ? "rgba(247, 249, 248, 0.9)" : "rgba(23, 26, 25, 0.84)";
    vars["--ds-hero-text-shadow"] = needLightHeroText
      ? "0 1px 14px rgba(0, 0, 0, 0.46)"
      : "0 1px 12px rgba(255, 255, 255, 0.65)";
  }

  return { effectiveDark: isDark, vars };
}

export function applyWallpaperVariablesToRoot(
  root: HTMLElement,
  config: WallpaperSetting,
  baseThemeDark: boolean,
): boolean {
  const { effectiveDark, vars } = computeWallpaperCssVariables(config, baseThemeDark);
  root.dataset.wallpaperMode = config.mode;
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  return effectiveDark;
}

export function clearWallpaperVariablesFromRoot(root: HTMLElement): void {
  delete root.dataset.wallpaperMode;
  for (const key of WALLPAPER_MANAGED_CSS_VARS) {
    root.style.removeProperty(key);
  }
}

async function decodeBrowserImage(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode wallpaper image"));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Canvas image encoding failed"));
      },
      mimeType,
      quality,
    );
  });
}

/** 上传时一次性离线烘焙:48x48 OKLCH 色彩与亮度采样 + <=2048px 高清图 + 480p 预模糊云母底图。 */
export async function bakeAndUploadWallpaper(
  file: File,
  previous?: Partial<Pick<WallpaperSetting, "mode" | "tintStrength" | "cardOpacity" | "autoThemeSync">>,
): Promise<WallpaperSetting> {
  const decoded = await decodeBrowserImage(file);
  try {
    // 1. 48x48 采样计算色彩基因与中心对比度
    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = 48;
    sampleCanvas.height = 48;
    const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
    if (!sampleCtx) throw new Error("Canvas 2D context unavailable");
    sampleCtx.drawImage(decoded.source, 0, 0, 48, 48);
    const palette = analyzeWallpaperRgbaPixels(sampleCtx.getImageData(0, 0, 48, 48).data, 48, 48);
    sampleCanvas.width = 0;
    sampleCanvas.height = 0;

    // 2. 高清主图(限长边 2048px,WebP 优先回退 JPEG)
    const sharpScale = Math.min(1, SHARP_MAX_SIDE / Math.max(1, decoded.width, decoded.height));
    const sharpW = Math.max(1, Math.round(decoded.width * sharpScale));
    const sharpH = Math.max(1, Math.round(decoded.height * sharpScale));
    const sharpCanvas = document.createElement("canvas");
    sharpCanvas.width = sharpW;
    sharpCanvas.height = sharpH;
    const sharpCtx = sharpCanvas.getContext("2d");
    if (!sharpCtx) throw new Error("Canvas 2D context unavailable");
    sharpCtx.imageSmoothingEnabled = true;
    sharpCtx.imageSmoothingQuality = "high";
    sharpCtx.drawImage(decoded.source, 0, 0, sharpW, sharpH);
    let sharpBlob = await canvasToBlob(sharpCanvas, "image/webp", 0.88);
    let sharpExt = "webp";
    if (sharpBlob.type !== "image/webp") {
      sharpBlob = await canvasToBlob(sharpCanvas, "image/jpeg", 0.88);
      sharpExt = "jpg";
    }
    sharpCanvas.width = 0;
    sharpCanvas.height = 0;

    // 3. 480p 预模糊云母底图(~20KB,外扩 28px 防止高斯边缘透黑/透白)
    const blurScale = Math.min(1, BLUR_MAX_SIDE / Math.max(1, decoded.width, decoded.height));
    const blurW = Math.max(32, Math.round(decoded.width * blurScale));
    const blurH = Math.max(32, Math.round(decoded.height * blurScale));
    const blurCanvas = document.createElement("canvas");
    blurCanvas.width = blurW;
    blurCanvas.height = blurH;
    const blurCtx = blurCanvas.getContext("2d");
    if (!blurCtx) throw new Error("Canvas 2D context unavailable");
    blurCtx.imageSmoothingEnabled = true;
    blurCtx.imageSmoothingQuality = "high";
    blurCtx.filter = `blur(${BLUR_RADIUS_PX}px)`;
    blurCtx.drawImage(
      decoded.source,
      -BLUR_OVERSCAN_PX,
      -BLUR_OVERSCAN_PX,
      blurW + BLUR_OVERSCAN_PX * 2,
      blurH + BLUR_OVERSCAN_PX * 2,
    );
    blurCtx.filter = "none";
    const blurBlob = await canvasToBlob(blurCanvas, "image/jpeg", 0.84);
    blurCanvas.width = 0;
    blurCanvas.height = 0;

    const form = new FormData();
    form.append("sharp", new File([sharpBlob], `wallpaper-sharp.${sharpExt}`, { type: sharpBlob.type }));
    form.append("blurred", new File([blurBlob], "wallpaper-blur.jpg", { type: "image/jpeg" }));

    const uploaded = await api.postMultipart<{ id: string; sharpFile: string; blurFile: string }>(
      "wallpapers",
      form,
    );

    const cleanName = file.name.replace(/\.[^.]+$/, "").trim() || "Wallpaper";

    return {
      id: uploaded.id,
      name: cleanName,
      enabled: true,
      mode: previous?.mode ?? "glass",
      sharpFile: uploaded.sharpFile,
      blurFile: uploaded.blurFile,
      tintStrength: previous?.tintStrength ?? DEFAULT_WALLPAPER_TINT_STRENGTH,
      cardOpacity: previous?.cardOpacity ?? DEFAULT_WALLPAPER_CARD_OPACITY,
      autoThemeSync: previous?.autoThemeSync ?? false,
      palette,
    };
  } finally {
    decoded.cleanup();
  }
}

export async function clearUploadedWallpapers(): Promise<void> {
  await api.delete("wallpapers");
}
