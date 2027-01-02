// C1(专题11复查):Claude prompt caching 契约测试——移植安卓 ClaudeProviderPromptCacheTest。
// 复查文档曾断言"PC 全库无 cache_control",实为误判:实现自 V1.0.0 起就在(orchestrator 顶层
// 断点 + message-builder 三个块级断点),但 PC 侧一直没有对应回归测试,契约无锁。本文件
// 按安卓测试用例逐条锁定:开关关=零标记;开=system 末块/tools 末项/倒数第二条真实 user
// 消息末块;5m 默认不发 ttl,1h 显式发;tool_result 消息不算真实 user 消息。
import { describe, expect, test } from "bun:test";

import {
  applyClaudeMessagesCacheControl,
  claudeCacheControlEphemeral,
  claudeMessagesFromUiMessages,
  claudeSystemContent,
  claudeToolsFromOpenAiTools,
  type ClaudeWireMessage,
} from "./message-builder";
import { message } from "../foundation/utils";
import type { Message, MessagePart, Model, Provider } from "../foundation/types";

const cachingOff = { type: "claude", promptCaching: false } as unknown as Provider;
const cachingOn = { type: "claude", promptCaching: true } as unknown as Provider;
const cachingOn1h = { type: "claude", promptCaching: true, promptCacheTtl: "1h" } as unknown as Provider;
const officialDefaultOn = { type: "claude", baseUrl: "https://api.anthropic.com/v1" } as unknown as Provider;
const visionModel = { id: "m-claude", modelId: "claude-sonnet-4-6", inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;

const tools = [
  { function: { name: "alpha", description: "a", parameters: { type: "object", properties: {} } } },
  { function: { name: "beta", description: "b", parameters: { type: "object", properties: {} } } },
];

function userMsg(text: string): Message {
  return message("USER", [{ type: "text", text }]);
}

function userPartsMsg(parts: MessagePart[]): Message {
  return message("USER", parts);
}

function assistantMsg(text: string): Message {
  return message("ASSISTANT", [{ type: "text", text }]);
}

function assistantToolMsg(callId: string, answerText: string): Message {
  return message("ASSISTANT", [
    {
      type: "tool",
      toolCallId: callId,
      toolName: "alpha",
      input: "{}",
      output: [{ type: "text", text: "result" }],
      approvalState: { type: "auto" },
    },
    ...(answerText ? [{ type: "text" as const, text: answerText }] : []),
  ]);
}

function cacheMarks(blocks: readonly any[]): any[] {
  return blocks.map((block) => block.cache_control ?? null);
}

describe("claudeCacheControlEphemeral", () => {
  test("5m 是 API 默认值,不发 ttl;1h 显式发", () => {
    expect(claudeCacheControlEphemeral(cachingOn)).toEqual({ type: "ephemeral" });
    expect(claudeCacheControlEphemeral(cachingOn1h)).toEqual({ type: "ephemeral", ttl: "1h" });
  });
});

describe("promptCaching=false", () => {
  test("system/tools/messages 任何位置都不出现 cache_control", () => {
    const system = claudeSystemContent("sys", cachingOff) as any[];
    expect(cacheMarks(system)).toEqual([null]);
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOff) as any[];
    expect(cacheMarks(toolList)).toEqual([null, null]);
    const messages = claudeMessagesFromUiMessages(
      [userMsg("q1"), assistantMsg("a1"), userMsg("q2")],
      cachingOff,
    );
    for (const msg of messages) {
      expect(cacheMarks(msg.content)).toEqual(msg.content.map(() => null));
    }
  });
});

describe("promptCaching=true", () => {
  test("system 末块与 tools 末项带 ephemeral 且默认无 ttl", () => {
    const system = claudeSystemContent("sys", cachingOn) as any[];
    expect(system[system.length - 1].cache_control).toEqual({ type: "ephemeral" });
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOn) as any[];
    expect(cacheMarks(toolList)).toEqual([null, { type: "ephemeral" }]);
  });

  test("无 system prompt 时返回 undefined,tools 断点不受影响", () => {
    expect(claudeSystemContent("", cachingOn)).toBeUndefined();
    expect(claudeSystemContent("   ", cachingOn)).toBeUndefined();
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOn) as any[];
    expect(toolList[toolList.length - 1].cache_control).toEqual({ type: "ephemeral" });
  });

  test("TTL 1h 时三类断点都带 ttl", () => {
    const system = claudeSystemContent("sys", cachingOn1h) as any[];
    expect(system[system.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOn1h) as any[];
    expect(toolList[toolList.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const messages = claudeMessagesFromUiMessages(
      [userMsg("q1"), assistantMsg("a1"), userMsg("q2")],
      cachingOn1h,
    );
    const first = messages[0]!;
    expect((first.content[first.content.length - 1] as any).cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("断点落在倒数第二条真实 user 消息的末块,最后一条不打", () => {
    const messages = claudeMessagesFromUiMessages(
      [userMsg("q1"), assistantMsg("a1"), userMsg("q2"), assistantMsg("a2"), userMsg("q3")],
      cachingOn,
    );
    const userIndices = messages
      .map((m, i) => (m.role === "user" ? i : -1))
      .filter((i) => i >= 0);
    expect(userIndices.length).toBe(3);
    const target = messages[userIndices[1]!]!;
    expect((target.content[target.content.length - 1] as any).cache_control).toEqual({ type: "ephemeral" });
    for (const idx of [userIndices[0]!, userIndices[2]!]) {
      expect(cacheMarks(messages[idx]!.content)).toEqual(messages[idx]!.content.map(() => null));
    }
  });

  test("只有一条真实 user 消息时 messages 里不打任何断点", () => {
    const messages = claudeMessagesFromUiMessages([userMsg("q1")], cachingOn);
    expect(cacheMarks(messages[0]!.content)).toEqual([null]);
  });

  test("tool_result 消息不算真实 user 消息(不吃断点也不参与计数,含混入补发文本形态)", () => {
    // q1 -> assistant(带工具轮 + 回复) -> q2:真实 user 只有 q1/q2,断点应在 q1
    const messages = claudeMessagesFromUiMessages(
      [userMsg("q1"), assistantToolMsg("call_1", "a1"), userMsg("q2")],
      cachingOn,
    );
    const toolResultMsg = messages.find(
      (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result"),
    )!;
    expect(cacheMarks(toolResultMsg.content)).toEqual(toolResultMsg.content.map(() => null));
    const q1 = messages[0]!;
    expect((q1.content[q1.content.length - 1] as any).cache_control).toEqual({ type: "ephemeral" });

    // 即使 tool_result user 消息末尾混入了 steer 补发文本,仍不得被当成真实 user 消息打断点
    const steeredWire: ClaudeWireMessage[] = [
      { role: "user", content: [{ type: "text", text: "q1" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "alpha", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: [{ type: "text", text: "ok" }] },
          { type: "text", text: "顺便注意格式" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: [{ type: "text", text: "q2" }] },
    ];
    const decorated = applyClaudeMessagesCacheControl(steeredWire, cachingOn);
    expect((decorated[0]!.content[0] as any).cache_control).toEqual({ type: "ephemeral" });
    expect(cacheMarks(decorated[2]!.content)).toEqual([null, null]);
  });
});

describe("Issue #74 回归锁:开启提示缓存时带图历史消息绝不被序列化为 base64 文本", () => {
  test("图片在首 + 文本在尾:首块保持 image 结构,末块 text 挂载 cache_control", () => {
    const messages = claudeMessagesFromUiMessages(
      [
        userPartsMsg([
          { type: "image", url: "data:image/jpeg;base64,QUJDRA==" },
          { type: "text", text: "图里有什么？" },
        ]),
        assistantMsg("这是一张示例图。"),
        userMsg("继续分析细节"),
      ],
      officialDefaultOn,
      visionModel,
    );
    expect(messages[0]!.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
      },
      {
        type: "text",
        text: "图里有什么？",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(JSON.stringify(messages)).not.toContain('\\"type\\":\\"image\\"');
  });

  test("文本在首 + 图片在尾:末块 image 原地挂载 cache_control(含 1h TTL)", () => {
    const messages = claudeMessagesFromUiMessages(
      [
        userPartsMsg([
          { type: "text", text: "请看这张截图" },
          { type: "image", url: "data:image/png;base64,WFla" },
        ]),
        assistantMsg("收到截图。"),
        userMsg("第二轮追问"),
      ],
      cachingOn1h,
      visionModel,
    );
    expect(messages[0]!.content).toEqual([
      { type: "text", text: "请看这张截图" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "WFla" },
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);
  });

  test("纯多图无文字历史消息:全部保持 image 块,仅最后一张图挂载 cache_control", () => {
    const messages = claudeMessagesFromUiMessages(
      [
        userPartsMsg([
          { type: "image", url: "data:image/png;base64,SU1HMQ==" },
          { type: "image", url: "data:image/webp;base64,SU1HMg==" },
        ]),
        assistantMsg("两张图已对比。"),
        userMsg("哪张更清晰？"),
      ],
      cachingOn,
      visionModel,
    );
    expect(messages[0]!.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "SU1HMQ==" },
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/webp", data: "SU1HMg==" },
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  test("超过 20 张图（25 张）的长历史开启提示缓存: 0 丢图、0 二次 JSON 序列化,且精确仅在倒数第 2 条真实 user 消息末尾打断点", () => {
    const turns = [];
    for (let i = 0; i < 25; i++) {
      turns.push(
        userPartsMsg([
          { type: "text", text: `图 #${i + 1}` },
          { type: "image", url: `data:image/png;base64,SU1HX18=${i}` },
        ]),
      );
      turns.push(assistantMsg(`已看图 #${i + 1}`));
    }
    turns.push(userMsg("请总结全部 25 张图"));

    const wire = claudeMessagesFromUiMessages(turns, officialDefaultOn, visionModel);
    const imgBlocks = wire.flatMap((m) => m.content.filter((b) => b.type === "image"));
    expect(imgBlocks).toHaveLength(25);
    expect(JSON.stringify(wire)).not.toContain('\\"type\\":\\"image\\"');

    // 倒数第 2 条真实 user 消息（即第 25 张图所在 user turn，wire 下标 48）末尾 image 块挂载 cache_control
    const secondLastUser = wire[48]!;
    expect(secondLastUser.role).toBe("user");
    expect((secondLastUser.content[1] as any).cache_control).toEqual({ type: "ephemeral" });
    // 其余历史 user 消息不重复挂断点（不超 Anthropic 4 个断点上限）
    expect((wire[0]!.content[1] as any).cache_control).toBeUndefined();
  });
});
