import * as React from "react";

import Logo from "~/components/logo";
import { useIsomorphicLayoutEffect } from "~/hooks/use-isomorphic-layout-effect";
import { hasExplicitFontSelection } from "~/lib/font-chain";
import { MOTION_DURATION_MS, prefersReducedMotion } from "~/lib/motion";
import { FONT_FACES_STYLE_ID } from "~/lib/prepaint";
import { onStartupPending, onWebAuthRequired } from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import type { DisplaySetting } from "~/types";

/** 启动幕布退场过渡时长(单源对齐 lib/motion.ts MOTION_DURATION_MS.fast = 180ms)。 */
export const SPLASH_EXIT_DURATION_MS = MOTION_DURATION_MS.fast;

/** 极端兜底上限:即使自定义字体损坏或冷盘无镜像时 SSE 迟延,也绝不卡住用户超过 1.2s。 */
export const MAX_SPLASH_HOLD_MS = 1_200;

let startupCurtainCompleted = false;

/** 仅供单测重置单页生命周期内的幕布完成标记。 */
export function resetStartupCurtainForTests(): void {
  startupCurtainCompleted = false;
}

/** 判断当前配置是否引用了需经 FontFaceInjector 注入 @font-face 的内置/自定义/CJK 覆盖字体。 */
export function requiresInjectedFontFaces(ds: DisplaySetting | undefined): boolean {
  if (!ds) return false;
  return (
    hasExplicitFontSelection(ds.uiFontFamily, ds.uiFontFamilyCss) ||
    hasExplicitFontSelection(ds.uiFontFamilyCjk, ds.uiFontFamilyCjkCss) ||
    hasExplicitFontSelection(ds.chatFontFamily, ds.chatFontFamilyCss) ||
    hasExplicitFontSelection(ds.chatFontFamilyCjk, ds.chatFontFamilyCjkCss)
  );
}

function hasPrepaintedFontFacesInDom(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.getElementById(FONT_FACES_STYLE_ID);
  return Boolean(el?.textContent?.trim());
}

function readDocumentElapsedSeconds(): number {
  if (typeof document !== "undefined") {
    const timelineTime = document.timeline?.currentTime;
    if (typeof timelineTime === "number" && Number.isFinite(timelineTime) && timelineTime > 0) {
      return timelineTime / 1_000;
    }
  }
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    const now = performance.now();
    if (Number.isFinite(now) && now > 0) {
      return now / 1_000;
    }
  }
  return 0;
}

function nextAnimationFrame(): Promise<void> {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function waitForFontsReady(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts?.ready) return;
  try {
    await document.fonts.ready;
  } catch {
    /* 个别精简内核或字体解码异常:不阻塞揭幕 */
  }
}

export interface StartupSplashViewProps {
  /** 水合接力时的脉冲圆点相位补偿(秒);HydrateFallback 传 0 保持静态 HTML 逐字稳定。 */
  dotDelayOffsetSec?: number;
  exiting?: boolean;
  onExitTransitionEnd?: () => void;
}

/**
 * 启动加载屏视图(HydrateFallback 与 StartupSplashCurtain 共享单源标记)。
 * 双生子约束:与 web-ui/public/splash.html 逐像素、逐路径、逐尺寸严格对齐。
 */
export function StartupSplashView({
  dotDelayOffsetSec = 0,
  exiting = false,
  onExitTransitionEnd,
}: StartupSplashViewProps) {
  return (
    <div
      id="rikkahub-splash"
      data-exiting={exiting ? "true" : undefined}
      aria-hidden={exiting ? true : undefined}
      onTransitionEnd={
        exiting && onExitTransitionEnd
          ? (event) => {
              if (event.target === event.currentTarget) {
                onExitTransitionEnd();
              }
            }
          : undefined
      }
    >
      <div className="sp-brand">
        {/* viewBox 紧贴 N2 双翼交织锋刃墨迹边界(x99 y73 w314 h345),
            SVG 盒 = 徽标可见边界,flex 垂直居中即墨迹居中,文字对齐才有可靠基准 */}
        <Logo aria-hidden viewBox="99 73 314 345" />
        <span>RikkaHub</span>
      </div>
      <div className="sp-dots">
        {[0, 1, 2].map((i) => {
          const delaySec =
            dotDelayOffsetSec > 0
              ? Number((i * 0.22 - dotDelayOffsetSec).toFixed(4))
              : i * 0.22;
          return <i key={i} style={{ animationDelay: `${delaySec}s` }} />;
        })}
      </div>
    </div>
  );
}

export interface StartupSplashCurtainProps {
  /** FontFaceInjector 是否已完成首次 @font-face 规则同步(或报错兜底)。 */
  fontFacesSettled: boolean;
  /** 幕布开始退场或卸载时通知上层(用于放行 KaTeX 字体空闲预热等低优先级后台任务)。 */
  onRelease?: () => void;
}

/**
 * 就绪门控启动幕布:
 * 水合瞬间无缝接棒 HydrateFallback(同像素布局 + 负延迟相位锁定脉冲圆点),
 * 让真实主界面在幕布后方完成:
 *   1. settings 权威镜像/快照落位(字号缩放、中英字体链、语言、主题);
 *   2. 首屏实际可见字形触发的 Web 字体子集(Inter Variable / Noto Sans SC Variable 95.5% / 自定义字体)
 *      解码与最终重排;
 *   3. 完整稳定帧合成提交;
 * 随后以 180ms 柔和透明度过渡(pointer-events:none 零交互阻挡)揭幕并彻底卸载,
 * 让用户进入主界面的第一眼即是最终字号与稳定排版。
 */
export function StartupSplashCurtain({
  fontFacesSettled,
  onRelease,
}: StartupSplashCurtainProps) {
  const [phase, setPhase] = React.useState<"holding" | "exiting" | "done">(() =>
    startupCurtainCompleted ? "done" : "holding",
  );
  const [dotOffsetSec] = React.useState<number>(() =>
    startupCurtainCompleted ? 0 : readDocumentElapsedSeconds(),
  );

  const settings = useSettingsStore((state) => state.settings);
  const hasSettings = settings !== null;
  const needsFontInjector = requiresInjectedFontFaces(settings?.displaySetting);
  const fontFacesReady =
    !needsFontInjector || fontFacesSettled || hasPrepaintedFontFacesInDom();

  const releasedRef = React.useRef(startupCurtainCompleted);
  const notifyRelease = React.useCallback(() => {
    if (releasedRef.current) return;
    releasedRef.current = true;
    onRelease?.();
  }, [onRelease]);

  const dismissImmediately = React.useCallback(() => {
    startupCurtainCompleted = true;
    notifyRelease();
    setPhase("done");
  }, [notifyRelease]);

  const beginExit = React.useCallback(() => {
    startupCurtainCompleted = true;
    notifyRelease();
    if (prefersReducedMotion()) {
      setPhase("done");
      return;
    }
    setPhase((prev) => (prev === "holding" ? "exiting" : prev));
  }, [notifyRelease]);

  // 迁移进度闸门(503 StartupGate)或网页密码闸门(401 WebAuthGate)触发时立即撤幕让路,
  // 走布局副作用先于一切请求副作用完成监听注册,绝不遮挡进度卡片或密码输入框。
  useIsomorphicLayoutEffect(() => {
    if (phase === "done") return;
    const offPending = onStartupPending(dismissImmediately);
    const offAuth = onWebAuthRequired(dismissImmediately);
    return () => {
      offPending();
      offAuth();
    };
  }, [phase, dismissImmediately]);

  // 硬超时安全阀:任何异常情况(损坏的自定义字体文件、无镜像冷盘慢响应)最多保持 MAX_SPLASH_HOLD_MS。
  React.useEffect(() => {
    if (phase !== "holding") return;
    const timer = window.setTimeout(beginExit, MAX_SPLASH_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [phase, beginExit]);

  // 核心就绪栅栏:settings + @font-face 规则就位 → 触发首屏真实文本排版与字体子集加载 →
  // 等 document.fonts.ready 完成字面替换(如同度量回退族 → Noto Sans SC Variable 95.5%) →
  // 再经一帧合成绘制屏障后平滑揭幕。
  React.useEffect(() => {
    if (phase !== "holding" || !hasSettings || !fontFacesReady) return;
    let cancelled = false;

    void (async () => {
      await nextAnimationFrame();
      if (cancelled) return;
      // 强制同步刷新一次样式与排版树,确保幕布后方已挂载的侧栏标题/问候语/输入栏全部完成字形匹配并进入 document.fonts 加载队列。
      void document.documentElement?.offsetHeight;
      await waitForFontsReady();
      if (cancelled) return;

      // 第二帧复核:涵盖首帧 ResizeObserver(如会话时间线 Virtuoso 首屏行挂载)追加触发的字体子集。
      await nextAnimationFrame();
      if (cancelled) return;
      void document.documentElement?.offsetHeight;
      if (typeof document !== "undefined" && document.fonts?.status === "loading") {
        await waitForFontsReady();
        if (cancelled) return;
      }

      // 最终绘制屏障:确保字面切换与行高重排后的像素已在幕布下方完成光栅化提交,揭幕首帧零跳动。
      await nextAnimationFrame();
      if (cancelled) return;
      beginExit();
    })();

    return () => {
      cancelled = true;
    };
  }, [phase, hasSettings, fontFacesReady, beginExit]);

  const finishExit = React.useCallback(() => {
    setPhase("done");
  }, []);

  // 退场过渡收尾卸载:onTransitionEnd 与定时器双保险(后台标签页或特殊合成路径下 transitionend 未触发亦不残留 DOM)。
  React.useEffect(() => {
    if (phase !== "exiting") return;
    const timer = window.setTimeout(finishExit, SPLASH_EXIT_DURATION_MS + 40);
    return () => window.clearTimeout(timer);
  }, [phase, finishExit]);

  if (phase === "done") return null;

  return (
    <StartupSplashView
      dotDelayOffsetSec={dotOffsetSec}
      exiting={phase === "exiting"}
      onExitTransitionEnd={finishExit}
    />
  );
}
