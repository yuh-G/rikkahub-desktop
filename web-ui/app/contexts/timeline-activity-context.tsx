import * as React from "react";

/**
 * 会话时间线活动域上下文：
 * - 前台当前显示的活跃时间线为 `true`（默认值为 `true`，确保独立组件渲染与单元测试零侵入）；
 * - `RetainedTimelines(3)` 切到后台的保活槽位，或被「新对话」页遮盖的后台保活层为 `false`。
 * 所有帧循环（useSmoothContainerFollow、useStreamLogarithmicFade、WaterRippleCanvas）及周期计时器
 * 统一订阅此信号，一旦进入后台立即降至 0Hz，彻底根除后台强制同步布局与泄漏。
 */
const TimelineActivityContext = React.createContext<boolean>(true);

export function TimelineActivityProvider({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  const parentActive = React.useContext(TimelineActivityContext);
  const effectiveActive = parentActive && active;
  return (
    <TimelineActivityContext.Provider value={effectiveActive}>
      {children}
    </TimelineActivityContext.Provider>
  );
}

export function useTimelineActive(): boolean {
  return React.useContext(TimelineActivityContext);
}
