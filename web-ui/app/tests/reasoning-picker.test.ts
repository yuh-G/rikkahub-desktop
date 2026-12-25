import { describe, expect, test } from "bun:test";

import enInput from "~/locales/en-US/input.json";
import zhInput from "~/locales/zh-CN/input.json";
import {
  computeCapsuleFillWidth,
  pointerXToSliderRatio,
  sliderRatioToIndex,
} from "~/components/input/reasoning-picker";

describe("reasoning-picker 挡位文案与滑轨几何映射", () => {
  test("中英文 7 个推理挡位名称严格对齐约定", () => {
    const zh = zhInput.reasoning.presets;
    expect({
      off: zh.off.label,
      auto: zh.auto.label,
      low: zh.low.label,
      medium: zh.medium.label,
      high: zh.high.label,
      xhigh: zh.xhigh.label,
      max: zh.max.label,
    }).toEqual({
      off: "关闭",
      auto: "自动",
      low: "轻度",
      medium: "均衡",
      high: "高",
      xhigh: "超高",
      max: "最大",
    });

    const en = enInput.reasoning.presets;
    expect({
      off: en.off.label,
      auto: en.auto.label,
      low: en.low.label,
      medium: en.medium.label,
      high: en.high.label,
      xhigh: en.xhigh.label,
      max: en.max.label,
    }).toEqual({
      off: "Off",
      auto: "Auto",
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "xHigh",
      max: "Max",
    });
  });

  test("pointerXToSliderRatio 边界夹紧与线性映射准确", () => {
    expect(pointerXToSliderRatio(100, 100, 200)).toBe(0);
    expect(pointerXToSliderRatio(200, 100, 200)).toBe(0.5);
    expect(pointerXToSliderRatio(300, 100, 200)).toBe(1);
    expect(pointerXToSliderRatio(50, 100, 200)).toBe(0);
    expect(pointerXToSliderRatio(450, 100, 200)).toBe(1);
    expect(pointerXToSliderRatio(150, 100, 0)).toBe(0);
  });

  test("sliderRatioToIndex 正确吸附到最近离散刻度", () => {
    // 5 档：刻度位于 0, 0.25, 0.5, 0.75, 1.0
    expect(sliderRatioToIndex(0, 5)).toBe(0);
    expect(sliderRatioToIndex(0.12, 5)).toBe(0);
    expect(sliderRatioToIndex(0.13, 5)).toBe(1);
    expect(sliderRatioToIndex(0.5, 5)).toBe(2);
    expect(sliderRatioToIndex(0.87, 5)).toBe(3);
    expect(sliderRatioToIndex(0.88, 5)).toBe(4);
    expect(sliderRatioToIndex(1, 5)).toBe(4);

    // 2 档边界
    expect(sliderRatioToIndex(0.49, 2)).toBe(0);
    expect(sliderRatioToIndex(0.51, 2)).toBe(1);
  });

  test("computeCapsuleFillWidth 首尾与中间比例几何闭合", () => {
    expect(computeCapsuleFillWidth(0)).toBe("calc(0% + 18px)");
    expect(computeCapsuleFillWidth(0.5)).toBe("calc(50% + 9px)");
    expect(computeCapsuleFillWidth(1)).toBe("100%");
  });
});
