// 全应用统一的动效令牌(JS/TS 单源,与 app.css :root 的 --ds-duration-* / --ds-ease-* 逐值对齐)。
// motion/react 动画、定时兜底、自定义 rAF 插值一律引用此处,避免散落硬编码时长与贝塞尔数组。
import * as React from "react";

export const MOTION_DURATION = {
  instant: 0,
  micro: 0.12, // --ds-duration-micro (120ms): hover/离场收尾/小图标换态
  fast: 0.18, // --ds-duration-fast  (180ms): 浮层入场/对话框离场/内容切入/收起
  base: 0.24, // --ds-duration-base  (240ms): 对话框入场/展开/滑块/侧栏/新消息
  slow: 0.35, // --ds-duration-slow  (350ms): 抽屉/拖拽让位
} as const;

export const MOTION_DURATION_MS = {
  instant: 0,
  micro: 120,
  fast: 180,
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
} as const;

export const MOTION_TRANSITION = {
  micro: { duration: MOTION_DURATION.micro, ease: MOTION_EASE.swift },
  enterFast: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.soft },
  enterBase: { duration: MOTION_DURATION.base, ease: MOTION_EASE.soft },
  enterSlow: { duration: MOTION_DURATION.slow, ease: MOTION_EASE.soft },
  exitFast: { duration: MOTION_DURATION.micro, ease: MOTION_EASE.exit },
  exitBase: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.exit },
  /** 网格/布局补间(临界阻尼,零过冲) */
  layout: { duration: MOTION_DURATION.base, ease: MOTION_EASE.soft },
} as const;

/** 同步查询系统是否启用"减少动态效果"。 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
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
