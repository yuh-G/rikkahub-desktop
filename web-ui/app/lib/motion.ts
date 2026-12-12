// 全应用统一的动效令牌(JS/TS 单源,与 app.css :root 的 --ds-duration-* / --ds-ease-* 逐值对齐)。
// motion/react 动画、定时兜底、自定义 rAF 插值一律引用此处,避免散落硬编码时长与贝塞尔数组。
import * as React from "react";

export const MOTION_DURATION = {
  instant: 0,
  crisp: 0.06, // --ds-duration-crisp    (60ms): 极速离场/按压/操作栏退场
  micro: 0.12, // --ds-duration-micro    (120ms): hover/操作栏入场/小图标换态
  collapse: 0.16, // --ds-duration-collapse (160ms): Grid 折叠收起
  fast: 0.18, // --ds-duration-fast     (180ms): 浮层入场/状态行退场/用户消息/字素晕开
  expand: 0.2, // --ds-duration-expand   (200ms): Grid 0fr↔1fr 展开标准档
  base: 0.24, // --ds-duration-base     (240ms): 对话框入场/状态行入场/滑块/侧栏/新消息
  slow: 0.35, // --ds-duration-slow     (350ms): 抽屉/拖拽让位
} as const;

export const MOTION_DURATION_MS = {
  instant: 0,
  crisp: 60,
  micro: 120,
  collapse: 160,
  fast: 180,
  expand: 200,
  base: 240,
  slow: 350,
} as const;

export const MOTION_EASE = {
  /** cubic-out: 颜色/透明度微反馈 */
  swift: [0.33, 1, 0.68, 1] as const,
  /** quint-out: 主曲线(进场、位移、尺寸、换态;无回弹过冲) */
  soft: [0.22, 1, 0.36, 1] as const,
  /** 加速离场: 退场不拖尾 */
  exit: [0.32, 0, 0.67, 0] as const,
  /** 末端垂直刹停: 操作栏进出/胶囊吸附 */
  snap: [0.32, 0.72, 0, 1] as const,
  /** Grid 0fr↔1fr 展开专用: 首帧零迟滞 */
  expand: [0.19, 1, 0.22, 1] as const,
  /** 前 30ms 完成 ~72%, 极长柔和收尾: 字素显影/高频微交互 */
  outExpo: [0.16, 1, 0.3, 1] as const,
  /** 状态行 240ms 平稳抬升入场 */
  rise: [0.3, 0.7, 0.4, 1] as const,
  /** 状态行 180ms 利落上滑退场 */
  fall: [0, 0, 0.2, 1] as const,
} as const;

export const MOTION_TRANSITION = {
  crisp: { duration: MOTION_DURATION.crisp, ease: MOTION_EASE.snap },
  micro: { duration: MOTION_DURATION.micro, ease: MOTION_EASE.swift },
  enterFast: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.soft },
  enterBase: { duration: MOTION_DURATION.base, ease: MOTION_EASE.soft },
  enterSlow: { duration: MOTION_DURATION.slow, ease: MOTION_EASE.soft },
  exitFast: { duration: MOTION_DURATION.micro, ease: MOTION_EASE.exit },
  exitBase: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.exit },
  /** 网格/布局补间(临界阻尼,零过冲) */
  layout: { duration: MOTION_DURATION.base, ease: MOTION_EASE.soft },
} as const;

/** 同步查询系统或应用双轨是否启用"减少动态效果"。 */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement?.getAttribute("data-reduce-motion") === "true") {
    return true;
  }
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** 通用延迟卸载钩子:Dialog 关闭期间保留上一份非空数据,防止 180ms 退场动画中被清空闪白。 */
export function useStableDialogData<T>(value: T | null | undefined): T | null {
  const lastRef = React.useRef<T | null>(value ?? null);
  if (value !== null && value !== undefined) {
    lastRef.current = value;
  }
  return value ?? lastRef.current;
}
