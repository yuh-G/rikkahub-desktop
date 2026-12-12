// 全应用共享的微动效原语:全部基于 GPU 合成属性(transform/opacity),遵循 lib/motion.ts 令牌
// 与 root.tsx 的 <MotionConfig reducedMotion="user">。
import * as React from "react";
import { AnimatePresence, motion } from "motion/react";

import { MOTION_TRANSITION, prefersReducedMotion } from "~/lib/motion";
import { cn } from "~/lib/utils";

/**
 * 双向图标换态:不论从 A→B 还是 B→A(如 Copy↔Check、Play↔Pause、Eye↔EyeOff),
 * 旧图标轻缩离场、新图标自 0.8 柔和长出。initial={false} 确保首次挂载零闪动。
 */
export function IconSwap({
  activeKey,
  children,
  className,
}: {
  activeKey: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span className={cn("relative inline-flex items-center justify-center", className)}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={activeKey}
          className="inline-flex items-center justify-center"
          initial={{ opacity: 0, scale: 0.78 }}
          animate={{ opacity: 1, scale: 1, transition: MOTION_TRANSITION.enterFast }}
          exit={{ opacity: 0, scale: 0.78, transition: MOTION_TRANSITION.exitFast }}
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

/**
 * 方向感知的视图切换(设置页/插件栈/窄屏钻取):
 * direction > 0 前进(自右轻滑 10px),direction < 0 返回(自左轻滑 10px),0 原地淡入。
 * initial={false} 避免首屏渲染抖动。
 */
export function ViewTransition({
  viewKey,
  direction = 0,
  children,
  className,
}: {
  viewKey: string;
  direction?: -1 | 0 | 1;
  children: React.ReactNode;
  className?: string;
}) {
  const mountedRef = React.useRef(false);
  React.useEffect(() => {
    mountedRef.current = true;
  }, []);
  const offset = direction === 0 ? 0 : direction > 0 ? 10 : -10;
  return (
    <motion.div
      key={viewKey}
      className={className}
      initial={mountedRef.current ? (offset === 0 ? { opacity: 0 } : { opacity: 0, x: offset }) : false}
      animate={{ opacity: 1, x: 0 }}
      transition={MOTION_TRANSITION.enterFast}
    >
      {children}
    </motion.div>
  );
}

/**
 * 校验失败/密码错误的克制微抖动(类似 macOS 登录框):仅在 triggerKey 递增时轻抖一次,
 * 振幅 4px,260ms 阻尼衰减;保持稳定 DOM(不卸载子输入框、不丢焦点),尊重系统"减少动态效果"。
 */
export function ErrorShake({
  triggerKey,
  children,
  className,
}: {
  triggerKey: number;
  children: React.ReactNode;
  className?: string;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (triggerKey <= 0 || prefersReducedMotion()) return;
    const el = ref.current;
    if (!el || typeof el.animate !== "function") return;
    const anim = el.animate(
      [
        { transform: "translateX(0)" },
        { transform: "translateX(-4px)" },
        { transform: "translateX(4px)" },
        { transform: "translateX(-2.5px)" },
        { transform: "translateX(2.5px)" },
        { transform: "translateX(0)" },
      ],
      { duration: 260, easing: "cubic-bezier(0.33, 1, 0.68, 1)" },
    );
    return () => anim.cancel();
  }, [triggerKey]);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}

export type PresencePreset = "floating-pill" | "overlay" | "fade" | "scale";

const PRESENCE_VARIANTS: Record<
  PresencePreset,
  {
    initial: Record<string, number>;
    animate: Record<string, number>;
    exit: Record<string, number>;
    enterTransition: typeof MOTION_TRANSITION.enterFast | typeof MOTION_TRANSITION.enterBase;
    exitTransition: typeof MOTION_TRANSITION.exitFast | typeof MOTION_TRANSITION.exitBase;
  }
> = {
  "floating-pill": {
    initial: { opacity: 0, y: 8, scale: 0.96 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: { opacity: 0, y: 6, scale: 0.96 },
    enterTransition: MOTION_TRANSITION.enterFast,
    exitTransition: MOTION_TRANSITION.exitFast,
  },
  overlay: {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    enterTransition: MOTION_TRANSITION.enterFast,
    exitTransition: MOTION_TRANSITION.exitFast,
  },
  fade: {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    enterTransition: MOTION_TRANSITION.enterFast,
    exitTransition: MOTION_TRANSITION.exitFast,
  },
  scale: {
    initial: { opacity: 0, scale: 0.96 },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, scale: 0.96 },
    enterTransition: MOTION_TRANSITION.enterFast,
    exitTransition: MOTION_TRANSITION.exitFast,
  },
};

/**
 * 统一的进退场容器:让条件渲染的浮层/胶囊/遮罩同时拥有入场与离场动效,可随时打断反向。
 */
export function PresenceSurface({
  show,
  preset = "floating-pill",
  className,
  children,
}: {
  show: boolean;
  preset?: PresencePreset;
  className?: string;
  children: React.ReactNode;
}) {
  const cfg = PRESENCE_VARIANTS[preset];
  return (
    <AnimatePresence>
      {show ? (
        <motion.div
          className={className}
          initial={cfg.initial}
          animate={{ ...cfg.animate, transition: cfg.enterTransition }}
          exit={{ ...cfg.exit, transition: cfg.exitTransition }}
        >
          {children}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
