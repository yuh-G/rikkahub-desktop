import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ConversationQuickJump } from "~/components/conversation-quick-jump";
import {
  QUICK_JUMP_READING_LINE_PX,
  QUICK_JUMP_TOP_OFFSET_PX,
  computeViewportRelativeGlideStep,
  getQuickJumpTargetViewportOffsetPx,
  resolveReadingLineLocalIndex,
} from "~/hooks/use-timeline-anchor-navigator";

describe("时间线消息锚定导航引擎与零死区轮次轨", () => {
  test("阅读线探测严格剔除上方 1200px 隐藏预渲染缓冲项，点击第 8 条(index=7)绝不因非对称缓冲偏移到第 6 条", () => {
    // 模拟 index=7 (第 8 条) 停在光学目标位 (+12px)，上方 1200px overscan 挂载了 index 2..6 共 5 条隐藏消息
    const mountedSamples = [
      { index: 2, relativeTop: -1180, relativeBottom: -920 },
      { index: 3, relativeTop: -920, relativeBottom: -680 },
      { index: 4, relativeTop: -680, relativeBottom: -410 },
      { index: 5, relativeTop: -410, relativeBottom: -120 },
      { index: 6, relativeTop: -120, relativeBottom: 12 }, // bottom=12 > 8, 但 index=7 top=12 <= 40 接管阅读线
      { index: 7, relativeTop: QUICK_JUMP_TOP_OFFSET_PX, relativeBottom: 620 },
      { index: 8, relativeTop: 620, relativeBottom: 1380 },
    ];

    const resolved = resolveReadingLineLocalIndex({
      itemCount: 26,
      scrollTop: 4200,
      scrollHeight: 18000,
      clientHeight: 780,
      isAtBottom: false,
      fallbackStartIndex: 2,
      mountedSamples,
    });
    expect(resolved).toBe(7);

    // 即使第 8 条是仅 58px 高的单行极短用户提问(top=12, bottom=70)，紧随其后的第 9 条 top=70 > 40，依然精准指向第 8 条
    const shortUserMessageSamples = [
      { index: 5, relativeTop: -500, relativeBottom: -80 },
      { index: 6, relativeTop: -80, relativeBottom: 12 },
      { index: 7, relativeTop: QUICK_JUMP_TOP_OFFSET_PX, relativeBottom: 70 },
      { index: 8, relativeTop: 70, relativeBottom: 890 },
    ];
    expect(
      resolveReadingLineLocalIndex({
        itemCount: 26,
        scrollTop: 4200,
        scrollHeight: 18000,
        clientHeight: 780,
        isAtBottom: false,
        fallbackStartIndex: 5,
        mountedSamples: shortUserMessageSamples,
      }),
    ).toBe(7);
    expect(QUICK_JUMP_TOP_OFFSET_PX).toBeLessThan(QUICK_JUMP_READING_LINE_PX);
  });

  test("近邻视口相对微分步进对 Virtuoso upwardFixSystem 同向坐标平移保持严格不变性(零反向拉扯)", () => {
    // 起始 scrollTop=5000，目标=4400 (向上滑 600px)
    let scrollTop = 5000;
    let targetTop = 4400;
    let prevEased = 0;

    const frame1Eased = 1 - (1 - 0.25) ** 5;
    const step1 = computeViewportRelativeGlideStep({
      currentScrollTop: scrollTop,
      targetClampedTop: targetTop,
      prevEased,
      nextEased: frame1Eased,
      subpixelCarry: 0,
    });
    prevEased = frame1Eased;
    scrollTop = step1.nextScrollTop;
    const remainingBeforeShift = targetTop - scrollTop;
    expect(remainingBeforeShift).toBeLessThan(0);

    // 模拟 Virtuoso 上方 overscan 挂载未测量长消息，upwardFixSystem 同时对 paddingTop 与 scrollTop 补偿 +940px
    scrollTop += 940;
    targetTop += 940;

    const frame2Eased = 1 - (1 - 0.5) ** 5;
    const step2 = computeViewportRelativeGlideStep({
      currentScrollTop: scrollTop,
      targetClampedTop: targetTop,
      prevEased,
      nextEased: frame2Eased,
      subpixelCarry: 0,
    });
    // 步进方向必须继续向新 targetTop 单调逼近，剩余距离绝对值严格缩小，绝不反向回拉到旧坐标系
    expect(step2.nextScrollTop).toBeLessThan(scrollTop);
    expect(step2.nextScrollTop).toBeGreaterThan(targetTop);
    expect(Math.abs(targetTop - step2.nextScrollTop)).toBeLessThan(Math.abs(remainingBeforeShift));
  });

  test("精确亚像素微分闭环：45 帧整数像素截断 + 多次 upwardFixSystem 坐标突变下，每帧虚拟轨线与解析五次曲线误差 < 1e-9", () => {
    const initialTop = 5000;
    const initialTarget = 4363;
    const totalDelta = initialTarget - initialTop;
    let domScrollTop = initialTop;
    let liveTargetTop = initialTarget;
    let cumulativeShift = 0;
    let prevEased = 0;
    let subpixelCarry = 0;

    for (let frame = 1; frame <= 45; frame += 1) {
      // 在第 12 帧与第 27 帧注入 Virtuoso upwardFixSystem 同向坐标突变
      if (frame === 12) {
        domScrollTop += 940;
        liveTargetTop += 940;
        cumulativeShift += 940;
      } else if (frame === 27) {
        domScrollTop -= 280;
        liveTargetTop -= 280;
        cumulativeShift -= 280;
      }

      const t = frame / 45;
      const eased = 1 - (1 - t) ** 5;
      const stepped = computeViewportRelativeGlideStep({
        currentScrollTop: domScrollTop,
        targetClampedTop: liveTargetTop,
        prevEased,
        nextEased: eased,
        subpixelCarry,
      });
      prevEased = eased;

      const analyticalExpected = initialTop + cumulativeShift + totalDelta * eased;
      expect(Math.abs(stepped.nextScrollTop - analyticalExpected)).toBeLessThan(1e-9);

      // 模拟浏览器将 DOM scrollTop 截断到整数像素，并按真实运行逻辑回收量化余量
      const beforeWrite = domScrollTop;
      domScrollTop = Math.trunc(stepped.nextScrollTop);
      const intendedDelta = stepped.nextScrollTop - beforeWrite;
      const actualDelta = domScrollTop - beforeWrite;
      subpixelCarry = intendedDelta - actualDelta;
    }

    expect(domScrollTop).toBe(initialTarget + cumulativeShift);
  });

  test("首条消息目标偏移为 0px(直达顶边触发 isAtTop)，其余消息保留 12px 光学顶距避开羽化遮罩", () => {
    expect(getQuickJumpTargetViewportOffsetPx(0)).toBe(0);
    expect(getQuickJumpTargetViewportOffsetPx(1)).toBe(QUICK_JUMP_TOP_OFFSET_PX);
    expect(getQuickJumpTargetViewportOffsetPx(7)).toBe(QUICK_JUMP_TOP_OFFSET_PX);
  });

  test("ConversationQuickJump 刻度按钮采用连续 py-0.5 热区消除 4px 点击死区，且分页窗口展示真实全局轮次与补页入口", () => {
    const items = Array.from({ length: 4 }, (_, i) => ({
      id: `m-${40 + i}`,
      role: i % 2 === 0 ? "USER" : "ASSISTANT",
      preview: `消息 ${41 + i}`,
    }));
    const html = renderToStaticMarkup(
      React.createElement(ConversationQuickJump, {
        items,
        activeIndex: 3,
        indexOffset: 40,
        totalCount: 100,
        onItemClick: () => {},
        onLoadOlderAndJumpFirst: () => {},
      }),
    );

    // 刻度按钮自身带 py-0.5 连续热区，列表容器不再使用产生 40% 死区的 flex-col gap-1
    expect(html).toContain("py-0.5");
    expect(html).not.toContain("flex-col items-start gap-1");
    // 分页窗口(offset=40, length=4, total=100)真实显示 44/100 与 ↑40 顶端补页入口，不谎报 4/4
    expect(html).toContain("44/100");
    expect(html).toContain("data-jump-load-older");
    expect(html).toContain("↑40");
  });
});
