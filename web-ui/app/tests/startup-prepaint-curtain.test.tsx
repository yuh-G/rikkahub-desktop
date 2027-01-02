import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  requiresInjectedFontFaces,
  StartupSplashView,
} from "~/components/startup-splash-curtain";
import {
  CJK_UNICODE_RANGE,
  hasExplicitFontSelection,
  resolveConfiguredBaseFontCss,
} from "~/lib/font-chain";
import {
  CUSTOM_THEME_STYLE_ID,
  FONT_FACES_STYLE_ID,
  patchPrepaintSnapshot,
  PREPAINT_HEAD_SCRIPT,
  PREPAINT_STORAGE_KEY,
  PREPAINT_THEME_HEAD_SCRIPT,
  PREPAINT_THEME_STORAGE_KEY,
  readPrepaintResolvedTheme,
  readPrepaintSnapshot,
  resetPrepaintMemoryCacheForTests,
} from "~/lib/prepaint";

const appDir = resolve(import.meta.dir, "..");

function createMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  let setCalls = 0;
  return {
    get setCalls() {
      return setCalls;
    },
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, val: string) => {
        setCalls += 1;
        map.set(key, val);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      clear: () => map.clear(),
    } as unknown as Storage,
  };
}

function createMockHeadDocument() {
  const props = new Map<string, string>();
  const classes = new Set<string>();
  const styleNodes = new Map<string, { id: string; textContent: string }>();
  const headChildren: Array<{ id: string; textContent: string }> = [
    { id: "existing-first-script", textContent: "" },
  ];
  let insertCount = 0;

  const doc = {
    documentElement: {
      lang: "zh-CN",
      dataset: {} as Record<string, string>,
      style: {
        setProperty: (k: string, v: string) => {
          props.set(k, v);
        },
        getPropertyValue: (k: string) => props.get(k) ?? "",
      },
      classList: {
        add: (cls: string) => {
          classes.add(cls);
        },
        contains: (cls: string) => classes.has(cls),
      },
    },
    head: {
      get firstChild() {
        return headChildren[0] ?? null;
      },
      insertBefore: (
        node: { id: string; textContent: string },
        refNode: { id: string; textContent: string } | null,
      ) => {
        insertCount += 1;
        const idx = refNode ? headChildren.indexOf(refNode) : -1;
        if (idx >= 0) headChildren.splice(idx, 0, node);
        else headChildren.push(node);
        styleNodes.set(node.id, node);
      },
      appendChild: (node: { id: string; textContent: string }) => {
        insertCount += 1;
        headChildren.push(node);
        styleNodes.set(node.id, node);
      },
    },
    getElementById: (id: string) => styleNodes.get(id) ?? null,
    createElement: (_tag: string) => ({ id: "", textContent: "" }),
  };

  return {
    doc,
    props,
    classes,
    styleNodes,
    headChildren,
    getInsertCount: () => insertCount,
  };
}

describe("初启动零跳变预绘制与就绪幕布契约", () => {
  test("PREPAINT_HEAD_SCRIPT 在首帧绘制前同步恢复字号缩放、字体链、@font-face、自定义主题 CSS、宽布局与语言，并插入于 <head> 最前", () => {
    const fontCss =
      '@font-face { font-family: "HarmonyOS Sans"; src: url("/api/fonts/builtin/HarmonyOS_Sans_Regular.ttf") format("truetype"); font-weight: 400; font-display: swap; }';
    const customThemeCss = ':root[data-theme="user-forest"] { --primary: #1f4d3a; }';
    const { storage } = createMockStorage({
      [PREPAINT_STORAGE_KEY]: JSON.stringify({
        scale: 0.9,
        uiFont: '"HarmonyOS Sans", var(--font-sans)',
        chatFont: '"rikkahub-cjk-chat", "Inter Variable", sans-serif',
        chatMaxWidth: "min(100%, 84%)",
        colorTheme: "user-forest",
        customThemeCss,
        language: "en-US",
        fontFacesCss: fontCss,
      }),
      [PREPAINT_THEME_STORAGE_KEY]: "dark",
    });
    const { doc, props, classes, styleNodes, headChildren, getInsertCount } =
      createMockHeadDocument();

    const runPrepaint = new Function("localStorage", "document", PREPAINT_HEAD_SCRIPT);
    const runTheme = new Function("localStorage", "document", PREPAINT_THEME_HEAD_SCRIPT);
    runPrepaint(storage, doc);
    runTheme(storage, doc);

    expect(props.get("--rikkahub-ui-scale")).toBe("0.9");
    expect(props.get("--rikkahub-ui-font")).toBe('"HarmonyOS Sans", var(--font-sans)');
    expect(props.get("--rikkahub-chat-font")).toBe(
      '"rikkahub-cjk-chat", "Inter Variable", sans-serif',
    );
    expect(props.get("--rk-chat-max-width")).toBe("min(100%, 84%)");
    expect(doc.documentElement.dataset.theme).toBe("user-forest");
    expect(doc.documentElement.lang).toBe("en-US");
    expect(classes.has("dark")).toBe(true);
    expect(styleNodes.get(FONT_FACES_STYLE_ID)?.textContent).toBe(fontCss);
    expect(styleNodes.get(CUSTOM_THEME_STYLE_ID)?.textContent).toBe(customThemeCss);
    expect(getInsertCount()).toBe(2);
    // 预绘制 <style> 必须插在 <head> 原首个节点之前，绝不干扰 React 19 单例 <head> 水合游标
    expect(headChildren.indexOf(styleNodes.get(FONT_FACES_STYLE_ID)!)).toBeLessThan(
      headChildren.findIndex((n) => n.id === "existing-first-script"),
    );

    // 幂等重跑不会在 <head> 重复插入节点;损坏 JSON 静默兜底不抛错
    runPrepaint(storage, doc);
    expect(getInsertCount()).toBe(2);
    const broken = createMockStorage({ [PREPAINT_STORAGE_KEY]: "{broken-json" });
    expect(() => runPrepaint(broken.storage, doc)).not.toThrow();
  });

  test("patchPrepaintSnapshot 支持跨组件分域增量合并且等值更新零写盘", () => {
    const prevStorage = globalThis.localStorage;
    const mock = createMockStorage({ [PREPAINT_THEME_STORAGE_KEY]: "dark" });
    globalThis.localStorage = mock.storage;
    resetPrepaintMemoryCacheForTests();
    try {
      patchPrepaintSnapshot({ scale: 0.92, uiFont: "var(--font-sans)" });
      expect(mock.setCalls).toBe(1);

      patchPrepaintSnapshot({ colorTheme: "ocean" });
      expect(mock.setCalls).toBe(2);

      // 等值写入必须跳过 JSON.stringify + localStorage.setItem
      patchPrepaintSnapshot({ scale: 0.92, colorTheme: "ocean" });
      expect(mock.setCalls).toBe(2);

      resetPrepaintMemoryCacheForTests();
      expect(readPrepaintSnapshot()).toEqual({
        scale: 0.92,
        uiFont: "var(--font-sans)",
        colorTheme: "ocean",
      });
      expect(readPrepaintResolvedTheme()).toBe("dark");
    } finally {
      resetPrepaintMemoryCacheForTests();
      if (prevStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        globalThis.localStorage = prevStorage;
      }
    }
  });

  test("StartupSplashView 保持 HydrateFallback 静态双生子一致，并支持水合接力负延迟相位补偿与退场态", () => {
    const baseHtml = renderToStaticMarkup(<StartupSplashView />);
    expect(baseHtml).toContain('id="rikkahub-splash"');
    expect(baseHtml).toContain("animation-delay:0s");
    expect(baseHtml).toContain("animation-delay:0.22s");
    expect(baseHtml).toContain("animation-delay:0.44s");
    expect(baseHtml).not.toContain("data-exiting");

    const relayedHtml = renderToStaticMarkup(
      <StartupSplashView dotDelayOffsetSec={0.5} exiting />,
    );
    expect(relayedHtml).toContain('data-exiting="true"');
    expect(relayedHtml).toContain('aria-hidden="true"');
    expect(relayedHtml).toContain("animation-delay:-0.5s");
    expect(relayedHtml).toContain("animation-delay:-0.28s");
    expect(relayedHtml).toContain("animation-delay:-0.06s");
  });

  test("requiresInjectedFontFaces 与字体链解析严格忽略 __system 占位哨兵，仅在显式配置内置/自定义/CJK 字体时等待注入", () => {
    expect(requiresInjectedFontFaces(undefined)).toBe(false);
    expect(
      requiresInjectedFontFaces({
        uiFontFamily: "",
        chatFontFamily: "   ",
      } as never),
    ).toBe(false);
    expect(
      requiresInjectedFontFaces({
        uiFontFamily: "__system",
        uiFontFamilyCss: "",
        uiFontFamilyCjk: "__system",
        uiFontFamilyCjkCss: "",
        chatFontFamily: "跟随系统",
        chatFontFamilyCjk: "跟随系统",
      } as never),
    ).toBe(false);
    expect(
      requiresInjectedFontFaces({
        uiFontFamily: "builtin:harmonyos-sans",
      } as never),
    ).toBe(true);
    expect(
      requiresInjectedFontFaces({
        chatFontFamilyCjkCss: '"HarmonyOS Sans SC", sans-serif',
      } as never),
    ).toBe(true);

    expect(hasExplicitFontSelection("__system", "")).toBe(false);
    expect(hasExplicitFontSelection("跟随系统", "")).toBe(false);
    expect(hasExplicitFontSelection("system:SimSun", "")).toBe(true);
    expect(resolveConfiguredBaseFontCss(undefined, "__system")).toBe("");
    expect(resolveConfiguredBaseFontCss(undefined, "builtin:harmonyos-sans")).toBe("");
    expect(resolveConfiguredBaseFontCss(undefined, "system:SimSun")).toBe("SimSun");
    expect(resolveConfiguredBaseFontCss("", "__system")).toBe("");
  });

  test("源码架构守卫:root.tsx 汇聚备份热刷新与启动幕布、共享 useIsomorphicLayoutEffect 单源且 ThemeProvider 权威重置零残留", () => {
    const rootSrc = readFileSync(resolve(appDir, "root.tsx"), "utf8");
    const mobileSrc = readFileSync(resolve(appDir, "hooks/use-mobile.ts"), "utf8");
    const injectorSrc = readFileSync(
      resolve(appDir, "components/font-face-injector.tsx"),
      "utf8",
    );
    const themeProviderSrc = readFileSync(
      resolve(appDir, "components/theme-provider.tsx"),
      "utf8",
    );
    const catalogSrc = readFileSync(resolve(appDir, "hooks/use-font-catalog.ts"), "utf8");

    // 1) root.tsx 布局效果器必须在 displaySetting === undefined 时提前退出，保护 <head> 预绘制变量
    expect(rootSrc).toContain("useIsomorphicLayoutEffect(() => {");
    expect(rootSrc).toContain("if (displaySetting === undefined) return;");
    // 2) KaTeX 预热必须排在启动幕布释放(splashReleased)之后，不抢占首屏 document.fonts.ready
    expect(rootSrc).toContain("if (!splashReleased || typeof document === \"undefined\"");
    // 3) useIsMobile 必须复用 useIsDesktop 的同步外部订阅，禁止 useState(undefined) 次帧翻转
    expect(mobileSrc).toContain("return !useIsDesktop();");
    expect(mobileSrc).not.toContain("useState<boolean | undefined>");
    // 4) FontFaceInjector 走 ?includeSystem=0 快路径且 textContent 等值跳过
    expect(injectorSrc).toContain("useBundledFontCatalog");
    expect(injectorSrc).toContain("style.textContent !== nextCss");
    expect(catalogSrc).toContain("fonts/list?includeSystem=0");
    // 5) Layout <html> 挂载即同步 i18n.language 并声明 suppressHydrationWarning 兼容预绘制属性注入
    expect(rootSrc).toContain("suppressHydrationWarning");
    expect(rootSrc).toContain("sync(i18n.language)");
    // 6) root.tsx 必须同时挂载全局 appQueryClient 与 useBackupRestoredSubscription，杜绝合并回退新实例导致备份恢复后字体目录失步
    expect(rootSrc).toContain("<QueryClientProvider client={appQueryClient}>");
    expect(rootSrc).toContain("useBackupRestoredSubscription(navigate)");
    // 7) ThemeProvider 从 lib/prepaint 单源引用 CUSTOM_THEME_STYLE_ID，且无主题键的权威 displaySetting 归位默认主题
    expect(themeProviderSrc).not.toContain('const CUSTOM_THEME_STYLE_ID =');
    expect(themeProviderSrc).toContain("const next: ThemePrefs = fromDisplay ?? {");
  });

  test("同度量本机中文回退族(RikkaHub CJK Fallback)紧随 Noto Sans SC Variable 且 unicode-range 与 font-chain 单源严格一致", () => {
    const fontsCss = readFileSync(resolve(appDir, "fonts.css"), "utf8");
    const appCss = readFileSync(resolve(appDir, "app.css"), "utf8");

    expect(fontsCss).toContain("font-family: 'RikkaHub CJK Fallback';");
    expect(fontsCss).toContain("size-adjust: 95.5%;");
    expect(fontsCss).toContain("ascent-override: 116%;");
    expect(fontsCss).toContain("descent-override: 28.8%;");
    expect(fontsCss).toContain("line-gap-override: 0%;");

    const fallbackRule =
      fontsCss.match(/@font-face\s*\{[^}]*font-family:\s*'RikkaHub CJK Fallback'[^}]*\}/s)?.[0] ??
      "";
    const cssRange = fallbackRule
      .match(/unicode-range:\s*([^;]+);/s)?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    expect(cssRange).toBe(CJK_UNICODE_RANGE.replace(/\s+/g, " ").trim());

    const fontSansBlock = appCss.match(/--font-sans:\s*([^;]+);/s)?.[1] ?? "";
    const notoVarIdx = fontSansBlock.indexOf('"Noto Sans SC Variable"');
    const fallbackIdx = fontSansBlock.indexOf('"RikkaHub CJK Fallback"');
    const rawYaHeiIdx = fontSansBlock.indexOf('"Microsoft YaHei UI"');
    expect(notoVarIdx).toBeGreaterThan(-1);
    expect(fallbackIdx).toBeGreaterThan(notoVarIdx);
    expect(rawYaHeiIdx).toBeGreaterThan(fallbackIdx);
  });
});
