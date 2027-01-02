import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import i18n from "~/i18n";
import { useIsomorphicLayoutEffect } from "~/hooks/use-isomorphic-layout-effect";
import {
  CUSTOM_THEME_STYLE_ID,
  patchPrepaintSnapshot,
  PREPAINT_THEME_STORAGE_KEY,
  readPrepaintResolvedTheme,
  readPrepaintSnapshot,
} from "~/lib/prepaint";
import { persistDisplayPatchSilent } from "~/lib/settings-patch";
import {
  applyWallpaperVariablesToRoot,
  clearWallpaperVariablesFromRoot,
  resolveWallpaperEffectiveDark,
  sanitizeWallpaperSetting,
} from "~/lib/wallpaper-engine";
import api from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import type { DisplaySetting, WallpaperMode, WallpaperSetting } from "~/types";

export type ThemeMode = "dark" | "light" | "system";
export type Theme = ThemeMode;

export interface BuiltinColorThemeMeta {
  readonly id: string;
  readonly labelKey: string;
  readonly descKey: string;
  readonly preview: {
    readonly light: { readonly bg: string; readonly accent: string };
    readonly dark: { readonly bg: string; readonly accent: string };
  };
}

// 所有内置精调双模主题的单一目录源:CSS 定义在 app.css(default) 与 styles/color-themes.css。
export const BUILTIN_COLOR_THEME_CATALOG: readonly BuiltinColorThemeMeta[] = [
  {
    id: "default",
    labelKey: "color_default",
    descKey: "color_default_desc",
    preview: {
      light: { bg: "#f5f2eb", accent: "#2d4739" },
      dark: { bg: "#1e211f", accent: "#78ba98" },
    },
  },
  {
    id: "claude",
    labelKey: "color_claude",
    descKey: "color_claude_desc",
    preview: {
      light: { bg: "#f5f3ec", accent: "#d97757" },
      dark: { bg: "#1d1d1b", accent: "#d97757" },
    },
  },
  {
    id: "azure",
    labelKey: "color_azure",
    descKey: "color_azure_desc",
    preview: {
      light: { bg: "#f4f6f9", accent: "#0a64d6" },
      dark: { bg: "#1b1d21", accent: "#3b8eff" },
    },
  },
  {
    id: "ocean",
    labelKey: "color_ocean",
    descKey: "color_ocean_desc",
    preview: {
      light: { bg: "#edf5fa", accent: "#0b6a9e" },
      dark: { bg: "#0e2230", accent: "#7cb8d4" },
    },
  },
  {
    id: "nature",
    labelKey: "color_nature",
    descKey: "color_nature_desc",
    preview: {
      light: { bg: "#f4eee0", accent: "#2d5a27" },
      dark: { bg: "#191f15", accent: "#82b882" },
    },
  },
  {
    id: "dusk",
    labelKey: "color_dusk",
    descKey: "color_dusk_desc",
    preview: {
      light: { bg: "#f1f1ec", accent: "#635e33" },
      dark: { bg: "#161820", accent: "#cfd0a0" },
    },
  },
  {
    id: "elegant",
    labelKey: "color_elegant",
    descKey: "color_elegant_desc",
    preview: {
      light: { bg: "#eff2f6", accent: "#475263" },
      dark: { bg: "#1b212d", accent: "#d4a64d" },
    },
  },
  {
    id: "luxury",
    labelKey: "color_luxury",
    descKey: "color_luxury_desc",
    preview: {
      light: { bg: "#f2f2f2", accent: "#1e1e1e" },
      dark: { bg: "#1b1b1b", accent: "#c9b56a" },
    },
  },
  {
    id: "retro",
    labelKey: "color_retro",
    descKey: "color_retro_desc",
    preview: {
      light: { bg: "#f6efe0", accent: "#9a4a12" },
      dark: { bg: "#1d1917", accent: "#e4bf6a" },
    },
  },
];

export const BUILTIN_COLOR_THEMES: readonly string[] = BUILTIN_COLOR_THEME_CATALOG.map((item) => item.id);

// 已汰换的早期预设平滑映射至最接近的新版双模主题，升级后零断档。
export const LEGACY_BUILTIN_THEME_MAP: Readonly<Record<string, string>> = {
  "claude-plus": "claude",
  vermillion: "claude",
  mono: "luxury",
  "amber-mono": "retro",
  tiesen: "azure",
  vescrow: "ocean",
  "mx-brutalist": "default",
  "t3-chat": "default",
  bubblegum: "default",
};

// colorTheme 是内置主题名(default/claude/mono)或用户主题的 id("user-xxx"),所以用 string。
export type ColorTheme = string;

export type CustomThemeCss = {
  light: string;
  dark: string;
};

// 一条用户自定义主题。id 同时作为 data-theme 的值,CSS 注入时按它做作用域隔离,
// 因此多个自定义主题可以并存、互不污染,切换时只有被选中的那条生效。
export type UserTheme = {
  id: string;
  name: string;
  css: CustomThemeCss;
};

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: ThemeMode;
  defaultColorTheme?: ColorTheme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  colorTheme: ColorTheme;
  setColorTheme: (theme: ColorTheme) => void;
  userThemes: UserTheme[];
  addUserTheme: (data: { name: string; css: CustomThemeCss }) => UserTheme;
  updateUserTheme: (id: string, patch: { name?: string; css?: CustomThemeCss }) => void;
  deleteUserTheme: (id: string) => void;
  wallpaper: WallpaperSetting | null;
  setWallpaper: (next: WallpaperSetting | null) => void;
  previewWallpaperPatch: (patch: Partial<WallpaperSetting>) => void;
  commitWallpaperPatch: (patch: Partial<WallpaperSetting>) => void;
};

const initialState: ThemeProviderState = {
  theme: "system",
  colorTheme: "default",
  userThemes: [],
  setTheme: () => null,
  setColorTheme: () => null,
  addUserTheme: () => ({ id: "", name: "", css: { light: "", dark: "" } }),
  updateUserTheme: () => null,
  deleteUserTheme: () => null,
  wallpaper: null,
  setWallpaper: () => null,
  previewWallpaperPatch: () => null,
  commitWallpaperPatch: () => null,
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);
const ActiveWallpaperModeContext = createContext<WallpaperMode | null>(null);

const COLOR_THEME_STORAGE_SUFFIX = "-color";
const USER_THEMES_STORAGE_SUFFIX = "-user-themes";
const LEGACY_CUSTOM_LIGHT_SUFFIX = "-custom-light";
const LEGACY_CUSTOM_DARK_SUFFIX = "-custom-dark";

let themeSwitchOuterRaf: number | null = null;
let themeSwitchInnerRaf: number | null = null;

/** 换配色的那一帧关掉全部过渡(next-themes 的 disableTransitionOnChange 同法):否则带
 *  transition-colors 的元素(按钮、侧栏行、气泡)各自渐变,其余元素瞬切,新旧配色混在一起。
 *  连续快速切主题时必须先取消上一次未到期的双 rAF,防止前一次恢复定时器在新主题首帧绘制前提前撤掉禁过渡类导致全屏混色闪动。 */
function withTransitionsSuppressed(root: HTMLElement, apply: () => void): void {
  if (themeSwitchOuterRaf !== null) {
    window.cancelAnimationFrame(themeSwitchOuterRaf);
    themeSwitchOuterRaf = null;
  }
  if (themeSwitchInnerRaf !== null) {
    window.cancelAnimationFrame(themeSwitchInnerRaf);
    themeSwitchInnerRaf = null;
  }
  root.classList.add("rk-theme-switching");
  apply();
  const flushTarget = window.document.body ?? root;
  void window.getComputedStyle(flushTarget).backgroundColor;
  // 双 rAF 确保新配色已提交并绘制一帧后再恢复过渡。
  themeSwitchOuterRaf = window.requestAnimationFrame(() => {
    themeSwitchOuterRaf = null;
    themeSwitchInnerRaf = window.requestAnimationFrame(() => {
      themeSwitchInnerRaf = null;
      root.classList.remove("rk-theme-switching");
    });
  });
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "light" || value === "dark" || value === "system";
}

function generateUserThemeId(): string {
  return `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function removeBlacklistedCss(value: string): string {
  return value
    .replace(/@theme\s+inline\s*\{[\s\S]*?\}/g, "")
    .replace(/(^|\n)\s*body\s*\{[\s\S]*?\}/g, "")
    .trim();
}

// 把一段用户 CSS 收进 :root[data-theme="<id>"] / :root.dark[data-theme="<id>"] 作用域下,
// 让它只在对应主题被选中时生效,不污染内置主题或其他用户主题。
function scopeCssForTheme(value: string, dataThemeId: string, mode: "light" | "dark"): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const filtered = removeBlacklistedCss(trimmed);
  if (!filtered) return "";
  const scopeAttr = `[data-theme="${dataThemeId}"]`;

  if (mode === "light") {
    const scoped = filtered.replace(
      /(^|\n)\s*:root(?!\.dark)(?!\[data-theme=)\s*\{/g,
      `$1:root${scopeAttr} {`,
    );
    if (/:root\[data-theme=/.test(scoped)) return scoped;
    return `:root${scopeAttr} {\n${filtered}\n}`;
  }

  const scopedDarkRoot = filtered.replace(
    /(^|\n)\s*:root\.dark(?!\[data-theme=)\s*\{/g,
    `$1:root.dark${scopeAttr} {`,
  );
  const scoped = scopedDarkRoot.replace(
    /(^|\n)\s*\.dark(?![a-zA-Z0-9_-])\s*\{/g,
    `$1:root.dark${scopeAttr} {`,
  );
  if (/:root\.dark\[data-theme=/.test(scoped)) return scoped;
  return `:root.dark${scopeAttr} {\n${filtered}\n}`;
}

// ─── 持久化(专题8:重置/遗忘专项) ───────────────────────────────────────
// 主题的权威存储从 localStorage 迁至后端 settings.displaySetting(PC-only 键,
// 导出安卓时剥离,见 pc-server/backup/android-codec/settings-contracts.ts)。
// 动机:Tauri 窗口的 origin 是 http://localhost:<端口>,localStorage 按 origin 隔离,
// 用户改端口(或首选端口被占、启动时自动顺延)后自定义主题/明暗模式全部"消失"。
// 首帧同步初值来自 settings 镜像(store 初值,见 lib/settings-mirror.ts),权威快照
// 到达后经 store 订阅校正;旧 localStorage 数据由一次性迁移上传后清除。

type ThemePrefs = {
  mode: ThemeMode;
  colorTheme: ColorTheme;
  userThemes: UserTheme[];
  wallpaper: WallpaperSetting | null;
};

function sanitizeUserThemes(raw: unknown): UserTheme[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (item): item is UserTheme =>
      !!item &&
      typeof item.id === "string" &&
      typeof item.name === "string" &&
      typeof item.css === "object" &&
      item.css !== null &&
      typeof item.css.light === "string" &&
      typeof item.css.dark === "string",
  );
}

// 归一化 colorTheme:平滑迁移旧版预设、旧版 "custom"、以及指向不存在用户主题的脏值。
export function resolveColorTheme(stored: unknown, userThemes: UserTheme[], fallback: ColorTheme): ColorTheme {
  if (typeof stored !== "string" || !stored) return fallback;
  // 旧版固定槽 "custom" → 映射到迁移后的第一条用户主题
  if (stored === "custom") return userThemes[0]?.id ?? fallback;
  // 已升级替换的旧版内置主题 → 自动映射到色相最接近的新版主题
  const mappedLegacy = LEGACY_BUILTIN_THEME_MAP[stored];
  if (mappedLegacy) return mappedLegacy;
  // 指向不存在用户主题的脏值
  if (stored.startsWith("user-")) {
    return userThemes.some((u) => u.id === stored) ? stored : fallback;
  }
  return BUILTIN_COLOR_THEMES.includes(stored) ? stored : fallback;
}

/** displaySetting 里存过主题或壁纸(四键任一存在)才返回值;全缺 = 后端尚无记录(触发迁移)。 */
function prefsFromDisplaySetting(
  ds: DisplaySetting | undefined,
  defaults: { mode: ThemeMode; colorTheme: ColorTheme },
): ThemePrefs | null {
  if (!ds) return null;
  if (!("themeMode" in ds) && !("colorTheme" in ds) && !("userThemes" in ds) && !("wallpaper" in ds)) {
    return null;
  }
  const userThemes = sanitizeUserThemes(ds.userThemes) ?? [];
  return {
    mode: isThemeMode(ds.themeMode) ? ds.themeMode : defaults.mode,
    colorTheme: resolveColorTheme(ds.colorTheme, userThemes, defaults.colorTheme),
    userThemes,
    wallpaper: sanitizeWallpaperSetting(ds.wallpaper),
  };
}

// ─── 旧版 localStorage 读取(仅用于首帧兜底与一次性迁移) ─────────────────
function readLegacyUserThemes(storageKey: string): UserTheme[] {
  const raw = localStorage.getItem(`${storageKey}${USER_THEMES_STORAGE_SUFFIX}`);
  if (raw) {
    try {
      const parsed = sanitizeUserThemes(JSON.parse(raw));
      if (parsed) return parsed;
    } catch {
      // fall through to legacy single-slot migration
    }
  }
  // 更旧的单槽 custom 数据 → 一条名为"自定义"的用户主题(读取时映射,不再回写)
  const legacyLight = localStorage.getItem(`${storageKey}${LEGACY_CUSTOM_LIGHT_SUFFIX}`);
  const legacyDark = localStorage.getItem(`${storageKey}${LEGACY_CUSTOM_DARK_SUFFIX}`);
  if ((legacyLight && legacyLight.trim()) || (legacyDark && legacyDark.trim())) {
    return [
      {
        id: generateUserThemeId(),
        name: i18n.t("common:theme.custom"),
        css: { light: legacyLight ?? "", dark: legacyDark ?? "" },
      },
    ];
  }
  return [];
}

function readLegacyPrefs(
  storageKey: string,
  defaults: { mode: ThemeMode; colorTheme: ColorTheme },
): ThemePrefs | null {
  if (typeof localStorage === "undefined") return null;
  const modeRaw = localStorage.getItem(storageKey);
  const colorRaw = localStorage.getItem(`${storageKey}${COLOR_THEME_STORAGE_SUFFIX}`);
  const userThemes = readLegacyUserThemes(storageKey);
  if (!isThemeMode(modeRaw) && !colorRaw && userThemes.length === 0) return null;
  return {
    mode: isThemeMode(modeRaw) ? modeRaw : defaults.mode,
    colorTheme: resolveColorTheme(colorRaw, userThemes, defaults.colorTheme),
    userThemes,
    wallpaper: null,
  };
}

function clearLegacyPrefs(storageKey: string): void {
  for (const key of [
    storageKey,
    `${storageKey}${COLOR_THEME_STORAGE_SUFFIX}`,
    `${storageKey}${USER_THEMES_STORAGE_SUFFIX}`,
    `${storageKey}${LEGACY_CUSTOM_LIGHT_SUFFIX}`,
    `${storageKey}${LEGACY_CUSTOM_DARK_SUFFIX}`,
  ]) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* 隐私模式等:清不掉只是下次迁移多跑一次 GET,无害 */
    }
  }
}

/** 乐观更新 store(共享 displaySetting 串行合并队列与字段代际守卫)并 POST 后端;失败静默——
 *  本地已生效,下次改动或权威快照到达后自然校正。返回 POST 是否成功:常规交互路径不关心,
 *  一次性迁移路径(A3)必须确认后端落盘才能清 localStorage 旧键。 */
async function persistDisplayPatch(patch: Partial<DisplaySetting>): Promise<boolean> {
  return persistDisplayPatchSilent(patch);
}

function buildScopedUserThemeBlock(ut: UserTheme): string {
  const light = scopeCssForTheme(ut.css.light, ut.id, "light");
  const dark = scopeCssForTheme(ut.css.dark, ut.id, "dark");
  return [light, dark].filter(Boolean).join("\n\n");
}

function readPrepaintThemeFallback(defaults: {
  mode: ThemeMode;
  colorTheme: ColorTheme;
}): ThemePrefs | null {
  const prepaintSnap = readPrepaintSnapshot();
  const prepaintMode = readPrepaintResolvedTheme();
  const prepaintColor = prepaintSnap?.colorTheme;
  const hasPrepaintCustomCss = Boolean(prepaintSnap?.customThemeCss?.trim());
  if (!prepaintMode && !prepaintColor) return null;
  const resolvedColor =
    typeof prepaintColor === "string" &&
    prepaintColor.startsWith("user-") &&
    hasPrepaintCustomCss
      ? prepaintColor
      : resolveColorTheme(prepaintColor, [], defaults.colorTheme);
  return {
    mode: prepaintMode ?? defaults.mode,
    colorTheme: resolvedColor,
    userThemes: [],
    wallpaper: null,
  };
}

export function ThemeProvider({
  children,
  defaultTheme = "system",
  defaultColorTheme = "default",
  storageKey = "vite-ui-theme",
  ...props
}: ThemeProviderProps) {
  // 首帧解析顺序:settings 镜像(上次会话的权威值) → 旧版 localStorage → origin-relay 预绘制快照 → 内置默认。
  const [prefs, setPrefs] = useState<ThemePrefs>(() => {
    const defaults = { mode: defaultTheme, colorTheme: defaultColorTheme };
    return (
      prefsFromDisplaySetting(useSettingsStore.getState().settings?.displaySetting, defaults) ??
      readLegacyPrefs(storageKey, defaults) ??
      readPrepaintThemeFallback(defaults) ?? { ...defaults, userThemes: [], wallpaper: null }
    );
  });
  const { mode: theme, colorTheme, userThemes, wallpaper } = prefs;
  const wallpaperRef = useRef<WallpaperSetting | null>(wallpaper);
  wallpaperRef.current = wallpaper;
  // 滑杆连续拖拽实时预览窗口内屏蔽在途旧 SSE 快照对 wallpaper 的回弹覆盖;松手 commit 时立即归零解封。
  const wallpaperPreviewGuardUntilRef = useRef(0);
  const userMutatedThemeRef = useRef(false);

  // 权威快照(或其他窗口/备份热恢复的改动)到达 → 绘制前同步跟随。
  // 当后端权威 displaySetting 已到达但未携带任何主题/壁纸可选键(例如恢复出厂默认或导入 Android 备份)时,
  // 只要不存在待迁移的旧版 localStorage 主题键,即权威收敛回默认主题/无壁纸态,杜绝旧自定义主题或暗色状态残留分裂。
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const hasAuthoritativeTheme =
    displaySetting !== undefined ||
    readLegacyPrefs(storageKey, { mode: defaultTheme, colorTheme: defaultColorTheme }) !== null;
  useIsomorphicLayoutEffect(() => {
    if (displaySetting === undefined) return;
    const defaults = { mode: defaultTheme, colorTheme: defaultColorTheme };
    const fromDisplay = prefsFromDisplaySetting(displaySetting, defaults);
    if (!fromDisplay && readLegacyPrefs(storageKey, defaults) !== null) {
      return;
    }
    const next: ThemePrefs = fromDisplay ?? {
      ...defaults,
      userThemes: [],
      wallpaper: null,
    };
    const preserveLiveWallpaper = Date.now() < wallpaperPreviewGuardUntilRef.current;
    setPrefs((prev) => {
      const effectiveWallpaper = preserveLiveWallpaper ? prev.wallpaper : next.wallpaper;
      return prev.mode === next.mode &&
        prev.colorTheme === next.colorTheme &&
        JSON.stringify(prev.userThemes) === JSON.stringify(next.userThemes) &&
        JSON.stringify(prev.wallpaper) === JSON.stringify(effectiveWallpaper)
        ? prev
        : { ...next, wallpaper: effectiveWallpaper };
    });
  }, [displaySetting, defaultTheme, defaultColorTheme, storageKey]);

  // 一次性迁移:旧版数据还躺在本 origin 的 localStorage 里 → 若后端尚无主题记录,
  // 上传旧值;随后清掉旧键(后端已有记录时同样清,权威以后端为准)。
  // 以直接 GET 的服务端值为判断依据,不信 store 初值(可能是陈旧镜像)。
  useEffect(() => {
    const legacy = readLegacyPrefs(storageKey, { mode: defaultTheme, colorTheme: defaultColorTheme });
    if (!legacy) return;
    let cancelled = false;
    void (async () => {
      try {
        const fresh = await api.get<{ displaySetting?: DisplaySetting }>("settings");
        if (cancelled) return;
        // 按键逐个补传:用户可能在迁移完成前已改过某一项(后端只有那一个键),
        // 整体判断会漏传其余旧值(如自定义主题列表)却清掉旧键 → 数据丢失。
        const ds = fresh.displaySetting ?? ({} as DisplaySetting);
        // D14(复查):GET 在途窗口内用户可能已改过某键(persistDisplayPatch 会先乐观写
        // store 镜像)——陈旧 GET 快照看不到它,若仍按旧值补传会把用户刚设的值覆盖回去。
        // 以"后端快照或本地镜像任一已有该键"为准,只补两边都没有的键。
        const mirror = useSettingsStore.getState().settings?.displaySetting ?? ({} as DisplaySetting);
        const has = (key: keyof DisplaySetting) => key in ds || key in mirror;
        const patch: Partial<DisplaySetting> = {};
        if (!has("themeMode")) patch.themeMode = legacy.mode;
        if (!has("colorTheme")) patch.colorTheme = legacy.colorTheme;
        if (!has("userThemes")) patch.userThemes = legacy.userThemes;
        // A3(专题8复查):旧键是补传失败时的唯一重试源——必须等 POST 确认后端已落盘
        // 才能清除。此前 fire-and-forget 即清,GET 成功但 POST 失败的窄窗口会让
        // 自定义主题永久丢失(本地镜像随后被无主题键的权威快照重写)。
        if (Object.keys(patch).length > 0) {
          const persisted = await persistDisplayPatch(patch);
          if (!persisted || cancelled) return; // 旧键保留,下次启动重试迁移
        }
        // 首帧初值已按"镜像 → 旧 localStorage"解析,这里无需再 setPrefs;
        // 后端已有的键以快照跟随效果器为准。
        clearLegacyPrefs(storageKey);
      } catch {
        /* 网络/后端未就绪:旧键保留,下次启动重试迁移 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storageKey, defaultTheme, defaultColorTheme]);

  // 把所有用户主题的 CSS 同时注入到同一个 <style>:每条按自己的 data-theme 作用域隔离,
  // 只有当前 colorTheme 匹配的那条才真正生效,切换主题零延迟、无需重新注入。
  // 置于 data-theme / 明暗类同步之前且统一走 useLayoutEffect(浏览器绘制前同步生效),
  // 消除 React 选中勾已切到新主题、但 <html data-theme> 滞后一帧才变色造成的桌面 WebView 双帧闪烁。
  useIsomorphicLayoutEffect(() => {
    const blocks = userThemes.map(buildScopedUserThemeBlock).filter(Boolean).join("\n\n");

    const existing = document.getElementById(CUSTOM_THEME_STYLE_ID);

    if (!blocks) {
      // 端口接力/无镜像冷启动期间(权威 settings 尚未到达),保留 <head> 预绘制注入的当前自定义主题样式表,
      // 避免先把 #rikkahub-custom-theme 删掉再等 SSE 补回造成闪烁。
      if (
        !hasAuthoritativeTheme &&
        !userMutatedThemeRef.current &&
        colorTheme.startsWith("user-")
      ) {
        return;
      }
      existing?.remove();
      return;
    }

    const styleElement = existing ?? document.createElement("style");
    styleElement.id = CUSTOM_THEME_STYLE_ID;
    if (styleElement.textContent !== blocks) {
      styleElement.textContent = blocks;
    }

    if (!existing || existing !== document.head.lastElementChild) {
      // 水合完成后将 <head> 首部预绘制样式表归位至 <head> 末尾(置于所有编译样式表之后),
      // 保证首次创建会话与重启预绘制会话在任意同特异度自定义选择器下拥有完全一致的 CSS 层叠顺序。
      document.head.appendChild(styleElement);
    }
  }, [userThemes, hasAuthoritativeTheme, colorTheme]);

  useIsomorphicLayoutEffect(() => {
    const root = window.document.documentElement;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

    const applyModeAndWallpaper = (mode: ThemeMode) => {
      const baseDark = mode === "system" ? mediaQuery.matches : mode === "dark";
      const activeWallpaper = wallpaper?.enabled ? wallpaper : null;
      const effectiveDark = activeWallpaper
        ? resolveWallpaperEffectiveDark(activeWallpaper, baseDark)
        : baseDark;
      const resolved = effectiveDark ? "dark" : "light";
      const classChanged = !root.classList.contains(resolved);
      const modeChanged = (root.dataset.wallpaperMode ?? null) !== (activeWallpaper?.mode ?? null);

      const syncDom = () => {
        if (activeWallpaper) {
          applyWallpaperVariablesToRoot(root, activeWallpaper, baseDark);
        } else {
          clearWallpaperVariablesFromRoot(root);
        }
        if (classChanged) {
          root.classList.remove("light", "dark");
          root.classList.add(resolved);
        }
        if (root.style.colorScheme !== resolved) {
          root.style.colorScheme = resolved;
        }
      };

      if (classChanged || modeChanged) {
        withTransitionsSuppressed(root, syncDom);
      } else {
        syncDom();
      }

      // 【预绘制·写侧】仅在拿到权威设置(或用户显式切换)后把解析后的明暗值持久化,
      // 避免无镜像过渡态反覆写预绘制快照。
      if (hasAuthoritativeTheme || userMutatedThemeRef.current) {
        try {
          localStorage.setItem(PREPAINT_THEME_STORAGE_KEY, resolved);
        } catch {
          /* 配额/隐私模式:缺失仅退化为旧行为(首帧 light) */
        }
      }
    };

    applyModeAndWallpaper(theme);

    if (theme !== "system") {
      return;
    }

    const onSystemThemeChange = () => {
      applyModeAndWallpaper("system");
    };

    mediaQuery.addEventListener("change", onSystemThemeChange);

    return () => {
      mediaQuery.removeEventListener("change", onSystemThemeChange);
    };
  }, [theme, wallpaper, hasAuthoritativeTheme]);

  useIsomorphicLayoutEffect(() => {
    const root = window.document.documentElement;
    if (hasAuthoritativeTheme || userMutatedThemeRef.current) {
      const activeUserTheme = colorTheme.startsWith("user-")
        ? (userThemes.find((ut) => ut.id === colorTheme) ?? null)
        : null;
      const customThemeCss = activeUserTheme
        ? buildScopedUserThemeBlock(activeUserTheme) || null
        : null;
      patchPrepaintSnapshot({ colorTheme, customThemeCss });
    }
    if (root.dataset.theme === colorTheme) return;
    withTransitionsSuppressed(root, () => {
      root.dataset.theme = colorTheme;
    });
  }, [colorTheme, userThemes, hasAuthoritativeTheme]);

  const setTheme = useCallback((next: ThemeMode) => {
    userMutatedThemeRef.current = true;
    const currentWallpaper = wallpaperRef.current;
    if (next !== "system" && currentWallpaper?.enabled && currentWallpaper.autoThemeSync) {
      const updatedWallpaper = sanitizeWallpaperSetting({
        ...currentWallpaper,
        autoThemeSync: false,
      });
      wallpaperPreviewGuardUntilRef.current = 0;
      wallpaperRef.current = updatedWallpaper;
      setPrefs((prev) => ({ ...prev, mode: next, wallpaper: updatedWallpaper }));
      void persistDisplayPatch({ themeMode: next, wallpaper: updatedWallpaper });
      return;
    }
    setPrefs((prev) => ({ ...prev, mode: next }));
    void persistDisplayPatch({ themeMode: next });
  }, []);

  const setColorTheme = useCallback((next: ColorTheme) => {
    userMutatedThemeRef.current = true;
    setPrefs((prev) => ({ ...prev, colorTheme: next }));
    void persistDisplayPatch({ colorTheme: next });
  }, []);

  const addUserTheme = useCallback(
    ({ name, css }: { name: string; css: CustomThemeCss }): UserTheme => {
      userMutatedThemeRef.current = true;
      const created: UserTheme = {
        id: generateUserThemeId(),
        name: name.trim() || i18n.t("common:theme.unnamed"),
        css,
      };
      const next = [...userThemes, created];
      setPrefs((prev) => ({ ...prev, userThemes: next }));
      void persistDisplayPatch({ userThemes: next });
      return created;
    },
    [userThemes],
  );

  const updateUserTheme = useCallback(
    (id: string, patch: { name?: string; css?: CustomThemeCss }) => {
      userMutatedThemeRef.current = true;
      const next = userThemes.map((u) =>
        u.id === id
          ? {
              ...u,
              ...patch,
              name: patch.name !== undefined ? patch.name.trim() || u.name : u.name,
            }
          : u,
      );
      setPrefs((prev) => ({ ...prev, userThemes: next }));
      void persistDisplayPatch({ userThemes: next });
    },
    [userThemes],
  );

  const deleteUserTheme = useCallback(
    (id: string) => {
      userMutatedThemeRef.current = true;
      const next = userThemes.filter((u) => u.id !== id);
      const patch: Partial<DisplaySetting> = { userThemes: next };
      // 删的恰好是当前主题 → 回退到默认,避免界面卡在一个已无 CSS 的作用域上
      const nextColor = colorTheme === id ? "default" : colorTheme;
      if (nextColor !== colorTheme) patch.colorTheme = nextColor;
      setPrefs((prev) => ({ ...prev, userThemes: next, colorTheme: nextColor }));
      void persistDisplayPatch(patch);
    },
    [userThemes, colorTheme],
  );

  const setWallpaper = useCallback((next: WallpaperSetting | null) => {
    userMutatedThemeRef.current = true;
    const sanitized = next ? sanitizeWallpaperSetting(next) : null;
    wallpaperPreviewGuardUntilRef.current = 0;
    wallpaperRef.current = sanitized;
    setPrefs((prev) => ({ ...prev, wallpaper: sanitized }));
    void persistDisplayPatch({ wallpaper: sanitized });
  }, []);

  const previewWallpaperPatch = useCallback((patch: Partial<WallpaperSetting>) => {
    const base = wallpaperRef.current;
    if (!base) return;
    const merged = sanitizeWallpaperSetting({ ...base, ...patch });
    if (!merged) return;
    wallpaperPreviewGuardUntilRef.current = Date.now() + 1_500;
    wallpaperRef.current = merged;
    setPrefs((prev) => ({ ...prev, wallpaper: merged }));
  }, []);

  const commitWallpaperPatch = useCallback((patch: Partial<WallpaperSetting>) => {
    userMutatedThemeRef.current = true;
    const base = wallpaperRef.current;
    if (!base) return;
    const merged = sanitizeWallpaperSetting({ ...base, ...patch });
    if (!merged) return;
    wallpaperPreviewGuardUntilRef.current = 0;
    wallpaperRef.current = merged;
    setPrefs((prev) => ({ ...prev, wallpaper: merged }));
    void persistDisplayPatch({ wallpaper: merged });
  }, []);

  // value 用 useMemo 聚合稳定的 handler,避免 ThemeProvider 内部 state 变化时
  // 重建 value 对象、导致所有 useTheme() 消费者无差别重渲染。
  const value = useMemo<ThemeProviderState>(
    () => ({
      theme,
      setTheme,
      colorTheme,
      setColorTheme,
      userThemes,
      addUserTheme,
      updateUserTheme,
      deleteUserTheme,
      wallpaper,
      setWallpaper,
      previewWallpaperPatch,
      commitWallpaperPatch,
    }),
    [
      theme,
      setTheme,
      colorTheme,
      setColorTheme,
      userThemes,
      addUserTheme,
      updateUserTheme,
      deleteUserTheme,
      wallpaper,
      setWallpaper,
      previewWallpaperPatch,
      commitWallpaperPatch,
    ],
  );

  const activeWallpaperMode: WallpaperMode | null = wallpaper?.enabled ? wallpaper.mode : null;

  return (
    <ThemeProviderContext.Provider {...props} value={value}>
      <ActiveWallpaperModeContext.Provider value={activeWallpaperMode}>
        {children}
      </ActiveWallpaperModeContext.Provider>
    </ThemeProviderContext.Provider>
  );
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);

  if (context === undefined) throw new Error("useTheme must be used within a ThemeProvider");

  return context;
};

/** 仅订阅壁纸激活范式("glass" | "pane" | null):拖动浸染度/透明度滑块时此值不变,主对话路由与虚拟列表零重渲染。 */
export function useActiveWallpaperMode(): WallpaperMode | null {
  return useContext(ActiveWallpaperModeContext);
}

/** 解析当前实际生效的明暗态("light" | "dark")，供主题色卡双色预览圆实时同步。 */
export function useResolvedThemeMode(): "light" | "dark" {
  const { theme, wallpaper } = useTheme();
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    if (theme !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemDark(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [theme]);

  const baseDark = theme === "dark" ? true : theme === "light" ? false : systemDark;
  if (wallpaper?.enabled) {
    return resolveWallpaperEffectiveDark(wallpaper, baseDark) ? "dark" : "light";
  }
  return baseDark ? "dark" : "light";
}

/** 双色偏心预览圆:外圈承载画布底色，内圆偏心展示品牌/强调色，一眼分辨主题性格。 */
export function ThemeSwatchCircle({
  bg,
  accent,
  size = "sm",
  className,
}: {
  bg: string;
  accent: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const outerClass = size === "md" ? "size-8" : "size-4";
  const innerClass = size === "md" ? "size-4 right-0.5 bottom-0.5" : "size-2 right-[1px] bottom-[1px]";
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex shrink-0 overflow-hidden rounded-full ${outerClass}${className ? ` ${className}` : ""}`}
      style={{
        backgroundColor: bg,
        boxShadow: "inset 0 0 0 1px rgba(128, 128, 128, 0.22)",
      }}
    >
      <span
        className={`absolute rounded-full ${innerClass}`}
        style={{ backgroundColor: accent }}
      />
    </span>
  );
}
