// conversations/pi-route.test.ts — generateAnswer 路由切换端到端(P3;P7 改 unified 断言)
//
// 钉住编排器的三条 P3 不变式(方案 §六),P7 起观测点从 jsonl 换成会话行数据:
//   1) 工作区会话 → pi 引擎:回答落 parts、pi 原生条目落私有表并封存(P3.4)、上下文从
//      DB 历史灌注回放(上游请求体携带历史即硬证据)、压缩记录字段就位;
//   2) 非工作区会话 → 聊天引擎原路(同一编排器入口,零 pi 痕迹);
//   3) 审批 API 全链路:pending 时生成保持在跑,POST tool-approval 原地放行,
//      不重触发生成(上游请求数不涨即硬证据)。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-piroute-test-"));

const conversations = await import("./index");
const { configureWorkingSet, registerConversation } = await import("./working-set");
const { getConversationMeta } = await import("./read-queries");
const { compressing, generating } = await import("./generation-state");
const { compactEngineConversation, generateAnswer, resolveEngineForConversation } = await import("./orchestrator");
const ws = await import("../workspace");
const { defaultAssistant } = await import("../assistants");
const { defaultState } = await import("../app-config/defaults");
const { setState, state } = await import("../persistence/json-store");
// 解构的 state 固化 import 时刻的值(setState 整体换对象后即 stale);命名空间对象的
// 属性访问是 live 的,需要读"当前 state"的测试用 jsonStore.state。
const jsonStore = await import("../persistence/json-store");
const { model, provider } = await import("../model-providers");
const { pendingToolApprovalCount } = await import("../inference-engine/approval-gate");
const { handleConversationRoutes } = await import("../api/handlers/conversations");
const { handleCommandRoutes } = await import("../api/handlers/commands");
const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
const { useInProcessPiDriver } = await import("../test-utils/in-process-pi");
const { appendEngineEntries, engineVisibleDigest, loadEngineEntries, readEngineSessionHeader, writeEngineSessionHeader } = await import("./engine-entries");

import type { Conversation, State } from "../foundation/types";
import type { FakeOpenAiSseServer, FakeSseTurn } from "../test-utils/fake-openai-sse";
import { DEFAULT_OUTPUT_TOKENS } from "../model-providers/request-dialect";

const priorState = state;
const db = conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: (convId) => {
    const meta = getConversationMeta(db, convId);
    if (!meta) return undefined;
    meta.messages = conversations.loadConversationNodesFromDb(db, convId);
    return meta;
  },
  isGenerating: (id) => generating.has(id),
  hasSseClients: () => false,
  hasDirty: () => false,
});

const servers: FakeOpenAiSseServer[] = [];
const restorePiDriver = useInProcessPiDriver();
afterAll(async () => {
  restorePiDriver();
  setState(priorState);
  await Promise.all(servers.map((server) => server.close()));
});

/** 每用例独立假上游 + 独立 state(chatModelId 指向该上游),脚本互不串扰。
 *  reasoningModel:给模型标 REASONING 能力(pi 侧映射 reasoning=true)——请求口径
 *  回归用(推理模型才触发 pi 的 developer 角色分支,见 model-bridge compat 覆盖)。
 *  maxTokens/systemPrompt:写进助手配置,跨引擎方言平价用例用(两引擎读同一配置)。 */
async function installUpstream(turns: FakeSseTurn[], opts?: { reasoningModel?: boolean; maxTokens?: number; systemPrompt?: string; reasoningLevel?: string }) {
  const server = await startFakeOpenAiSse(turns);
  servers.push(server);
  const ourModel = model("fake-model", "Route Test Model");
  if (opts?.reasoningModel) ourModel.abilities.push("REASONING");
  const ourProvider = provider({
    id: crypto.randomUUID(),
    name: "Route Test Provider",
    baseUrl: server.baseUrl,
    apiKey: "sk-test",
    enabled: true,
    models: [ourModel],
  });
  const next = defaultState();
  next.settings.assistantId = "a1";
  next.settings.assistants = [{
    ...defaultAssistant(),
    id: "a1",
    name: "route-e2e",
    ...(opts?.maxTokens != null ? { maxTokens: opts.maxTokens } : {}),
    ...(opts?.systemPrompt != null ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts?.reasoningLevel != null ? { reasoningLevel: opts.reasoningLevel } : {}),
  }];
  next.settings.providers = [ourProvider];
  next.settings.chatModelId = ourModel.id;
  // 关闭标题/建议等后台任务(快速模型置空),让测试只关注主生成路径。
  next.settings.fastModelId = "";
  setState(next as State);
  return server;
}

let seq = 0;
/** 追加一条 USER 消息节点(第二轮 prompt),返回该消息(断言/灌注校验用)。 */
function appendUserNode(conversation: Conversation, text: string) {
  const msg = {
    id: `piroute-m-u${seq}-${conversation.messages.length}`,
    role: "USER",
    parts: [{ type: "text", text }],
    annotations: [],
    createdAt: new Date().toISOString(),
    finishedAt: null,
    translation: null,
  };
  conversation.messages.push({ id: `piroute-n-u${seq}-${conversation.messages.length}`, selectIndex: 0, messages: [msg] } as never);
  return msg as unknown as Conversation["messages"][number]["messages"][number];
}

function seedConversation(workspaceId: string | null): Conversation {
  seq += 1;
  const now = Date.now();
  const conversation = {
    id: `piroute-conv-${seq}`,
    assistantId: "a1",
    systemPrompt: null,
    title: `已命名会话 ${seq}`,
    messages: [
      {
        id: `piroute-n-${seq}`,
        selectIndex: 0,
        messages: [
          {
            id: `piroute-m-${seq}`,
            role: "USER",
            parts: [{ type: "text", text: "请干活" }],
            annotations: [],
            createdAt: new Date(now).toISOString(),
            finishedAt: null,
            translation: null,
          },
        ],
      },
    ],
    chatSuggestions: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
    ...(workspaceId ? { workspaceId } : {}),
  } as unknown as Conversation;
  conversations.persistConversation(conversation);
  registerConversation(conversation);
  return conversation;
}

function lastAssistantMessage(conversation: Conversation) {
  const node = conversation.messages[conversation.messages.length - 1]!;
  return node.messages[node.selectIndex] ?? node.messages[0]!;
}

function partsText(conversation: Conversation): string {
  return (lastAssistantMessage(conversation).parts as Array<{ type?: string; text?: string }>)
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

async function waitUntil(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("generateAnswer P3 路由", () => {
  test("工作区会话走 pi 引擎:回答落 parts,原生条目落私有表并封存,下一轮原样取用", async () => {
    const server = await installUpstream([{ content: "工作区回答" }, { content: "第二轮工作区回答" }]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-pi" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);

    const answer = lastAssistantMessage(conversation);
    expect(partsText(conversation)).toContain("工作区回答");
    expect(answer.finishedAt).not.toBeNull();
    // P3.4:pi 条目经 host.session.append 锚定到回答消息,轮末封存;保真注解不再写入。
    expect((answer.annotations ?? []).some(
      (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "pi-fidelity",
    )).toBe(false);
    const groups = loadEngineEntries(db, conversation.id, "pi");
    expect(groups.map((group) => group.anchorMessageId)).toEqual([answer.id]);
    expect(groups[0]!.digest).toBe(engineVisibleDigest([answer]));
    const payloads = groups[0]!.entries.map((entry) => entry.payload as { type: string; message?: { role: string } });
    // 每轮重建的条目(用户消息、模型/档位变更)不写。
    expect(payloads.map((payload) => payload.message?.role ?? payload.type)).toEqual(["assistant"]);
    // P7/T3:压缩记录字段就位(未触发自动压缩时保持 null——语义即"无压缩记录")。
    expect(conversation.engineCompactions ?? null).toBeNull();
    expect(getConversationMeta(db, conversation.id)?.engineCompactions ?? null).toBeNull();
    expect(generating.has(conversation.id)).toBe(false);

    // 灌注回放硬证据:追加第二轮用户消息再生成,上游第二请求必须携带第一轮的 prompt 与回答。
    // 回答这次来自原生条目(视图给出、session-view 原样取用),不再走回退编码。
    appendUserNode(conversation, "接着干活");
    await generateAnswer(conversation);
    expect(partsText(conversation)).toContain("第二轮工作区回答");
    const secondRequest = server.requests[1] as { messages?: Array<{ role: string; content?: unknown }> };
    const serialized = JSON.stringify(secondRequest?.messages ?? []);
    expect(serialized).toContain("请干活");
    expect(serialized).toContain("工作区回答");
    expect(serialized).toContain("接着干活");
    expect(loadEngineEntries(db, conversation.id, "pi").map((group) => group.anchorMessageId)).toEqual([
      answer.id,
      lastAssistantMessage(conversation).id,
    ]);
  }, 30_000);

  test("分叉(P3.6):被复制消息的私有条目随分支进新会话并保持封存,分叉点之后的不带,源会话不动", async () => {
    await installUpstream([{ content: "第一轮回答" }, { content: "第二轮回答" }]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-fork" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);
    const firstAnswer = lastAssistantMessage(conversation);
    appendUserNode(conversation, "第二问");
    await generateAnswer(conversation);
    const sourceGroups = loadEngineEntries(db, conversation.id, "pi");
    expect(sourceGroups.length).toBe(2);

    const fork = async (messageId: string) => {
      const url = new URL(`http://localhost/api/conversations/${conversation.id}/fork`);
      const response = await handleConversationRoutes(
        new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId }) }),
        url,
        `conversations/${conversation.id}/fork`,
      );
      return ((await response!.json()) as { conversationId: string }).conversationId;
    };
    const forkId = await fork(firstAnswer.id);
    expect(loadEngineEntries(db, forkId, "pi")).toEqual([sourceGroups[0]!]);
    expect(loadEngineEntries(db, forkId, "pi")[0]!.digest).toBe(engineVisibleDigest([firstAnswer]));
    expect(loadEngineEntries(db, conversation.id, "pi")).toEqual(sourceGroups);
    // 分叉在第一条用户消息上:没有被复制的条目。
    expect(loadEngineEntries(db, await fork(conversation.messages[0]!.messages[0]!.id), "pi")).toEqual([]);
  }, 30_000);

  test("删除(P3.7):经路由删消息 → 锚定在它上面的条目随落库清掉;删会话 → 条目与会话头级联删除", async () => {
    await installUpstream([]);
    const conversation = seedConversation(null);
    const user = conversation.messages[0]!.messages[0]!;
    const answer = { ...user, id: `piroute-del-ai-${seq}`, role: "ASSISTANT", parts: [{ type: "text", text: "答" }] } as typeof user;
    conversation.messages.push({ id: `piroute-del-n-${seq}`, selectIndex: 0, messages: [answer] } as never);
    conversations.persistConversation(conversation);
    appendEngineEntries(db, conversation.id, "pi", user.id, [{ format: "f", payload: 1 }]);
    appendEngineEntries(db, conversation.id, "pi", answer.id, [{ format: "f", payload: 2 }]);
    writeEngineSessionHeader(db, conversation.id, "pi", { format: "f", header: {} });

    const route = (subPath: string) => {
      const url = new URL(`http://localhost/api/conversations/${conversation.id}${subPath}`);
      return handleConversationRoutes(new Request(url, { method: "DELETE" }), url, `conversations/${conversation.id}${subPath}`);
    };
    expect((await route(`/messages/${answer.id}`))?.status).toBe(200);
    expect(loadEngineEntries(db, conversation.id, "pi").map((group) => group.anchorMessageId)).toEqual([user.id]);
    expect((await route(""))?.status).toBe(204);
    expect(db.prepare("SELECT COUNT(*) AS n FROM pc_engine_entry WHERE conversation_id = ?").get(conversation.id)).toEqual({ n: 0 });
    expect(readEngineSessionHeader(db, conversation.id, "pi")).toBeNull();
  }, 30_000);

  test("推理模型的工作区请求:系统提示词恒 system 角色 + 上限恒 max_tokens(2.0.0 内测缺陷回归)", async () => {
    // 复现内测环境:第三方 OpenAI 兼容端点(假上游即"未知 baseUrl")+ 标 REASONING 的
    // 模型。修复前 pi 的 compat 自动探测按官方 OpenAI 假设:1)系统消息以 "developer"
    // 角色发出——DashScope 类 400 拒角色、火山方舟报 missing input.role;2)输出上限发
    // max_completion_tokens——第三方端点静默忽略未知字段,上限失效。修复(model-bridge
    // piCompatOverridesFor)后与聊天引擎同发 "system" + max_tokens。断言真实出站请求体,
    // 锁两引擎请求口径一致。
    const server = await installUpstream([{ content: "推理模型工作区回答" }], { reasoningModel: true });
    const workspace = ws.createWorkspace({ type: "managed", name: "route-reasoning-role" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);

    expect(partsText(conversation)).toContain("推理模型工作区回答");
    const request = server.requests[0] as {
      messages?: Array<{ role?: string }>;
      max_tokens?: number;
      max_completion_tokens?: number;
    };
    const roles = (request?.messages ?? []).map((item) => item.role ?? "");
    expect(roles.length).toBeGreaterThan(0);
    expect(roles).toContain("system");
    expect(roles).not.toContain("developer");
    expect(request?.max_completion_tokens).toBeUndefined();
    // 上限**数值**也要锁死,不能只锁"大于 0"。pi 的模型配置要求必须给出 maxTokens
    // (ProviderConfigInput.models[].maxTokens 是必填 number,且 buildBaseOptions 用
    // `options?.maxTokens ?? model.maxTokens` 兜底),所以工作区恒发这个字段——这是与
    // 聊天引擎的**已知结构性差异**:OpenAI 兼容协议下上限可省略,聊天引擎在用户未配置时
    // 就不发。既然省不掉,数值就必须来自 requiredOutputCap 单源。假上游是未知 host、
    // 测试环境无 models.dev 缓存,故落方言兜底 DEFAULT_OUTPUT_TOKENS。
    // 若将来有人让脏目录值或魔数漏进这条路(2026-09-09 GLM-5.3 1210 报障的形态),此断言先红。
    expect(request?.max_tokens).toBe(DEFAULT_OUTPUT_TOKENS);
  }, 30_000);

  test("跨引擎请求方言平价:chat 与 pi 对同一第三方上游,系统角色/上限字段/上限数值逐字一致(T4.7)", async () => {
    // 统一请求方言(model-providers/request-dialect)的层3回归:同一助手配置
    // (maxTokens=1024 + 系统提示词)驱动两个引擎打同一个假上游,断言真实出站请求体的
    // 方言字段完全一致——聊天引擎由构建体直接消费方言,pi 经 model-bridge compat 翻译,
    // 两条翻译路径必须收敛到同一字节。任一引擎将来漂移(如 pi 升级改探测默认),此测试先红。
    const server = await installUpstream(
      [{ content: "chat 侧回答" }, { content: "pi 侧回答" }],
      { reasoningModel: true, maxTokens: 1024, systemPrompt: "平价测试系统提示词", reasoningLevel: "MAX" },
    );
    const chatConversation = seedConversation(null);
    await generateAnswer(chatConversation);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-dialect-parity" });
    const piConversation = seedConversation(workspace.id);
    await generateAnswer(piConversation);

    expect(partsText(chatConversation)).toContain("chat 侧回答");
    expect(partsText(piConversation)).toContain("pi 侧回答");
    expect(server.requests.length).toBe(2);
    for (const request of server.requests as Array<{
      messages?: Array<{ role?: string }>;
      max_tokens?: number;
      max_completion_tokens?: number;
      reasoning_effort?: string;
      store?: boolean;
    }>) {
      const roles = (request.messages ?? []).map((item) => item.role ?? "");
      expect(roles).toContain("system");
      expect(roles).not.toContain("developer");
      expect(request.max_completion_tokens).toBeUndefined();
      expect(request.max_tokens).toBe(1024);
      // 档位平价:MAX 两引擎逐字同值(pi 对 xhigh/max 默认 clamp 到 high,
      // model-bridge 登记同名映射放行;engine-request-diff 实证修复)。
      expect(request.reasoning_effort).toBe("max");
      // store 平价:聊天引擎从不发,pi 经 supportsStore:false 压制。
      expect(request.store).toBeUndefined();
    }
  }, 30_000);

  test("助手未配置上限时:OpenAI 兼容协议下聊天引擎**不发**上限字段(2026-09-09 1210 报障纪律)", async () => {
    // 能省则省:OpenAI completions/responses 与 Google 的上限字段是可选的,不发 =
    // 用服务端默认 = 恒合法;发一个"我们猜的数"才是 400 的来源(报障即此)。
    // 安卓同语义(ChatCompletionsAPI.kt `if (params.maxTokens != null) put(...)`)。
    // Anthropic 协议例外——max_tokens 是必填,那条路由 requiredOutputCap 给真值,
    // 由 model-providers/model-limits.test.ts 覆盖。
    const server = await installUpstream([{ content: "无上限配置回答" }]);
    const conversation = seedConversation(null);
    await generateAnswer(conversation);

    expect(partsText(conversation)).toContain("无上限配置回答");
    const request = server.requests[0] as { max_tokens?: number; max_completion_tokens?: number };
    expect(request.max_tokens).toBeUndefined();
    expect(request.max_completion_tokens).toBeUndefined();
  }, 30_000);

  test("引擎发起的轮次(P5.6):插件在轮次之间要求再答 → 应用另起回答节点开轮,插件的消息进请求", async () => {
    const server = await installUpstream([{ content: "第一轮回答" }, { content: "插件轮回答" }]);
    const pluginPath = join(process.env.RIKKAHUB_PC_DATA_DIR!, "trigger-plugin.js");
    writeFileSync(pluginPath, "export default function (pi) { globalThis.__rkhRoutePi = pi; }\n");
    jsonStore.state.settings.devPiPluginPaths = [pluginPath];
    const workspace = ws.createWorkspace({ type: "managed", name: "route-trigger" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);
    expect(partsText(conversation)).toContain("第一轮回答");
    const first = lastAssistantMessage(conversation);

    const pi = (globalThis as Record<string, unknown>).__rkhRoutePi as { sendMessage: (message: unknown, options?: unknown) => void };
    pi.sendMessage({ customType: "bg-result", content: "后台任务完成", display: true }, { triggerTurn: true });
    await waitUntil(() => server.requests.length === 2 && !generating.has(conversation.id));

    expect(conversation.messages).toHaveLength(3);
    expect(lastAssistantMessage(conversation).id).not.toBe(first.id);
    expect(partsText(conversation)).toContain("插件轮回答");
    const sent = JSON.stringify((server.requests[1] as { messages?: unknown }).messages ?? []);
    expect(sent.indexOf("第一轮回答")).toBeGreaterThan(-1);
    expect(sent.indexOf("后台任务完成")).toBeGreaterThan(sent.indexOf("第一轮回答"));
    jsonStore.state.settings.devPiPluginPaths = [];
  }, 30_000);

  test("插件指令(P5.7):清单合并通用与插件指令;经 API 执行零模型请求,处理函数要的那一轮在指令结束后开;忙时 409", async () => {
    const server = await installUpstream([{ content: "第一轮回答" }, { content: "指令要的回答" }]);
    const pluginPath = join(process.env.RIKKAHUB_PC_DATA_DIR!, "cmd-plugin.js");
    writeFileSync(
      pluginPath,
      `const log = (globalThis.__rkhRouteCommands ??= []);
export default function (pi) {
  pi.registerCommand("compact", { description: "按待办压缩", handler: async () => {} });
  pi.registerCommand("model", { handler: async () => {} });
  pi.registerCommand("todos", { handler: async (args) => { log.push(args); } });
  pi.registerCommand("again", { handler: async () => {
    pi.sendMessage({ customType: "todo-nudge", content: "继续处理待办", display: true }, { triggerTurn: true });
  } });
}
`,
    );
    jsonStore.state.settings.devPiPluginPaths = [pluginPath];
    const workspace = ws.createWorkspace({ type: "managed", name: "route-commands" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);
    const nodesBefore = conversation.messages.length;

    const listUrl = new URL(`http://localhost/api/commands?conversationId=${conversation.id}`);
    const listed = (await (await handleCommandRoutes(new Request(listUrl), listUrl, "commands"))!.json()) as {
      commands: Array<{ name: string; source: string; invocation: string; executionTarget: string; commandId?: string }>;
    };
    expect(listed.commands.map((command) => `${command.source} /${command.invocation}`)).toEqual([
      "app /compact",
      ...["new", "fork", "name", "model", "thinking", "mcp", "skill", "settings"].map((name) => `app /${name}`),
      "plugin:dev:cmd-plugin /compact:cmd-plugin",
      "plugin:dev:cmd-plugin /todos",
      "plugin:dev:cmd-plugin /again",
    ]);
    const idOf = (name: string) => listed.commands.find((command) => command.source !== "app" && command.name === name)!.commandId!;

    const runUrl = new URL("http://localhost/api/commands/run");
    const run = (commandId: string, args?: string) =>
      handleCommandRoutes(
        new Request(runUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: conversation.id, commandId, args }) }),
        runUrl,
        "commands/run",
      );
    const done = await run(idOf("todos"), "  本周 ");
    expect(done?.status).toBe(200);
    expect(await done?.json()).toEqual({ status: "done" });
    expect((globalThis as Record<string, unknown>).__rkhRouteCommands).toEqual(["本周"]);
    expect(server.requests).toHaveLength(1);
    expect(conversation.messages).toHaveLength(nodesBefore);

    // 处理函数要模型再答:指令结束后应用另起回答节点开轮,插件的消息进请求。
    expect((await run(idOf("again")))?.status).toBe(200);
    await waitUntil(() => server.requests.length === 2 && !generating.has(conversation.id));
    expect(conversation.messages).toHaveLength(nodesBefore + 1);
    expect(partsText(conversation)).toContain("指令要的回答");
    expect(JSON.stringify((server.requests[1] as { messages?: unknown }).messages ?? [])).toContain("继续处理待办");

    // 生成中不执行指令。
    generating.set(conversation.id, new AbortController());
    const busy = await run(idOf("todos"));
    expect(busy?.status).toBe(409);
    expect(await busy?.json()).toMatchObject({ errorCode: "command_busy" });
    generating.delete(conversation.id);
    jsonStore.state.settings.devPiPluginPaths = [];
  }, 30_000);

  test("插件记录(P5.8):会话只加载全局已启用且会话助手已绑定的插件;解绑、停用后下一次装配即不再加载", async () => {
    await installUpstream([{ content: "第一轮回答" }]);
    const pluginPath = join(process.env.RIKKAHUB_PC_DATA_DIR!, "record-plugin.js");
    writeFileSync(pluginPath, `export default function (pi) { pi.registerCommand("hello", { handler: async () => {} }); }\n`);
    jsonStore.state.settings.enginePlugins = [{
      id: "pi:record-plugin",
      engine: "pi",
      name: "record-plugin",
      source: { kind: "local", spec: pluginPath },
      version: null,
      enabled: true,
      hookSwitches: { toolCall: true },
      toolSwitches: {},
      installedAt: "2026-11-16T00:00:00.000Z",
    }];
    const workspace = ws.createWorkspace({ type: "managed", name: "route-records" });
    const conversation = seedConversation(workspace.id);
    const listUrl = new URL(`http://localhost/api/commands?conversationId=${conversation.id}`);
    const pluginCommands = async () => {
      const listed = (await (await handleCommandRoutes(new Request(listUrl), listUrl, "commands"))!.json()) as {
        commands: Array<{ source: string; invocation: string }>;
      };
      return listed.commands.filter((command) => command.source !== "app").map((command) => `${command.source} /${command.invocation}`);
    };
    const assistant = jsonStore.state.settings.assistants[0]!;

    expect(await pluginCommands()).toEqual([]);
    assistant.enginePluginIds = ["pi:record-plugin"];
    expect(await pluginCommands()).toEqual(["plugin:pi:record-plugin /hello"]);
    jsonStore.state.settings.enginePlugins[0]!.enabled = false;
    expect(await pluginCommands()).toEqual([]);
    jsonStore.state.settings.enginePlugins = [];
    assistant.enginePluginIds = [];
  }, 30_000);

  test("新对话页(会话还不存在)也列全部指令:对话模式是通用指令;工作区按当前助手的插件,左下角改过的插件选择优先;不建会话", async () => {
    await installUpstream([{ content: "未使用" }]);
    const pluginPath = join(process.env.RIKKAHUB_PC_DATA_DIR!, "draft-plugin.js");
    writeFileSync(pluginPath, `export default function (pi) { pi.registerCommand("hello", { handler: async () => {} }); }\n`);
    jsonStore.state.settings.enginePlugins = [{
      id: "pi:draft-plugin",
      engine: "pi",
      name: "draft-plugin",
      source: { kind: "local", spec: pluginPath },
      version: null,
      enabled: true,
      hookSwitches: { toolCall: true },
      toolSwitches: {},
      installedAt: "2026-11-23T00:00:00.000Z",
    }];
    const assistant = jsonStore.state.settings.assistants[0]!;
    assistant.enginePluginIds = ["pi:draft-plugin"];
    const workspace = ws.createWorkspace({ type: "managed", name: "route-draft-commands" });
    const listed = async (query: string) => {
      const url = new URL(`http://localhost/api/commands${query}`);
      const body = (await (await handleCommandRoutes(new Request(url), url, "commands"))!.json()) as { commands: Array<{ source: string; invocation: string }> };
      return body.commands.map((command) => `${command.source} /${command.invocation}`);
    };
    const general = ["compact", "new", "fork", "name", "model", "thinking", "mcp", "skill", "settings"].map((name) => `app /${name}`);
    const stored = () => conversations.countPcConversations(conversations.getConversationsDb()!);
    const before = stored();

    expect(await listed("")).toEqual(general);
    expect(await listed("?conversationId=no-such-conversation")).toEqual(general);
    expect(await listed(`?workspaceId=${workspace.id}`)).toEqual([...general, "plugin:pi:draft-plugin /hello"]);
    expect(await listed(`?workspaceId=${workspace.id}&enginePluginIds=${encodeURIComponent("[]")}`)).toEqual(general);
    expect(await listed(`?workspaceId=${workspace.id}&enginePluginIds=not-json`)).toEqual([...general, "plugin:pi:draft-plugin /hello"]);
    expect(stored()).toBe(before);
    expect(conversations.getConversation("new-conversation")).toBeUndefined();

    jsonStore.state.settings.enginePlugins = [];
    assistant.enginePluginIds = [];
  }, 30_000);

  test("非工作区会话走聊天引擎原路:零 pi 痕迹", async () => {
    const server = await installUpstream([{ content: "聊天回答" }]);
    const conversation = seedConversation(null);
    await generateAnswer(conversation);

    expect(partsText(conversation)).toContain("聊天回答");
    // P7/T3:聊天引擎会话没有 engineCompactions 字段(工作区引擎专属),保真注解也不会出现。
    expect(conversation.engineCompactions).toBeUndefined();
    const answer = lastAssistantMessage(conversation);
    expect((answer.annotations ?? []).some(
      (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "pi-fidelity",
    )).toBe(false);
    // 聊天引擎请求体特征:messages 含系统提示词(pi 路径的系统提示词是 pi 自建格式)。
    expect(server.requests.length).toBe(1);
  }, 30_000);

  test("审批 API 全链路:pending 原地放行,生成不重触发,文件落盘", async () => {
    const server = await installUpstream([
      { toolCalls: [{ id: "tc-route-w", name: "write", arguments: JSON.stringify({ path: "gated.txt", content: "via-api" }) }] },
      { content: "写完了" },
    ]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-approval" });
    ws.updateWorkspace(workspace.id, { permissionPreset: "confirm_each" });
    const conversation = seedConversation(workspace.id);

    const generation = generateAnswer(conversation);
    await waitUntil(() => pendingToolApprovalCount() === 1);

    const url = new URL(`http://localhost/api/conversations/${conversation.id}/tool-approval`);
    const response = await handleConversationRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolCallId: "tc-route-w", approved: true }),
      }),
      url,
      `conversations/${conversation.id}/tool-approval`,
    );
    expect(response?.status).toBe(202);
    expect(await response?.json()).toEqual({ status: "accepted" });

    await generation;
    expect(readFileSync(join(workspace.root, "gated.txt"), "utf-8")).toBe("via-api");
    expect(partsText(conversation)).toContain("写完了");
    // 不重触发的硬证据:上游只收到两轮请求(工具轮 + 终局轮),没有第三次生成。
    expect(server.requests.length).toBe(2);
    const toolPart = (lastAssistantMessage(conversation).parts as Array<Record<string, unknown>>)
      .find((part) => part.type === "tool" && part.toolCallId === "tc-route-w") as
      | { approvalState?: { type?: string } }
      | undefined;
    expect(toolPart?.approvalState?.type).toBe("approved");
    expect(pendingToolApprovalCount()).toBe(0);
    expect(generating.has(conversation.id)).toBe(false);
  }, 30_000);
});

describe("引擎判定单源(审批旁路/压缩路由收编)", () => {
  test("resolveEngineForConversation:工作区会话命中 pi,普通会话落 chat 兜底", async () => {
    await installUpstream([{ content: "未使用" }]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-resolve" });

    // 审批端点(tool-approval)据 resumeSemantics 决定"记录状态"还是"重触发续跑",
    // 压缩端点据 nativeCompaction 决定"引擎压缩"还是"回落 UI 历史压缩"——这里锁死两个
    // 引擎的声明,防止驱动改动悄悄改变端点行为。
    const piDriver = resolveEngineForConversation(seedConversation(workspace.id));
    expect(piDriver.kind).toBe("pi");
    expect(piDriver.capabilities.resumeSemantics).toBe("run-and-suspend");
    expect(piDriver.capabilities.nativeCompaction).toBe(true);
    expect(typeof piDriver.compact).toBe("function");
    // steering 能力声明:两个引擎都在真边界调 onSteerBoundary(pi=turn_end,chat=工具轮/最终轮),
    // 协调器据此下发回调;声明改成 "none" 会让编排层不再下发,补发退化为收尾派发。
    expect(piDriver.capabilities.steering).toBe("boundary");

    const chatDriver = resolveEngineForConversation(seedConversation(null));
    expect(chatDriver.kind).toBe("chat");
    expect(chatDriver.capabilities.resumeSemantics).toBe("pause-resume");
    expect(chatDriver.capabilities.nativeCompaction).toBe(false);
    expect(chatDriver.compact).toBeUndefined();
    expect(chatDriver.capabilities.steering).toBe("boundary");
  }, 30_000);

  test("compactEngineConversation:普通会话回落(null),工作区会话穿透到 pi 压缩驱动", async () => {
    await installUpstream([{ content: "未使用" }]);
    // chat 无 compact 能力 → null,调用方(compress 端点)回落 UI 历史压缩。
    expect(await compactEngineConversation(seedConversation(null), "")).toBeNull();

    // 工作区会话:路由命中 pi 驱动 → 工作区运行时随路由带出 → 压缩装配(富化/资源)→
    // pi session.compact。小会话在发起任何模型请求前抛"上下文过短"(runner 映射成
    // CodedError 人话)——该错误文本即"路由穿透到引擎压缩驱动"的硬证据,且全程无上游请求。
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact" });
    const conversation = seedConversation(workspace.id);
    await expect(compactEngineConversation(conversation, "")).rejects.toThrow("当前会话上下文过短");

    // 端点面(错误码通道):compress 返回 400 + errorCode,前端按码查 i18n 文案。
    registerConversation(conversation);
    const url = new URL(`http://localhost/api/conversations/${conversation.id}/compress`);
    const response = await handleConversationRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ additionalPrompt: "" }),
      }),
      url,
      `conversations/${conversation.id}/compress`,
    );
    expect(response?.status).toBe(400);
    const body = (await response?.json()) as { error: string; errorCode?: string };
    expect(body.errorCode).toBe("compact_context_too_short");
    expect(body.error).toContain("当前会话上下文过短");
  }, 30_000);

  test("compactEngineConversation:大会话(超 keepRecentTokens 预算)压缩成功返回摘要", async () => {
    // 内测反馈(/compact 测试):工作区小会话必报"上下文过短"——那是 pi 上游语义
    // (手动 compact 保留最近 keepRecentTokens 预算,只压更早历史;不足预算即无可
    // 压内容;手动压缩预算已调低为 MANUAL_COMPACT_KEEP_RECENT_TOKENS=2000,中文
    // chars/4 低估 rationale 见 runner.ts)。本用例钉住"预算之上必须可压":灌注远超
    // 预算(chars/4 估算)的多轮历史,穿透 pi session.compact 到假上游取摘要,成功
    // 返回。若灌注条目形态漂移导致 pi 估算不识别(token 记 0),会退化成"无论多大
    // 都报过短",本用例即时暴露。
    // 两份脚本:压缩预算 2000 时切点可能落在轮中间(isSplitTurn),pi 会额外发一次
    // turn prefix 摘要请求——主摘要+前缀摘要给同文本,断言与切点形态解耦。
    const server = await installUpstream([
      { content: "早期历史的压缩摘要。" },
      { content: "早期历史的压缩摘要。" },
    ]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact-large" });
    const conversation = seedConversation(workspace.id);
    // 6 轮 user/assistant,每条 2 万字符 ≈ 5000 token,合计 ≈ 6 万 token >> 20000 预算。
    for (let round = 0; round < 6; round++) {
      const filler = `第${round}轮长历史。`.repeat(2000);
      appendUserNode(conversation, filler);
      conversation.messages.push({
        id: `piroute-n-a${seq}-${conversation.messages.length}`,
        selectIndex: 0,
        messages: [{
          id: `piroute-m-a${seq}-${conversation.messages.length}`,
          role: "ASSISTANT",
          parts: [{ type: "text", text: filler }],
          annotations: [],
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          translation: null,
        }],
      } as never);
    }
    const result = await compactEngineConversation(conversation, "");
    expect(result).not.toBeNull();
    expect(result!.engine).toBe("pi");
    expect(result!.summary).toContain("早期历史的压缩摘要");
    expect(result!.tokensBefore).toBeGreaterThan(20_000);
    // 摘要请求确实打到了上游(区别于小会话零请求即抛错);split turn 时多一次前缀摘要。
    expect(server.requests.length).toBeGreaterThanOrEqual(1);
    // 压缩发生点注解落在"当时的最新一条消息"(工作区路径经 applyCapturedEngineCompactions)。
    const tail = conversation.messages.at(-1)!;
    expect(tail.messages[tail.selectIndex].annotations).toContainEqual({ type: "compaction_boundary" });
    // P3.5:pi 的原生压缩条目锚定到同一条尾消息并当场封存(去掉系统提示词快照,带文件操作清单)。
    const tailMessage = tail.messages[tail.selectIndex]!;
    const groups = loadEngineEntries(db, conversation.id, "pi");
    expect(groups.map((group) => [group.anchorMessageId, group.digest])).toEqual([[tailMessage.id, engineVisibleDigest([tailMessage])]]);
    const payload = groups[0]!.entries[0]!.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ type: "compaction", summary: result!.summary, tokensBefore: result!.tokensBefore });
    expect(payload.details).toMatchObject({ readFiles: [], modifiedFiles: [] });
    expect(payload).not.toHaveProperty("systemMessage");
  }, 60_000);
});

// 压缩模型公共化:「设置 → 模型 → 场景模型」是公共基础设施,配置的压缩模型对所有
// 引擎生效——pi 的摘要生成也用它(此前 pi 压缩只认会话模型,compressModelId 仅在
// chat 引擎的 UI 历史压缩生效)。窗口锚定/富化裁决仍按会话模型(压缩对象的视角)。
describe("压缩模型公共化(summarizer 装配)", () => {
  function fillLargeHistory(conversation: Conversation) {
    // 远超手动压缩保留预算(MANUAL_COMPACT_KEEP_RECENT_TOKENS=2000,pi chars/4 口径)。
    for (let round = 0; round < 6; round++) {
      const filler = `第${round}轮长历史。`.repeat(2000);
      appendUserNode(conversation, filler);
      conversation.messages.push({
        id: `piroute-n-a${seq}-${conversation.messages.length}`,
        selectIndex: 0,
        messages: [{
          id: `piroute-m-a${seq}-${conversation.messages.length}`,
          role: "ASSISTANT",
          parts: [{ type: "text", text: filler }],
          annotations: [],
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          translation: null,
        }],
      } as never);
    }
  }

  test("配置压缩模型 → pi 摘要请求全部用压缩模型(非会话模型)", async () => {
    const server = await installUpstream([
      { content: "压缩模型产出的摘要。" },
      { content: "压缩模型产出的摘要。" },
    ]);
    // 同 provider 下第二个模型作为公共压缩模型(openai 型标准路径,可映射进 pi)。
    const compressModel = model("compress-model", "Compress Model");
    jsonStore.state.settings.providers[0]!.models.push(compressModel);
    jsonStore.state.settings.compressModelId = compressModel.id;
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact-summarizer" });
    const conversation = seedConversation(workspace.id);
    fillLargeHistory(conversation);
    const result = await compactEngineConversation(conversation, "");
    expect(result).not.toBeNull();
    expect(result!.summary).toContain("压缩模型产出的摘要");
    // 主摘要与可能的分裂回合前缀摘要,所有上游请求都应打在压缩模型上。
    expect(server.requests.length).toBeGreaterThanOrEqual(1);
    for (const request of server.requests) {
      expect(request.model).toBe("compress-model");
    }
  }, 60_000);

  test("压缩模型映射不进 pi(自定义补全路径) → 回退会话模型,压缩照常完成", async () => {
    const server = await installUpstream([
      { content: "会话模型产出的摘要。" },
      { content: "会话模型产出的摘要。" },
    ]);
    // 自定义 chatCompletionsPath 的 openai 型服务商:聊天引擎可用,pi 映射拒绝
    // (其 OpenAI 客户端固定 /chat/completions)——正是"公共设置是偏好不是硬约束"
    // 要兜住的场景。
    const unmappable = model("unmappable-model", "Custom Path Model");
    jsonStore.state.settings.providers.push(provider({
      id: crypto.randomUUID(),
      name: "Custom Path Provider",
      baseUrl: server.baseUrl,
      apiKey: "sk-test",
      enabled: true,
      chatCompletionsPath: "/v1/custom/completions",
      models: [unmappable],
    }));
    jsonStore.state.settings.compressModelId = unmappable.id;
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact-fallback" });
    const conversation = seedConversation(workspace.id);
    fillLargeHistory(conversation);
    const result = await compactEngineConversation(conversation, "");
    expect(result).not.toBeNull();
    expect(server.requests.length).toBeGreaterThanOrEqual(1);
    for (const request of server.requests) {
      expect(request.model).toBe("fake-model");
    }
  }, 60_000);
});

// 内测反馈两连修:①310K"少而长"会话 /compact 报"消息数量不足"——按条数保留的语义
// 对少而长会话不成立,改为条数不足时自动降级保留一半;②切页回来"过程条消失"且互斥
// 失忆——压缩状态改服务端权威(compressing 集合 + engine-status 广播 + SSE 连接期快照),
// 并发第二个压缩被 409 挡住。
describe("压缩状态服务端权威 + 保留条数降级", () => {
  async function postCompress(conversationId: string, body: object = {}) {
    const url = new URL(`http://localhost/api/conversations/${conversationId}/compress`);
    return handleConversationRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      `conversations/${conversationId}/compress`,
    );
  }

  test("对话模式少而长会话:条数不足默认保留 32 时自动降级为压一半,不再报'消息数量不足'", async () => {
    await installUpstream([{ content: "早期历史的压缩摘要。" }]);
    const conversation = seedConversation(null);
    // 共 6 条消息(远少于默认保留 32 条),每条都很长——修复前直接 400"消息数量不足"。
    for (let round = 0; round < 5; round++) {
      appendUserNode(conversation, `第${round}轮超长消息。`.repeat(500));
    }
    const response = await postCompress(conversation.id);
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { status: string };
    expect(body.status).toBe("compressed");
    // 非破坏性检查点语义(Stage 2 对齐 Android isContextCheckpoint):
    // 原 6 条消息完整保留,floor(6/2)=3 条旧消息之后插入 1 条 isContextCheckpoint 摘要节点 + 3 条保留近期消息 → 共 7 个节点。
    expect(conversation.messages.length).toBe(7);
    const checkpointMessage = conversation.messages[3]!.messages[0]!;
    expect(checkpointMessage.isContextCheckpoint).toBe(true);
    expect(JSON.stringify(checkpointMessage.parts)).toContain("早期历史的压缩摘要");
    // 检查点上方原前 3 条历史消息(含 seed 的首条与第0轮超长消息)仍完整保存在会话树中供用户翻阅,零历史损毁。
    expect(JSON.stringify(conversation.messages[0]!.messages[0]!.parts)).toContain("请干活");
    expect(JSON.stringify(conversation.messages[1]!.messages[0]!.parts)).toContain("第0轮超长消息");
    // 结束后服务端压缩态归零(finally 清理)。
    expect(compressing.has(conversation.id)).toBe(false);
  }, 30_000);


  test("落库防线:摘要生成期间有新消息写入 → 压缩作废,消息一条不丢", async () => {
    // 审计修复回归:压缩落库是"按开头快照覆盖 messages"——期间写入若不作废压缩,
    // 会被覆盖吞掉。API 三入口已 409 互斥,此处验证第二道防线(绕过入口的直接写入)。
    let conversation!: Conversation;
    await installUpstream([{
      content: "早期历史的压缩摘要。",
      // fake server 收到摘要请求后、响应前注入:确定性模拟压缩窗口内的并发写入。
      beforeRespond: () => {
        appendUserNode(conversation, "压缩期间溜进来的消息");
      },
    }]);
    conversation = seedConversation(null);
    for (let round = 0; round < 5; round++) {
      appendUserNode(conversation, `第${round}轮历史。`.repeat(200));
    }
    const lengthBefore = conversation.messages.length;

    const response = await postCompress(conversation.id);
    expect(response?.status).toBe(400);
    const body = (await response?.json()) as { error: string };
    expect(body.error).toContain("压缩期间发生变更");
    // 会话未被覆盖:原历史 + 溜入的消息全部健在,没有摘要节点。
    expect(conversation.messages.length).toBe(lengthBefore + 1);
    const tail = conversation.messages.at(-1)!.messages[0];
    expect(JSON.stringify(tail.parts)).toContain("压缩期间溜进来的消息");
    expect(JSON.stringify(conversation.messages[0].messages[0].parts)).not.toContain("压缩摘要");
    // finally 清理:压缩态归零,后续可重新发起。
    expect(compressing.has(conversation.id)).toBe(false);
  }, 30_000);

  test("侧边栏绿灯:列表 isGenerating 在压缩中为 true(生成或压缩都算忙碌)", async () => {
    await installUpstream([{ content: "未使用" }]);
    const conversation = seedConversation(null);
    compressing.set(conversation.id, Date.now());
    try {
      const url = new URL("http://localhost/api/conversations");
      const response = await handleConversationRoutes(new Request(url), url, "conversations");
      expect(response?.status).toBe(200);
      const list = (await response?.json()) as { id: string; isGenerating: boolean }[];
      expect(list.find((item) => item.id === conversation.id)?.isGenerating).toBe(true);
    } finally {
      compressing.delete(conversation.id);
    }
  });

  test("并发防线:压缩进行中再次 compress 返回 409 + 业务码", async () => {
    await installUpstream([{ content: "未使用" }]);
    const conversation = seedConversation(null);
    compressing.set(conversation.id, Date.now());
    try {
      const response = await postCompress(conversation.id);
      expect(response?.status).toBe(409);
      const body = (await response?.json()) as { errorCode?: string };
      expect(body.errorCode).toBe("compress_in_progress");
    } finally {
      compressing.delete(conversation.id);
    }
  });

  test("SSE 连接期快照:压缩进行中建立会话流,补发 engine-status busy 帧(切页回来状态恢复)", async () => {
    await installUpstream([{ content: "未使用" }]);
    const conversation = seedConversation(null);
    compressing.set(conversation.id, Date.now());
    try {
      const url = new URL(`http://localhost/api/conversations/${conversation.id}/stream`);
      const response = await handleConversationRoutes(
        new Request(url),
        url,
        `conversations/${conversation.id}/stream`,
      );
      expect(response?.status).toBe(200);
      const reader = response!.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      // initial 帧在 start 里同步 enqueue;读到 engine-status 即证——最多读 3 块防波动。
      for (let i = 0; i < 3 && !received.includes("event: engine-status"); i++) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      await reader.cancel();
      expect(received).toContain("event: engine-status");
      expect(received).toContain('"busy":true');
      expect(received).toContain('"phase":"compacting"');
      // 快照帧带服务端权威起点,"已处理 xx秒"计时跨重连连续。
      expect(received).toContain('"startedAt":');
    } finally {
      compressing.delete(conversation.id);
    }
  });
});
