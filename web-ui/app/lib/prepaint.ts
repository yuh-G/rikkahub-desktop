// 首帧预绘制快照(单一事实源):在 index.html <head> 样式表与 <body> 解析之前同步重放上次会话
// 算出的最终视觉令牌(根字号缩放、中英分设字体链、内置/自定义 @font-face 规则、宽布局列宽、
// 主题色、自定义主题 CSS 与界面语言),消除冷启动与端口接力(origin-relay)后的字号/字体/布局/主题二次跳变。
//
// 安全与搬运契约:
// - 键名 "rikkahub.prepaint.v1" 与 "rikkahub.prepaint.theme.v1" 已列入服务端
//   pc-server/foundation/origin-relay.ts 的 ORIGIN_RELAY_KEYS 白名单(契约测试锁字面量),
//   绝不可存入任何敏感凭据(API Key 等)。

export const PREPAINT_STORAGE_KEY = "rikkahub.prepaint.v1";
export const PREPAINT_THEME_STORAGE_KEY = "rikkahub.prepaint.theme.v1";
export const FONT_FACES_STYLE_ID = "rikkahub-font-faces";
export const CUSTOM_THEME_STYLE_ID = "rikkahub-custom-theme";

export interface PrepaintSnapshot {
  scale?: number | null;
  uiFont?: string | null;
  chatFont?: string | null;
  chatMaxWidth?: string | null;
  colorTheme?: string | null;
  customThemeCss?: string | null;
  language?: "zh-CN" | "en-US" | null;
  fontFacesCss?: string | null;
}

const PREPAINT_KEY_LIT = JSON.stringify(PREPAINT_STORAGE_KEY);
const PREPAINT_THEME_KEY_LIT = JSON.stringify(PREPAINT_THEME_STORAGE_KEY);
const CUSTOM_THEME_ID_LIT = JSON.stringify(CUSTOM_THEME_STYLE_ID);
const FONT_FACES_ID_LIT = JSON.stringify(FONT_FACES_STYLE_ID);

export const PREPAINT_HEAD_SCRIPT = [
  `try{var p=JSON.parse(localStorage.getItem(${PREPAINT_KEY_LIT}));if(p&&typeof p==="object"){var d=document.documentElement,h=document.head;`,
  'if(typeof p.scale==="number"&&isFinite(p.scale)&&p.scale>0&&p.scale!==1)d.style.setProperty("--rikkahub-ui-scale",String(p.scale));',
  'if(typeof p.uiFont==="string"&&p.uiFont&&p.uiFont!=="inherit")d.style.setProperty("--rikkahub-ui-font",p.uiFont);',
  'if(typeof p.chatFont==="string"&&p.chatFont&&p.chatFont!=="inherit")d.style.setProperty("--rikkahub-chat-font",p.chatFont);',
  'if(typeof p.chatMaxWidth==="string"&&p.chatMaxWidth)d.style.setProperty("--rk-chat-max-width",p.chatMaxWidth);',
  'if(typeof p.colorTheme==="string"&&p.colorTheme)d.dataset.theme=p.colorTheme;',
  'if(typeof p.language==="string"&&(p.language==="zh-CN"||p.language==="en-US"))d.lang=p.language;',
  `if(typeof p.customThemeCss==="string"&&p.customThemeCss&&h){var c=document.getElementById(${CUSTOM_THEME_ID_LIT});if(!c){c=document.createElement("style");c.id=${CUSTOM_THEME_ID_LIT};h.insertBefore(c,h.firstChild)}c.textContent=p.customThemeCss}`,
  `if(typeof p.fontFacesCss==="string"&&p.fontFacesCss&&h){var s=document.getElementById(${FONT_FACES_ID_LIT});if(!s){s=document.createElement("style");s.id=${FONT_FACES_ID_LIT};h.insertBefore(s,h.firstChild)}s.textContent=p.fontFacesCss}`,
  "}}catch(e){}",
].join("");

export const PREPAINT_THEME_HEAD_SCRIPT =
  `try{if(localStorage.getItem(${PREPAINT_THEME_KEY_LIT})==="dark")document.documentElement.classList.add("dark")}catch(e){}`;

let memorySnapshot: PrepaintSnapshot | null = null;

export function readPrepaintSnapshot(): PrepaintSnapshot | null {
  if (memorySnapshot) return memorySnapshot;
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(PREPAINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    memorySnapshot = parsed as PrepaintSnapshot;
    return memorySnapshot;
  } catch {
    return null;
  }
}

/** 增量合并写入预绘制快照:root.tsx / FontFaceInjector / ThemeProvider 分域更新互不覆盖,等值零写盘。 */
export function patchPrepaintSnapshot(patch: Partial<PrepaintSnapshot>): void {
  if (typeof localStorage === "undefined") return;
  const prev = readPrepaintSnapshot();
  if (prev !== null) {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof PrepaintSnapshot>) {
      if (!Object.is(prev[key], patch[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
  }
  const next: PrepaintSnapshot = { ...(prev ?? {}), ...patch };
  memorySnapshot = next;
  try {
    localStorage.setItem(PREPAINT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* 配额/隐私模式:预绘制缓存缺失仅退化为按权威快照渲染 */
  }
}

export function readPrepaintResolvedTheme(): "dark" | "light" | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(PREPAINT_THEME_STORAGE_KEY);
    return raw === "dark" || raw === "light" ? raw : null;
  } catch {
    return null;
  }
}

/** 仅供单测重置模块级缓存。 */
export function resetPrepaintMemoryCacheForTests(): void {
  memorySnapshot = null;
}
