// lib/wallpaper-engine.ts — V3 全窗口连续光学壁纸引擎(零滚动实时滤镜):
// 1. 上传时一次性通过离屏 Canvas 生成高清原图(<=2560px)与 960p 鲜活保形绸缎折射层(blur(11px) saturate(1.26)),运行时滚动区 0 backdrop-filter;
// 2. 32x32x32 3D 体素聚类取色(杜绝互补色均值相消成水泥灰) + 中心 P90-P10 反差极差检测 + WCAG 二分法对比度锁;
// 3. 全窗口 1:1 同坐标系双范式:「通透画境」(侧栏/顶栏流光毛玻璃 + 主卡 1:1 高清画境 + 同调无柔焦轻纱/微晶气泡双阅读态)与「全景琉璃」(全屏保形高透磨砂)。

import api, { getWebAuthToken } from "~/services/api";
import type { WallpaperMode, WallpaperPalette, WallpaperSetting } from "~/types";

export const DEFAULT_WALLPAPER_TINT_STRENGTH = 68;
export const DEFAULT_WALLPAPER_CARD_OPACITY = 52;

const SHARP_MAX_SIDE = 2560;
const BLUR_MAX_SIDE = 960;
const BLUR_OVERSCAN_PX = 24;
const BLUR_RADIUS_PX = 11;
const BLUR_SATURATE = 1.26;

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

/** 分析 48x48 采样像素阵列:通过 3D 体素聚类提取主底色簇与高饱和点睛色簇(杜绝互补色均值抵消成水泥灰),并检测中央标题区亮度与反差极差。 */
export function analyzeWallpaperRgbaPixels(
  data: Uint8ClampedArray | readonly number[],
  width: number,
  height: number,
): WallpaperPalette {
  const voxels = new Map<string, { r: number; g: number; b: number; count: number }>();
  let count = 0;
  let lumSum = 0;
  const centerLums: number[] = [];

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

      count += 1;
      const yLum = relLuminance([r, g, b]);
      lumSum += yLum;

      if (x >= xMin && x <= xMax && y >= yMin && y <= yMax) {
        centerLums.push(yLum);
      }

      const voxelKey = `${r >> 5},${g >> 5},${b >> 5}`;
      const existing = voxels.get(voxelKey);
      if (existing) {
        existing.r += r;
        existing.g += g;
        existing.b += b;
        existing.count += 1;
      } else {
        voxels.set(voxelKey, { r, g, b, count: 1 });
      }
    }
  }

  if (count === 0 || voxels.size === 0) {
    return {
      avgRgb: [236, 234, 228],
      hue: 150,
      chroma: 0.02,
      accentHue: 152,
      accentChroma: 0.09,
      globalLuminance: 0.78,
      centerLuminance: 0.78,
      centerStd: 0.05,
      centerSpread: 0.12,
    };
  }

  const clusters = [...voxels.values()]
    .map((bucket) => ({
      rgb: [
        Math.round(bucket.r / bucket.count),
        Math.round(bucket.g / bucket.count),
        Math.round(bucket.b / bucket.count),
      ] as [number, number, number],
      freq: bucket.count / count,
    }))
    .sort((left, right) => right.freq - left.freq);

  const dominantCluster = clusters[0]!;
  const dominantRgb = dominantCluster.rgb;
  const [, domC, domH] = rgbToOklch(dominantRgb[0], dominantRgb[1], dominantRgb[2]);

  // 在占比 >= 0.6% 的有意义色簇中选取鲜活点睛色(兼顾色度与出现面积,捕获光波青/绯红或人物双眸点睛色)
  const candidates = clusters.filter((item) => item.freq >= 0.006);
  const pool = candidates.length > 0 ? candidates : clusters;
  let bestAccent = pool[0]!;
  let bestAccentScore = -1;
  for (const cluster of pool) {
    const [L, C] = rgbToOklch(cluster.rgb[0], cluster.rgb[1], cluster.rgb[2]);
    const score = C * Math.pow(cluster.freq, 0.28) * (1 - Math.abs(L - 0.56) * 0.45);
    if (score > bestAccentScore) {
      bestAccentScore = score;
      bestAccent = cluster;
    }
  }
  const [, accC, accH] = rgbToOklch(bestAccent.rgb[0], bestAccent.rgb[1], bestAccent.rgb[2]);

  // 主底色若接近无彩色(纯黑夜空/纯白画纸),借用鲜活点睛色色相赋予玻璃灵动微调色感
  const surfaceHue = domC > 0.018 ? domH : accH;
  const surfaceChroma = Math.max(domC, accC * 0.34);

  const globalLuminance = Number((lumSum / count).toFixed(4));
  const sortedCenter = [...centerLums].sort((a, b) => a - b);
  const centerMean =
    sortedCenter.length > 0
      ? sortedCenter.reduce((sum, item) => sum + item, 0) / sortedCenter.length
      : globalLuminance;
  const centerVar =
    sortedCenter.length > 0
      ? sortedCenter.reduce((sum, item) => sum + (item - centerMean) ** 2, 0) / sortedCenter.length
      : 0;
  const p10 =
    sortedCenter.length > 0
      ? (sortedCenter[Math.floor(sortedCenter.length * 0.1)] ?? centerMean)
      : centerMean;
  const p90 =
    sortedCenter.length > 0
      ? (sortedCenter[Math.min(sortedCenter.length - 1, Math.floor(sortedCenter.length * 0.9))] ??
        centerMean)
      : centerMean;

  return {
    avgRgb: dominantRgb,
    hue: Number(surfaceHue.toFixed(2)),
    chroma: Number(clamp(surfaceChroma, 0.016, 0.24).toFixed(4)),
    accentHue: Number(accH.toFixed(2)),
    accentChroma: Number(clamp(accC, 0.085, 0.21).toFixed(4)),
    globalLuminance,
    centerLuminance: Number(centerMean.toFixed(4)),
    centerStd: Number(Math.sqrt(centerVar).toFixed(4)),
    centerSpread: Number(clamp(p90 - p10, 0, 1).toFixed(4)),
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
  const avg =
    Array.isArray(pal.avgRgb) && pal.avgRgb.length === 3
      ? ([
          clamp(Number(pal.avgRgb[0]), 0, 255),
          clamp(Number(pal.avgRgb[1]), 0, 255),
          clamp(Number(pal.avgRgb[2]), 0, 255),
        ] as [number, number, number])
      : ([230, 230, 226] as [number, number, number]);

  const mode: WallpaperMode = item.mode === "glass" ? "glass" : "pane";
  const centerStd = clamp(Number(pal.centerStd ?? 0.1), 0, 1);
  return {
    id: item.id,
    name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "Wallpaper",
    enabled: item.enabled !== false,
    mode,
    sharpFile: item.sharpFile,
    blurFile: item.blurFile,
    tintStrength: clamp(Number(item.tintStrength ?? DEFAULT_WALLPAPER_TINT_STRENGTH), 0, 100),
    cardOpacity: clamp(Number(item.cardOpacity ?? DEFAULT_WALLPAPER_CARD_OPACITY), 24, 86),
    autoThemeSync: typeof item.autoThemeSync === "boolean" ? item.autoThemeSync : true,
    palette: {
      avgRgb: avg,
      hue: clamp(Number(pal.hue ?? 150), 0, 360),
      chroma: clamp(Number(pal.chroma ?? 0.03), 0, 0.35),
      accentHue: clamp(Number(pal.accentHue ?? pal.hue ?? 150), 0, 360),
      accentChroma: clamp(Number(pal.accentChroma ?? 0.09), 0.03, 0.3),
      globalLuminance: clamp(Number(pal.globalLuminance ?? 0.5), 0, 1),
      centerLuminance: clamp(Number(pal.centerLuminance ?? 0.5), 0, 1),
      centerStd,
      centerSpread: clamp(Number(pal.centerSpread ?? centerStd * 2.6), 0, 1),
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
  "--ds-wallpaper-bare-text-shadow",
  "--ds-app-shell-surface",
  "--ds-sidebar-surface",
  "--ds-primary-pane-surface",
  "--ds-active-tab-surface",
  "--ds-workbench-right-surface",
  "--ds-chat-composer-surface",
  "--ds-user-bubble-surface",
  "--ds-assistant-bubble-surface",
  "--ds-assistant-bubble-shadow",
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
  "--ds-hero-pill-bg",
  "--ds-hero-pill-shadow",
  "--ds-composer-hint-text",
  "--ds-composer-hint-shadow",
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
  const glassAlpha = clamp(config.cardOpacity, 24, 86) / 100;

  const sideChroma = Math.min(0.056, (0.012 + p.chroma * 0.62) * tint * 1.32);
  const paneChroma = Math.min(0.04, (0.008 + p.chroma * 0.46) * tint * 1.24);
  const compChroma = Math.min(0.024, paneChroma * 0.65);

  const sideRgb = isDark
    ? oklchToRgb(0.195, sideChroma * 0.88, p.hue)
    : oklchToRgb(0.952 - tint * 0.022, sideChroma, p.hue);

  const paneRgb = isDark
    ? oklchToRgb(0.215, paneChroma * 0.84, p.hue)
    : oklchToRgb(0.972 - tint * 0.018, paneChroma, p.hue);

  const workbenchRgb = isDark
    ? oklchToRgb(0.205, sideChroma * 0.84, p.hue)
    : oklchToRgb(0.958 - tint * 0.02, Math.min(0.046, sideChroma * 0.95), p.hue);

  const compRgb = isDark
    ? oklchToRgb(0.245, compChroma, p.hue)
    : oklchToRgb(0.988 - tint * 0.01, compChroma, p.hue);

  const userBubbleRgb = isDark
    ? oklchToRgb(0.305, Math.min(0.058, p.accentChroma * 0.46), p.accentHue)
    : oklchToRgb(0.926 - tint * 0.02, Math.min(0.048, sideChroma * 1.15), p.accentHue);

  const brandRgb = solveAccessibleColor(p.accentChroma, p.accentHue, paneRgb, 3.8, isDark);
  const brandHex = rgbToHex(brandRgb);
  const brandTextHex = relLuminance(brandRgb) > 0.36 ? "#141816" : "#ffffff";
  const popoverHex = rgbToHex(compRgb);
  const sharpUrl = buildWallpaperAssetUrl(config.sharpFile, authToken);
  const blurUrl = buildWallpaperAssetUrl(config.blurFile, authToken);

  // 全窗口统一绸缎折射底壳(通透画境与全景琉璃均启用:侧栏与顶栏始终感受壁纸流光折射,彻底破除死白 L 型外框)
  let underRgb: [number, number, number] = [...p.avgRgb];
  let washCss = isDark ? "rgba(10, 14, 20, 0.20)" : "rgba(255, 255, 255, 0.08)";
  if (!isDark && p.globalLuminance < 0.34) {
    // 用户强制浅色模式配深色壁纸时:仅垫极薄柔光过渡(<=0.30),绝不叠 50% 灰白厚雾遮死壁纸
    const liftAlpha = Math.min(0.3, (0.36 - p.globalLuminance) * 0.9);
    const liftTint = oklchToRgb(0.88, Math.min(0.06, p.chroma * 1.25), p.hue);
    washCss = rgbaCss(liftTint, liftAlpha);
    underRgb = compositeRgb(liftTint, p.avgRgb, liftAlpha);
  } else if (isDark && p.globalLuminance > 0.45) {
    const dimAlpha = Math.min(0.52, (p.globalLuminance - 0.3) * 0.78);
    const dimTint = oklchToRgb(0.14, Math.min(0.04, p.chroma), p.hue);
    washCss = rgbaCss(dimTint, dimAlpha);
    underRgb = compositeRgb(dimTint, p.avgRgb, dimAlpha);
  }

  const sideAlpha = clamp(glassAlpha, 0.24, 0.84);
  const islandAlpha = clamp(glassAlpha + 0.24, 0.66, 0.88);
  const titlebarPreferLight = isDark || relLuminance(underRgb) < 0.34;

  const vars: Record<string, string> = {
    "--ds-wallpaper-underlay-image": `url("${blurUrl}")`,
    "--ds-wallpaper-underlay-wash": washCss,
    "--ds-app-shell-surface": "transparent",
    "--ds-sidebar-surface": rgbaCss(sideRgb, sideAlpha),
    "--ds-workbench-right-surface": rgbaCss(workbenchRgb, clamp(sideAlpha + 0.14, 0.42, 0.88)),
    "--ds-tab-band-bg": isDark ? "rgba(0, 0, 0, 0.18)" : "rgba(255, 255, 255, 0.18)",
    "--ds-chat-composer-surface": rgbaCss(compRgb, isDark ? 0.66 : 0.74),
    "--ds-user-bubble-surface": rgbaCss(
      userBubbleRgb,
      isDark ? clamp(islandAlpha, 0.68, 0.86) : clamp(islandAlpha + 0.06, 0.74, 0.9),
    ),
    "--ds-assistant-bubble-surface": rgbaCss(
      isDark ? paneRgb : compRgb,
      isDark ? islandAlpha : clamp(islandAlpha + 0.04, 0.72, 0.9),
    ),
    "--ds-assistant-bubble-shadow": isDark
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.14), 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 6px 20px -4px rgba(0, 0, 0, 0.28)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.88), 0 0 0 0.5px rgba(0, 0, 0, 0.07), 0 6px 20px -4px rgba(0, 0, 0, 0.07)",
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
    "--ds-titlebar-text": titlebarPreferLight
      ? "rgba(246, 249, 251, 0.94)"
      : "rgba(22, 26, 29, 0.9)",
    "--ds-on-surface": rgbaCss(brandRgb, isDark ? 0.12 : 0.075),
    "--ds-on-surface-hover": rgbaCss(brandRgb, isDark ? 0.16 : 0.11),
    "--ds-on-surface-active": rgbaCss(brandRgb, isDark ? 0.21 : 0.145),
    "--sidebar-accent": rgbaCss(brandRgb, isDark ? 0.18 : 0.105),
  };

  if (config.mode === "glass") {
    // ===== 范式 ②「全景琉璃」:全屏保形高透鲜活绸缎底图 + 同源半透有色琉璃主卡 =====
    const paneAlpha = clamp(glassAlpha + 0.04, 0.28, 0.86);
    const effectivePaneRgb = compositeRgb(paneRgb, underRgb, paneAlpha);
    const preferLightText = isDark || relLuminance(effectivePaneRgb) < 0.38;
    const bodyTextRgb = solveAccessibleColor(
      Math.min(0.012, sideChroma * 0.4),
      p.hue,
      effectivePaneRgb,
      12.8,
      preferLightText,
    );
    const bodyTextHex = rgbToHex(bodyTextRgb);

    vars["--ds-wallpaper-pane-image"] = "none";
    vars["--ds-wallpaper-hero-cushion"] = "transparent";
    vars["--ds-wallpaper-reading-scrim"] = "transparent";
    vars["--ds-wallpaper-bare-text-shadow"] = preferLightText
      ? "0 1px 8px rgba(0, 0, 0, 0.36)"
      : "0 1px 8px rgba(255, 255, 255, 0.55)";
    vars["--ds-primary-pane-surface"] = rgbaCss(paneRgb, paneAlpha);
    vars["--ds-active-tab-surface"] = rgbaCss(paneRgb, paneAlpha);
    vars["--ds-text-primary"] = bodyTextHex;
    vars["--foreground"] = bodyTextHex;
    vars["--ds-text-secondary"] = rgbaCss(bodyTextRgb, preferLightText ? 0.74 : 0.68);
    vars["--ds-hero-text"] = bodyTextHex;
    vars["--ds-hero-subtext"] = rgbaCss(bodyTextRgb, 0.8);
    vars["--ds-hero-text-shadow"] = preferLightText
      ? "0 1px 12px rgba(0, 0, 0, 0.38)"
      : "none";
    vars["--ds-hero-pill-bg"] = "transparent";
    vars["--ds-hero-pill-shadow"] = "none";
    vars["--ds-composer-hint-text"] = rgbaCss(bodyTextRgb, 0.72);
    vars["--ds-composer-hint-shadow"] = "none";
  } else {
    // ===== 范式 ①「通透画境」:侧栏/顶栏流光毛玻璃 + 主卡 1:1 窗口同坐标高清原图 + 同调无柔焦轻纱带 =====
    const bodyTextRgb = solveAccessibleColor(
      Math.min(0.012, sideChroma * 0.4),
      p.hue,
      paneRgb,
      13.2,
      isDark,
    );
    const bodyTextHex = rgbToHex(bodyTextRgb);

    const spread = p.centerSpread ?? Math.min(1, p.centerStd * 2.6);
    const needLightHeroText = isDark ? p.centerLuminance < 0.58 : p.centerLuminance < 0.38;
    const highContrastCenter = spread > 0.3;

    // 同极性 C2 平滑横向轻纱阅读带(不做中间柔焦!暗图配深曜薄烟纱、亮图配柔光薄丝纱,绝不泼 86% 白漆导致泛白)
    const veilRgb = isDark
      ? oklchToRgb(0.145, Math.min(0.034, paneChroma * 0.85), p.hue)
      : paneRgb;
    const veilPeak = isDark
      ? clamp(glassAlpha * 0.96, 0.32, 0.68)
      : clamp(glassAlpha * 1.08, 0.4, 0.74);
    const sEdge = rgbaCss(veilRgb, veilPeak * 0.14);
    const sMid1 = rgbaCss(veilRgb, veilPeak * 0.38);
    const sMid2 = rgbaCss(veilRgb, veilPeak * 0.76);
    const sCore = rgbaCss(veilRgb, veilPeak);
    const readingScrim = `linear-gradient(to right, ${sEdge} 0%, ${sMid1} 9%, ${sMid2} 18%, ${sCore} 26%, ${sCore} 74%, ${sMid2} 82%, ${sMid1} 91%, ${sEdge} 100%)`;

    const heroCushion = needLightHeroText
      ? "radial-gradient(ellipse 52% 32% at 50% 43%, rgba(8, 12, 18, 0.32) 0%, transparent 100%)"
      : highContrastCenter
        ? "radial-gradient(ellipse 48% 30% at 50% 43%, rgba(252, 252, 254, 0.44) 0%, transparent 100%)"
        : "transparent";

    const bottomPreferLight = isDark || p.globalLuminance < 0.42;

    vars["--ds-wallpaper-pane-image"] = `url("${sharpUrl}")`;
    vars["--ds-wallpaper-hero-cushion"] = heroCushion;
    vars["--ds-wallpaper-reading-scrim"] = readingScrim;
    vars["--ds-wallpaper-bare-text-shadow"] = isDark
      ? "0 1px 10px rgba(0, 0, 0, 0.54), 0 0.5px 2px rgba(0, 0, 0, 0.46)"
      : "0 0 12px rgba(255, 255, 255, 0.82), 0 1px 3px rgba(255, 255, 255, 0.72)";
    vars["--ds-primary-pane-surface"] = "transparent";
    vars["--ds-active-tab-surface"] = rgbaCss(paneRgb, clamp(sideAlpha + 0.1, 0.36, 0.78));
    vars["--ds-text-primary"] = bodyTextHex;
    vars["--foreground"] = bodyTextHex;
    vars["--ds-text-secondary"] = rgbaCss(bodyTextRgb, isDark ? 0.74 : 0.7);
    vars["--ds-hero-text"] = needLightHeroText ? "#f7f9fb" : "#15181b";
    vars["--ds-hero-subtext"] = needLightHeroText
      ? "rgba(244, 247, 250, 0.92)"
      : "rgba(24, 28, 32, 0.88)";
    vars["--ds-hero-text-shadow"] = needLightHeroText
      ? "0 2px 18px rgba(0, 0, 0, 0.58), 0 0.5px 2px rgba(0, 0, 0, 0.48)"
      : highContrastCenter
        ? "0 0 18px rgba(255, 255, 255, 0.94), 0 1px 6px rgba(255, 255, 255, 0.88)"
        : "0 1px 12px rgba(255, 255, 255, 0.68)";
    vars["--ds-hero-pill-bg"] = needLightHeroText
      ? "rgba(14, 18, 25, 0.5)"
      : "rgba(250, 251, 253, 0.7)";
    vars["--ds-hero-pill-shadow"] = needLightHeroText
      ? "inset 0 0 0 0.5px rgba(255, 255, 255, 0.18), 0 2px 8px rgba(0, 0, 0, 0.18)"
      : "inset 0 0 0 0.5px rgba(0, 0, 0, 0.09), 0 2px 8px rgba(0, 0, 0, 0.06)";
    vars["--ds-composer-hint-text"] = bottomPreferLight
      ? "rgba(244, 247, 250, 0.8)"
      : "rgba(24, 28, 32, 0.76)";
    vars["--ds-composer-hint-shadow"] = bottomPreferLight
      ? "0 1px 8px rgba(0, 0, 0, 0.62)"
      : "0 1px 8px rgba(255, 255, 255, 0.85)";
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

/** 上传时一次性离线烘焙:48x48 3D 体素聚类取色 + <=2560px 高清原图 + 960p 鲜活保形绸缎折射层。 */
export async function bakeAndUploadWallpaper(
  file: File,
  previous?: Partial<Pick<WallpaperSetting, "mode" | "tintStrength" | "cardOpacity" | "autoThemeSync">>,
): Promise<WallpaperSetting> {
  const decoded = await decodeBrowserImage(file);
  try {
    // 1. 48x48 采样计算 3D 体素主色簇、鲜活点睛色与中心反差极差
    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = 48;
    sampleCanvas.height = 48;
    const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
    if (!sampleCtx) throw new Error("Canvas 2D context unavailable");
    sampleCtx.drawImage(decoded.source, 0, 0, 48, 48);
    const palette = analyzeWallpaperRgbaPixels(sampleCtx.getImageData(0, 0, 48, 48).data, 48, 48);
    sampleCanvas.width = 0;
    sampleCanvas.height = 0;

    // 2. 高清原图(限长边 2560px,WebP 优先回退 JPEG)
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
    let sharpBlob = await canvasToBlob(sharpCanvas, "image/webp", 0.9);
    let sharpExt = "webp";
    if (sharpBlob.type !== "image/webp") {
      sharpBlob = await canvasToBlob(sharpCanvas, "image/jpeg", 0.9);
      sharpExt = "jpg";
    }
    sharpCanvas.width = 0;
    sharpCanvas.height = 0;

    // 3. 960p 保形鲜活绸缎折射层(blur(11px) saturate(1.26),保留流光与剪影轮廓并补偿饱和度)
    const blurScale = Math.min(1, BLUR_MAX_SIDE / Math.max(1, decoded.width, decoded.height));
    const blurW = Math.max(64, Math.round(decoded.width * blurScale));
    const blurH = Math.max(64, Math.round(decoded.height * blurScale));
    const blurCanvas = document.createElement("canvas");
    blurCanvas.width = blurW;
    blurCanvas.height = blurH;
    const blurCtx = blurCanvas.getContext("2d");
    if (!blurCtx) throw new Error("Canvas 2D context unavailable");
    blurCtx.imageSmoothingEnabled = true;
    blurCtx.imageSmoothingQuality = "high";
    blurCtx.filter = `blur(${BLUR_RADIUS_PX}px) saturate(${BLUR_SATURATE})`;
    blurCtx.drawImage(
      decoded.source,
      -BLUR_OVERSCAN_PX,
      -BLUR_OVERSCAN_PX,
      blurW + BLUR_OVERSCAN_PX * 2,
      blurH + BLUR_OVERSCAN_PX * 2,
    );
    blurCtx.filter = "none";
    const blurBlob = await canvasToBlob(blurCanvas, "image/jpeg", 0.86);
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
      mode: previous?.mode ?? "pane",
      sharpFile: uploaded.sharpFile,
      blurFile: uploaded.blurFile,
      tintStrength: previous?.tintStrength ?? DEFAULT_WALLPAPER_TINT_STRENGTH,
      cardOpacity: previous?.cardOpacity ?? DEFAULT_WALLPAPER_CARD_OPACITY,
      autoThemeSync: previous?.autoThemeSync ?? true,
      palette,
    };
  } finally {
    decoded.cleanup();
  }
}

export async function clearUploadedWallpapers(): Promise<void> {
  await api.delete("wallpapers");
}
