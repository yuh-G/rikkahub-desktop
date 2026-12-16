// lib/wallpaper-engine.ts — V3.1 全窗口连续空间光学壁纸引擎(零滚动实时滤镜):
// 1. 上传时一次性通过离屏 Canvas 生成高清原图(<=2560px)与 960p 鲜活保形绸缎折射层(blur(11px) saturate(1.32),不支持 Canvas 2D filter 的 Linux WebKitGTK 自动走分离盒式模糊兜底),运行时滚动区 0 backdrop-filter;
// 2. 32x32x32 3D 体素聚类分离「环境主底色簇」(严禁高饱和点睛红/粉劫持玻璃底色导致粉染)与「鲜活点睛色」(专供发送钮/品牌强调);
// 3. 全窗口 1:1 同坐标系双范式:「通透画境」(侧栏/顶栏流光毛玻璃 + 主卡 1:1 高清画境 + 同调无柔焦轻纱/微晶浮岛双阅读态)与「全景琉璃」(全屏保形高透磨砂)。

import api, { getWebAuthToken } from "~/services/api";
import type { WallpaperMode, WallpaperPalette, WallpaperSetting } from "~/types";

export const WALLPAPER_SCHEMA_VERSION = 3;
export const DEFAULT_WALLPAPER_TINT_STRENGTH = 68;
export const DEFAULT_WALLPAPER_CARD_OPACITY = 48;

const SHARP_MAX_SIDE = 2560;
const BLUR_MAX_SIDE = 960;
const BLUR_OVERSCAN_PX = 24;
const BLUR_RADIUS_PX = 11;
const BLUR_SATURATE = 1.32;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function srgbToLinear(channel: number): number {
  const c = clamp(channel, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(linear: number): number {
  const v = Math.max(0, Math.min(1, linear));
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(clamp(c * 255, 0, 255));
}

function relLuminance(rgb: readonly [number, number, number]): number {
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

function rgbaCss(rgb: readonly [number, number, number], alpha = 1): string {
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

function compositeRgb(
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

/** 分析 48x48 采样像素阵列:通过 3D 体素聚类独立提取环境主底色簇(保持中性底图纯净水晶无粉染)与高饱和点睛色簇。 */
export function analyzeWallpaperRgbaPixels(
  data: Uint8ClampedArray | readonly number[],
  width: number,
  height: number,
): WallpaperPalette {
  const voxels = new Map<string, { r: number; g: number; b: number; count: number }>();
  let count = 0;
  let lumSum = 0;
  let topLeftLumSum = 0;
  let topLeftCount = 0;
  let topRightLumSum = 0;
  let topRightCount = 0;
  const centerLums: number[] = [];

  const xMin = Math.floor(width * 0.25);
  const xMax = Math.ceil(width * 0.75);
  const yMin = Math.floor(height * 0.28);
  const yMax = Math.ceil(height * 0.68);
  const topYMax = Math.max(2, Math.ceil(height * 0.1));
  const topLeftXMax = Math.max(4, Math.ceil(width * 0.24));
  const topRightXMin = Math.min(width - 4, Math.floor(width * 0.76));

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

      if (y <= topYMax) {
        if (x <= topLeftXMax) {
          topLeftLumSum += yLum;
          topLeftCount += 1;
        }
        if (x >= topRightXMin) {
          topRightLumSum += yLum;
          topRightCount += 1;
        }
      }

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
      chroma: 0.012,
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
  const [, , domH] = rgbToOklch(dominantRgb[0], dominantRgb[1], dominantRgb[2]);

  // 环境玻璃底色仅从面积占比 >= 2.5% 的主背景色簇加权提取:
  // 深黑夜空/银白插画保持极低色度中性黑曜/磨砂白水晶(让底层青/红/蓝真实光影原色透出，绝不借用 1% 绯红点睛色把整窗染粉)
  const majorClusters = clusters.filter((item) => item.freq >= 0.025);
  const ambientPool = majorClusters.length > 0 ? majorClusters : [dominantCluster];
  let weightSum = 0;
  let ambA = 0;
  let ambB = 0;
  for (const cluster of ambientPool) {
    const [, C, H] = rgbToOklch(cluster.rgb[0], cluster.rgb[1], cluster.rgb[2]);
    const rad = (H * Math.PI) / 180;
    ambA += C * Math.cos(rad) * cluster.freq;
    ambB += C * Math.sin(rad) * cluster.freq;
    weightSum += cluster.freq;
  }
  if (weightSum > 0) {
    ambA /= weightSum;
    ambB /= weightSum;
  }
  const surfaceChroma = Math.hypot(ambA, ambB);
  const surfaceHue =
    surfaceChroma > 0.002 ? ((Math.atan2(ambB, ambA) * 180) / Math.PI + 360) % 360 : domH;

  // 在占比 >= 0.5% 的有意义色簇中选取鲜活点睛色(专供发送按钮与品牌强调点缀)
  const candidates = clusters.filter((item) => item.freq >= 0.005);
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
    chroma: Number(clamp(surfaceChroma, 0, 0.18).toFixed(4)),
    accentHue: Number(accH.toFixed(2)),
    accentChroma: Number(clamp(accC, 0.08, 0.2).toFixed(4)),
    globalLuminance,
    centerLuminance: Number(centerMean.toFixed(4)),
    centerStd: Number(Math.sqrt(centerVar).toFixed(4)),
    centerSpread: Number(clamp(p90 - p10, 0, 1).toFixed(4)),
    topLeftLuminance: Number(
      (topLeftCount > 0 ? topLeftLumSum / topLeftCount : globalLuminance).toFixed(4),
    ),
    topRightLuminance: Number(
      (topRightCount > 0 ? topRightLumSum / topRightCount : globalLuminance).toFixed(4),
    ),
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

  const rawSchemaVersion = Number(item.schemaVersion) || 0;
  const isPreV3 = rawSchemaVersion < WALLPAPER_SCHEMA_VERSION;
  const mode: WallpaperMode = item.mode === "glass" ? "glass" : "pane";
  const centerStd = clamp(Number(pal.centerStd ?? 0.1), 0, 1);

  // 自动迁移早期存档(s12/s13 未带 schemaVersion=3 的旧配置):
  // 1) 激活「智能同调」(autoThemeSync=true)，彻底修复暗色壁纸卡在旧版浅色模式的问题；
  // 2) 将旧版 78%/52% 高不透明厚雾自动迁至 48% 空间高透基准；
  // 3) 若旧版 palette 曾把低色度中性底图误染高色度点睛色相，直接依据 avgRgb 还原真实中性色度。
  const rawOpacity = Number(item.cardOpacity);
  const migratedOpacity = !Number.isFinite(rawOpacity)
    ? DEFAULT_WALLPAPER_CARD_OPACITY
    : isPreV3 && (rawOpacity >= 68 || rawOpacity === 52)
      ? DEFAULT_WALLPAPER_CARD_OPACITY
      : clamp(rawOpacity, 24, 86);

  const migratedAutoSync = isPreV3
    ? true
    : typeof item.autoThemeSync === "boolean"
      ? item.autoThemeSync
      : true;

  const [, avgC, avgH] = rgbToOklch(avg[0], avg[1], avg[2]);
  const rawChroma = clamp(Number(pal.chroma ?? avgC), 0, 0.35);
  const rawHue = clamp(Number(pal.hue ?? avgH), 0, 360);
  const needsNeutralRepair = isPreV3 && avgC < 0.026 && rawChroma > avgC + 0.015;

  return {
    schemaVersion: WALLPAPER_SCHEMA_VERSION,
    id: item.id,
    name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "Wallpaper",
    enabled: item.enabled !== false,
    mode,
    sharpFile: item.sharpFile,
    blurFile: item.blurFile,
    tintStrength: clamp(Number(item.tintStrength ?? DEFAULT_WALLPAPER_TINT_STRENGTH), 0, 100),
    cardOpacity: migratedOpacity,
    autoThemeSync: migratedAutoSync,
    palette: {
      avgRgb: avg,
      hue: needsNeutralRepair ? Number(avgH.toFixed(2)) : rawHue,
      chroma: needsNeutralRepair ? Number(clamp(avgC, 0, 0.18).toFixed(4)) : rawChroma,
      accentHue: clamp(Number(pal.accentHue ?? rawHue), 0, 360),
      accentChroma: clamp(Number(pal.accentChroma ?? 0.09), 0.03, 0.3),
      globalLuminance: clamp(Number(pal.globalLuminance ?? 0.5), 0, 1),
      centerLuminance: clamp(Number(pal.centerLuminance ?? 0.5), 0, 1),
      centerStd,
      centerSpread: clamp(Number(pal.centerSpread ?? centerStd * 2.6), 0, 1),
      ...(pal.topLeftLuminance !== undefined
        ? { topLeftLuminance: clamp(Number(pal.topLeftLuminance), 0, 1) }
        : {}),
      ...(pal.topRightLuminance !== undefined
        ? { topRightLuminance: clamp(Number(pal.topRightLuminance), 0, 1) }
        : {}),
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
  "--ds-wallpaper-sidebar-active-bg",
  "--ds-wallpaper-glass-rim",
  "--ds-wallpaper-inline-card-bg",
  "--ds-wallpaper-inline-muted-bg",
  "--ds-wallpaper-code-bg",
  "--ds-wallpaper-floating-btn-bg",
  "--ds-app-shell-surface",
  "--ds-sidebar-surface",
  "--ds-sidebar-shadow",
  "--ds-primary-pane-surface",
  "--ds-elevation-100",
  "--ds-active-tab-surface",
  "--ds-tab-band-bg",
  "--ds-tab-band-text",
  "--ds-workbench-right-surface",
  "--ds-chat-composer-surface",
  "--ds-chat-composer-shadow",
  "--ds-chat-composer-shadow-focus",
  "--ds-user-bubble-surface",
  "--ds-user-bubble-shadow",
  "--ds-assistant-bubble-surface",
  "--ds-assistant-bubble-shadow",
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  "--input",
  "--divider",
  "--ds-divider",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-border",
  "--ds-surface-100",
  "--ds-surface-200",
  "--ds-surface-300",
  "--ds-surface-400",
  "--ds-surface-elevated",
  "--ds-surface-input",
  "--ds-menu-bg",
  "--ds-text-primary",
  "--ds-text-secondary",
  "--ds-text-tertiary",
  "--ds-icon",
  "--ds-titlebar-text",
  "--ds-window-controls-text",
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
  "--ds-brand-primary",
  "--ds-brand-primary-text",
  "--ds-action-primary",
  "--ds-action-primary-text",
  "--ds-accent",
  "--primary",
  "--primary-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--ds-switch-thumb-on",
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

  // 双重防染锁:玻璃表面色度严格锚定于环境主底色簇(avgRgb 与 p.chroma 的保守上界 <= 0.028)，
  // 深黑流光与银白高反差壁纸呈现纯净黑曜烟晶/磨砂白水晶，让底层真实多彩流光自然透射而非染成单色粉板。
  const [, avgC] = rgbToOklch(p.avgRgb[0], p.avgRgb[1], p.avgRgb[2]);
  const ambientChroma = Math.min(p.chroma, Math.max(avgC * 1.4, 0.008));
  const sideChroma = Math.min(0.028, ambientChroma * 0.65 * tint);
  const paneChroma = Math.min(0.02, ambientChroma * 0.48 * tint);
  const compChroma = Math.min(0.012, paneChroma * 0.6);

  const sideRgb = isDark
    ? oklchToRgb(0.185, sideChroma * 0.85, p.hue)
    : oklchToRgb(0.962 - tint * 0.014, sideChroma, p.hue);

  const paneRgb = isDark
    ? oklchToRgb(0.205, paneChroma * 0.82, p.hue)
    : oklchToRgb(0.976 - tint * 0.012, paneChroma, p.hue);

  const workbenchRgb = isDark
    ? oklchToRgb(0.195, sideChroma * 0.82, p.hue)
    : oklchToRgb(0.966 - tint * 0.014, sideChroma * 0.9, p.hue);

  const compRgb = isDark
    ? oklchToRgb(0.238, compChroma, p.hue)
    : oklchToRgb(0.988 - tint * 0.006, compChroma, p.hue);

  const userBubbleRgb = isDark
    ? oklchToRgb(0.285, Math.min(0.036, p.accentChroma * 0.28), p.accentHue)
    : oklchToRgb(0.952, Math.min(0.02, p.accentChroma * 0.16), p.accentHue);

  const brandRgb = solveAccessibleColor(p.accentChroma, p.accentHue, paneRgb, 3.8, isDark);
  const brandHex = rgbToHex(brandRgb);
  const brandTextHex = relLuminance(brandRgb) > 0.36 ? "#141816" : "#ffffff";

  const sharpUrl = buildWallpaperAssetUrl(config.sharpFile, authToken);
  const blurUrl = buildWallpaperAssetUrl(config.blurFile, authToken);

  // 全窗口统一绸缎折射底壳(通透画境与全景琉璃均启用;全景琉璃采用更清透 10% 底洗以最大化呈现流光活性)
  let underRgb: [number, number, number] = [...p.avgRgb];
  let washAlphaForCorners = isDark ? (config.mode === "glass" ? 0.1 : 0.2) : 0.12;
  let washTargetLum = isDark ? 0.01 : 1.0;
  let washCss = isDark
    ? config.mode === "glass"
      ? "rgba(8, 12, 18, 0.10)"
      : "rgba(8, 12, 18, 0.20)"
    : "rgba(255, 255, 255, 0.12)";
  if (!isDark && p.globalLuminance < 0.34) {
    const liftAlpha = Math.min(0.22, (0.36 - p.globalLuminance) * 0.68);
    const liftRgb: [number, number, number] = [246, 248, 251];
    washCss = rgbaCss(liftRgb, liftAlpha);
    underRgb = compositeRgb(liftRgb, p.avgRgb, liftAlpha);
    washAlphaForCorners = liftAlpha;
    washTargetLum = 0.92;
  } else if (isDark && p.globalLuminance > 0.45) {
    const dimAlpha = Math.min(0.48, (p.globalLuminance - 0.28) * 0.72);
    const dimTint = oklchToRgb(0.14, paneChroma * 0.6, p.hue);
    washCss = rgbaCss(dimTint, dimAlpha);
    underRgb = compositeRgb(dimTint, p.avgRgb, dimAlpha);
    washAlphaForCorners = dimAlpha;
    washTargetLum = 0.02;
  }

  const sideAlpha = clamp(glassAlpha, 0.24, 0.84);
  const glassPaneAlpha = clamp(glassAlpha * 0.84, 0.2, 0.8);
  const islandAlpha = clamp(glassAlpha + 0.24, 0.66, 0.88);
  const rawTopLeftLum = p.topLeftLuminance ?? relLuminance(underRgb);
  const rawTopRightLum = p.topRightLuminance ?? relLuminance(underRgb);
  const effectiveTopLeftLum =
    rawTopLeftLum * (1 - washAlphaForCorners) + washTargetLum * washAlphaForCorners;
  const effectiveTopRightLum =
    rawTopRightLum * (1 - washAlphaForCorners) + washTargetLum * washAlphaForCorners;
  const titlebarPreferLight =
    p.topLeftLuminance !== undefined
      ? effectiveTopLeftLum < 0.34
      : isDark || relLuminance(underRgb) < 0.34;
  const windowControlsPreferLight =
    p.topRightLuminance !== undefined
      ? effectiveTopRightLum < 0.34
      : isDark || relLuminance(underRgb) < 0.34;

  // 决定正文与全局控件明暗极性
  const effectiveGlassSurface =
    config.mode === "glass" ? compositeRgb(paneRgb, underRgb, glassPaneAlpha) : paneRgb;
  const preferLightText =
    config.mode === "glass" ? isDark || relLuminance(effectiveGlassSurface) < 0.38 : isDark;

  const bodyTextRgb = solveAccessibleColor(
    Math.min(0.01, sideChroma * 0.35),
    p.hue,
    effectiveGlassSurface,
    13.0,
    preferLightText,
  );
  const bodyTextHex = rgbToHex(bodyTextRgb);

  // 不透明高对比次级色与图标色(避免 text-muted-foreground/50 双重半透乘算后跌破 32% 在纹理图上隐形)
  const mutedTextHex = rgbToHex(
    solveAccessibleColor(
      Math.min(0.01, sideChroma * 0.3),
      p.hue,
      effectiveGlassSurface,
      6.8,
      preferLightText,
    ),
  );
  const iconHex = rgbToHex(
    solveAccessibleColor(
      Math.min(0.01, sideChroma * 0.3),
      p.hue,
      effectiveGlassSurface,
      4.8,
      preferLightText,
    ),
  );

  // 面向 Portal 弹窗(设置模态/壁纸调控浮窗/下拉菜单)与非壁纸子路由的同源实体色阶梯(零文字透底干扰)
  const s100Hex = isDark
    ? rgbToHex(oklchToRgb(0.175, sideChroma * 0.6, p.hue))
    : rgbToHex(compRgb);
  const s200Hex = rgbToHex(paneRgb);
  const s300Hex = isDark
    ? rgbToHex(compRgb)
    : rgbToHex(oklchToRgb(0.942, sideChroma * 0.75, p.hue));
  const s400Hex = isDark
    ? rgbToHex(oklchToRgb(0.275, compChroma, p.hue))
    : rgbToHex(oklchToRgb(0.918, sideChroma * 0.85, p.hue));
  const solidSideHex = rgbToHex(sideRgb);
  const popoverHex = isDark ? s300Hex : s100Hex;
  const menuHex = isDark ? s400Hex : s100Hex;

  const vars: Record<string, string> = {
    "--ds-wallpaper-underlay-image": `url("${blurUrl}")`,
    "--ds-wallpaper-underlay-wash": washCss,
    "--ds-wallpaper-sidebar-active-bg": preferLightText
      ? "rgba(255, 255, 255, 0.13)"
      : "rgba(255, 255, 255, 0.58)",
    "--ds-wallpaper-glass-rim": preferLightText
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.16), 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 2px 8px -2px rgba(0, 0, 0, 0.24)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.86), 0 0 0 0.5px rgba(15, 20, 26, 0.07), 0 2px 6px -2px rgba(15, 20, 26, 0.06)",
    "--ds-wallpaper-inline-card-bg": preferLightText
      ? rgbaCss(sideRgb, 0.5)
      : "rgba(255, 255, 255, 0.62)",
    "--ds-wallpaper-inline-muted-bg": preferLightText
      ? "rgba(255, 255, 255, 0.08)"
      : "rgba(15, 20, 26, 0.055)",
    "--ds-wallpaper-code-bg": preferLightText
      ? rgbaCss(oklchToRgb(0.155, paneChroma * 0.6, p.hue), 0.64)
      : "rgba(246, 248, 251, 0.68)",
    "--ds-wallpaper-floating-btn-bg": preferLightText
      ? rgbaCss(compRgb, 0.78)
      : "rgba(252, 253, 255, 0.82)",
    "--ds-app-shell-surface": "transparent",
    "--ds-sidebar-surface": rgbaCss(sideRgb, sideAlpha),
    "--ds-sidebar-shadow": preferLightText
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.15), 0 0 0 0.5px rgba(255, 255, 255, 0.08)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.80), 0 0 0 0.5px rgba(15, 20, 26, 0.07)",
    "--ds-elevation-100": preferLightText
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.14), 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 2px 8px rgba(0, 0, 0, 0.22)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.78), 0 0 0 0.5px rgba(15, 20, 26, 0.07), 0 1px 4px rgba(0, 0, 0, 0.06)",
    "--ds-workbench-right-surface": rgbaCss(workbenchRgb, clamp(sideAlpha + 0.12, 0.38, 0.86)),
    "--ds-tab-band-bg": isDark ? "rgba(0, 0, 0, 0.18)" : "rgba(255, 255, 255, 0.18)",
    "--ds-tab-band-text": titlebarPreferLight
      ? "rgba(242, 246, 250, 0.8)"
      : "rgba(22, 26, 30, 0.76)",
    "--ds-chat-composer-surface": isDark ? rgbaCss(compRgb, 0.58) : "rgba(252, 253, 255, 0.7)",
    "--ds-chat-composer-shadow": isDark
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.18), 0 0 0 0.5px rgba(255, 255, 255, 0.09), 0 8px 28px -6px rgba(0, 0, 0, 0.38)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.90), 0 0 0 0.5px rgba(15, 20, 26, 0.08), 0 8px 24px -6px rgba(15, 20, 26, 0.10)",
    "--ds-chat-composer-shadow-focus": isDark
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.24), 0 0 0 0.5px rgba(255, 255, 255, 0.16), 0 10px 32px -6px rgba(0, 0, 0, 0.46)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.94), 0 0 0 0.5px rgba(15, 20, 26, 0.15), 0 10px 28px -6px rgba(15, 20, 26, 0.13)",
    "--ds-user-bubble-surface": rgbaCss(
      userBubbleRgb,
      isDark ? clamp(islandAlpha - 0.08, 0.56, 0.78) : clamp(islandAlpha, 0.68, 0.86),
    ),
    "--ds-user-bubble-shadow": isDark
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.16), 0 0 0 0.5px rgba(255, 255, 255, 0.07), 0 4px 14px -4px rgba(0, 0, 0, 0.24)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.88), 0 0 0 0.5px rgba(15, 20, 26, 0.06), 0 3px 10px -3px rgba(15, 20, 26, 0.06)",
    "--ds-assistant-bubble-surface": isDark
      ? rgbaCss(paneRgb, islandAlpha)
      : rgbaCss([251, 252, 254], clamp(islandAlpha + 0.04, 0.72, 0.88)),
    "--ds-assistant-bubble-shadow": isDark
      ? "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.14), 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 6px 20px -4px rgba(0, 0, 0, 0.28)"
      : "inset 0 0.5px 0.5px rgba(255, 255, 255, 0.88), 0 0 0 0.5px rgba(0, 0, 0, 0.07), 0 6px 20px -4px rgba(0, 0, 0, 0.07)",
    "--background": isDark ? s100Hex : s400Hex,
    "--foreground": bodyTextHex,
    "--card": isDark ? s200Hex : s100Hex,
    "--card-foreground": bodyTextHex,
    "--popover": popoverHex,
    "--popover-foreground": bodyTextHex,
    "--secondary": s300Hex,
    "--secondary-foreground": bodyTextHex,
    "--muted": s300Hex,
    "--muted-foreground": mutedTextHex,
    "--border": preferLightText ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 20, 26, 0.1)",
    "--input": preferLightText ? "rgba(255, 255, 255, 0.11)" : "rgba(15, 20, 26, 0.1)",
    "--divider": preferLightText ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 20, 26, 0.07)",
    "--ds-divider": preferLightText ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 20, 26, 0.07)",
    "--sidebar": solidSideHex,
    "--sidebar-foreground": bodyTextHex,
    "--sidebar-accent": preferLightText ? "rgba(255, 255, 255, 0.09)" : "rgba(15, 20, 26, 0.065)",
    "--sidebar-accent-foreground": bodyTextHex,
    "--sidebar-border": preferLightText ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 20, 26, 0.07)",
    "--ds-surface-100": s100Hex,
    "--ds-surface-200": s200Hex,
    "--ds-surface-300": s300Hex,
    "--ds-surface-400": s400Hex,
    "--ds-surface-elevated": isDark ? s400Hex : s100Hex,
    "--ds-surface-input": isDark ? s300Hex : s100Hex,
    "--ds-menu-bg": menuHex,
    "--ds-text-primary": bodyTextHex,
    "--ds-text-secondary": rgbaCss(bodyTextRgb, preferLightText ? 0.74 : 0.68),
    "--ds-text-tertiary": rgbaCss(bodyTextRgb, preferLightText ? 0.54 : 0.5),
    "--ds-icon": iconHex,
    "--ds-titlebar-text": titlebarPreferLight
      ? "rgba(246, 249, 251, 0.94)"
      : "rgba(22, 26, 29, 0.9)",
    "--ds-window-controls-text": windowControlsPreferLight
      ? "rgba(246, 249, 251, 0.94)"
      : "rgba(22, 26, 29, 0.9)",
    "--ds-on-surface": preferLightText ? "rgba(255, 255, 255, 0.075)" : "rgba(15, 20, 26, 0.055)",
    "--ds-on-surface-hover": preferLightText
      ? "rgba(255, 255, 255, 0.115)"
      : "rgba(15, 20, 26, 0.085)",
    "--ds-on-surface-active": preferLightText
      ? "rgba(255, 255, 255, 0.155)"
      : "rgba(15, 20, 26, 0.12)",
    "--ds-brand-primary": brandHex,
    "--ds-brand-primary-text": brandTextHex,
    "--ds-action-primary": brandHex,
    "--ds-action-primary-text": brandTextHex,
    "--ds-accent": brandHex,
    "--primary": brandHex,
    "--primary-foreground": brandTextHex,
    "--sidebar-primary": brandHex,
    "--sidebar-primary-foreground": brandTextHex,
    "--ds-switch-thumb-on": brandTextHex,
  };

  if (config.mode === "glass") {
    // ===== 范式 ②「全景琉璃」:全屏保形高透鲜活绸缎底图 + 同源半透琉璃主卡(零附加叠白) =====
    vars["--ds-wallpaper-pane-image"] = "none";
    vars["--ds-wallpaper-hero-cushion"] = "transparent";
    vars["--ds-wallpaper-reading-scrim"] = "transparent";
    vars["--ds-wallpaper-bare-text-shadow"] = preferLightText
      ? "0 1px 4px rgba(0, 0, 0, 0.34)"
      : "none";
    vars["--ds-primary-pane-surface"] = rgbaCss(paneRgb, glassPaneAlpha);
    vars["--ds-active-tab-surface"] = rgbaCss(paneRgb, glassPaneAlpha);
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
    const spread = p.centerSpread ?? Math.min(1, p.centerStd * 2.6);
    const needLightHeroText = isDark ? p.centerLuminance < 0.58 : p.centerLuminance < 0.38;
    const highContrastCenter = spread > 0.3;

    // 同极性 C2 平滑横向轻纱阅读带(两侧边缘 0% 透明留白保持画境通透，绝不泼白漆、绝不给正文套白光晕)
    const veilRgb = isDark ? oklchToRgb(0.14, paneChroma * 0.75, p.hue) : paneRgb;
    const veilPeak = isDark
      ? clamp(glassAlpha * 0.84, 0.24, 0.62)
      : p.globalLuminance < 0.3
        ? clamp(glassAlpha * 1.16, 0.48, 0.76)
        : clamp(glassAlpha * 1.02 + (highContrastCenter ? 0.07 : 0), 0.32, 0.72);
    const sMid1 = rgbaCss(veilRgb, veilPeak * 0.26);
    const sMid2 = rgbaCss(veilRgb, veilPeak * 0.72);
    const sCore = rgbaCss(veilRgb, veilPeak);
    const readingScrim = `linear-gradient(to right, transparent 0%, ${sMid1} 9%, ${sMid2} 18%, ${sCore} 26%, ${sCore} 74%, ${sMid2} 82%, ${sMid1} 91%, transparent 100%)`;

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
      ? "0 1px 4px rgba(0, 0, 0, 0.42)"
      : "none";
    vars["--ds-primary-pane-surface"] = "transparent";
    vars["--ds-active-tab-surface"] = rgbaCss(paneRgb, clamp(sideAlpha + 0.1, 0.34, 0.76));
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
      : "rgba(250, 251, 253, 0.72)";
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

let cachedCanvasFilterSupport: boolean | null = null;

function supportsCanvas2dFilter(): boolean {
  if (cachedCanvasFilterSupport !== null) return cachedCanvasFilterSupport;
  if (typeof document === "undefined") return false;
  try {
    const probe = document.createElement("canvas");
    probe.width = 5;
    probe.height = 1;
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (!ctx || typeof ctx.filter !== "string") {
      cachedCanvasFilterSupport = false;
      return false;
    }
    ctx.filter = "blur(1px)";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(2, 0, 1, 1);
    const neighborAlpha = ctx.getImageData(1, 0, 1, 1).data[3] ?? 0;
    probe.width = 0;
    probe.height = 0;
    cachedCanvasFilterSupport = neighborAlpha > 0;
    return cachedCanvasFilterSupport;
  } catch {
    cachedCanvasFilterSupport = false;
    return false;
  }
}

/**
 * 纯类型化数组实现的 3 遍可分离滑动窗口盒式模糊 + 饱和度补偿：
 * 在不支持 `CanvasRenderingContext2D.filter` 的 Linux WebKitGTK 构建上提供等价的近似高斯平滑与色彩鲜活度。
 */
export function applySoftwareBlurAndSaturate(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  saturate: number,
): void {
  if (width <= 0 || height <= 0) return;
  const r = Math.max(1, Math.round(radius));
  const total = width * height;
  const src = new Float32Array(total * 3);
  const tmp = new Float32Array(total * 3);

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const s = i * 3;
    src[s] = pixels[p]!;
    src[s + 1] = pixels[p + 1]!;
    src[s + 2] = pixels[p + 2]!;
  }

  const invWindow = 1 / (r * 2 + 1);
  for (let pass = 0; pass < 3; pass++) {
    // 水平滑动均值
    for (let y = 0; y < height; y++) {
      const rowOffset = y * width;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      for (let k = -r; k <= r; k++) {
        const cx = Math.max(0, Math.min(width - 1, k));
        const idx = (rowOffset + cx) * 3;
        sumR += src[idx]!;
        sumG += src[idx + 1]!;
        sumB += src[idx + 2]!;
      }
      for (let x = 0; x < width; x++) {
        const outIdx = (rowOffset + x) * 3;
        tmp[outIdx] = sumR * invWindow;
        tmp[outIdx + 1] = sumG * invWindow;
        tmp[outIdx + 2] = sumB * invWindow;
        const leftIdx = (rowOffset + Math.max(0, x - r)) * 3;
        const rightIdx = (rowOffset + Math.min(width - 1, x + r + 1)) * 3;
        sumR += src[rightIdx]! - src[leftIdx]!;
        sumG += src[rightIdx + 1]! - src[leftIdx + 1]!;
        sumB += src[rightIdx + 2]! - src[leftIdx + 2]!;
      }
    }

    // 垂直滑动均值
    for (let x = 0; x < width; x++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      for (let k = -r; k <= r; k++) {
        const cy = Math.max(0, Math.min(height - 1, k));
        const idx = (cy * width + x) * 3;
        sumR += tmp[idx]!;
        sumG += tmp[idx + 1]!;
        sumB += tmp[idx + 2]!;
      }
      for (let y = 0; y < height; y++) {
        const outIdx = (y * width + x) * 3;
        src[outIdx] = sumR * invWindow;
        src[outIdx + 1] = sumG * invWindow;
        src[outIdx + 2] = sumB * invWindow;
        const topIdx = (Math.max(0, y - r) * width + x) * 3;
        const bottomIdx = (Math.min(height - 1, y + r + 1) * width + x) * 3;
        sumR += tmp[bottomIdx]! - tmp[topIdx]!;
        sumG += tmp[bottomIdx + 1]! - tmp[topIdx + 1]!;
        sumB += tmp[bottomIdx + 2]! - tmp[topIdx + 2]!;
      }
    }
  }

  for (let i = 0; i < total; i++) {
    const s = i * 3;
    const p = i * 4;
    const cr = src[s]!;
    const cg = src[s + 1]!;
    const cb = src[s + 2]!;
    const luma = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    pixels[p] = clamp(Math.round(luma + (cr - luma) * saturate), 0, 255);
    pixels[p + 1] = clamp(Math.round(luma + (cg - luma) * saturate), 0, 255);
    pixels[p + 2] = clamp(Math.round(luma + (cb - luma) * saturate), 0, 255);
    pixels[p + 3] = 255;
  }
}

/** 上传时一次性离线烘焙:48x48 3D 体素聚类取色 + <=2560px 高清原图 + 960p 鲜活保形绸缎折射层。 */
export async function bakeAndUploadWallpaper(
  file: File,
  previous?: Partial<
    Pick<
      WallpaperSetting,
      "schemaVersion" | "mode" | "tintStrength" | "cardOpacity" | "autoThemeSync"
    >
  >,
  signal?: AbortSignal,
): Promise<WallpaperSetting> {
  signal?.throwIfAborted();
  const decoded = await decodeBrowserImage(file);
  try {
    signal?.throwIfAborted();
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
    signal?.throwIfAborted();

    // 3. 960p 保形鲜活绸缎折射层(blur(11px) saturate(1.32),保留流光与剪影轮廓并补偿饱和度)
    const blurScale = Math.min(1, BLUR_MAX_SIDE / Math.max(1, decoded.width, decoded.height));
    const blurW = Math.max(64, Math.round(decoded.width * blurScale));
    const blurH = Math.max(64, Math.round(decoded.height * blurScale));
    const blurCanvas = document.createElement("canvas");
    blurCanvas.width = blurW;
    blurCanvas.height = blurH;
    const useNativeFilter = supportsCanvas2dFilter();
    const blurCtx = blurCanvas.getContext(
      "2d",
      useNativeFilter ? undefined : { willReadFrequently: true },
    );
    if (!blurCtx) throw new Error("Canvas 2D context unavailable");
    blurCtx.imageSmoothingEnabled = true;
    blurCtx.imageSmoothingQuality = "high";
    if (useNativeFilter) {
      blurCtx.filter = `blur(${BLUR_RADIUS_PX}px) saturate(${BLUR_SATURATE})`;
      blurCtx.drawImage(
        decoded.source,
        -BLUR_OVERSCAN_PX,
        -BLUR_OVERSCAN_PX,
        blurW + BLUR_OVERSCAN_PX * 2,
        blurH + BLUR_OVERSCAN_PX * 2,
      );
      blurCtx.filter = "none";
    } else {
      blurCtx.drawImage(decoded.source, 0, 0, blurW, blurH);
      const imgData = blurCtx.getImageData(0, 0, blurW, blurH);
      applySoftwareBlurAndSaturate(imgData.data, blurW, blurH, BLUR_RADIUS_PX, BLUR_SATURATE);
      blurCtx.putImageData(imgData, 0, 0);
    }
    const blurBlob = await canvasToBlob(blurCanvas, "image/jpeg", 0.86);
    blurCanvas.width = 0;
    blurCanvas.height = 0;
    signal?.throwIfAborted();

    const form = new FormData();
    form.append("sharp", new File([sharpBlob], `wallpaper-sharp.${sharpExt}`, { type: sharpBlob.type }));
    form.append("blurred", new File([blurBlob], "wallpaper-blur.jpg", { type: "image/jpeg" }));

    const uploaded = await api.postMultipart<{ id: string; sharpFile: string; blurFile: string }>(
      "wallpapers",
      form,
      signal ? { signal } : undefined,
    );
    signal?.throwIfAborted();

    const cleanName = file.name.replace(/\.[^.]+$/, "").trim() || "Wallpaper";
    const isV3Prev = previous?.schemaVersion === WALLPAPER_SCHEMA_VERSION;

    return {
      schemaVersion: WALLPAPER_SCHEMA_VERSION,
      id: uploaded.id,
      name: cleanName,
      enabled: true,
      mode: previous?.mode === "glass" ? "glass" : "pane",
      sharpFile: uploaded.sharpFile,
      blurFile: uploaded.blurFile,
      tintStrength: isV3Prev
        ? (previous.tintStrength ?? DEFAULT_WALLPAPER_TINT_STRENGTH)
        : DEFAULT_WALLPAPER_TINT_STRENGTH,
      cardOpacity: isV3Prev
        ? (previous.cardOpacity ?? DEFAULT_WALLPAPER_CARD_OPACITY)
        : DEFAULT_WALLPAPER_CARD_OPACITY,
      autoThemeSync: isV3Prev ? (previous.autoThemeSync ?? true) : true,
      palette,
    };
  } finally {
    decoded.cleanup();
  }
}

export async function clearUploadedWallpapers(): Promise<void> {
  await api.delete("wallpapers");
}
