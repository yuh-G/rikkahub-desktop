import * as React from "react";

/**
 * 同构布局副作用钩子(单一来源):
 * 浏览器环境走 `useLayoutEffect`(首帧绘制前同步提交 DOM/CSS 变量与样式表,杜绝双帧闪烁),
 * SSR / Node 静态预渲染环境自动退化为 `useEffect` 避免无窗口告警。
 */
export const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;
