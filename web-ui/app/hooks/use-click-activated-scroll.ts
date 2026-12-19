import * as React from "react";

const INTERACTIVE_CONTROL_SELECTOR =
  'button,a,input,select,textarea,[role="button"],[data-scroll-gate-ignore]';

/**
 * 判定指针按下事件是否应激活内嵌块（代码块 / 表格块 / HTML 预览 / 终端输出）的内部滚动：
 * - 仅响应主指针（鼠标左键或触控笔/触摸）；
 * - 排除头部折叠条、复制/下载悬浮工具栏、链接等独立交互控件。
 */
export function shouldActivateEmbeddedScroll(
  target: EventTarget | null,
  boundary: Element | null,
  button = 0,
): boolean {
  if (button !== 0) return false;
  const candidate = target as { closest?: (selector: string) => Element | null } | null;
  if (!candidate || typeof candidate.closest !== "function") return true;
  const hit = candidate.closest(INTERACTIVE_CONTROL_SELECTOR);
  if (hit && (!boundary || boundary.contains(hit))) {
    return false;
  }
  return true;
}

export interface UseClickActivatedScrollOptions {
  /** 是否允许激活内层滚动（例如块处于折叠态时传 false 自动复位）。 */
  enabled?: boolean;
  /** 外部状态键（如 source/preview 模式切换）变化时自动退出激活态。 */
  resetKey?: string | number | boolean;
}

export interface ClickActivatedScrollResult<T extends HTMLElement = HTMLDivElement> {
  scrollActive: boolean;
  setScrollActive: React.Dispatch<React.SetStateAction<boolean>>;
  containerRef: React.RefObject<T | null>;
  /** 绑定在外层块根节点（如 .code-block / .rk-markdown-table-wrap）：负责指针移出自动释放。 */
  containerProps: {
    ref: React.RefObject<T | null>;
    "data-scroll-active": "true" | undefined;
    onPointerLeave: (event: React.PointerEvent<T>) => void;
  };
  /** 绑定在内容滚动视口（如 .code-block-body / 表格视口）：负责点击激活内层滚动。 */
  bodyActivateProps: {
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  };
}

/**
 * 内嵌重组件（代码块 / 表格块 / 渲染 HTML / 工具终端块）点击激活滚动门控：
 * - 默认悬停态（scrollActive=false）：内层保持 overflow-hidden（及 iframe pointer-events-none），
 *   滚轮与触控板事件在浏览器合成线程 100% 直通外层思维链卡片或会话时间线，绝不半路截胡；
 * - 鼠标停留在块内并点击后（scrollActive=true）：立即解锁内层滚动与 HTML 交互；
 * - 鼠标移出块边界（非拖拽滚动条/划选中途）、点击块外或按 Escape 时自动复位回直通态。
 */
export function useClickActivatedScroll<T extends HTMLElement = HTMLDivElement>({
  enabled = true,
  resetKey,
}: UseClickActivatedScrollOptions = {}): ClickActivatedScrollResult<T> {
  const [scrollActive, setScrollActive] = React.useState(false);
  const containerRef = React.useRef<T | null>(null);
  const deferredLeaveRef = React.useRef(false);

  React.useEffect(() => {
    if (!enabled) {
      deferredLeaveRef.current = false;
      setScrollActive(false);
    }
  }, [enabled]);

  const prevResetKeyRef = React.useRef(resetKey);
  React.useEffect(() => {
    if (!Object.is(prevResetKeyRef.current, resetKey)) {
      prevResetKeyRef.current = resetKey;
      deferredLeaveRef.current = false;
      setScrollActive(false);
    }
  }, [resetKey]);

  React.useEffect(() => {
    if (!scrollActive || typeof document === "undefined") return undefined;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const el = containerRef.current;
      if (!el) return;
      if (event.target instanceof Node && !el.contains(event.target)) {
        deferredLeaveRef.current = false;
        setScrollActive(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        deferredLeaveRef.current = false;
        setScrollActive(false);
      }
    };

    const finishDeferredLeave = (event: PointerEvent) => {
      if (!deferredLeaveRef.current) return;
      deferredLeaveRef.current = false;
      const el = containerRef.current;
      if (!el) {
        setScrollActive(false);
        return;
      }
      const rect = el.getBoundingClientRect();
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!inside) {
        setScrollActive(false);
      }
    };

    document.addEventListener("pointerdown", handleOutsidePointerDown, { passive: true });
    document.addEventListener("keydown", handleKeyDown, { passive: true });
    window.addEventListener("pointerup", finishDeferredLeave, { passive: true });
    window.addEventListener("pointercancel", finishDeferredLeave, { passive: true });

    return () => {
      document.removeEventListener("pointerdown", handleOutsidePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("pointerup", finishDeferredLeave);
      window.removeEventListener("pointercancel", finishDeferredLeave);
    };
  }, [scrollActive]);

  const handlePointerLeave = React.useCallback((event: React.PointerEvent<T>) => {
    if ((event.buttons ?? 0) !== 0) {
      // 正在按住拖拽滚动条或跨行划选文本时不中途打断，待松手后按最终坐标判定
      deferredLeaveRef.current = true;
      return;
    }
    deferredLeaveRef.current = false;
    setScrollActive(false);
  }, []);

  const handleBodyPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (shouldActivateEmbeddedScroll(event.target, containerRef.current, event.button)) {
        deferredLeaveRef.current = false;
        setScrollActive(true);
      }
    },
    [enabled],
  );

  return {
    scrollActive: enabled && scrollActive,
    setScrollActive,
    containerRef,
    containerProps: {
      ref: containerRef,
      "data-scroll-active": enabled && scrollActive ? "true" : undefined,
      onPointerLeave: handlePointerLeave,
    },
    bodyActivateProps: {
      onPointerDown: handleBodyPointerDown,
    },
  };
}
