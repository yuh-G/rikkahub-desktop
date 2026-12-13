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
});
