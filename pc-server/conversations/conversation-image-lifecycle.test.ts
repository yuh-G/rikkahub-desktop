// conversations/conversation-image-lifecycle.test.ts — 会话生图「像文字一样」自包含的生命周期回归:
// 原生内联图原位外部化(零入画室账本)、删消息 / 编辑截断 / 删会话时孤儿文件物理回收、
// 跨会话 / 画室仍持有的文件绝不误删。
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rkh-conv-image-life-"));
process.env.RIKKAHUB_PC_DATA_DIR = tempDir;

const { handleConversationRoutes } = await import("../api/handlers/conversations");
const { defaultState } = await import("../app-config/defaults");
const conversations = await import("./index");
const { configureWorkingSet, registerConversation } = await import("./working-set");
const { deleteConversationsById } = await import("./helpers");
const { externalizeConversationInlineImages, NATIVE_INLINE_IMAGE_SOURCE } = await import("./inline-image-externalizer");
const { filesDir } = await import("../foundation/paths");
const { message } = await import("../foundation/utils");
const store = await import("../persistence/json-store");

import type { Conversation, MessageNode, State, StoredFile } from "../foundation/types";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const priorState = store.state;
const createdConvIds = new Set<string>();
conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: () => undefined,
  isGenerating: () => false,
  hasSseClients: () => false,
  hasDirty: () => false,
});

afterAll(async () => {
  conversations.flushConvDirtyNow();
  if (createdConvIds.size > 0) {
    conversations.deletePcConversations([...createdConvIds]);
  }
  await store.flushSaveState();
  if (priorState) store.setState(priorState);
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Windows 句柄延迟释放
  }
});

beforeEach(() => {
  mkdirSync(filesDir, { recursive: true });
  store.setState(defaultState() as State);
});

function storeFile(id: number): StoredFile {
  const path = join(filesDir, `life-${id}.png`);
  writeFileSync(path, Buffer.from(PNG_B64, "base64"));
  const file: StoredFile = { id, path, fileName: `life-${id}.png`, mime: "image/png", size: 68 };
  store.state.files.push(file);
  store.state.nextFileId = Math.max(store.state.nextFileId, id + 1);
  return file;
}

function imageNode(nodeId: string, messageId: string, fileId: number): MessageNode {
  return {
    id: nodeId,
    selectIndex: 0,
    messages: [
      {
        ...message("ASSISTANT", [
          {
            type: "tool",
            toolCallId: `call-${messageId}`,
            toolName: "generate_image",
            input: "{}",
            output: [
              { type: "text", text: JSON.stringify({ status: "succeeded", images: [{ id: `cimg_${fileId}` }] }) },
              { type: "image", url: `/api/files/${fileId}/content`, metadata: { artworkId: `cimg_${fileId}` } },
            ],
            approvalState: { type: "auto" },
          },
        ]),
        id: messageId,
      },
    ],
  } as MessageNode;
}

function conversationOf(id: string, nodes: MessageNode[]): Conversation {
  const conv: Conversation = {
    id,
    assistantId: "default",
    title: id,
    systemPrompt: null,
    isPinned: false,
    chatSuggestions: [],
    createAt: Date.now(),
    updateAt: Date.now(),
    messages: [
      {
        id: `${id}-u1`,
        selectIndex: 0,
        messages: [{ ...message("USER", [{ type: "text", text: "画一只柴犬" }]), id: `${id}-mu1` }],
      },
      ...nodes,
    ],
  };
  conversations.persistConversation(conv);
  registerConversation(conv);
  createdConvIds.add(id);
  return conv;
}

function fileAlive(id: number): boolean {
  const entry = store.state.files.find((f) => f.id === id);
  return Boolean(entry && existsSync(entry.path));
}

describe("会话生图生命周期(单归属 + 同生共死)", () => {
  test("原生内联 data:image 原位外部化为会话域文件,不进画室账本且幂等", async () => {
    const conv = conversationOf("conv-inline", [
      {
        id: "node-inline",
        selectIndex: 0,
        messages: [
          {
            ...message("ASSISTANT", [
              { type: "text", text: "这是为你绘制的插画:" },
              { type: "image", url: `data:image/png;base64,${PNG_B64}` },
            ]),
            id: "msg-inline",
          },
        ],
      } as MessageNode,
    ]);

    expect(await externalizeConversationInlineImages(conv.id, "msg-inline")).toBe(1);
    const part = conversations.getConversation(conv.id)!.messages[1]!.messages[0]!.parts[1] as {
      url: string;
      metadata: Record<string, unknown>;
    };
    expect(part.url).toMatch(/^\/api\/files\/\d+\/content$/);
    expect(part.metadata.source).toBe(NATIVE_INLINE_IMAGE_SOURCE);
    expect(String(part.metadata.artworkId)).toMatch(/^cimg_/);
    expect(part.metadata.prompt).toBe("画一只柴犬");
    expect(part.metadata.width).toBe(1);
    expect(store.state.generatedImages).toHaveLength(0);
    const fileId = Number(part.url.match(/\d+/)![0]);
    expect(store.state.files.find((f) => f.id === fileId)?.fileName.startsWith("convimg-")).toBe(true);

    // 二次调用:已无内联图,零副作用
    expect(await externalizeConversationInlineImages(conv.id, "msg-inline")).toBe(0);
  });

  test("仅保存用户修改保留旧版本、后续节点和附件", async () => {
    storeFile(503);
    const conv = conversationOf("conv-save-edit", [imageNode("n-tail", "m-tail", 503)]);
    const path = "conversations/" + conv.id + "/messages/" + conv.id + "-mu1/save-edit";
    const url = new URL("http://localhost/api/" + path);
    const parts = [{ type: "text" as const, text: "updated" }];
    const response = await handleConversationRoutes(
      new Request(url, { method: "POST", body: JSON.stringify({ parts }) }), url, path,
    );
    expect(response?.status).toBe(200);
    expect(conv.messages).toHaveLength(2);
    expect(conv.messages[0].selectIndex).toBe(1);
    expect(conv.messages[0].messages[0].id).toBe(conv.id + "-mu1");
    expect(conv.messages[0].messages[1].parts).toEqual(parts);
    expect(conv.messages[1].id).toBe("n-tail");
    expect(fileAlive(503)).toBe(true);
  });

  test("删除含图消息即回收孤儿文件;同会话其他消息仍引用的文件保留", async () => {
    storeFile(501);
    storeFile(502);
    const conv = conversationOf("conv-del-msg", [imageNode("n-a", "m-a", 501), imageNode("n-b", "m-b", 502)]);

    const url = new URL(`http://localhost/api/conversations/${conv.id}/messages/m-a`);
    const resp = await handleConversationRoutes(
      new Request(url, { method: "DELETE" }),
      url,
      `conversations/${conv.id}/messages/m-a`,
    );
    expect(resp!.status).toBe(200);
    expect(fileAlive(501)).toBe(false);
    expect(fileAlive(502)).toBe(true);
  });

  test("删除会话回收其独占文件;被其他会话(如分叉)或画室作品持有的文件保留", () => {
    storeFile(601);
    storeFile(602);
    storeFile(603);
    conversationOf("conv-doomed", [imageNode("d-1", "dm-1", 601), imageNode("d-2", "dm-2", 602), imageNode("d-3", "dm-3", 603)]);
    conversationOf("conv-fork", [imageNode("f-1", "fm-1", 602)]);
    store.state.generatedImages.push({
      id: "studio-1",
      prompt: "studio",
      fileId: 999,
      url: "/api/files/999/content",
      fileName: "x.png",
      mime: "image/png",
      model: "m",
      modelId: "m",
      type: "image_edit",
      sourceFileIds: [603],
      createdAt: Date.now(),
    });

    deleteConversationsById(new Set(["conv-doomed"]));
    expect(fileAlive(601)).toBe(false);
    expect(fileAlive(602)).toBe(true);
    expect(fileAlive(603)).toBe(true);
  });

  test("DELETE /api/files/:id 对仍被存活会话持有的文件返回 retained,草稿孤儿正常删除", async () => {
    storeFile(701);
    storeFile(702);
    conversationOf("conv-hold", [imageNode("h-1", "hm-1", 701)]);
    const { handleFileRoutes } = await import("../api/handlers/files");
    const del = async (id: number) => {
      const url = new URL(`http://localhost/api/files/${id}`);
      const resp = await handleFileRoutes(new Request(url, { method: "DELETE" }), url, `files/${id}`);
      return (await resp!.json()) as { status: string };
    };
    expect((await del(701)).status).toBe("retained");
    expect(fileAlive(701)).toBe(true);
    expect((await del(702)).status).toBe("deleted");
    expect(fileAlive(702)).toBe(false);
  });
});
