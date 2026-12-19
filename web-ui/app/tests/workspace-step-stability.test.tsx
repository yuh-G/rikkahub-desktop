// tests/workspace-step-stability.test.tsx — 工作区过程大卡与动作步骤沉稳度契约：
// 1. ChainOfThought 默认保持 4 步可见尾窗，超窗前序步骤初始未挂载且展开后全量可见；
// 2. 例行 edit / write / bash 步骤默认均保持单行安静摘要（不自动弹开 Diff/代码/终端黑框）；
// 3. 对话模式首轮深度思考立即挂载预览，而工作区模式（autoPreview=false）全程默认单行静默（标题照常轮换，不撑开 96px 预览窗）；
// 4. 工作区容器下除 search_web（低频外部取证保持展开）与失败/否决诊断外，其余思维链与常规工具一律默认单行。
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ChainOfThought,
  ChainOfThoughtStep,
  DEFAULT_CHAIN_VISIBLE_STEPS,
} from "~/components/message/chain-of-thought";
import { MessageParts } from "~/components/message/message-part";
import {
  ReasoningStepPart,
  TRANSITIONAL_REASONING_DWELL_MS,
} from "~/components/message/parts/reasoning-step-part";
import { WorkspaceActionStep } from "~/components/message/parts/workspace-tool-part";
import { PaneContainerProvider } from "~/components/workspace/pane-container-context";
import Markdown from "~/components/markdown/markdown";
import { Collapse, scheduleDoubleRafExpand } from "~/components/ui/collapse";
import { TooltipProvider } from "~/components/ui/tooltip";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import type { ReasoningPart, ToolPart, UIMessagePart } from "~/types";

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

  test("edit / write / bash 例行步骤在运行中与完工态默认均保持单行摘要，不自动弹开 Diff/代码/终端输出框", () => {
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

    const editHtml = render(
      React.createElement(WorkspaceActionStep, {
        tool: finishedEdit,
        loading: true,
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
      }),
    );
    expect(writeHtml).toContain("src/new-mod.ts");
    expect(writeHtml).not.toContain("SECRET_PREVIEW_BODY");

    // bash 运行中同样默认保持单行安静（不自动弹开黑色终端框），由用户按需点击展开
    const runningBash = makeTool(
      "bash",
      { command: "git status --short" },
      [{ type: "text", text: "M src/index.ts\n" }],
    );
    const bashHtml = render(
      React.createElement(WorkspaceActionStep, {
        tool: runningBash,
        loading: true,
      }),
    );
    expect(bashHtml).toContain("git status --short");
    expect(bashHtml).not.toContain("M src/index.ts");
  });

  test("对话模式首轮思考立即挂载预览，而工作区模式（autoPreview=false）全程默认单行不撑开 96px 预览窗", () => {
    expect(TRANSITIONAL_REASONING_DWELL_MS).toBe(900);
    const liveReasoning: ReasoningPart = {
      type: "reasoning",
      reasoning: "**分析下一步文件**\n准备检查模块依赖关系",
      createdAt: "2026-12-13T04:00:00.000Z",
      finishedAt: null,
    };

    const chatInitialHtml = render(
      React.createElement(ReasoningStepPart, {
        reasoning: liveReasoning,
        messageLoading: true,
        isTransitional: false,
        autoPreview: true,
      }),
    );
    expect(chatInitialHtml).toContain("reasoning-markdown");
    expect(chatInitialHtml).toContain("分析下一步文件");

    const chatTransitionalHtml = render(
      React.createElement(ReasoningStepPart, {
        reasoning: liveReasoning,
        messageLoading: true,
        isTransitional: true,
        autoPreview: true,
      }),
    );
    expect(chatTransitionalHtml).toContain("分析下一步文件");
    expect(chatTransitionalHtml).not.toContain("reasoning-markdown");

    const workspaceInitialHtml = render(
      React.createElement(ReasoningStepPart, {
        reasoning: liveReasoning,
        messageLoading: true,
        isTransitional: false,
        autoPreview: false,
      }),
    );
    // 工作区首轮思考同样只展示单行小标题，不挂载 Markdown 预览框
    expect(workspaceInitialHtml).toContain("分析下一步文件");
    expect(workspaceInitialHtml).not.toContain("reasoning-markdown");
  });

  test("MessageParts 按容器差异化：工作区保留 4 步可见尾窗与 search_web 默认展开，其余思考与工具一律单行静默", () => {
    const sampleParts: UIMessagePart[] = [
      {
        type: "reasoning",
        reasoning: "**梳理工程目录**\n需要核对核心入口文件",
        createdAt: "2026-12-19T10:00:00.000Z",
        finishedAt: null,
      },
      makeTool(
        "memory_tool",
        { action: "create" },
        [{ type: "text", text: JSON.stringify({ content: "SECRET_MEMORY_NOTE" }) }],
      ),
      makeTool(
        "scrape_web",
        { url: "https://docs.example.com/guide" },
        [{ type: "text", text: JSON.stringify({ urls: [{ url: "https://docs.example.com/guide", content: "DOC" }] }) }],
      ),
      makeTool(
        "search_web",
        { query: "rikkahub workspace ux" },
        [
          {
            type: "text",
            text: JSON.stringify({
              items: [
                {
                  id: "s1",
                  url: "https://official.example.org/spec",
                  title: "Official Workspace UX Spec",
                  domain: "official.example.org",
                },
              ],
            }),
          },
        ],
      ),
    ];

    const chatHtml = render(
      React.createElement(
        PaneContainerProvider,
        { container: CHAT_CONTAINER },
        React.createElement(MessageParts, {
          parts: sampleParts,
          loading: true,
          messageId: "msg-chat",
        }),
      ),
    );
    expect(chatHtml).toContain("reasoning-markdown");
    expect(chatHtml).toContain("SECRET_MEMORY_NOTE");
    expect(chatHtml).toContain("Official Workspace UX Spec");
    expect(chatHtml).toContain("https://docs.example.com/guide");

    const workspaceHtml = render(
      React.createElement(
        PaneContainerProvider,
        { container: "ws-alpha" },
        React.createElement(MessageParts, {
          parts: sampleParts,
          loading: true,
          messageId: "msg-ws",
        }),
      ),
    );
    // 1. 思维链与常规工具（memory_tool）在工作区默认收起单行，不展示子体正文
    expect(workspaceHtml).toContain("梳理工程目录");
    expect(workspaceHtml).not.toContain("reasoning-markdown");
    expect(workspaceHtml).not.toContain("SECRET_MEMORY_NOTE");
    // 2. scrape_web 目标地址直接收进单行标题
    expect(workspaceHtml).toContain("https://docs.example.com/guide");
    // 3. search_web 在工作区照常默认展开结果摘要列表
    expect(workspaceHtml).toContain("Official Workspace UX Spec");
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
      // 必须锁死单列轨道 minmax(0,1fr) 与内层 min-w-0，防止代码块/长表格 min-content 横向撑破思维链卡片右边界
      expect(staticMountHtml).toContain("grid-cols-[minmax(0,1fr)]");
      expect(staticMountHtml).toContain("min-w-0");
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
      }),
    );
    expect(html).toContain(".env.production");
    expect(html).toContain("禁止修改生产密钥文件");
  });

  test("思维链排版契约：左右严格对称 52px 呼吸边距、自然左对齐零折行拉伸、预览预留滚动条槽位与松散列表零空格横跳", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const cssText = fs.readFileSync(
      path.resolve(import.meta.dir, "../components/markdown/markdown.css"),
      "utf8",
    );
    expect(cssText).toMatch(
      /\.reasoning-markdown\s+:is\(p,\s*li,\s*blockquote\)\s*\{[^}]*text-align:\s*start;/,
    );
    expect(cssText).not.toMatch(/\.reasoning-markdown[^{]*\{[^}]*text-align:\s*justify/);
    expect(cssText).toMatch(
      /\.reasoning-markdown\s+:is\(h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\)\s*\{[^}]*font-size:\s*var\(--text-compact\);/,
    );
    expect(cssText).toMatch(/\.code-block\s*\{[^}]*text-left/);
    expect(cssText).toMatch(/\.rk-markdown-table-wrap\s*\{[^}]*text-start/);

    const liveReasoning: ReasoningPart = {
      type: "reasoning",
      reasoning: "1. 第一段推理内容用于校验卡片左右边距视觉平衡。\n\n2. 第二段松散列表不插入前导换行空格。",
      createdAt: "2026-12-13T04:00:00.000Z",
      finishedAt: null,
    };
    const previewHtml = render(
      React.createElement(ReasoningStepPart, {
        reasoning: liveReasoning,
        messageLoading: true,
        isTransitional: false,
      }),
    );
    expect(previewHtml).toContain("pl-2");
    expect(previewHtml).toContain("pr-7");
    expect(previewHtml).toContain("[scrollbar-gutter:stable]");

    // 松散列表 <li> 与内联 <p> 之间不得残留真实换行空白节点
    const staticListHtml = render(
      React.createElement(Markdown, {
        content: liveReasoning.reasoning,
        className: "reasoning-markdown",
      }),
    );
    expect(staticListHtml).toContain('data-streamdown="list-item"><p>');
    expect(staticListHtml).not.toContain('data-streamdown="list-item">\n<p>');
  });
});
