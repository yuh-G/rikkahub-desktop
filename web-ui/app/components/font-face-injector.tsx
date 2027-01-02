import * as React from "react";

import { useBundledFontCatalog } from "~/hooks/use-font-catalog";
import { useIsomorphicLayoutEffect } from "~/hooks/use-isomorphic-layout-effect";
import {
  buildCjkOverrideCss,
  CHAT_CJK_OVERRIDE_FAMILY,
  entryMatches,
  hasExplicitFontSelection,
  UI_CJK_OVERRIDE_FAMILY,
} from "~/lib/font-chain";
import { FONT_FACES_STYLE_ID, patchPrepaintSnapshot } from "~/lib/prepaint";
import { useSettingsStore } from "~/stores/app-store";
import type { FontEntry } from "~/types/font";

// 把 builtin + custom 字体的 @font-face 规则注入 <head>。系统字体不需要(浏览器已能用)。
// 浏览器对 @font-face 懒加载——只有渲染用到字形时才真正下载文件,所以一次全注入不浪费带宽。
// 关键不变式:@font-face 的 font-family 名 === 后端 FontEntry.cssName === family 链首项,
// 三者由后端单点派生;多字重字体(如 HarmonyOS Sans 6 个 ttf)每个字重出一条同 family 不同
// font-weight 的 @font-face,CSS bold/medium 自动命中真字重文件而非浏览器合成假粗体。
//
// 另注入"中文字体覆盖"合成族(原理见 lib/font-chain.ts):为界面/对话当前选定的中文字体
// 各生成一个 unicode-range 限定 CJK 的 @font-face,root.tsx 把它放在 font-family 链首,
// 保证中文字形走中文字体、拉丁字形穿透到英文字体。
export function FontFaceInjector({ onSettled }: { onSettled?: () => void } = {}) {
  const { data, isError } = useBundledFontCatalog();
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const uiCjkValue = String(displaySetting?.uiFontFamilyCjk ?? "");
  const uiCjkCss = String(displaySetting?.uiFontFamilyCjkCss ?? "");
  const chatCjkValue = String(displaySetting?.chatFontFamilyCjk ?? "");
  const chatCjkCss = String(displaySetting?.chatFontFamilyCjkCss ?? "");

  useIsomorphicLayoutEffect(() => {
    if (!data) {
      if (isError) onSettled?.();
      return;
    }
    const entries: FontEntry[] = [...data.builtin, ...data.custom];
    const rules: string[] = [];
    for (const entry of entries) {
      for (const w of entry.weights) {
        const url = `/api/fonts/${entry.source}/${encodeURIComponent(w.fileName)}`;
        const fmt = w.format ? ` format("${w.format}")` : "";
        const styleDecl = w.style === "italic" ? " font-style: italic;" : "";
        rules.push(
          `@font-face { font-family: "${entry.cssName}"; src: url("${url}")${fmt}; font-weight: ${w.weight};${styleDecl} font-display: swap; }`,
        );
      }
    }

    const overrides: Array<[string, string, string]> = [
      [UI_CJK_OVERRIDE_FAMILY, uiCjkValue, uiCjkCss],
      [CHAT_CJK_OVERRIDE_FAMILY, chatCjkValue, chatCjkCss],
    ];
    for (const [family, value, css] of overrides) {
      if (!hasExplicitFontSelection(value, css)) continue;
      const entry = entries.find((e) => entryMatches(e, value)) ?? null;
      const fallbackChain = css.trim() || value.trim().replace(/^system:/i, "");
      const rule = buildCjkOverrideCss(family, entry, fallbackChain);
      if (rule) rules.push(rule);
    }

    const nextCss = rules.join("\n");
    let style = document.getElementById(FONT_FACES_STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement("style");
      style.id = FONT_FACES_STYLE_ID;
      style.textContent = nextCss;
      document.head.appendChild(style);
    } else if (style.textContent !== nextCss) {
      // 等值跳过:避免重复赋值 textContent 让 Chromium 作废并重解析已加载的 @font-face。
      style.textContent = nextCss;
    }
    patchPrepaintSnapshot({ fontFacesCss: nextCss || null });
    onSettled?.();
  }, [data, isError, onSettled, uiCjkValue, uiCjkCss, chatCjkValue, chatCjkCss]);
  return null;
}
