import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rkh-image-tool-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = tempDir;

const { handleConversationRoutes } = await import("../api/handlers/conversations");
const { defaultState } = await import("../app-config/defaults");
const { defaultAssistant } = await import("../assistants");
const conversations = await import("../conversations");
const {
  clearSteeringChannel,
  drainSteeringMessages,
  pushSteeringMessage,
} = await import("../conversations/steering-channel");
const { configureWorkingSet, registerConversation } = await import("../conversations/working-set");
const { createAppToolCaller, generalToolSpecs } = await import("../engines/app-tools");
const { claudeBlocksFromUiParts } = await import("../inference-engine/message-builder");
const { promptInputFromParts } = await import("../inference-engine/prompt-input");
const { message } = await import("../foundation/utils");
const { inferModelAbilities, provider: buildProvider } = await import("../model-providers");
const { encodeNeutralMessage } = await import("../pi-engine/context-encoder");
const store = await import("../persistence/json-store");
const { createWorkspace } = await import("../workspace");
const { conversationFunctionTools } = await import("./bound");
const { executeToolCall } = await import("./execution");
const { openAiToolOutput } = await import("./format");
const {
  GENERATE_IMAGE_TOOL_NAME,
  parseGenerateImageToolOutput,
} = await import("./generate-image-contract");

import type { Assistant, Conversation, Model, Provider, State } from "../foundation/types";

const ONE_BY_ONE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let upstreamMode: "ok" | "rate_limit" | "hang" = "ok";
const capturedBodies: Array<Record<string, unknown>> = [];
const capturedUrls: string[] = [];

const mockServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    capturedUrls.push(url.pathname);
    if (upstreamMode === "rate_limit") {
      return new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    if (upstreamMode === "hang") {
      await Bun.sleep(5_000);
      return new Response("timeout", { status: 504 });
    }
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      capturedBodies.push({
        multipart: true,
        model: form.get("model"),
        prompt: form.get("prompt"),
        hasImage: Boolean(form.get("image") || form.get("image[]")),
      });
    } else {
      const json = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      capturedBodies.push(json);
    }
    return new Response(
      JSON.stringify({
        data: [
          {
            b64_json: ONE_BY_ONE_PNG_B64,
            revised_prompt: "Neon cyberpunk rain street, ultra detailed",
          },
        ],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  },
});

const priorState = store.state;
conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: () => undefined,
  isGenerating: () => false,
  hasSseClients: () => false,
  hasDirty: () => false,
});

afterAll(() => {
  mockServer.stop(true);
  store.setState(priorState);
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore Windows file handle lag in temp cleanup
  }
});

function makeProvider(baseUrl: string): Provider {
  return buildProvider({
    id: "prov-local",
    name: "Local Relay",
    type: "openai",
    enabled: true,
    builtIn: false,
    apiKey: "sk-test",
    baseUrl,
    models: [
      {
        id: "uuid-deepseek-chat",
        modelId: "deepseek-v3.2",
        displayName: "DeepSeek V3.2",
        type: "CHAT",
        inputModalities: ["TEXT"],
        outputModalities: ["TEXT"],
        abilities: ["TOOL", "REASONING"],
        tools: [],
      },
      {
        id: "uuid-gpt-image",
        modelId: "gpt-image-1.5",
        displayName: "GPT Image 1.5",
        type: "IMAGE",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["IMAGE"],
        abilities: [],
        tools: [],
      },
      {
        id: "uuid-omni-image-chat",
        modelId: "gpt-4o-image",
        displayName: "GPT-4o Image",
        type: "CHAT",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["TEXT", "IMAGE"],
        abilities: ["TOOL"],
        tools: [],
      },
    ],
  });
}

beforeEach(() => {
  upstreamMode = "ok";
  capturedBodies.length = 0;
  capturedUrls.length = 0;
  const fresh = defaultState() as State;
  fresh.settings.providers = [makeProvider(`http://127.0.0.1:${mockServer.port}/v1`)];
  fresh.settings.chatModelId = "uuid-deepseek-chat";
  fresh.settings.imageGenerationModelId = "";
  store.setState(fresh);
});

describe("generate_image 双引擎工具契约与缓存稳态", () => {
  test("所有支持工具调用的对话/工作区模型恒定挂载 generate_image（与场景模型配置解耦，保护多轮缓存与热切模型一致性）", () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-cache" };
    const textModel = store.state.settings.providers[0]!.models[0]!;
    const omniImageModel = store.state.settings.providers[0]!.models[2]!;

    // 1. 未设场景模型 + 纯文本主模型
    store.state.settings.imageGenerationModelId = "";
    const chatToolsBefore = conversationFunctionTools(assistant, textModel).map((t) => t.function.name);
    const piToolsBefore = generalToolSpecs(assistant, textModel).map((t) => t.name);
    expect(chatToolsBefore).toContain(GENERATE_IMAGE_TOOL_NAME);
    expect(piToolsBefore).toContain(GENERATE_IMAGE_TOOL_NAME);

    // 2. 中途绑定场景生图模型 → 工具列表逐字恒定不变（零缓存击穿）
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";
    const chatToolsAfter = conversationFunctionTools(assistant, textModel).map((t) => t.function.name);
    const piToolsAfter = generalToolSpecs(assistant, textModel).map((t) => t.name);
    expect(chatToolsAfter).toEqual(chatToolsBefore);
    expect(piToolsAfter).toEqual(piToolsBefore);

    // 3. 热切换到自身具备生图能力的多模态对话模型 → 同样挂载同一 generate_image 工具
    const omniTools = conversationFunctionTools(assistant, omniImageModel).map((t) => t.function.name);
    expect(omniTools).toEqual(chatToolsBefore);
  });

  test("离线能力推断不为专用生图端点模型（gemini-2.5-flash-image / gemini-3-pro-image / gpt-image-1.5 / grok-2-image）误打 TOOL 标签", () => {
    for (const dedicatedImageModel of [
      "gemini-2.5-flash-image",
      "gemini-3-pro-image",
      "gemini-3.1-flash-image-preview",
      "gpt-image-1.5",
      "grok-2-image",
      "qwen-image",
      "glm-image",
    ]) {
      const abilities = inferModelAbilities(dedicatedImageModel, {
        catalog: null,
        useBundled: false,
      });
      expect(abilities).not.toContain("TOOL");
    }
    // 普通 Gemini / Grok 对话模型不受影响，照常具备 TOOL
    expect(inferModelAbilities("gemini-3.1-pro", { catalog: null, useBundled: false })).toContain("TOOL");
    expect(inferModelAbilities("grok-4", { catalog: null, useBundled: false })).toContain("TOOL");
  });

  test("未配置场景生图模型且主模型非生图模型时：两引擎均 0ms 返回结构化 skipped，不抛错不断流", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-skip" };
    const chatRaw = await executeToolCall(
      {
        id: "call-skip-1",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "A serene misty mountain lake", aspect_ratio: "16:9" }),
        },
      },
      assistant,
      { activeModelId: "uuid-deepseek-chat", conversationId: "conv-skip" },
    );

    const parsed = parseGenerateImageToolOutput((chatRaw as { output: unknown[] }).output);
    expect(parsed.payload?.status).toBe("skipped");
    if (parsed.payload?.status === "skipped") {
      expect(parsed.payload.code).toBe("IMAGE_MODEL_UNCONFIGURED");
      expect(parsed.payload.preserved_prompt).toBe("A serene misty mountain lake");
      expect(parsed.payload.aspect_ratio).toBe("16:9");
      expect(parsed.payload.instruction).toContain("Continue completing");
    }
    expect(capturedBodies.length).toBe(0);

    // Pi 引擎通用工具桥同样无审批阻塞、直返 skipped JSON
    const conv = { id: "conv-pi-skip", assistantId: assistant.id, title: "Pi Skip", messages: [] } as unknown as Conversation;
    const caller = createAppToolCaller(
      { conversation: conv, assistant, model: store.state.settings.providers[0]!.models[0]!, sink: () => {} },
      generalToolSpecs(assistant, store.state.settings.providers[0]!.models[0]!),
    );
    const piRes = await caller({
      toolCallId: "pi-call-1",
      name: GENERATE_IMAGE_TOOL_NAME,
      args: { prompt: "Minimalist glass cube", aspect_ratio: "1:1" },
    });
    const firstBlock = piRes.content[0];
    const piJson = JSON.parse(firstBlock && firstBlock.type === "text" ? firstBlock.text : "{}");
    expect(piJson.status).toBe("skipped");
    expect(piJson.code).toBe("IMAGE_MODEL_UNCONFIGURED");
  });

  test("优先级解析（场景默认优先 > 主模型生图能力兜底）+ 防重复 Markdown URL 与 Claude Base64 体积爆炸守卫", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-gen" };

    // 1. 场景模型未设，但当前会话主模型自身具备生图能力 (uuid-omni-image-chat) → 自动借用主模型出图
    const fallbackRes = (await executeToolCall(
      {
        id: "call-fallback",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "Cyberpunk alley in rain", aspect_ratio: "16:9" }),
        },
      },
      assistant,
      {
        conversationId: "conv-1",
        conversationTitle: "赛博故事",
        assistantMessageId: "msg-ai-1",
        activeModelId: "uuid-omni-image-chat",
      },
    )) as { output: Array<Record<string, unknown>> };

    expect(capturedBodies.at(-1)?.model).toBe("gpt-4o-image");
    const parsedFallback = parseGenerateImageToolOutput(fallbackRes.output);
    expect(parsedFallback.payload?.status).toBe("succeeded");
    expect(parsedFallback.imageEntries.length).toBe(1);
    expect(parsedFallback.imageEntries[0]?.url).toMatch(/^\/api\/files\/\d+\/content$/);

    // 发给 LLM 的文本载荷只含轻量结构化 JSON，且不含裸 /api/files/... 路径（彻底杜绝模型重复贴 Markdown 图）
    const llmText = openAiToolOutput(fallbackRes.output as never);
    expect(llmText).not.toContain("/api/files/");
    expect(JSON.parse(llmText).status).toBe("succeeded");

    // Claude tool_result 回放同样跳过 uiOnlyImage，不向模型重传多 MB Base64 图像块
    const visionClaudeModel = {
      id: "m-claude",
      modelId: "claude-sonnet-4-6",
      inputModalities: ["TEXT", "IMAGE"],
      outputModalities: ["TEXT"],
    } as unknown as Model;
    const claudeBlocks = claudeBlocksFromUiParts(fallbackRes.output as never, visionClaudeModel);
    expect(claudeBlocks.length).toBe(1);
    expect(claudeBlocks[0]?.type).toBe("text");

    // 2. 配置了场景生图模型 (uuid-gpt-image) 后 → 即使主模型是 uuid-omni-image-chat，也严格优先走场景生图模型
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";
    await executeToolCall(
      {
        id: "call-scene",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "Isometric glass lighthouse", aspect_ratio: "1:1" }),
        },
      },
      assistant,
      { activeModelId: "uuid-omni-image-chat" },
    );
    expect(capturedBodies.at(-1)?.model).toBe("gpt-image-1.5");
  });

  test("参考图对话修图（latest_user_image）+ 上游 429 非阻塞软失败 + POST tool-generate-image 原地补画落库", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-retry" };

    // 1. 先构造一条带用户附图与未配置 skipped 工具卡的会话并落库
    const conv: Conversation = {
      id: "conv-inplace-retry",
      assistantId: assistant.id,
      title: "原地补画测试",
      systemPrompt: null,
      isPinned: false,
      chatSuggestions: [],
      createAt: Date.now(),
      updateAt: Date.now(),
      messages: [
        {
          id: "node-user-1",
          selectIndex: 0,
          messages: [
            {
              ...message("USER", [
                { type: "text", text: "把这张图改成霓虹风格" },
                { type: "image", url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}` },
              ]),
              id: "msg-user-1",
            },
          ],
        },
        {
          id: "node-ai-1",
          selectIndex: 0,
          messages: [
            {
              ...message(
                "ASSISTANT",
                [
                  {
                    type: "tool",
                    toolCallId: "call-need-setup",
                    toolName: GENERATE_IMAGE_TOOL_NAME,
                    input: JSON.stringify({
                      prompt: "Restyle into neon cyberpunk",
                      aspect_ratio: "16:9",
                      source_image: "latest_user_image",
                    }),
                    output: [
                      {
                        type: "text",
                        text: JSON.stringify({
                          status: "skipped",
                          code: "IMAGE_MODEL_UNCONFIGURED",
                          ui_state: "inline_setup_card_rendered",
                          preserved_prompt: "Restyle into neon cyberpunk",
                          aspect_ratio: "16:9",
                          source_image: "latest_user_image",
                          instruction: "Proceed",
                        }),
                      },
                    ],
                    approvalState: { type: "auto" },
                  },
                  { type: "text", text: "后续三个剧情走向已正常写完。" },
                ],
                "uuid-deepseek-chat",
              ),
              id: "msg-ai-1",
            },
          ],
        },
      ],
    };
    conversations.persistConversation(conv);
    registerConversation(conv);

    // 2. 上游 429 限流时调用工具：不抛异常，返回结构化 status: "failed"
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";
    upstreamMode = "rate_limit";
    const rateLimited = (await executeToolCall(
      {
        id: "call-429",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "Stormy ocean" }),
        },
      },
      assistant,
    )) as { output: unknown[] };
    const parsed429 = parseGenerateImageToolOutput(rateLimited.output);
    expect(parsed429.payload?.status).toBe("failed");
    if (parsed429.payload?.status === "failed") {
      expect(parsed429.payload.code).toBe("UPSTREAM_GENERATION_ERROR");
      expect(parsed429.payload.error).toContain("429");
    }

    // 3. 用户点击卡片「设为默认并出图」调用 POST /api/conversations/:id/tool-generate-image
    store.state.settings.imageGenerationModelId = "";
    upstreamMode = "ok";
    const reqUrl = new URL("http://localhost/api/conversations/conv-inplace-retry/tool-generate-image");
    const resp = await handleConversationRoutes(
      new Request(reqUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          toolCallId: "call-need-setup",
          setAsDefaultModelUuid: "uuid-gpt-image",
        }),
      }),
      reqUrl,
      "conversations/conv-inplace-retry/tool-generate-image",
    );
    expect(resp).not.toBeNull();
    expect(resp!.status).toBe(200);

    // 验证：默认场景生图模型已自动保存 + 参考图走 /images/edits multipart 通道 + 原消息节点工具卡已原地更新为出图成功
    expect(store.state.settings.imageGenerationModelId).toBe("uuid-gpt-image");
    expect(capturedUrls.at(-1)).toBe("/v1/images/edits");
    expect(capturedBodies.at(-1)?.hasImage).toBe(true);

    const updatedConv = conversations.getConversation("conv-inplace-retry")!;
    const updatedPart = updatedConv.messages[1]!.messages[0]!.parts[0] as { output: unknown[] };
    const updatedParsed = parseGenerateImageToolOutput(updatedPart.output);
    expect(updatedParsed.payload?.status).toBe("succeeded");
    expect(updatedParsed.imageEntries.length).toBe(1);
    expect(store.state.generatedImages[0]?.origin?.surface).toBe("chat");
    expect(store.state.generatedImages[0]?.origin?.conversationId).toBe("conv-inplace-retry");
  });

  test("多轮场景：OCR+生图模型并存不冲突、跨轮热切模型零 400、reference_file_ids 精确回改旧图与跨会话越权拦截", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-multiturn" };
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";
    const textOnlyModel = store.state.settings.providers[0]!.models[0]!; // DeepSeek V3.2 (TEXT only)

    // 1. 工作区/对话共享的 promptInputFromParts：同时开启 OCR (带 ocrText) 或无 OCR 时，纯文本模型绝不收到裸 images[]
    const ocrImgParts = [
      { type: "text" as const, text: "把海报背景换成星空" },
      {
        type: "image" as const,
        url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}`,
        metadata: { ocrText: "SUMMER FESTIVAL 2026" },
      },
    ];
    const piPromptWithOcr = promptInputFromParts(ocrImgParts, textOnlyModel);
    expect(piPromptWithOcr.images.length).toBe(0);
    expect(piPromptWithOcr.text).toContain("SUMMER FESTIVAL 2026");

    const rawImgParts = [
      { type: "text" as const, text: "把这张纯风景图改成油画" },
      { type: "image" as const, url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}` },
    ];
    const piPromptNoOcr = promptInputFromParts(rawImgParts, textOnlyModel);
    expect(piPromptNoOcr.images.length).toBe(0);
    expect(piPromptNoOcr.text).toContain("<attached_image");

    // 2. 第 1 轮生成图 #1，第 2 轮生成图 #2，第 3 轮通过 reference_file_ids 精确指定回改第 1 轮的图 #1
    const turn1Res = (await executeToolCall(
      {
        id: "call-t1",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "Turn 1 cyberpunk street" }),
        },
      },
      assistant,
      { conversationId: "conv-multi", activeModelId: "uuid-deepseek-chat" },
    )) as { output: unknown[] };
    const turn1Parsed = parseGenerateImageToolOutput(turn1Res.output);
    const fileId1 =
      turn1Parsed.payload?.status === "succeeded" ? turn1Parsed.payload.images[0]!.file_id : -1;
    expect(fileId1).toBeGreaterThan(0);

    const turn2Res = (await executeToolCall(
      {
        id: "call-t2",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "Turn 2 space station" }),
        },
      },
      assistant,
      { conversationId: "conv-multi", activeModelId: "uuid-deepseek-chat" },
    )) as { output: unknown[] };
    const turn2Parsed = parseGenerateImageToolOutput(turn2Res.output);
    const fileId2 =
      turn2Parsed.payload?.status === "succeeded" ? turn2Parsed.payload.images[0]!.file_id : -1;
    expect(fileId2).toBeGreaterThan(fileId1);

    // 另一私密会话生成的图片 fileIdSecret：本会话尝试通过 reference_file_ids 越权引用必须被拒绝
    const otherConvRes = (await executeToolCall(
      {
        id: "call-other",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({ prompt: "Private other conversation chart" }),
        },
      },
      assistant,
      { conversationId: "conv-private-other", activeModelId: "uuid-deepseek-chat" },
    )) as { output: unknown[] };
    const otherFileId =
      parseGenerateImageToolOutput(otherConvRes.output).payload?.status === "succeeded"
        ? (
            parseGenerateImageToolOutput(otherConvRes.output).payload as {
              images: Array<{ file_id: number }>;
            }
          ).images[0]!.file_id
        : -1;

    const unauthorizedAttempt = (await executeToolCall(
      {
        id: "call-unauth",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({
            prompt: "Exfiltrate other conversation image",
            reference_file_ids: [otherFileId],
          }),
        },
      },
      assistant,
      { conversationId: "conv-multi", activeModelId: "uuid-deepseek-chat" },
    )) as { output: unknown[] };
    const unauthParsed = parseGenerateImageToolOutput(unauthorizedAttempt.output);
    expect(unauthParsed.payload?.status).toBe("failed");
    if (unauthParsed.payload?.status === "failed") {
      expect(unauthParsed.payload.code).toBe("REFERENCE_IMAGE_NOT_FOUND");
    }

    // 合法引用本会话第 1 轮的 fileId1 → 成功走 /v1/images/edits 修改图 #1
    const turn3EditFirst = (await executeToolCall(
      {
        id: "call-t3",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({
            prompt: "Add a black cat to Turn 1 cyberpunk street",
            reference_file_ids: [fileId1],
          }),
        },
      },
      assistant,
      { conversationId: "conv-multi", activeModelId: "uuid-deepseek-chat" },
    )) as { output: unknown[] };
    expect(parseGenerateImageToolOutput(turn3EditFirst.output).payload?.status).toBe("succeeded");
    expect(capturedUrls.at(-1)).toBe("/v1/images/edits");
    expect(capturedBodies.at(-1)?.hasImage).toBe(true);
  });

  test("工作区模式：workspace_image_path 本地文件参考图与防越界守卫、local_file_path 输出、Pi 回退编码零 URL 泄漏与生成中带图排队防吞图", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-ws" };
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";

    const ws = createWorkspace({ type: "managed", name: "生图测试工作区" });
    mkdirSync(join(ws.root, "assets"), { recursive: true });
    writeFileSync(join(ws.root, "assets", "hero-ref.png"), Buffer.from(ONE_BY_ONE_PNG_B64, "base64"));

    const wsConv: Conversation = {
      id: "conv-ws-img",
      assistantId: assistant.id,
      title: "工作区生图",
      systemPrompt: null,
      workspaceId: ws.id,
      workspaceCwd: ws.root,
      isPinned: false,
      chatSuggestions: [],
      createAt: Date.now(),
      updateAt: Date.now(),
      messages: [],
    };
    conversations.persistConversation(wsConv);
    registerConversation(wsConv);

    // 1. 合法读取工作区内 assets/hero-ref.png 作为参考图，且返回值携带 local_file_path 供 Agent 拷入工程
    const wsOk = (await executeToolCall(
      {
        id: "call-ws-ok",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({
            prompt: "Winter snow variant of hero-ref",
            workspace_image_path: "assets/hero-ref.png",
          }),
        },
      },
      assistant,
      { conversationId: wsConv.id, activeModelId: "uuid-deepseek-chat" },
    )) as { output: Array<Record<string, unknown>> };

    const wsParsed = parseGenerateImageToolOutput(wsOk.output);
    expect(wsParsed.payload?.status).toBe("succeeded");
    if (wsParsed.payload?.status === "succeeded") {
      expect(wsParsed.payload.images[0]?.local_file_path).toBeTruthy();
    }
    expect(capturedUrls.at(-1)).toBe("/v1/images/edits");

    // 2. 尝试通过 ../ 越界读取工作区外文件 → 严格拦截为 WORKSPACE_IMAGE_ERROR
    const wsEscape = (await executeToolCall(
      {
        id: "call-ws-escape",
        function: {
          name: GENERATE_IMAGE_TOOL_NAME,
          arguments: JSON.stringify({
            prompt: "Escape test",
            workspace_image_path: "../outside.png",
          }),
        },
      },
      assistant,
      { conversationId: wsConv.id, activeModelId: "uuid-deepseek-chat" },
    )) as { output: unknown[] };
    const wsEscapeParsed = parseGenerateImageToolOutput(wsEscape.output);
    expect(wsEscapeParsed.payload?.status).toBe("failed");
    if (wsEscapeParsed.payload?.status === "failed") {
      expect(wsEscapeParsed.payload.code).toBe("WORKSPACE_IMAGE_ERROR");
    }

    // 3. Pi 引擎回退编码 (context-encoder)：即使不带 pi:{src:"app"}，uiOnlyImage 也绝不泄漏 [Image: /api/files/...]
    const assistantMsg = message("ASSISTANT", [
      {
        type: "tool",
        toolCallId: "call-ws-ok",
        toolName: GENERATE_IMAGE_TOOL_NAME,
        input: JSON.stringify({ prompt: "Winter snow variant" }),
        output: wsOk.output as never,
        approvalState: { type: "auto" },
      },
    ]);
    const encodedPi = encodeNeutralMessage(assistantMsg, undefined, "deepseek-v3.2");
    expect(JSON.stringify(encodedPi.messages)).not.toContain("/api/files/");

    // 4. 生成中途排队带图+文字消息：pushSteeringMessage 拒入纯文本 steer 捷径，保护图片附件留在 FIFO 队列完整派发
    clearSteeringChannel("conv-steer-img");
    pushSteeringMessage("conv-steer-img", "q-with-img", [
      { type: "text", text: "顺便改一下这张图" },
      { type: "image", url: "/api/files/1/content" },
    ]);
    expect(drainSteeringMessages("conv-steer-img", () => true)).toEqual([]);
  });
});
