import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { filterAnnotationsForAndroid } from "../backup/export";
import type { Conversation, MessagePart, Model } from "../foundation/types";
import { id, message } from "../foundation/utils";
import { flushSaveState, setState, state } from "../persistence/json-store";
import { attachOcrToImageParts } from "./auxiliary";
import { maybeAttachOcrFallbackAnnotation } from "./orchestrator";

const priorState = JSON.parse(JSON.stringify(state));

const textOnlyModel: Model = {
  id: "m-deepseek",
  modelId: "deepseek-v4.1-flash",
  displayName: "DeepSeek V4.1 Flash",
  type: "CHAT",
  inputModalities: ["TEXT"],
  outputModalities: ["TEXT"],
  abilities: ["TOOL"],
  tools: [],
};

const visionChatModel: Model = {
  id: "m-gpt4o",
  modelId: "gpt-4o",
  displayName: "GPT-4o",
  type: "CHAT",
  inputModalities: ["TEXT", "IMAGE"],
  outputModalities: ["TEXT"],
  abilities: ["TOOL"],
  tools: [],
};

beforeEach(() => {
  state.settings.ocrModelId = "";
  state.settings.providers = [
    {
      id: "p1",
      type: "openai",
      name: "Test Provider",
      enabled: true,
      apiKey: "sk-test",
      baseUrl: "https://api.example.com/v1",
      models: [textOnlyModel, visionChatModel],
    } as any,
  ];
});

afterAll(async () => {
  await flushSaveState();
  setState(priorState);
});

function buildConversation(nodes: Conversation["messages"]): Conversation {
  const now = Date.now();
  return {
    id: `conv-ocr-${id()}`,
    assistantId: "default",
    title: "OCR Test",
    systemPrompt: null,
    messages: nodes,
    chatSuggestions: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
  } as Conversation;
}

describe("无感 OCR 与模型侧意图感知引导注解契约", () => {
  test("未配置 OCR 时 attachOcrToImageParts 绝不抛错、绝不往用户图片写入 pending/failed 状态", async () => {
    const rawParts: MessagePart[] = [
      { type: "image", url: "/api/files/1/content" },
      { type: "text", text: "帮我看看这张图" },
    ];

    const attached = await attachOcrToImageParts(rawParts, textOnlyModel);
    expect(attached[0]).toEqual({ type: "image", url: "/api/files/1/content" });

    // 历史残留的旧版 ocrStatus / ocrError 在未配置状态下也会被自动剥干净
    const legacyDirty: MessagePart[] = [
      {
        type: "image",
        url: "/api/files/1/content",
        metadata: { ocrStatus: "failed", ocrError: "old error", prompt: "keep-me" },
      },
    ];
    const cleaned = await attachOcrToImageParts(legacyDirty, textOnlyModel);
    expect((cleaned[0] as any).metadata).toEqual({ prompt: "keep-me" });
  });

  test("读图场景(未调用 generate_image)且未配置 OCR:模型回复消息写入 ocr_fallback_error(unconfigured)", () => {
    const userMsg = message("USER", [
      { type: "image", url: "/api/files/1/content" },
      { type: "text", text: "提取这张发票的金额" },
    ]);
    const aiMsg = message("ASSISTANT", [{ type: "text", text: "抱歉，我无法直接查看图片。" }], textOnlyModel.id);
    const userNode = { id: "n-u1", messages: [userMsg], selectIndex: 0 };
    const aiNode = { id: "n-a1", messages: [aiMsg], selectIndex: 0 };
    const conv = buildConversation([userNode, aiNode]);

    maybeAttachOcrFallbackAnnotation(conv, aiNode, aiMsg, textOnlyModel);

    expect(aiMsg.annotations).toEqual([
      { type: "ocr_fallback_error", reason: "unconfigured" },
    ]);
  });

  test("生图/改图场景(本轮调用了 generate_image):即使未配置 OCR 也全程静默不出报错注解", () => {
    const userMsg = message("USER", [
      { type: "image", url: "/api/files/1/content" },
      { type: "text", text: "把这张照片改成水彩绘本风格" },
    ]);
    const aiMsg = message(
      "ASSISTANT",
      [
        {
          type: "tool",
          toolCallId: "tc-img-1",
          toolName: "generate_image",
          input: JSON.stringify({ prompt: "Watercolor style", source_image: "latest_user_image" }),
          output: [{ type: "text", text: '{"status":"succeeded"}' }],
          approvalState: { type: "auto" },
        },
        { type: "text", text: "已经为你转换成水彩绘本风格。" },
      ],
      textOnlyModel.id,
    );
    const userNode = { id: "n-u1", messages: [userMsg], selectIndex: 0 };
    const aiNode = { id: "n-a1", messages: [aiMsg], selectIndex: 0 };
    const conv = buildConversation([userNode, aiNode]);

    maybeAttachOcrFallbackAnnotation(conv, aiNode, aiMsg, textOnlyModel);

    expect(aiMsg.annotations).toEqual([]);
  });

  test("多轮防骚扰:第 1 轮有未识别图片,第 2 轮用户仅发送纯文字时绝不重复挂载 OCR 引导卡", () => {
    const u1 = {
      id: "n-u1",
      messages: [message("USER", [{ type: "image", url: "/api/files/1/content" }])],
      selectIndex: 0,
    };
    const a1 = {
      id: "n-a1",
      messages: [message("ASSISTANT", [{ type: "text", text: "无法看图" }], textOnlyModel.id)],
      selectIndex: 0,
    };
    const u2 = {
      id: "n-u2",
      messages: [message("USER", [{ type: "text", text: "帮我写一段快排" }])],
      selectIndex: 0,
    };
    const a2Msg = message("ASSISTANT", [{ type: "text", text: "好的，代码如下" }], textOnlyModel.id);
    const a2 = { id: "n-a2", messages: [a2Msg], selectIndex: 0 };
    const conv = buildConversation([u1, a1, u2, a2]);

    maybeAttachOcrFallbackAnnotation(conv, a2, a2Msg, textOnlyModel);

    expect(a2Msg.annotations).toEqual([]);
  });

  test("已配置 OCR 但上游请求失败:读图场景写入 failed 与具体报错详情;原生视觉主模型与已成功 OCR 均零提示", () => {
    state.settings.ocrModelId = visionChatModel.id;
    const failedUserMsg = message("USER", [
      {
        type: "image",
        url: "/api/files/1/content",
        metadata: { ocrError: "HTTP 429: Rate limit exceeded" },
      },
    ]);
    const aiMsg = message("ASSISTANT", [{ type: "text", text: "未读取到文字" }], textOnlyModel.id);
    const uNode = { id: "n-u1", messages: [failedUserMsg], selectIndex: 0 };
    const aNode = { id: "n-a1", messages: [aiMsg], selectIndex: 0 };
    const conv = buildConversation([uNode, aNode]);

    maybeAttachOcrFallbackAnnotation(conv, aNode, aiMsg, textOnlyModel);
    expect(aiMsg.annotations).toEqual([
      {
        type: "ocr_fallback_error",
        reason: "failed",
        message: "HTTP 429: Rate limit exceeded",
      },
    ]);

    // 原生视觉主模型不挂 OCR 提示
    const visionAiMsg = message("ASSISTANT", [{ type: "text", text: "看到了" }], visionChatModel.id);
    const visionANode = { id: "n-a2", messages: [visionAiMsg], selectIndex: 0 };
    const visionConv = buildConversation([uNode, visionANode]);
    maybeAttachOcrFallbackAnnotation(visionConv, visionANode, visionAiMsg, visionChatModel);
    expect(visionAiMsg.annotations).toEqual([]);

    // 已成功提取 ocrText 时零提示
    const okUserNode = {
      id: "n-u-ok",
      messages: [
        message("USER", [
          {
            type: "image",
            url: "/api/files/1/content",
            metadata: { ocrText: "总计 ¥128.00", ocrDone: true },
          },
        ]),
      ],
      selectIndex: 0,
    };
    const okAiMsg = message("ASSISTANT", [{ type: "text", text: "总计 128 元" }], textOnlyModel.id);
    const okAiNode = { id: "n-a-ok", messages: [okAiMsg], selectIndex: 0 };
    const okConv = buildConversation([okUserNode, okAiNode]);
    maybeAttachOcrFallbackAnnotation(okConv, okAiNode, okAiMsg, textOnlyModel);
    expect(okAiMsg.annotations).toEqual([]);
  });

  test("中途注入纯文字 steered 消息分裂回答节点后:仍可跨过 steered 节点溯源到起始带图用户消息并正确挂载 OCR 引导注解", () => {
    const uStart = {
      id: "n-u-start",
      messages: [
        message("USER", [
          { type: "image", url: "/api/files/1/content" },
          { type: "text", text: "结合这张架构图查一下相关资料" },
        ]),
      ],
      selectIndex: 0,
    };
    const aiPart1 = {
      id: "n-a1",
      messages: [message("ASSISTANT", [{ type: "text", text: "正在查询..." }], textOnlyModel.id)],
      selectIndex: 0,
    };
    const steeredMsg = message("USER", [{ type: "text", text: "顺便重点分析延迟瓶颈" }]);
    steeredMsg.annotations.push({ type: "steered" });
    const uSteered = { id: "n-u-steer", messages: [steeredMsg], selectIndex: 0 };
    const aiFinalMsg = message("ASSISTANT", [{ type: "text", text: "分析如下" }], textOnlyModel.id);
    const aiPart2 = { id: "n-a2", messages: [aiFinalMsg], selectIndex: 0 };

    const conv = buildConversation([uStart, aiPart1, uSteered, aiPart2]);
    maybeAttachOcrFallbackAnnotation(conv, aiPart2, aiFinalMsg, textOnlyModel);

    expect(aiFinalMsg.annotations).toEqual([
      { type: "ocr_fallback_error", reason: "unconfigured" },
    ]);
  });

  test("跨端备份导出过滤:ocr_fallback_error 属于 PC-only 注解,导出至移动端备份时自动剥离", () => {
    const filtered = filterAnnotationsForAndroid([
      { type: "ocr_fallback_error", reason: "unconfigured" },
      { type: "url_citation", title: "Docs", url: "https://example.com" },
    ]);
    expect(filtered).toEqual([
      { type: "url_citation", title: "Docs", url: "https://example.com" },
    ]);
  });
});
