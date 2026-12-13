// tests/workspace-step-stability.test.tsx — 工作区过程大卡与动作步骤沉稳度契约：
// 1. ChainOfThought 默认保持 4 步可见尾窗，超窗前序步骤初始未挂载且展开后全量可见；
// 2. 例行 edit / write 步骤在运行中及完工待后继（hasSuccessor=false）期间均保持单行摘要（不闪展 Diff/代码框）；
// 3. 短促 bash 命令在未满驻留阈值（<450ms）前保持单行安静不闪出终端黑框；
// 4. 首轮深度思考立即挂载预览，而工具间短过渡思考（isTransitional=true, <900ms）保持单行状态条不仰卧起坐。
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ChainOfThought,
  ChainOfThoughtStep,
  DEFAULT_CHAIN_VISIBLE_STEPS,
} from "~/components/message/chain-of-thought";
import {
  ReasoningStepPart,
  TRANSITIONAL_REASONING_DWELL_MS,
} from "~/components/message/parts/reasoning-step-part";
import {
  BASH_AUTO_EXPAND_DELAY_MS,
  WorkspaceActionStep,
} from "~/components/message/parts/workspace-tool-part";
import { Collapse, scheduleDoubleRafExpand } from "~/components/ui/collapse";
import { TooltipProvider } from "~/components/ui/tooltip";
import type { ReasoningPart, ToolPart } from "~/types";

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(TooltipProvider, null, element));
}

function makeTool(
  toolName: string,
  input: Record<string, unknown>,
  output: ToolPart["output"],
): ToolPart {
  return {
    type: "tool",
    toolCallId: `call-${toolName}`,
    toolName,
    input: JSON.stringify(input),
    output,
    approvalState: { type: "auto" },
  };
}

describe("工作区过程大卡与动作步骤防跳动契约", () => {
  test("ChainOfThought 默认露出最后 4 步，前序步骤收拢不常驻 DOM，展开后全量可见", () => {
    expect(DEFAULT_CHAIN_VISIBLE_STEPS).toBe(4);
    const items = ["step-1", "step-2", "step-3", "step-4", "step-5", "step-6"];

    const collapsedHtml = render(
      React.createElement(ChainOfThought<string>, {
        steps: items,
        renderStep: (item, _idx, info) =>
          React.createElement(ChainOfThoughtStep, {
            key: item,
            label: `标签:${item}`,
            isFirst: info.isFirst,
            isLast: info.isLast,
          }),
      }),
    );

    expect(collapsedHtml).toContain("Show 2 more steps");
    expect(collapsedHtml).not.toContain("标签:step-1");
    expect(collapsedHtml).not.toContain("标签:step-2");
    expect(collapsedHtml).toContain("标签:step-3");
    expect(collapsedHtml).toContain("标签:step-4");
    expect(collapsedHtml).toContain("标签:step-5");
    expect(collapsedHtml).toContain("标签:step-6");

    const expandedHtml = render(
      React.createElement(ChainOfThought<string>, {
        steps: items,
        expanded: true,
        renderStep: (item, _idx, info) =>
          React.createElement(ChainOfThoughtStep, {
            key: item,
            label: `标签:${item}`,
            isFirst: info.isFirst,
            isLast: info.isLast,
          }),
      }),
    );

    for (const item of items) {
      expect(expandedHtml).toContain(`标签:${item}`);
    }
  });

  test("edit 与 write 在运行中及刚完工无后继（hasSuccessor=false）时均保持单行摘要，不闪展 Diff/代码预览", () => {
    const finishedEdit = makeTool(
      "edit",
      { path: "src/app.ts" },
      [
        {
          type: "text",
          text: "Replaced 1 block",
          metadata: {
            workspace: {
              tool: "edit",
              details: { diff: " 1 const a = 1;\n-2 const b = 2;\n+2 const b = 99;" },
            },
          },
        },
      ],
    );

    // 即使整条消息仍在流式 loading=true 且下一步尚未到达（hasSuccessor=false），edit 也不自动弹开 Diff 正文
    const editHtml = render(
      React.createElement(WorkspaceActionStep, {
        tool: finishedEdit,
        loading: true,
        hasSuccessor: false,
      }),
    );
    expect(editHtml).toContain("src/app.ts");
    expect(editHtml).toContain("+1");
    expect(editHtml).toContain("-1");
    expect(editHtml).not.toContain("const b = 99;");

    // write 运行中同样只展示文件标题行，不自动撑开 12 行代码框
    const runningWrite = makeTool(
      "write",
      { path: "src/new-mod.ts", content: "export const SECRET_PREVIEW_BODY = 42;\n" },
      [],
    );
    const writeHtml = render(
      React.createElement(WorkspaceActionStep, {
        tool: runningWrite,
        loading: true,
        hasSuccessor: false,
      }),
    );
    expect(writeHtml).toContain("src/new-mod.ts");
    expect(writeHtml).not.toContain("SECRET_PREVIEW_BODY");
  });

  test("短促 bash 命令在驻留阈值（450ms）前保持单行安静，不闪出终端输出框", () => {
    expect(BASH_AUTO_EXPAND_DELAY_MS).toBe(450);
    const runningBash = makeTool(
      "bash",
      { command: "git status --short" },
      [{ type: "text", text: "M src/index.ts\n" }],
    );

    const bashHtml = render(
      React.createElement(WorkspaceActionStep, {
        tool: runningBash,
        loading: true,
        hasSuccessor: false,
      }),
    );
    expect(bashHtml).toContain("git status --short");
    expect(bashHtml).not.toContain("M src/index.ts");
  });

  test("首轮思考立即挂载预览，而多步工具间短过渡思考（isTransitional=true）初始保持单行不撑开 96px 预览窗", () => {
    expect(TRANSITIONAL_REASONING_DWELL_MS).toBe(900);
    const liveReasoning: ReasoningPart = {
      type: "reasoning",
      reasoning: "**分析下一步文件**\n准备检查模块依赖关系",
      createdAt: "2026-12-13T04:00:00.000Z",
      finishedAt: null,
    };

    const initialHtml = render(
      React.createElement(ReasoningStepPart, {
        reasoning: liveReasoning,
        messageLoading: true,
        isTransitional: false,
      }),
    );
    expect(initialHtml).toContain("reasoning-markdown");
    expect(initialHtml).toContain("分析下一步文件");

    const transitionalHtml = render(
      React.createElement(ReasoningStepPart, {
        reasoning: liveReasoning,
        messageLoading: true,
        isTransitional: true,
      }),
    );
    // 标题行照常展示提取出的当前思考小标题，但下方 96px Markdown 预览窗在 <900ms 期间不挂载撑高
    expect(transitionalHtml).toContain("分析下一步文件");
    expect(transitionalHtml).not.toContain("reasoning-markdown");
  });

  test("Collapse 双帧展开调度在 StrictMode 挂载→清理→重挂下自愈推进到 1fr，且已展开后零冗余帧", () => {
    let nextRafId = 1;
    const queue = new Map<number, FrameRequestCallback>();
    const fakeRaf = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      queue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    const fakeCaf = ((id: number) => {
      queue.delete(id);
    }) as typeof cancelAnimationFrame;
    const flushNextFrame = () => {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, cb] of entries) cb(16);
    };

    let expanded = false;
    let settled = false;

    // 模拟 StrictMode 第 1 次 useLayoutEffect 挂载 + 立即清理（未等到第 1 帧 rAF 触发）
    const cleanup1 = scheduleDoubleRafExpand(
      true,
      expanded,
      false,
      (settleNow) => {
        expanded = true;
        if (settleNow) settled = true;
      },
      fakeRaf,
      fakeCaf,
    );
    expect(queue.size).toBe(1);
    cleanup1?.();
    expect(queue.size).toBe(0);
    expect(expanded).toBe(false);

    // 模拟 StrictMode 第 2 次 useLayoutEffect 重挂：因 expanded 仍为 false，必须自愈续排双帧而不是永久卡在 0fr
    scheduleDoubleRafExpand(
      true,
      expanded,
      false,
      (settleNow) => {
        expanded = true;
        if (settleNow) settled = true;
      },
      fakeRaf,
      fakeCaf,
    );
    expect(queue.size).toBe(1);
    flushNextFrame(); // 外层 rAF → 排入内层 rAF
    expect(expanded).toBe(false);
    expect(queue.size).toBe(1);
    flushNextFrame(); // 内层 rAF → 切至 1fr
    expect(expanded).toBe(true);
    expect(settled).toBe(false);

    // 一旦已切至 1fr，后续重跑不再排任何 rAF
    const noopCleanup = scheduleDoubleRafExpand(
      true,
      expanded,
      false,
      () => {},
      fakeRaf,
      fakeCaf,
    );
    expect(noopCleanup).toBeUndefined();
    expect(queue.size).toBe(0);

    // 客户端环境下 animateOnMount=true 首帧以 0fr 起步，而默认历史静态挂载首帧直接 1fr
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
    };
    try {
      const animatedMountHtml = render(
        React.createElement(Collapse, { open: true, animateOnMount: true }, "动态新增步骤"),
      );
      expect(animatedMountHtml).toContain("grid-template-rows:0fr");

      const staticMountHtml = render(
        React.createElement(Collapse, { open: true, animateOnMount: false }, "历史静态步骤"),
      );
      expect(staticMountHtml).toContain("grid-template-rows:1fr");
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  test("被插件否决（veto）但尚无 diff 的 edit 步骤仍挂载并展开否决说明正文", () => {
    const vetoedEdit: ToolPart = {
      ...makeTool("edit", { path: ".env.production" }, []),
      metadata: {
        attribution: {
          blockedBy: { pluginId: "pi:guard", reason: "禁止修改生产密钥文件" },
        },
      },
    };

    const html = render(
      React.createElement(WorkspaceActionStep, {
        tool: vetoedEdit,
        loading: false,
        hasSuccessor: true,
      }),
    );
    expect(html).toContain(".env.production");
    expect(html).toContain("禁止修改生产密钥文件");
  });
});
