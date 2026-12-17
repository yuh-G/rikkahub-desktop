// conversations/image-projection.test.ts — 作品库「来自对话」只读投影、Copy-on-Edit 克隆、旧版双写去重与跨端备份净化回归
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rkh-img-proj-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = tempDir;

const { handleMediaRoutes } = await import("../api/handlers/media");
const { defaultState } = await import("../app-config/defaults");
const { adaptGenerateImageToolPartForAndroid } = await import("../backup/export");
const conversations = await import("./index");
const { deleteConversationsById } = await import("./helpers");
const {
  projectConversationGeneratedImages,
  pruneDuplicatedChatImagesFromStudioLedger,
} = await import("./image-projection");
const { configureWorkingSet, registerConversation } = await import("./working-set");
const { filesDir } = await import("../foundation/paths");
const { message } = await import("../foundation/utils");
const store = await import("../persistence/json-store");

import type { Conversation, GeneratedImage, MessageNode, State, StoredFile } from "../foundation/types";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const priorState = store.state;
conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: () => undefined,
  isGenerating: () => false,
  hasSseClients: () => false,
  hasDirty: () => false,
});

afterAll(async () => {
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
  const fresh = defaultState() as State;
  store.setState(fresh);
  const db = conversations.getConversationsDb()!;
  db.exec("DELETE FROM pc_conversation");
});

function storeFile(id: number, name = `proj-${id}.png`): StoredFile {
  const path = join(filesDir, name);
  writeFileSync(path, Buffer.from(PNG_B64, "base64"));
  const file: StoredFile = { id, path, fileName: name, mime: "image/png", size: 68 };
  store.state.files.push(file);
  store.state.nextFileId = Math.max(store.state.nextFileId, id + 1);
  return file;
}

function persistConv(id: string, title: string, nodes: MessageNode[]): Conversation {
  const conv: Conversation = {
    id,
    assistantId: "default",
    title,
    systemPrompt: null,
    isPinned: false,
    chatSuggestions: [],
    createAt: 1_700_000_000_000,
    updateAt: 1_700_000_005_000,
    messages: nodes,
  };
  conversations.persistConversation(conv);
  registerConversation(conv);
  return conv;
}

describe("作品库「来自对话」只读投影与单向克隆 (Stage 3)", () => {
  test("仅投射选中分支的 generate_image 与助手顶层直出图;自动排除用户附图、工作区 read/MCP 截图与缺失文件", async () => {
    storeFile(101);
    storeFile(102);
    storeFile(103);
    storeFile(104);
    storeFile(105);
    // 106 登记进 files 但不写磁盘字节 -> 裂图必须被自动过滤
    store.state.files.push({
      id: 106,
      path: join(filesDir, "missing-106.png"),
      fileName: "missing-106.png",
      mime: "image/png",
      size: 68,
    });

    const conv = persistConv("conv-proj-1", "赛博插画对话", [
      {
        id: "n-user",
        selectIndex: 0,
        messages: [
          {
            ...message("USER", [
              { type: "text", text: "参考这张草图画霓虹街景" },
              { type: "image", url: "/api/files/101/content" },
            ]),
            id: "m-user",
          },
        ],
      },
      {
        id: "n-ai-branch",
        selectIndex: 1, // 分支 0 被弃用(102),分支 1 当前选中(103 + read 工具 104 + 缺失 106)
        messages: [
          {
            ...message("ASSISTANT", [
              {
                type: "tool",
                toolCallId: "call-old",
                toolName: "generate_image",
                input: JSON.stringify({ prompt: "Old abandoned branch" }),
                output: [
                  { type: "text", text: JSON.stringify({ status: "succeeded", images: [{ id: "cimg_old" }] }) },
                  { type: "image", url: "/api/files/102/content", metadata: { artworkId: "cimg_old", createdAt: 1000 } },
                ],
                approvalState: { type: "auto" },
              },
            ]),
            id: "m-ai-old",
          },
          {
            ...message("ASSISTANT", [
              {
                type: "tool",
                toolCallId: "call-active",
                toolName: "generate_image",
                input: JSON.stringify({
                  prompt: "Neon rain street",
                  aspect_ratio: "16:9",
                  source_image: "latest_user_image",
                }),
                output: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      status: "succeeded",
                      model: "GPT Image 1",
                      provider: "OpenAI",
                      images: [{ id: "cimg_active", width: 1536, height: 1024, revised_prompt: "Detailed neon street" }],
                    }),
                  },
                  {
                    type: "image",
                    url: "/api/files/103/content",
                    metadata: { artworkId: "cimg_active", createdAt: 3000 },
                  },
                  {
                    type: "image",
                    url: "/api/files/106/content",
                    metadata: { artworkId: "cimg_missing", createdAt: 3100 },
                  },
                ],
                approvalState: { type: "auto" },
              },
              {
                type: "tool",
                toolCallId: "call-read",
                toolName: "read",
                input: JSON.stringify({ path: "screenshot.png" }),
                output: [{ type: "image", url: "/api/files/104/content" }],
                approvalState: { type: "auto" },
              },
            ]),
            id: "m-ai-active",
          },
        ],
      } as MessageNode,
      {
        id: "n-ai-native",
        selectIndex: 0,
        messages: [
          {
            // 模拟 Android APP 导回 PC 后的原生助手顶层图片(无 native_inline_image 元数据也能投射)
            ...message("ASSISTANT", [{ type: "image", url: "/api/files/105/content" }]),
            id: "m-ai-native",
          },
        ],
      } as MessageNode,
    ]);

    // 同时放一张画室原生作品
    const studioFile = storeFile(201, "generated-201.png");
    const studioEntry: GeneratedImage = {
      id: "1",
      prompt: "Studio ceramic vase",
      fileId: studioFile.id,
      url: `/api/files/${studioFile.id}/content`,
      fileName: studioFile.fileName,
      mime: "image/png",
      model: "GPT Image 1",
      modelId: "uuid-gpt-image",
      type: "image_generation",
      sourceFileIds: [],
      origin: { surface: "studio" },
      createdAt: 5000,
    };
    store.state.generatedImages.push(studioEntry);

    const getUrl = new URL("http://localhost/api/images");
    const getResp = await handleMediaRoutes(new Request(getUrl), getUrl, "images");
    const body = (await getResp!.json()) as {
      studioImages: GeneratedImage[];
      chatImages: GeneratedImage[];
      images: GeneratedImage[];
    };

    expect(body.studioImages).toHaveLength(1);
    expect(body.studioImages[0]!.id).toBe("1");
    expect(body.chatImages).toHaveLength(2);
    expect(body.chatImages.every((img) => img.readonly === true)).toBe(true);
    expect(body.chatImages.map((img) => img.fileId).sort()).toEqual([103, 105]);

    const toolProjected = body.chatImages.find((img) => img.fileId === 103)!;
    expect(toolProjected.id).toBe("chatproj:conv-proj-1:m-ai-active:cimg_active");
    expect(toolProjected.prompt).toBe("Neon rain street");
    expect(toolProjected.aspectRatio).toBe("16:9");
    expect(toolProjected.type).toBe("image_edit");
    expect(toolProjected.width).toBe(1536);
    expect(toolProjected.revisedPrompt).toBe("Detailed neon street");
    expect(toolProjected.origin?.conversationTitle).toBe("赛博插画对话");

    // 切回分支 0 -> 投影立即变为 102
    conv.messages[1]!.selectIndex = 0;
    conversations.persistConversation(conv);
    const afterSwitch = projectConversationGeneratedImages();
    expect(afterSwitch.map((img) => img.fileId).sort()).toEqual([102, 105]);

    // 只读投影项不可经画室删除接口删除(单删 403,批删自动跳过只删画室可写项)
    const roId = encodeURIComponent(afterSwitch[0]!.id);
    const delRoResp = await handleMediaRoutes(
      new Request(`http://localhost/api/images/${roId}`, { method: "DELETE" }),
      new URL(`http://localhost/api/images/${roId}`),
      `images/${roId}`,
    );
    expect(delRoResp!.status).toBe(403);

    const batchResp = await handleMediaRoutes(
      new Request("http://localhost/api/images/batch-delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [afterSwitch[0]!.id, "1"] }),
      }),
      new URL("http://localhost/api/images/batch-delete"),
      "images/batch-delete",
    );
    expect(((await batchResp!.json()) as { deleted: number }).deleted).toBe(1);
    expect(store.state.generatedImages).toHaveLength(0);
    expect(projectConversationGeneratedImages()).toHaveLength(2);

    // 删除原会话 -> 投影立即清空且底层文件物理回收
    deleteConversationsById(new Set(["conv-proj-1"]));
    expect(projectConversationGeneratedImages()).toHaveLength(0);
    expect(existsSync(join(filesDir, "proj-103.png"))).toBe(false);
  });

  test("POST /api/images/clone-to-studio 物理复制独立底图:删原会话不伤画室克隆,删画室不伤原会话", async () => {
    const chatFile = storeFile(301, "convimg-301.png");
    persistConv("conv-clone-src", "克隆测试", [
      {
        id: "n-1",
        selectIndex: 0,
        messages: [
          {
            ...message("ASSISTANT", [{ type: "image", url: `/api/files/${chatFile.id}/content` }]),
            id: "m-1",
          },
        ],
      } as MessageNode,
    ]);

    const cloneUrl = new URL("http://localhost/api/images/clone-to-studio");
    const cloneResp = await handleMediaRoutes(
      new Request(cloneUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `/api/files/${chatFile.id}/content` }),
      }),
      cloneUrl,
      "images/clone-to-studio",
    );
    expect(cloneResp!.status).toBe(200);
    const cloned = ((await cloneResp!.json()) as { file: { id: number; fileName: string } }).file;
    expect(cloned.id).not.toBe(chatFile.id);
    expect(cloned.fileName.startsWith("studioref-")).toBe(true);

    // 画室作品引用克隆出的新底图后,彻底删除原会话:原会话文件回收,画室克隆底图完好无损
    const clonedStored = store.state.files.find((f) => f.id === cloned.id)!;
    store.state.generatedImages.push({
      id: "studio-from-clone",
      prompt: "Refined in studio",
      fileId: cloned.id,
      url: `/api/files/${cloned.id}/content`,
      fileName: cloned.fileName,
      mime: "image/png",
      model: "GPT Image 1",
      modelId: "uuid-gpt-image",
      type: "image_edit",
      sourceFileIds: [cloned.id],
      origin: { surface: "studio" },
      createdAt: Date.now(),
    });
    deleteConversationsById(new Set(["conv-clone-src"]));
    expect(existsSync(chatFile.path)).toBe(false);
    expect(existsSync(clonedStored.path)).toBe(true);
  });

  test("pruneDuplicatedChatImagesFromStudioLedger:剔除存活会话双写重影,原会话已删孤本归化为 studio 保留", () => {
    const liveChatFile = storeFile(401, "generated-401.png");
    const orphanChatFile = storeFile(402, "generated-402.png");
    persistConv("conv-legacy-live", "旧版存量会话", [
      {
        id: "n-leg",
        selectIndex: 0,
        messages: [
          {
            ...message("ASSISTANT", [{ type: "image", url: `/api/files/${liveChatFile.id}/content` }]),
            id: "m-leg",
          },
        ],
      } as MessageNode,
    ]);

    store.state.generatedImages = [
      {
        id: "leg-dup",
        prompt: "Duplicated shadow",
        fileId: liveChatFile.id,
        url: `/api/files/${liveChatFile.id}/content`,
        fileName: liveChatFile.fileName,
        mime: "image/png",
        model: "GPT Image 1",
        modelId: "m",
        type: "image_generation",
        sourceFileIds: [],
        origin: { surface: "chat", conversationId: "conv-legacy-live", messageId: "m-leg" },
        createdAt: 1000,
      },
      {
        id: "leg-orphan",
        prompt: "Conversation deleted months ago",
        fileId: orphanChatFile.id,
        url: `/api/files/${orphanChatFile.id}/content`,
        fileName: orphanChatFile.fileName,
        mime: "image/png",
        model: "GPT Image 1",
        modelId: "m",
        type: "image_generation",
        sourceFileIds: [],
        origin: { surface: "chat", conversationId: "conv-deleted-long-ago", messageId: "m-gone" },
        createdAt: 2000,
      },
    ];

    const changed = pruneDuplicatedChatImagesFromStudioLedger();
    expect(changed).toBe(2);
    // 存活会话的双写重影已从画室账本移除(底层文件仍由会话持有,不删);孤本归化为 studio 作品保留
    expect(store.state.generatedImages).toHaveLength(1);
    expect(store.state.generatedImages[0]!.id).toBe("leg-orphan");
    expect(store.state.generatedImages[0]!.origin).toEqual({ surface: "studio" });
    expect(existsSync(liveChatFile.path)).toBe(true);
    expect(existsSync(orphanChatFile.path)).toBe(true);
    expect(projectConversationGeneratedImages()).toHaveLength(1);
    // 二次运行零变更(幂等)
    expect(pruneDuplicatedChatImagesFromStudioLedger()).toBe(0);
  });

  test("adaptGenerateImageToolPartForAndroid:剥离历史残留的本机路径与数字 file_id,保留作品句柄与图片部件", () => {
    const legacyToolPart = {
      type: "tool",
      toolCallId: "call-legacy-win",
      toolName: "generate_image",
      input: JSON.stringify({ prompt: "Mountain cabin" }),
      output: [
        {
          type: "text",
          text: JSON.stringify({
            status: "succeeded",
            images: [
              {
                id: "cimg_abc",
                file_id: 88,
                local_file_path: "C:\\Users\\Alice\\AppData\\Roaming\\RikkaHub\\files\\generated-88.png",
                saved_to: "assets/cabin.png",
                width: 1024,
                height: 1024,
              },
            ],
          }),
        },
        {
          type: "image",
          url: "/api/files/88/content",
          metadata: {
            uiOnlyImage: true,
            artworkId: "cimg_abc",
            fileId: 88,
            local_file_path: "C:\\Users\\Alice\\secret.png",
            prompt: "Mountain cabin",
          },
        },
      ],
    };

    const adapted = adaptGenerateImageToolPartForAndroid(legacyToolPart);
    const out = adapted.output as Array<Record<string, unknown>>;
    const serialized = JSON.stringify(adapted);
    expect(serialized).not.toContain("C:\\\\Users");
    expect(serialized).not.toContain("local_file_path");
    expect(serialized).not.toContain("file_id");
    expect(serialized).not.toContain('"fileId"');
    const parsedPayload = JSON.parse(String(out[0]!.text));
    expect(parsedPayload.images[0]).toEqual({
      id: "cimg_abc",
      saved_to: "assets/cabin.png",
      width: 1024,
      height: 1024,
    });
    expect(out[1]!.url).toBe("/api/files/88/content");
  });
});
