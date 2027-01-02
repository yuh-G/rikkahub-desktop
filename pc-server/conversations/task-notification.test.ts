import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-task-notif-test-"));

import { defaultSettings } from "../app-config/defaults";
import { updateSettings } from "../app-config";
import { appClients } from "../api/sse";
import { PC_AVATAR_TYPE_TO_ANDROID, rewriteAvatarsInSettings } from "../backup/export";
import type { Assistant, Conversation, Message, State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import {
  CLEAR_ALL_TASK_NOTIFICATIONS_TOKEN,
  DESKTOP_NOTIFY_CLEAR_STDOUT_PREFIX,
  DESKTOP_NOTIFY_STDOUT_PREFIX,
  buildAwaitingEngineNotificationEvent,
  buildChatPendingToolNotificationEvent,
  buildTaskCompletedEvent,
  formatDesktopNotificationShellCard,
  stripMarkdownForNotificationPreview,
} from "./task-notification";

beforeEach(() => {
  setState({
    settings: structuredClone(defaultSettings()),
  } as unknown as State);
});

function makeBaseConversation(title = "New Conversation"): {
  assistant: Assistant;
  userMsg: Message;
  conversation: Conversation;
} {
  const assistant = { id: "a1", name: "Rikka" } as Assistant;
  const userMsg: Message = {
    id: "u1",
    role: "USER",
    parts: [{ type: "text", text: "帮我重构时间线导航器并补齐冒烟测试" }],
    annotations: [],
    createdAt: new Date(1000).toISOString(),
    finishedAt: new Date(1000).toISOString(),
    modelId: null,
    usage: null,
    translation: null,
  };
  const conversation: Conversation = {
    id: "c1",
    assistantId: "a1",
    title,
    systemPrompt: "",
    chatSuggestions: [],
    isPinned: false,
    messages: [{ id: "n1", messages: [userMsg], selectIndex: 0 }],
    createAt: 1000,
    updateAt: 9500,
  };
  return { assistant, userMsg, conversation };
}

describe("task-notification 统一桌面提醒域（终局 + 待用户审批/选项回答 + 安静排除）", () => {
  test("notifyOnTaskComplete 默认开启，导出至 APP 端备份时剥离，桌面端备份保留", () => {
    const defaults = defaultSettings();
    expect(defaults.displaySetting.notifyOnTaskComplete).toBe(true);

    const custom = {
      assistants: [],
      modeInjections: [],
      displaySetting: {
        ...defaults.displaySetting,
        notifyOnTaskComplete: false,
      },
    };
    const androidOut = rewriteAvatarsInSettings(custom, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect((androidOut.displaySetting as Record<string, unknown>).notifyOnTaskComplete).toBeUndefined();

    const pcOut = rewriteAvatarsInSettings(custom, PC_AVATAR_TYPE_TO_ANDROID, "to-pc");
    expect((pcOut.displaySetting as Record<string, unknown>).notifyOnTaskComplete).toBe(false);
  });

  test("stripMarkdownForNotificationPreview 剥离标题符号、引用角标、链接 URL 并将代码块折叠为语言短标", () => {
    const md = [
      "## 核心结论",
      "参考 [官方文档](https://example.com/docs) 与 [citation,example.com](s1)：",
      "```typescript",
      "const x = 42;",
      "console.log(x);",
      "```",
      "已彻底解决 **闪烁** 与 `scrollTop` 漂移问题。",
    ].join("\n");

    const preview = stripMarkdownForNotificationPreview(md);
    expect(preview).toBe(
      "核心结论 参考 官方文档 与 ： [typescript] 已彻底解决 闪烁 与 scrollTop 漂移问题。",
    );
  });

  test("首轮会话过滤 'New Conversation' 占位哨兵，回退为用户提问摘要，并准确格式化终局卡片", () => {
    const { assistant, conversation } = makeBaseConversation("New Conversation");
    const assistantMsg: Message = {
      id: "m1",
      role: "ASSISTANT",
      parts: [
        {
          type: "tool",
          toolCallId: "tc1",
          toolName: "generate_image",
          input: "{}",
          output: [],
          approvalState: { type: "auto" },
        },
      ],
      annotations: [],
      createdAt: new Date(2000).toISOString(),
      finishedAt: new Date(9500).toISOString(),
      modelId: "m-1",
      usage: null,
      translation: null,
    };
    conversation.messages.push({ id: "n2", messages: [assistantMsg], selectIndex: 0 });

    const event = buildTaskCompletedEvent({
      conversation,
      assistant,
      message: assistantMsg,
      status: "completed",
      startedAt: 1000,
      completedAt: 9500,
    });
    expect(event).not.toBeNull();
    expect(event?.kind).toBe("completed");
    expect(event?.title).toBe("帮我重构时间线导航器并补齐冒烟测试");
    expect(event?.assistantName).toBe("Rikka");
    expect(event?.hasImageOutput).toBe(true);
    expect(event?.toolCallCount).toBe(1);
    expect(event?.durationMs).toBe(8500);

    const card = formatDesktopNotificationShellCard(event!, "zh-CN");
    expect(card.stateLabel).toBe("回复已完成 · 9s");
    expect(card.body).toBe("图像已生成完毕，点击查看作品。");
  });

  test("工作区在途等待：区分工具审批(awaiting_approval)与 ask_user/插件交互提问(awaiting_input)，严格排除 save_memory", () => {
    const { assistant, conversation } = makeBaseConversation("工作区重构");
    state.settings.enginePlugins = [
      { id: "plg-deploy", name: "Deploy Helper", engine: "pi", enabled: true, source: { kind: "local", path: "/x" } },
    ] as never;

    // 1. bash 工具审批 -> awaiting_approval
    const bashEvent = buildAwaitingEngineNotificationEvent({
      conversation,
      assistant,
      status: {
        startedAt: 5000,
        toolCallId: "tc-bash",
        toolName: "bash",
        summary: "rm -rf dist && bun run build",
      },
    });
    expect(bashEvent?.kind).toBe("awaiting_approval");
    const bashCard = formatDesktopNotificationShellCard(bashEvent!, "zh-CN");
    expect(bashCard.stateLabel).toBe("等待你审批");
    expect(bashCard.body).toBe("bash: rm -rf dist && bun run build");
    expect("autoDismissMs" in bashCard).toBe(false);

    // 2. ask_user 选项提问 -> awaiting_input
    const askEvent = buildAwaitingEngineNotificationEvent({
      conversation,
      assistant,
      status: {
        startedAt: 6000,
        toolCallId: "tc-ask",
        toolName: "ask_user",
        summary: "请选择打包目标平台",
      },
    });
    expect(askEvent?.kind).toBe("awaiting_input");
    const askCard = formatDesktopNotificationShellCard(askEvent!, "zh-CN");
    expect(askCard.stateLabel).toBe("等待你回复");
    expect(askCard.body).toBe("请选择打包目标平台");

    // 3. 插件交互对话框 -> awaiting_input 并解析插件显示名
    const dialogEvent = buildAwaitingEngineNotificationEvent({
      conversation,
      assistant,
      status: {
        startedAt: 7000,
        summary: "确认发布到预发环境？",
        dialog: { source: "plg-deploy" },
      },
    });
    expect(dialogEvent?.kind).toBe("awaiting_input");
    expect(dialogEvent?.pluginName).toBe("Deploy Helper");
    const dialogCard = formatDesktopNotificationShellCard(dialogEvent!, "en-US");
    expect(dialogCard.stateLabel).toBe("Input needed");
    expect(dialogCard.body).toBe("Deploy Helper · 确认发布到预发环境？");

    // 4. save_memory 安静原则 -> 永远返回 null，绝不弹窗打扰
    const memoryEvent = buildAwaitingEngineNotificationEvent({
      conversation,
      assistant,
      status: {
        startedAt: 8000,
        toolName: "save_memory",
        summary: "用户偏好深色模式",
      },
    });
    expect(memoryEvent).toBeNull();
  });

  test("对话模式 pause-resume 暂停：识别 ask_user 选择题与 MCP 工具审批，忽略 save_memory", () => {
    const { assistant, conversation } = makeBaseConversation("技术选型");
    const pendingAskMsg: Message = {
      id: "m-ask",
      role: "ASSISTANT",
      parts: [
        {
          type: "tool",
          toolCallId: "tc-ask-1",
          toolName: "ask_user",
          input: JSON.stringify({
            questions: [
              {
                id: "q1",
                question: "你希望使用哪种数据库方案？",
                selection_type: "single",
                options: ["SQLite", "PostgreSQL"],
              },
            ],
          }),
          output: [],
          approvalState: { type: "pending" },
        },
      ],
      annotations: [],
      createdAt: new Date(1000).toISOString(),
      finishedAt: null,
      modelId: "m-1",
      usage: null,
      translation: null,
    };

    const askNotif = buildChatPendingToolNotificationEvent({
      conversation,
      assistant,
      message: pendingAskMsg,
    });
    expect(askNotif?.kind).toBe("awaiting_input");
    expect(askNotif?.preview).toContain("你希望使用哪种数据库方案？ (SQLite / PostgreSQL)");

    const quietMemoryMsg: Message = {
      ...pendingAskMsg,
      id: "m-mem",
      parts: [
        {
          type: "tool",
          toolCallId: "tc-mem",
          toolName: "save_memory",
          input: JSON.stringify({ content: "安静记忆" }),
          output: [],
          approvalState: { type: "pending" },
        },
      ],
    };
    expect(
      buildChatPendingToolNotificationEvent({
        conversation,
        assistant,
        message: quietMemoryMsg,
      }),
    ).toBeNull();
  });

  test("桌面壳 sidecar stdout 管道标记与 Rust 壳解析字面量严格对齐（含全量清场通配符）", () => {
    const rustDir = join(import.meta.dir, "..", "..", "web-ui", "src-tauri", "src");
    const rustSrc = readdirSync(rustDir)
      .filter((f) => f.endsWith(".rs"))
      .sort()
      .map((f) => readFileSync(join(rustDir, f), "utf8"))
      .join("\n");
    expect(rustSrc).toContain(`strip_prefix("${DESKTOP_NOTIFY_STDOUT_PREFIX}")`);
    expect(rustSrc).toContain(`strip_prefix("${DESKTOP_NOTIFY_CLEAR_STDOUT_PREFIX}")`);
    expect(rustSrc).toContain(`if conv_id == "${CLEAR_ALL_TASK_NOTIFICATIONS_TOKEN}"`);
  });

  test("关闭 notifyOnTaskComplete 开关时立即广播全量提醒清场事件", () => {
    const prevDisplaySetting = state.settings.displaySetting;
    const frames: string[] = [];
    const decoder = new TextDecoder();
    const fakeClient = {
      enqueue(chunk: Uint8Array) {
        frames.push(decoder.decode(chunk));
      },
    } as unknown as ReadableStreamDefaultController<Uint8Array>;
    try {
      updateSettings({
        ...state.settings,
        displaySetting: {
          ...state.settings.displaySetting,
          notifyOnTaskComplete: true,
        },
      });
      appClients.add(fakeClient);
      updateSettings({
        ...state.settings,
        displaySetting: {
          ...state.settings.displaySetting,
          notifyOnTaskComplete: false,
        },
      });
      const clearFrame = frames.find((f) => f.includes("event: task_notification_clear"));
      expect(clearFrame).toBeDefined();
      expect(clearFrame).toContain(`"conversationId":"${CLEAR_ALL_TASK_NOTIFICATIONS_TOKEN}"`);
    } finally {
      appClients.delete(fakeClient);
      updateSettings({
        ...state.settings,
        displaySetting: prevDisplaySetting,
      });
    }
  });

  test("UTF-16 代理对边界截断安全与 loading 占位空消息静默保护", () => {
    // 恰好在第 5 个码点处放置双码元 Emoji(👋 = U+1F44B)，截断上限 5 不得产生孤立高代理项
    const preview = stripMarkdownForNotificationPreview("你好世界👋后面还有很长一段话", 5);
    expect(preview).toBe("你好世界👋…");
    // JSON.stringify 不得出现孤立代理转义 \ud800-\udfff
    expect(JSON.stringify({ preview })).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);

    const conversation = {
      id: "c-loading",
      title: "测试",
      messages: [],
    } as unknown as Parameters<typeof buildTaskCompletedEvent>[0]["conversation"];
    const assistant = { id: "a1", name: "助手" } as unknown as Parameters<
      typeof buildTaskCompletedEvent
    >[0]["assistant"];
    const loadingOnlyMsg = {
      id: "m-loading",
      role: "ASSISTANT",
      parts: [{ type: "loading" }],
    } as unknown as Message;
    expect(
      buildTaskCompletedEvent({
        conversation,
        assistant,
        message: loadingOnlyMsg,
        status: "completed",
        startedAt: 1000,
        completedAt: 2000,
      }),
    ).toBeNull();
  });
});
