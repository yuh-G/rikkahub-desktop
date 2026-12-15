// inference-engine/conversation-encoding.test.ts — 单次富化产物派生与协议投影单测
import { describe, expect, test } from "bun:test";
import type { Assistant, Model, Provider } from "../foundation/types";
import { message } from "../foundation/utils";
import {
  buildGoogleRequestBody,
  conversationResponseApiInputFromPrepared,
  shapingContextFromPrepared,
  type PreparedConversation,
} from "./conversation-encoding";

const visionModel = {
  id: "m-vision",
  modelId: "gemini-2.5-pro",
  abilities: [],
  inputModalities: ["TEXT", "IMAGE"],
  outputModalities: ["TEXT"],
} as unknown as Model;

const textOnlyModel = {
  id: "m-text",
  modelId: "gpt-4.1-mini",
  abilities: ["TOOL"],
  inputModalities: ["TEXT"],
  outputModalities: ["TEXT"],
} as unknown as Model;

const baseProvider = {
  id: "p1",
  name: "Official",
  type: "openai",
  baseUrl: "https://api.openai.com/v1",
} as unknown as Provider;

const baseAssistant = {
  id: "a1",
  mcpServers: [],
  temperature: 0.7,
} as unknown as Assistant;

describe("shapingContextFromPrepared", () => {
  test("末尾为 USER 消息时 lastMessageRole=user;视觉模型含图片时 hasImages=true", () => {
    const prepared: PreparedConversation = {
      systemText: "sys",
      messages: [
        message("USER", [
          { type: "image", url: "data:image/png;base64,QUJD" },
          { type: "text", text: "看图" },
        ]),
      ],
      provider: baseProvider,
      model: visionModel,
    };
    expect(shapingContextFromPrepared(prepared)).toEqual({
      lastMessageRole: "user",
      hasImages: true,
    });
  });

  test("非视觉模型图片带 ocrText 被剥离后 hasImages=false;工具审批恢复末尾为 ToolPart 时 lastMessageRole=tool", () => {
    const prepared: PreparedConversation = {
      systemText: "sys",
      messages: [
        message("USER", [
          { type: "image", url: "data:image/png;base64,QUJD", metadata: { ocrText: "文字" } },
        ]),
        message("ASSISTANT", [
          {
            type: "tool",
            toolCallId: "c1",
            toolName: "bash",
            input: "{}",
            output: [{ type: "text", text: "ok" }],
            approvalState: { type: "approved" },
          },
        ]),
      ],
      provider: baseProvider,
      model: textOnlyModel,
    };
    expect(shapingContextFromPrepared(prepared)).toEqual({
      lastMessageRole: "tool",
      hasImages: false,
    });
  });
});

describe("buildGoogleRequestBody & conversationResponseApiInputFromPrepared", () => {
  test("buildGoogleRequestBody 直接从 PreparedConversation 一跳产出 systemInstruction 与合并后的并行 functionResponse", () => {
    const history = [
      message("USER", [{ type: "text", text: "查两个接口" }]),
      {
        ...message("ASSISTANT", [
          {
            type: "tool",
            toolCallId: "t1",
            toolName: "api_a",
            input: '{"id":1}',
            output: [{ type: "text", text: "A" }],
            approvalState: { type: "auto" },
            metadata: { thoughtSignature: "sig_g1" },
          },
          {
            type: "tool",
            toolCallId: "t2",
            toolName: "api_b",
            input: '{"id":2}',
            output: [{ type: "text", text: "B" }],
            approvalState: { type: "auto" },
          },
        ]),
        modelId: visionModel.id,
      },
    ];
    const body = buildGoogleRequestBody("系统指令", history, visionModel, baseAssistant);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "系统指令" }] });
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(contents[1]!.parts).toHaveLength(2);
    expect(contents[1]!.parts[0]!.thoughtSignature).toBe("sig_g1");
    expect(contents[2]!.parts).toHaveLength(2);
  });

  test("conversationResponseApiInputFromPrepared 尊重主机方言与 includeHistoryReasoning 开关", () => {
    const history = [
      message("USER", [{ type: "text", text: "q1" }]),
      message("ASSISTANT", [
        { type: "reasoning", reasoning: "思考", createdAt: "2026-01-01T00:00:00Z" },
        { type: "text", text: "a1" },
      ]),
    ];
    const officialPrepared: PreparedConversation = {
      systemText: "",
      messages: history,
      provider: baseProvider,
      model: textOnlyModel,
    };
    const itemsWithReasoning = conversationResponseApiInputFromPrepared(officialPrepared);
    expect(itemsWithReasoning.some((item) => item.type === "reasoning")).toBe(true);

    const disabledPrepared: PreparedConversation = {
      ...officialPrepared,
      provider: { ...baseProvider, includeHistoryReasoning: false },
    };
    const itemsWithoutReasoning = conversationResponseApiInputFromPrepared(disabledPrepared);
    expect(itemsWithoutReasoning.some((item) => item.type === "reasoning")).toBe(false);
  });
});
