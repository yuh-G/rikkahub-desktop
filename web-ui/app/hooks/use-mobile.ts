import * as React from "react";

const MOBILE_BREAKPOINT = 768;
// 与 Tailwind 的 md 断点同值(48rem;媒体查询里的 rem 按浏览器初始字号算,不受 UI 缩放影响)。
const DESKTOP_QUERY = `(min-width: ${MOBILE_BREAKPOINT}px)`;

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined);

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    };
    mql.addEventListener("change", onChange);
    setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return !!isMobile;
}

// 模块级共享单例 MediaQueryList + 订阅集合:避免侧栏数百个会话行各自创建独立的 matchMedia 实例与原生监听器。
let sharedDesktopMql: MediaQueryList | null = null;
let sharedDesktopWindow: Window | null = null;
const desktopSubscribers = new Set<() => void>();

function notifyDesktopSubscribers() {
  for (const listener of desktopSubscribers) {
    listener();
  }
}

function getSharedDesktopMql(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  if (sharedDesktopWindow !== window || sharedDesktopMql === null) {
    sharedDesktopWindow = window;
    sharedDesktopMql = window.matchMedia(DESKTOP_QUERY);
  }
  return sharedDesktopMql;
}

/** 非 React 场景(点击处理器、全局快捷键)的即时判定。 */
export function isDesktopViewport(): boolean {
  const mql = getSharedDesktopMql();
  return mql ? mql.matches : true;
}

function subscribeDesktop(onChange: () => void) {
  const mql = getSharedDesktopMql();
  if (!mql) return () => {};
  const wasEmpty = desktopSubscribers.size === 0;
  desktopSubscribers.add(onChange);
  if (wasEmpty && typeof mql.addEventListener === "function") {
    mql.addEventListener("change", notifyDesktopSubscribers);
  }
  return () => {
    desktopSubscribers.delete(onChange);
    if (desktopSubscribers.size === 0 && typeof mql.removeEventListener === "function") {
      mql.removeEventListener("change", notifyDesktopSubscribers);
    }
  };
}

/**
 * md 及以上为 true。与 useIsMobile 不同,首帧即为真值(useSyncExternalStore 同步读),
 * 用于"渲染哪一棵组件树"这类不能先错一帧再纠正的分叉。
 */
export function useIsDesktop(): boolean {
  return React.useSyncExternalStore(subscribeDesktop, isDesktopViewport, () => true);
}
