import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useNavigate,
} from "react-router";
import * as React from "react";
import i18n from "~/i18n";

import { QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import type { Route } from "./+types/root";
import {
  useSettingsStore,
  useSettingsSubscription,
  useMemorySubscription,
  useAppErrorsSubscription,
  useMcpHealthSubscription,
} from "~/stores";
import { useHotkeys } from "~/hooks/use-hotkeys";
import { useIsomorphicLayoutEffect } from "~/hooks/use-isomorphic-layout-effect";
import "./app.css";
import "./i18n";
import { Toaster } from "./components/ui/sonner";
import { startGitHubStarPromptSync } from "./components/github-star-prompt";
import { ThemeProvider } from "./components/theme-provider";
import { TooltipProvider } from "./components/ui/tooltip";
import { UpdateDialog, type UpdateInfo } from "./components/update-dialog";
import { WebAuthGate } from "./components/web-auth-gate";
import { ExposedBanner } from "./components/exposed-banner";
import { StartupGate } from "./components/startup-gate";
import {
  SPLASH_EXIT_DURATION_MS,
  StartupSplashCurtain,
  StartupSplashView,
} from "./components/startup-splash-curtain";
import { FontFaceInjector } from "./components/font-face-injector";
import { openExternal } from "./lib/external-link";
import { createId } from "./lib/id";
import {
  CHAT_CJK_OVERRIDE_FAMILY,
  composeFontChain,
  hasExplicitFontSelection,
  resolveConfiguredBaseFontCss,
  UI_CJK_OVERRIDE_FAMILY,
} from "./lib/font-chain";
import { MOTION_EASE } from "./lib/motion";
import { toast } from "sonner";
import { GlobalConfirmDialog } from "./components/global-confirm-dialog";
import { SettingsDialog } from "./components/settings/settings-dialog";
import { TitleBarOverlay } from "./components/titlebar-overlay";
import { LinuxWindowResizeHandles } from "./components/window-controls";
import { useAppErrorsStore } from "./stores/app-errors-store";
import { startUsageActivityBeacon } from "./services/usage-activity";
import { TaskCompletionNotificationHost } from "./components/task-completion-notification";
import { followPluginReinstalls } from "./lib/plugins-api";
import {
  patchPrepaintSnapshot,
  PREPAINT_HEAD_SCRIPT,
  PREPAINT_THEME_HEAD_SCRIPT,
} from "./lib/prepaint";
import { persistDisplayPatchSilent } from "./lib/settings-patch";
import { appQueryClient } from "./lib/query-client";
import { useBackupRestoredSubscription } from "./services/backup-refresh";
import api from "~/services/api";
import {
  LEGACY_RELAY_KEYS,
  ORIGIN_RELAY_KEYS,
  RELAY_QUERY_KEY,
  RELAY_SCRIPT_ID,
} from "@server/foundation/origin-relay";
import { resolveChatColumnCssMaxWidth } from "@server/foundation/chat-layout";

// 【origin 接力·导入脚本】见 Layout 里 <head> 首个脚本的注释。内联串在模块装配期拼好:
// 白名单/键名经 JSON.stringify 嵌入,无手拼引号;两个 try 各自兜底(隐私模式下
// localStorage 抛错、非常规 URL),失败只是不导入/URL 留参,页面照常起。
const ORIGIN_RELAY_KEYS_JSON = JSON.stringify([...ORIGIN_RELAY_KEYS, ...LEGACY_RELAY_KEYS]);
const ORIGIN_RELAY_IMPORT_SCRIPT =
  `try{var el=document.getElementById(${JSON.stringify(RELAY_SCRIPT_ID)});if(el){` +
  `var d=JSON.parse(el.textContent||"{}"),k=${ORIGIN_RELAY_KEYS_JSON};` +
  `for(var i=0;i<k.length;i++)if(typeof d[k[i]]==="string")localStorage.setItem(k[i],d[k[i]]);el.remove()}}catch(e){}` +
  `try{var u=new URL(location.href);if(u.searchParams.has(${JSON.stringify(RELAY_QUERY_KEY)})){` +
  `u.searchParams.delete(${JSON.stringify(RELAY_QUERY_KEY)});` +
  `history.replaceState(history.state,"",u.pathname+u.search+u.hash)}}catch(e){}`;

const SPLASH_EXIT_EASE_CSS = `cubic-bezier(${MOTION_EASE.soft.join(",")})`;

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/favicon.ico", type: "image/x-icon", sizes: "any" },
];

export function Layout({ children }: { children: React.ReactNode }) {
  // 7-1:lang 跟随 i18n 当前语言(此前硬编码 "en");首次挂载与后续切换语言均同步 <html lang>
  // (React 19 hydrateRoot 不会改写 HostSingleton <html> 上预渲染的静态 lang="zh-CN",必须挂载即对齐)。
  useIsomorphicLayoutEffect(() => {
    const sync = (lng: string) => {
      if (document.documentElement.lang !== lng) {
        document.documentElement.lang = lng;
      }
    };
    sync(i18n.language);
    i18n.on("languageChanged", sync);
    return () => {
      i18n.off("languageChanged", sync);
    };
  }, []);
  return (
    <html lang={i18n.language} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* 【origin 接力·导入】服务端在 <head> 开头注入过数据块时,同步写回白名单
            localStorage 并删除数据块,再剥掉凭证查询参数。必须是 <head> 第一个脚本——
            下方两段预绘制脚本要读到搬来的值,标签 store 模块初始化时读到的就是旧布局。
            导入是覆盖(用户最后待在旧 origin,旧数据才是最新);无数据块时零操作,
            日常启动恒走空路径。白名单与键名从服务端纯模块 @server 引用,单一来源。 */}
        <script dangerouslySetInnerHTML={{ __html: ORIGIN_RELAY_IMPORT_SCRIPT }} />
        {/* R1-1:Tauri 壳(lib.rs)用此旗标区分"本应用已加载"与"连接失败错误页",
            决定是否需要重导航到 sidecar 实际端口。必须内联在 <head> 里尽早执行。 */}
        <script dangerouslySetInnerHTML={{ __html: "window.__RIKKAHUB_APP__=1" }} />
        {/* 【预绘制·读侧】A 族闪动修复:在样式表与 <body> 解析前同步重放上次会话持久化的
            根字号缩放、中英分设字体链、内置/自定义 @font-face 规则、宽布局列宽、主题色与语言。
            单一来源见 lib/prepaint.ts。 */}
        <script dangerouslySetInnerHTML={{ __html: PREPAINT_HEAD_SCRIPT }} />
        {/* 【预绘制·读侧】明暗模式:重放 ThemeProvider 上次算出的最终明暗值,首帧前挂 .dark。 */}
        <script dangerouslySetInnerHTML={{ __html: PREPAINT_THEME_HEAD_SCRIPT }} />
        {/* 启动加载屏关键 CSS:HydrateFallback(本文件末尾)被 SPA 预渲染进 index.html,
            在 JS 下载/解析完成前就已在 DOM 里,但它此前依赖 app.css 的 Tailwind 类 ——
            CSS 未就绪时就是白屏。这里内联自包含样式(色值取自 app.css 默认主题的
            --background/--foreground/--muted-foreground),让加载屏零依赖、随 HTML 解析
            即刻可见;水合完成后由 StartupSplashCurtain 接棒待首屏字体与排版落稳后平滑揭幕。
            版式:品牌行(Logo + 应用名)居中,加载圆点缀于下方;translateY(-6%) 做光学
            居中——品牌组整体略高于几何中心,与成熟桌面应用启动屏的视觉重心一致。
            对齐(数据驱动,非目测):Logo 原 viewBox 四周各留 ~89 单位空白,HydrateFallback
            处以墨迹边界(getBBox + 描边余量)裁剪 viewBox,SVG 盒即兔子可见边界;实测
            system-ui(Segoe UI) 650 字重下 "RikkaHub" 墨迹高 ≈ 0.82em,故字号 = 兔高/0.82,
            让文字上边线对齐兔耳、下边线对齐兔底。尺寸全用 px:此刻 app.css 未加载,
            rem 会在样式表就绪、根字号缩放生效的瞬间跳档。字体用系统栈,零加载零闪动。 */}
        <style
          dangerouslySetInnerHTML={{
            __html: [
              "#rikkahub-splash{position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:44px;background:#f0ece3;color:#181b19}",
              ".dark #rikkahub-splash{background:#141615;color:#ebedea}",
              "#rikkahub-splash .sp-brand{display:flex;align-items:center;gap:16px;transform:translateY(-6%)}",
              "#rikkahub-splash .sp-brand svg{width:44px;height:48px}",
              '#rikkahub-splash .sp-brand span{font:650 48px/1 system-ui,"Segoe UI",-apple-system,sans-serif;letter-spacing:-.02em}',
              "#rikkahub-splash .sp-dots{display:flex;gap:7px}",
              "#rikkahub-splash .sp-dots i{width:7px;height:7px;border-radius:9999px;background:rgba(24,27,25,.42);animation:rikkahub-splash-pulse 1.6s ease-in-out infinite backwards}",
              ".dark #rikkahub-splash .sp-dots i{background:rgba(235,237,234,.46)}",
              "@keyframes rikkahub-splash-pulse{0%,100%{opacity:.3}40%{opacity:1}}",
              "@media (prefers-reduced-motion:reduce){#rikkahub-splash .sp-dots i{animation-duration:2.4s}}",
              `#rikkahub-splash[data-exiting="true"]{opacity:0;pointer-events:none;transition:opacity ${SPLASH_EXIT_DURATION_MS}ms ${SPLASH_EXIT_EASE_CSS}}`,
              '@media (prefers-reduced-motion:reduce){#rikkahub-splash[data-exiting="true"]{transition:none}}',
            ].join("\n"),
          }}
        />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

// Silent startup update check: queries GitHub once, shows the full download/install dialog
// only when a newer version exists. Errors and "already latest" are swallowed completely.
function SilentUpdateChecker() {
  const [update, setUpdate] = React.useState<UpdateInfo | null>(null);
  const [open, setOpen] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    api
      .get<UpdateInfo>("update/check")
      .then((info) => {
        if (!cancelled && info.isNewer && !info.isSkipped) {
          setUpdate(info);
          setOpen(true);
        }
      })
      .catch(() => {
        /* network error — silently ignore */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 保持组件挂载,让 Dialog 完整播完 180ms 退场动效,不直接 return null 截断关闭过渡。
  if (!update) return null;
  return <UpdateDialog info={update} open={open} onClose={() => setOpen(false)} />;
}

// 专题8:语言上报——乐观写 store(settings 镜像随之落盘)+ POST 后端;等值跳过,
// 保证快照回放触发的 languageChanged 不会回写成环。失败静默,本地已生效。
function persistLanguage(lng: string): void {
  const store = useSettingsStore.getState();
  const current = store.settings;
  if (!current || current.displaySetting?.language === lng) return;
  void persistDisplayPatchSilent({ language: lng });
}

function AppContent() {
  const navigate = useNavigate();
  // 使用时长活动信标(专题6):窗口可见且聚焦时才向后端上报活动,hb 心跳据此
  // 只统计用户实际在用的时间段。详见 services/usage-activity.ts。
  React.useEffect(() => {
    startUsageActivityBeacon();
  }, []);
  // 指针/键盘焦点模态跟踪:鼠标点按时给 <html> 挂 data-pointer-focus 隐去残留焦点环，
  // 用户按下 Tab（或在非文本输入控件上按方向键）进入键盘导航时恢复标准 :focus-visible 焦点轮廓。
  // 严格跳过重复写属性、IME 组合选词以及 <input>/<textarea>/[contenteditable] 内的光标移动方向键，
  // 避免打字移光标时反复修改 <html> 根属性引发整树样式失效。
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    const onPointerDown = () => {
      if (root.dataset.pointerFocus !== "true") {
        root.dataset.pointerFocus = "true";
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || root.dataset.pointerFocus === undefined) return;
      if (event.key === "Tab") {
        delete root.dataset.pointerFocus;
        return;
      }
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight"
      ) {
        const target = event.target;
        if (
          target instanceof Element &&
          target.matches('input, textarea, [contenteditable="true"]')
        ) {
          return;
        }
        delete root.dataset.pointerFocus;
      }
    };
    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, []);
  const [fontFacesSettled, setFontFacesSettled] = React.useState(false);
  const [splashReleased, setSplashReleased] = React.useState(false);
  const markFontFacesSettled = React.useCallback(() => {
    setFontFacesSettled(true);
  }, []);
  const markSplashReleased = React.useCallback(() => {
    setSplashReleased(true);
  }, []);

  // KaTeX 字体预热:字体本来在首条数学公式渲染时才按需加载,加载完成又触发
  // 全列表重排,恰好压在打开会话的关键路径上(探针实测:点击后 ~570ms 才开始
  // 拉字体,随后一波重排)。待启动幕布揭幕后再进入空闲期拉取:既保证打开会话时字体已就位,
  // 又绝不混入首屏 document.fonts.ready 队列拖慢主界面揭幕。
  React.useEffect(() => {
    if (!splashReleased || typeof document === "undefined" || !document.fonts?.load) return;
    const warm = () => {
      void document.fonts.load('400 16px "KaTeX_Main"');
      void document.fonts.load('italic 400 16px "KaTeX_Math"');
      // D9(复查):补齐常用字体族——Size1/3/4(定界符与大算符各档)与 AMS(黑板体/特殊
      // 符号),否则首次遇到 mathbb 或多层定界符仍会触发按需加载+整列重排。空闲期预取,
      // 每个 woff2 仅十几 KB 且走本地服务,代价可忽略。
      void document.fonts.load('400 16px "KaTeX_Size1"');
      void document.fonts.load('400 16px "KaTeX_Size2"');
      void document.fonts.load('400 16px "KaTeX_Size3"');
      void document.fonts.load('400 16px "KaTeX_Size4"');
      void document.fonts.load('400 16px "KaTeX_AMS"');
    };
    if (typeof window.requestIdleCallback === "function") {
      const h = window.requestIdleCallback(warm, { timeout: 3000 });
      return () => window.cancelIdleCallback(h);
    }
    const t = window.setTimeout(warm, 1000);
    return () => window.clearTimeout(t);
  }, [splashReleased]);
  useSettingsSubscription();
  useBackupRestoredSubscription(navigate);
  React.useEffect(() => startGitHubStarPromptSync(), []);
  useMemorySubscription();
  useAppErrorsSubscription();
  useMcpHealthSubscription();
  React.useEffect(() => followPluginReinstalls(), []);
  useHotkeys();
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const hasDisplaySetting = displaySetting !== undefined;
  // 专题8:界面语言权威在后端 displaySetting.language(localStorage 按 origin 隔离,
  // 改端口/端口顺延即丢)。快照 → i18n 跟随;后端尚无记录时把当前生效语言上报一次
  // (迁移旧 localStorage "lang"/浏览器推断值);用户切换语言经 languageChanged 上报。
  const dsLanguage = typeof displaySetting?.language === "string" ? displaySetting.language : undefined;
  React.useEffect(() => {
    if (displaySetting === undefined) return; // settings 尚未就绪(无镜像的首次运行)
    if (dsLanguage === undefined) {
      persistLanguage(i18n.language);
      if (i18n.language === "zh-CN" || i18n.language === "en-US") {
        patchPrepaintSnapshot({ language: i18n.language });
      }
    } else {
      if (dsLanguage !== i18n.language) {
        void i18n.changeLanguage(dsLanguage);
      }
      if (dsLanguage === "zh-CN" || dsLanguage === "en-US") {
        patchPrepaintSnapshot({ language: dsLanguage });
      }
      // A3 收尾(专题8复查):语言权威已落在后端/镜像,旧 "lang" 键使命完成——清除,
      // 与主题侧 clearLegacyPrefs 对称(此前只删写入不删旧键,兜底读取永不失效)。
      try {
        window.localStorage.removeItem("lang");
      } catch {
        /* 隐私模式:残留无害 */
      }
    }
  }, [displaySetting, dsLanguage]);
  React.useEffect(() => {
    const onChanged = (lng: string) => {
      if (lng === "zh-CN" || lng === "en-US") {
        patchPrepaintSnapshot({ language: lng });
      }
      persistLanguage(lng);
    };
    i18n.on("languageChanged", onChanged);
    return () => {
      i18n.off("languageChanged", onChanged);
    };
  }, []);
  useIsomorphicLayoutEffect(() => {
    if (typeof document === "undefined") return;
    // settings 尚未就绪(例如端口接力后镜像未随迁、或首次无镜像运行)时严禁执行默认值覆写——
    // 否则会把 <head> 预绘制脚本刚恢复的 --rikkahub-ui-scale / 字体链 / 宽布局列宽清回 16px 默认态,
    // 待 SSE 快照到达后又跳回真实字号造成整屏闪烁重排。
    if (displaySetting === undefined) return;
    // 中英文分别设置(Word 式):中文字体经 unicode-range 覆盖族生效(原理见 lib/font-chain.ts,
    // @font-face 注入见 FontFaceInjector):覆盖族置于链首,中文字形命中它、拉丁字形穿透到
    // 英文字体。没设中文字体 → 纯英文链,行为同前(向后兼容)。
    const uiEn = resolveConfiguredBaseFontCss(
      displaySetting.uiFontFamilyCss,
      displaySetting.uiFontFamily,
    );
    const chatEn = resolveConfiguredBaseFontCss(
      displaySetting.chatFontFamilyCss,
      displaySetting.chatFontFamily,
    );
    const hasUiCjk = hasExplicitFontSelection(
      displaySetting.uiFontFamilyCjk,
      displaySetting.uiFontFamilyCjkCss,
    );
    const hasChatCjk = hasExplicitFontSelection(
      displaySetting.chatFontFamilyCjk,
      displaySetting.chatFontFamilyCjkCss,
    );
    // 默认(跟随系统)= var(--font-sans):即参考项目默认链(Inter Variable 起链,
    // 中文由链内 Noto Sans SC Variable + RikkaHub CJK Fallback 兜底)。
    const uiFont = composeFontChain(
      uiEn || "var(--font-sans)",
      UI_CJK_OVERRIDE_FAMILY,
      hasUiCjk,
    );
    // 对话字体:英文未设时基链取界面链(继承观感);都未设时取界面链实值而非
    // "inherit"——该变量现被嵌入 --rikkahub-code-font 字体栈中间(代码中文字形
    // 穿透到对话字体),"inherit" 混进栈里会毒化整条 font-family 声明。
    const chatFont = hasChatCjk
      ? composeFontChain(chatEn || uiFont, CHAT_CJK_OVERRIDE_FAMILY, true)
      : chatEn || uiFont;
    const root = document.documentElement;
    // 统一写在 :root(<html>)上:既与 <head> 预绘制读侧完全同层,又让定义在 :root 上的
    // --rikkahub-code-font 能即时解析到最新的 --rikkahub-chat-font。
    root.style.setProperty("--rikkahub-ui-font", uiFont);
    root.style.setProperty("--rikkahub-chat-font", chatFont);
    document.body?.style.removeProperty("--rikkahub-ui-font");
    document.body?.style.removeProperty("--rikkahub-chat-font");
    // 界面字号缩放:写到 <html>(documentElement)上,app.css 的 :root 规则会用它计算根字号。
    // null/未配置 = 不写变量 = CSS fallback 为 1,根字号保持 16px 浏览器默认,视觉零差异。
    const uiScale = Number(displaySetting.uiFontSize);
    const effectiveScale =
      Number.isFinite(uiScale) && uiScale > 0 && uiScale !== 1 ? uiScale : null;
    if (effectiveScale !== null) {
      root.style.setProperty("--rikkahub-ui-scale", String(effectiveScale));
    } else {
      // 显式清掉,确保从"已缩放"回到"默认"时根字号恢复 16px。
      root.style.removeProperty("--rikkahub-ui-scale");
    }
    const isWideLayout = displaySetting.wideLayout === true;
    const chatMaxWidth = isWideLayout
      ? resolveChatColumnCssMaxWidth(true, displaySetting.wideLayoutMargin)
      : null;
    if (chatMaxWidth) {
      root.style.setProperty("--rk-chat-max-width", chatMaxWidth);
    } else {
      root.style.removeProperty("--rk-chat-max-width");
    }
    // 【预绘制·写侧】把本效果器算出的最终 CSS 值持久化,供 Layout <head> 内联脚本在下次启动首帧前原样重放。
    patchPrepaintSnapshot({
      scale: effectiveScale,
      uiFont,
      chatFont,
      chatMaxWidth,
    });
  }, [
    hasDisplaySetting,
    displaySetting?.chatFontFamily,
    displaySetting?.chatFontFamilyCss,
    displaySetting?.uiFontFamily,
    displaySetting?.uiFontFamilyCss,
    displaySetting?.uiFontFamilyCjk,
    displaySetting?.uiFontFamilyCjkCss,
    displaySetting?.chatFontFamilyCjk,
    displaySetting?.chatFontFamilyCjkCss,
    displaySetting?.uiFontSize,
    displaySetting?.wideLayout,
    displaySetting?.wideLayoutMargin,
  ]);

  // Tauri's WebView2 swallows `window.open` and ignores `<a target="_blank">` by default —
  // links to external pages would do nothing. Intercept every left-click on an anchor that
  // points to a real http(s) URL and route it through the shell plugin, which opens the
  // system browser. This covers anchors anywhere in the tree (citations, markdown, sidebar
  // logo, About page rows…) without each component having to know about the desktop shell.
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    const handler = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const anchor = (event.target as Element | null)?.closest?.("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || !/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      void openExternal(href);
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, []);

  // 7-3:未捕获的 Promise 拒绝一网兜底——toast 提示 + 进错误中心(仅本地聚合)。
  // 各消息动作已有就地 catch,这里兜的是漏网之鱼,避免"点了没反应"的静默失败。
  // R6-4:AbortError 直接忽略(导航/组件卸载取消请求属正常流,toast 只会制造噪音);
  // 同 message 30s 内合并进既有条目且不重复 toast(合并逻辑在 reportLocalError)。
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = (event: PromiseRejectionEvent) => {
      const reason: unknown = event.reason;
      if (reason instanceof Error && reason.name === "AbortError") return;
      const message = reason instanceof Error ? reason.message : String(reason);
      const isNewEntry = useAppErrorsStore.getState().reportLocalError({
        id: createId(),
        at: Date.now(),
        count: 1,
        severity: "error",
        domain: "internal",
        message,
      });
      if (isNewEntry) toast.error(message);
    };
    window.addEventListener("unhandledrejection", handler);
    return () => window.removeEventListener("unhandledrejection", handler);
  }, []);

  return (
    <ThemeProvider defaultTheme="light">
      {/* motion 驱动的动画(播放条、图片入场)跟随系统"减少动态效果";CSS 动画由 app.css 统一处理。 */}
      <MotionConfig reducedMotion="user">
      {/* G7 全局 Tooltip 配置:500ms 出场延迟,300ms 内连续悬停免延迟(浏览器原生手感)。 */}
      <TooltipProvider delayDuration={500} skipDelayDuration={300}>
      {/* 路由不在外层串行等待旧页退场:一次提交里旧页换新页,新内容的局部边界
          自己播 .rk-content-enter,避免 AnimatePresence mode="wait" 的空白帧。 */}
      <Outlet />
      {/* 设置模态挂在 Outlet 之后、全局确认框之前:同为 z-50 的 portal 按挂载先后叠放,
          分区里触发的确认框必须盖在设置模态之上。 */}
      <SettingsDialog />
      {/* 顶带替身:设置模态本体遮罩(z-50)压住真实顶带让它毛玻璃,本替身在更高层复刻
          品牌行与 [-口×] 保持清晰可点(见 titlebar-overlay.tsx 头注)。挂在 SettingsDialog
          之后,portal 同层后挂载者居上。 */}
      <TitleBarOverlay />
      <LinuxWindowResizeHandles />
      <ExposedBanner />
      <WebAuthGate />
      <StartupGate />
      <FontFaceInjector onSettled={markFontFacesSettled} />
      <StartupSplashCurtain
        fontFacesSettled={fontFacesSettled}
        onRelease={markSplashReleased}
      />
      <Toaster position="top-center" />
      <GlobalConfirmDialog />
      <SilentUpdateChecker />
      <TaskCompletionNotificationHost />
      </TooltipProvider>
      </MotionConfig>
    </ThemeProvider>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={appQueryClient}>
      <AppContent />
    </QueryClientProvider>
  );
}

// 启动加载屏:样式完全来自 Layout <head> 的内联关键 CSS(不依赖 app.css),
// 因此从 index.html 解析那一刻起就能正确显示,覆盖"CSS/JS 尚未就绪"的空窗期。
// Logo 组件 fill/stroke 均为 currentColor,预渲染成静态 SVG 后随容器 color 明暗自适应。
// 双生子约束:web-ui/public/splash.html(Tauri 壳启动页,窗口创建到后端就绪之间的
// 占位)与本屏逐像素一致——版式/色值/字号/动画任一处改动,两边同步改(那里是原生
// HTML,暗色走 prefers-color-scheme 而非 .dark 类)。
export function HydrateFallback() {
  return <StartupSplashView />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let message = "Oops!";
  let details = "An unexpected error occurred.";
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? "404" : "Error";
    details =
      error.status === 404 ? "The requested page could not be found." : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  return (
    <main className="flex h-full items-center justify-center overflow-y-auto bg-background p-4">
      <div className="max-w-md w-full space-y-6 text-center">
        <div className="space-y-3">
          <h1 className="text-6xl font-medium tracking-tight text-primary tabular-nums">{message}</h1>
          <p className="text-lg text-muted-foreground">{details}</p>
        </div>
        {stack && (
          <pre className="text-left text-xs bg-muted p-4 rounded-lg overflow-x-auto max-h-[400px] overflow-y-auto">
            <code className="text-muted-foreground">{stack}</code>
          </pre>
        )}
        <button
          onClick={() => (window.location.href = "/")}
          className="inline-flex items-center justify-center px-6 py-2.5 text-sm font-medium text-primary-foreground bg-primary rounded-md hover:bg-primary/90 transition-colors"
        >
          Back to Home
        </button>
      </div>
    </main>
  );
}
