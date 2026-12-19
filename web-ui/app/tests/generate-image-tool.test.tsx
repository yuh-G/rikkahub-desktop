import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  GENERATE_IMAGE_TOOL_NAME,
  buildGenerateImageFailedPayload,
  buildGenerateImageSkippedPayload,
  buildGenerateImageSucceededPayload,
} from "@server/tools/generate-image-contract";
import { MessageParts } from "~/components/message/message-part";
import { GenerateImageToolCard } from "~/components/message/parts/generate-image-tool-card";
import { TooltipProvider } from "~/components/ui/tooltip";
import "~/i18n";
import { groupMessageParts } from "~/lib/message-grouping";
import { useSettingsStore } from "~/stores";
import type { Settings, ToolPart, UIMessagePart } from "~/types";

function makeGenerateImageToolPart(
  output: ToolPart["output"],
  inputObj: Record<string, unknown> = {
    prompt: "A futuristic glass pavilion floating over water at dusk",
    aspect_ratio: "16:9",
  },
): ToolPart {
  return {
    type: "tool",
    toolCallId: "call-img-1",
    toolName: GENERATE_IMAGE_TOOL_NAME,
    input: JSON.stringify(inputObj),
    output,
    approvalState: { type: "auto" },
  };
}

describe("对话生图工具 (generate_image) 前端分组与四态内联画框契约", () => {
  test("groupMessageParts：generate_image 始终作为顶层 imageTool 抽出，绝不被折叠隐藏进思维链步骤抽屉", () => {
    const parts: UIMessagePart[] = [
      { type: "reasoning", reasoning: "先构思赛博朋克开篇与配图构图…" },
      { type: "text", text: "雨水顺着全息霓虹招牌滑落。" },
      makeGenerateImageToolPart([]),
      { type: "text", text: "接下来有三个剧情走向：" },
    ];

    const blocks = groupMessageParts(parts);
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "content", "imageTool", "content"]);
  });

  test("四态无 Router 静态渲染：水波纹等待态、成功出图态、未配置快捷选模型态、失败原地重试态", () => {
    const mockSettings = {
      chatModelId: "uuid-deepseek",
      imageGenerationModelId: "",
      providers: [
        {
          id: "p-img",
          name: "OpenAI",
          type: "openai",
          enabled: true,
          apiKey: "sk-x",
          baseUrl: "https://api.openai.com/v1",
          models: [
            {
              id: "uuid-gpt-img",
              modelId: "gpt-image-1.5",
              displayName: "GPT Image 1.5",
              type: "IMAGE",
              inputModalities: ["TEXT", "IMAGE"],
              outputModalities: ["IMAGE"],
              abilities: [],
              tools: [],
            },
          ],
        },
      ],
    } as unknown as Settings;

    // 1. 生成中：内联渲染 Google 流体水波纹画框
    const waitingHtml = renderToStaticMarkup(
      <TooltipProvider>
        <MessageParts
          parts={[makeGenerateImageToolPart([])]}
          loading={true}
          conversationId="conv-ui-1"
        />
      </TooltipProvider>,
    );
    expect(waitingHtml).toContain('data-testid="chat-generate-image-waiting"');
    expect(waitingHtml).toContain('data-testid="water-ripple-waiting-frame"');
    expect(waitingHtml).toContain("16:9");

    // 2. 生成成功：渲染内联作品画框与模型比例注脚
    const succeededPayload = buildGenerateImageSucceededPayload({
      model: "GPT Image 1.5",
      provider: "OpenAI",
      aspectRatio: "16:9",
      sourceImage: "none",
      images: [{ id: "1", width: 1536, height: 1024 }],
    });
    const succeededHtml = renderToStaticMarkup(
      <TooltipProvider>
        <GenerateImageToolCard
          tool={makeGenerateImageToolPart([
            { type: "text", text: JSON.stringify(succeededPayload) },
            { type: "image", url: "/api/files/99/content" },
          ])}
          messageGenerating={false}
          conversationId="conv-ui-1"
          settingsOverride={mockSettings}
        />
      </TooltipProvider>,
    );
    expect(succeededHtml).toContain('data-testid="chat-generate-image-succeeded"');
    expect(succeededHtml).toContain("GPT Image 1.5");
    expect(succeededHtml).toContain("/api/files/99/content");
    // 无外框黑边、紧贴图片实际尺寸且图片自身直带苹果风圆角
    expect(succeededHtml).toContain("w-fit");
    expect(succeededHtml).toContain("rounded-[var(--ds-radius-lg)]");
    expect(succeededHtml).not.toContain("ring-[var(--ds-divider)]");

    // 3. 未配置生图模型 (skipped)：保留提示词并首帧同步选中可用生图模型 + 设为默认并出图按钮
    const skippedPayload = buildGenerateImageSkippedPayload({
      prompt: "A futuristic glass pavilion floating over water at dusk",
      aspectRatio: "16:9",
      sourceImage: "none",
    });
    const skippedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <GenerateImageToolCard
          tool={makeGenerateImageToolPart([
            { type: "text", text: JSON.stringify(skippedPayload) },
          ])}
          messageGenerating={false}
          conversationId="conv-ui-1"
          settingsOverride={mockSettings}
        />
      </TooltipProvider>,
    );
    expect(skippedHtml).toContain('data-testid="chat-generate-image-unconfigured"');
    expect(skippedHtml).toContain("A futuristic glass pavilion floating over water at dusk");
    expect(skippedHtml).toContain("设为默认并出图");

    // 4. 上游接口报错 (failed)：安静克制展示原因、保留提示词并提供原地重试按钮
    const failedPayload = buildGenerateImageFailedPayload({
      code: "UPSTREAM_GENERATION_ERROR",
      error: "Upstream HTTP 429: rate limit exceeded",
      prompt: "A futuristic glass pavilion floating over water at dusk",
      aspectRatio: "16:9",
      sourceImage: "none",
    });
    const failedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <GenerateImageToolCard
          tool={makeGenerateImageToolPart([
            { type: "text", text: JSON.stringify(failedPayload) },
          ])}
          messageGenerating={false}
          conversationId="conv-ui-1"
          settingsOverride={mockSettings}
        />
      </TooltipProvider>,
    );
    expect(failedHtml).toContain('data-testid="chat-generate-image-failed"');
    expect(failedHtml).toContain("Upstream HTTP 429: rate limit exceeded");
    expect(failedHtml).toContain("重试出图");
    expect(failedHtml).not.toContain('disabled=""');

    // 5. 所在消息仍在生成:工具已有结果时不再显示等待画框,但原地重试禁用至回复结束(与服务端 409 同口径)
    const failedWhileGeneratingHtml = renderToStaticMarkup(
      <TooltipProvider>
        <GenerateImageToolCard
          tool={makeGenerateImageToolPart([{ type: "text", text: JSON.stringify(failedPayload) }])}
          messageGenerating={true}
          conversationId="conv-ui-1"
          settingsOverride={mockSettings}
        />
      </TooltipProvider>,
    );
    expect(failedWhileGeneratingHtml).toContain('data-testid="chat-generate-image-failed"');
    expect(failedWhileGeneratingHtml).toContain('disabled=""');
    expect(failedWhileGeneratingHtml).toContain("回复完成后即可重试");
  });

  test("样式反腐败门禁：generate-image-tool-card.tsx 零 font-mono，100% 继承全局 UI 字体", () => {
    const src = readFileSync(
      join(import.meta.dir, "..", "components", "message", "parts", "generate-image-tool-card.tsx"),
      "utf8",
    );
    expect(src).not.toContain("font-mono");
  });

  test("场景模型设置页：图像生成行与其他 5 个带 Prompt 场景一致开放右侧编辑 Prompt 按钮", async () => {
    const { DefaultModelsSection } = await import("~/components/settings/default-models");
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <DefaultModelsSection
          settings={{ providers: [] } as unknown as Settings}
          onSettings={() => {}}
        />
      </TooltipProvider>,
    );
    const editButtons = html.match(/aria-label="(?:编辑 Prompt|Edit prompt)"/g) ?? [];
    // 7 个场景模型中除「主模型」外，提示词优化 / 快速模型 / 翻译 / 上下文压缩 / OCR / 图像生成共 6 行均具备编辑入口
    expect(editButtons.length).toBe(6);
  });
});
