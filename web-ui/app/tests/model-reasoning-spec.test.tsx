// tests/model-reasoning-spec.test.tsx — 前端动态思考挡位推导、非破坏性显示投影与模型编辑高级逃生舱序列化单测。

import { describe, expect, test } from "bun:test";

import {
  buildReasoningOverrideForSave,
  inferLocalManualModelCapabilities,
  reasoningControlModeFor,
  toggleReasoningEffortInList,
} from "~/components/model-edit-dialog";
import {
  ALL_REASONING_SELECTION_LEVELS,
  deriveLocalSelectableLevels,
  projectDisplayReasoningLevel,
} from "~/hooks/use-model-reasoning-spec";

describe("deriveLocalSelectableLevels — 本地即时可选项推导", () => {
  test("未开启 REASONING 能力的模型返回空列表(隐藏思考选择器与后缀)", () => {
    expect(deriveLocalSelectableLevels(null)).toEqual([]);
    expect(deriveLocalSelectableLevels({ abilities: ["TOOL"] })).toEqual([]);
  });

  test("无覆盖时返回全量基线,配置 reasoningOverride 时 0ms 精确收缩", () => {
    expect(deriveLocalSelectableLevels({ abilities: ["REASONING"] })).toEqual([
      ...ALL_REASONING_SELECTION_LEVELS,
    ]);

    expect(
      deriveLocalSelectableLevels({
        abilities: ["REASONING"],
        reasoningOverride: { mode: "effort", levels: ["low", "high", "max"], canDisable: false },
      }),
    ).toEqual(["auto", "low", "high", "max"]);

    expect(
      deriveLocalSelectableLevels({
        abilities: ["REASONING"],
        reasoningOverride: { mode: "effort", levels: ["high", "max"], canDisable: true },
      }),
    ).toEqual(["off", "auto", "high", "max"]);

    expect(
      deriveLocalSelectableLevels({
        abilities: ["REASONING"],
        reasoningOverride: { mode: "toggle", canDisable: true },
      }),
    ).toEqual(["off", "auto"]);

    expect(
      deriveLocalSelectableLevels({
        abilities: ["REASONING"],
        reasoningOverride: { mode: "budget", canDisable: false },
      }),
    ).toEqual(["auto", "low", "medium", "high", "xhigh", "max"]);

    expect(
      deriveLocalSelectableLevels({
        abilities: ["REASONING"],
        reasoningOverride: { mode: "none" },
      }),
    ).toEqual(["auto"]);
  });
});

describe("projectDisplayReasoningLevel — 非破坏性显示投影(与服务端线上发包 100% 对齐)", () => {
  test("合法挡位原样展示(兼容大写存储枚举)", () => {
    const k3Levels = ["auto", "low", "high", "max"] as const;
    expect(projectDisplayReasoningLevel("AUTO", k3Levels)).toBe("auto");
    expect(projectDisplayReasoningLevel("high", k3Levels)).toBe("high");
    expect(projectDisplayReasoningLevel(undefined, k3Levels)).toBe("auto");
  });

  test("跳挡与高阶越界时执行单调上取整钳制,DeepSeek 官方特例 xhigh -> high", () => {
    // Kimi K3 / GLM-5.3 (low / high / max): medium -> high, xhigh -> max
    const narrow = ["auto", "low", "high", "max"] as const;
    expect(projectDisplayReasoningLevel("medium", narrow)).toBe("high");
    expect(projectDisplayReasoningLevel("xhigh", narrow)).toBe("max");
    // DeepSeek 官方端点文档特例: xhigh -> high
    expect(projectDisplayReasoningLevel("xhigh", narrow, "api.deepseek.com")).toBe("high");

    // 常规三挡模型 (off / auto / low / medium / high): xhigh / max -> high
    const standardThree = ["off", "auto", "low", "medium", "high"] as const;
    expect(projectDisplayReasoningLevel("xhigh", standardThree)).toBe("high");
    expect(projectDisplayReasoningLevel("max", standardThree)).toBe("high");
  });

  test("不可关闭思考模型(无 off)遇到助手存量 off 时投影到最低显式挡位;纯开关模型(off/auto)遇到显式挡位投影到 auto", () => {
    expect(projectDisplayReasoningLevel("off", ["auto", "low", "high", "max"])).toBe("low");
    expect(projectDisplayReasoningLevel("off", ["auto"])).toBe("auto");

    const toggleOnly = ["off", "auto"] as const;
    expect(projectDisplayReasoningLevel("off", toggleOnly)).toBe("off");
    expect(projectDisplayReasoningLevel("xhigh", toggleOnly)).toBe("auto");
  });
});

describe("ModelEditDialog 思考控制高级逃生舱状态与保存序列化", () => {
  test("reasoningControlModeFor 与 buildReasoningOverrideForSave: 自动模式保持 undefined 零冗余", () => {
    expect(reasoningControlModeFor(undefined)).toBe("auto");
    expect(reasoningControlModeFor({ mode: "effort", levels: ["low", "high"] })).toBe("effort");
    expect(reasoningControlModeFor({ mode: "budget" })).toBe("budget");
    expect(reasoningControlModeFor({ mode: "toggle" })).toBe("toggle");
    expect(reasoningControlModeFor({ mode: "none" })).toBe("none");

    expect(buildReasoningOverrideForSave("auto", ["low", "high"], true)).toBeUndefined();
    expect(buildReasoningOverrideForSave("none", ["low"], false)).toEqual({ mode: "none" });
    expect(buildReasoningOverrideForSave("toggle", ["low"], false)).toEqual({
      mode: "toggle",
      canDisable: true,
    });
    expect(buildReasoningOverrideForSave("budget", [], true)).toEqual({ mode: "budget" });
    expect(buildReasoningOverrideForSave("budget", [], false)).toEqual({
      mode: "budget",
      canDisable: false,
    });
    expect(buildReasoningOverrideForSave("effort", ["max", "low"], false)).toEqual({
      mode: "effort",
      levels: ["low", "max"],
      canDisable: false,
    });
  });

  test("toggleReasoningEffortInList: 规范排序且保底至少保留 1 个挡位", () => {
    const afterRemove = toggleReasoningEffortInList(["low", "high"], "low", false);
    expect(afterRemove).toEqual(["high"]);
    // 最后一个挡位不允许取消勾选成空数组
    expect(toggleReasoningEffortInList(afterRemove, "high", false)).toEqual(["high"]);
    expect(toggleReasoningEffortInList(afterRemove, "max", true)).toEqual(["high", "max"]);
    expect(toggleReasoningEffortInList(["high", "max"], "low", true)).toEqual([
      "low",
      "high",
      "max",
    ]);
  });

  test("手动「+ 添加模型」即时能力预判: 未知中转站手敲模型 ID 时自动开启推理输出与工具调用", () => {
    expect(inferLocalManualModelCapabilities("[VIP]moonshotai/kimi-k3-0905")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("deepseek-ai/DeepSeek-V4")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("glm-5.3")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT"],
    });
    expect(inferLocalManualModelCapabilities("gpt-4o-mini")).toEqual({
      abilities: ["TOOL"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("gpt-5-chat-latest")).toEqual({
      abilities: ["TOOL"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("Claude Sonnet 5")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("Opus 5.5")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("Fable 5.2 尝鲜")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT", "IMAGE"],
    });
    expect(inferLocalManualModelCapabilities("ERNIE-5.5-Flash-Preview")).toEqual({
      abilities: ["TOOL", "REASONING"],
      inputModalities: ["TEXT", "IMAGE"],
    });
  });
});
