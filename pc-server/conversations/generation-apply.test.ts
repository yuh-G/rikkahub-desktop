// conversations/generation-apply — issue #59 每工具计时戳行为锁。
// 工具卡此前用消息级 createdAt/finishedAt 计时:工具完成后(徽章已切"用时")秒数仍随
// 整条消息的流式墙钟涨,"加载技能用时X秒一直增加"。锁定新契约:
// - 建卡事件落 metadata.toolStartedAt;
// - 终局 tool_result(final 缺省/true)落 metadata.toolFinishedAt,只补不覆盖;
// - partial(final:false)与 pending 哨兵只刷 output,不落终点戳(秒数继续走表)。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { defaultState } from "../app-config/defaults";
import type { Conversation, Message, MessageNode } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { createGenerationEventApplier } from "./generation-apply";

const priorState = state;
beforeAll(() => {
  setState(defaultState());
});
afterAll(() => {
  if (priorState) setState(priorState);
});

function makeTarget() {
  const message: Message = {
    id: "msg-1",
    role: "ASSISTANT",
    parts: [],
    annotations: [],
    createdAt: new Date().toISOString(),
    finishedAt: null,
    translation: null,
    modelId: "m1",
    usage: null,
  };
  const node: MessageNode = { id: "node-1", messages: [message], selectIndex: 0 };
  const conversation: Conversation = {
    id: "conv-1",
    assistantId: "a1",
    title: "t",
    messages: [node],
    isPinned: false,
    createAt: Date.now(),
    updateAt: Date.now(),
    systemPrompt: null,
    chatSuggestions: [],
  };
  return { conversation, node, message };
}

function toolPartOf(message: Message) {
  const part = message.parts.find((p) => p.type === "tool");
  if (!part || part.type !== "tool") throw new Error("tool part not found");
  return part;
}

describe("generation-apply:每工具计时戳(issue #59)", () => {
  test("建卡同时落顶层 startedAt 与 metadata.toolStartedAt;终局 tool_result 落顶层 finishedAt 与 toolFinishedAt", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c1", toolName: "use_skill", input: "{}", approvalState: { type: "auto" } });
    const createdPart = toolPartOf(target.message);
    const startedAt = createdPart.metadata?.toolStartedAt;
    expect(typeof startedAt).toBe("string");
    expect(createdPart.startedAt).toBe(startedAt as string);
    expect(createdPart.finishedAt).toBeUndefined();

    apply({ kind: "tool_result", toolCallId: "c1", output: [{ type: "text", text: "ok" }] });
    const finishedPart = toolPartOf(target.message);
    const meta = finishedPart.metadata as Record<string, unknown>;
    expect(typeof meta.toolFinishedAt).toBe("string");
    expect(finishedPart.finishedAt).toBe(meta.toolFinishedAt as string);
    // 起点不因终局帧漂移
    expect(meta.toolStartedAt).toBe(startedAt);
    expect(finishedPart.startedAt).toBe(startedAt as string);
  });

  test("多轮 usage 事件累计 stepCount、更新单步 lastUsage 与顶层 generationTimeMs", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({
      kind: "usage",
      usage: { promptTokens: 12000, completionTokens: 300, cachedTokens: 8000, totalTokens: 12300, generationMs: 1400 },
    });
    expect(target.message.stepCount).toBe(1);
    expect(target.message.generationTimeMs).toBe(1400);
    expect((target.message.lastUsage as { promptTokens?: number })?.promptTokens).toBe(12000);

    apply({
      kind: "usage",
      usage: { promptTokens: 14500, completionTokens: 520, cachedTokens: 11000, totalTokens: 15020, generationMs: 2850 },
    });
    expect(target.message.stepCount).toBe(2);
    expect(target.message.generationTimeMs).toBe(2850);
    expect((target.message.lastUsage as { promptTokens?: number; completionTokens?: number })?.promptTokens).toBe(14500);
    expect((target.message.lastUsage as { completionTokens?: number })?.completionTokens).toBe(520);
  });

  test("partial(final:false)只刷 output,不落 toolFinishedAt", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c2", toolName: "bash", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "tool_result", toolCallId: "c2", output: [{ type: "text", text: "partial" }], final: false });
    const part = toolPartOf(target.message);
    expect(part.metadata?.toolFinishedAt).toBeUndefined();
    expect(part.output).toEqual([{ type: "text", text: "partial" }]);
  });

  test("结果带的 metadata(插件否决署名)合并进卡片,不丢建卡时的", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c4", toolName: "read", input: "{}", approvalState: { type: "auto" }, metadata: { attribution: { pluginId: "dev:p" } } });
    apply({ kind: "tool_result", toolCallId: "c4", output: [{ error: "blocked" }], metadata: { attribution: { pluginId: "dev:p", blockedBy: { pluginId: "dev:g", reason: "r" } } } });
    const meta = toolPartOf(target.message).metadata as Record<string, unknown>;
    expect(meta.attribution).toEqual({ pluginId: "dev:p", blockedBy: { pluginId: "dev:g", reason: "r" } });
    expect(typeof meta.toolStartedAt).toBe("string");
    expect(typeof meta.toolFinishedAt).toBe("string");
  });

  test("pending 哨兵(ask_user)不落 toolFinishedAt,秒数继续走表", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c3", toolName: "ask_user", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "tool_result", toolCallId: "c3", output: [{ pending: true }] });
    const part = toolPartOf(target.message);
    expect(part.metadata?.toolFinishedAt).toBeUndefined();
    // 终局答复(经 tool_result 无 final)之后才定格(map 替换 part,重取新引用)
    apply({ kind: "tool_result", toolCallId: "c3", output: [{ type: "text", text: '{"answers":{}}' }] });
    expect(typeof toolPartOf(target.message).metadata?.toolFinishedAt).toBe("string");
  });

  test("终局戳只补不覆盖:同 id 重发终局帧保首次定格", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c4", toolName: "read", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "tool_result", toolCallId: "c4", output: [{ type: "text", text: "v1" }] });
    const first = toolPartOf(target.message).metadata?.toolFinishedAt;
    apply({ kind: "tool_result", toolCallId: "c4", output: [{ type: "text", text: "v2" }] });
    const part = toolPartOf(target.message);
    expect(part.metadata?.toolFinishedAt).toBe(first);
    expect(part.output).toEqual([{ type: "text", text: "v2" }]); // output 仍随后帧刷新
  });
});

describe("generation-apply:落点是活视图(steer 边界换绑)", () => {
  test("换绑后事件落进新消息,旧消息一个字节不变", () => {
    // 事故形态(2026-09-20 用户实测 2-1/2-2):应用器创建时解构缓存了落点,steer 分裂
    // 换绑后第二轮正文继续写进已定格的 ai_1,ai_2 空到收尾才被整段回填。锁定:每事件现读。
    const first = makeTarget();
    const second = makeTarget();
    second.message.id = "msg-2";
    second.node.id = "node-2";
    let current = { node: first.node, message: first.message };
    const apply = createGenerationEventApplier({
      conversation: first.conversation,
      get node() {
        return current.node;
      },
      get message() {
        return current.message;
      },
    });

    apply({ kind: "text_delta", text: "第一段" });
    current = { node: second.node, message: second.message };
    apply({ kind: "text_delta", text: "第二段" });
    apply({ kind: "tool_call_created", toolCallId: "t-after", toolName: "read", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "usage", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } });

    expect(first.message.parts).toEqual([{ type: "text", text: "第一段" }]);
    expect(first.message.usage).toBeNull();
    expect(second.message.parts.map((p) => p.type)).toEqual(["text", "tool"]);
    expect(second.message.parts[0]).toEqual({ type: "text", text: "第二段" });
    expect((second.message.usage as { totalTokens?: number } | null)?.totalTokens).toBe(3);
  });
});
