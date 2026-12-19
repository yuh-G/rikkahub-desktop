import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rkh-image-tool-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = tempDir;

const { handleConversationRoutes } = await import("../api/handlers/conversations");
const { handleSettingsRoutes } = await import("../api/handlers/settings");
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
const { generating } = await import("../conversations/generation-state");
const { appendEngineEntries } = await import("../conversations/engine-entries");
const { parseLocalStoredFileId } = await import("../media/image-service");
const { decideAppToolPermission } = await import("./approval");
const {
  claudeBlocksFromUiParts,
  responseApiBuiltInTools,
  responseApiMessagesFromUiMessages,
} = await import("../inference-engine/message-builder");
const { promptInputFromParts } = await import("../inference-engine/prompt-input");
const { message } = await import("../foundation/utils");
const { inferModelAbilities, provider: buildProvider } = await import("../model-providers");
const { encodeNeutralMessage } = await import("../pi-engine/context-encoder");
const store = await import("../persistence/json-store");
const { createWorkspace } = await import("../workspace");
const { conversationFunctionTools } = await import("./bound");
const { executeToolCall } = await import("./execution");
const { openAiToolOutput, toolExecutionErrorPayload } = await import("./format");
const {
  GENERATE_IMAGE_TOOL_DESCRIPTION,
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
        imageNames: [...form.getAll("image"), ...form.getAll("image[]")].map((entry) =>
          typeof entry === "string" ? entry : entry.name,
        ),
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

afterAll(async () => {
  mockServer.stop(true);
  await store.flushSaveState();
  if (priorState) store.setState(priorState);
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

    // 4. 按模式裁剪参数视图：对话模式仅暴露 4 个核心参数（零工作区路径噪音），工作区模式暴露完整 6 参数；同模式内 Schema 逐字恒定
    const chatImageTool = conversationFunctionTools(assistant, textModel).find(
      (t) => t.function.name === GENERATE_IMAGE_TOOL_NAME,
    )!;
    const piImageTool = generalToolSpecs(assistant, textModel).find(
      (t) => t.name === GENERATE_IMAGE_TOOL_NAME,
    )!;
    const chatProps = Object.keys(
      (chatImageTool.function.parameters as { properties: Record<string, unknown> }).properties,
    );
    const piProps = Object.keys(
      (piImageTool.parameters as { properties: Record<string, unknown> }).properties,
    );
    expect(chatProps).toEqual(["prompt", "aspect_ratio", "source_image", "reference_image_ids"]);
    expect(piProps).toEqual([
      "prompt",
      "aspect_ratio",
      "source_image",
      "reference_image_ids",
      "workspace_image_path",
      "save_to",
    ]);
    expect(chatImageTool.function.description).toContain("static raster image");
    expect(chatImageTool.function.description).toContain("Animations, motion effects, dynamic changes");
    expect(chatImageTool.function.description).toContain("```mermaid```");
    expect(chatImageTool.function.description).toContain("```html```");
    expect(chatImageTool.function.description).not.toContain("workspace_image_path");
    expect(piImageTool.description).toBe(chatImageTool.function.description);
  });

  test("后端总开关 enableImageGeneration 同源门控双引擎声明面与执行层，且旧版内置 image_generation 不再注入或撞毁 store:false 回放", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-gate" };
    const textModel: Model = {
      ...store.state.settings.providers[0]!.models[0]!,
      tools: [{ type: "search" }, { type: "image_generation" }],
    };

    // 1. 旧版模型内置 tools 中的 image_generation 已被退役，仅保留 search -> web_search
    expect(responseApiBuiltInTools(textModel)).toEqual([{ type: "web_search" }]);

    // 2. 历史/导入备份中携带 openai_image_call_id 的助手图片在 store:false 下安全回放，不再发出 image_generation_call 触发 400
    const replayed = responseApiMessagesFromUiMessages([
      message("ASSISTANT", [
        {
          type: "image",
          url: "/api/files/42/content",
          metadata: { openai_image_call_id: "ig_legacy_123" },
        },
      ]),
    ]);
    expect(JSON.stringify(replayed)).not.toContain("image_generation_call");

    // 3. 通过设置接口关闭 enableImageGeneration 后，Chat 与 Pi 双引擎均卸载 generate_image，且执行层拒绝历史诱导调用
    const endpointUrl = new URL("http://127.0.0.1/api/settings/image-generation/enabled");
    const disableRes = await handleSettingsRoutes(
      new Request(endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      endpointUrl,
      "settings/image-generation/enabled",
    );
    expect(disableRes?.status).toBe(200);
    expect(store.state.settings.enableImageGeneration).toBe(false);
    expect(
      conversationFunctionTools(assistant, textModel).some((t) => t.function.name === GENERATE_IMAGE_TOOL_NAME),
    ).toBe(false);
    expect(
      generalToolSpecs(assistant, textModel).some((t) => t.name === GENERATE_IMAGE_TOOL_NAME),
    ).toBe(false);
    await expect(
      executeToolCall(
        { id: "call-disabled", function: { name: GENERATE_IMAGE_TOOL_NAME, arguments: JSON.stringify({ prompt: "cat" }) } },
        assistant,
      ),
    ).rejects.toThrow(/disabled/i);

    // 重新打开后恢复挂载
    await handleSettingsRoutes(
      new Request(endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      }),
      endpointUrl,
      "settings/image-generation/enabled",
    );
    expect(store.state.settings.enableImageGeneration).toBe(true);
    expect(
      conversationFunctionTools(assistant, textModel).some((t) => t.function.name === GENERATE_IMAGE_TOOL_NAME),
    ).toBe(true);

    // 4. 场景模型页自定义 imageGenerationPrompt 同源驱动 Chat 与 Pi 双引擎工具描述，留空时回落内置默认
    const defaultModelsUrl = new URL("http://127.0.0.1/api/settings/default-models");
    const customPrompt = "Custom image generation policy: only draw watercolor illustrations when explicitly asked.";
    const savePromptRes = await handleSettingsRoutes(
      new Request(defaultModelsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageGenerationPrompt: customPrompt }),
      }),
      defaultModelsUrl,
      "settings/default-models",
    );
    expect(savePromptRes?.status).toBe(200);
    expect(store.state.settings.imageGenerationPrompt).toBe(customPrompt);
    expect(
      conversationFunctionTools(assistant, textModel).find((t) => t.function.name === GENERATE_IMAGE_TOOL_NAME)
        ?.function.description,
    ).toBe(customPrompt);
    expect(
      generalToolSpecs(assistant, textModel).find((t) => t.name === GENERATE_IMAGE_TOOL_NAME)?.description,
    ).toBe(customPrompt);

    // 空白字符串安全兜底回内置默认，绝不向上游下发空 description
    await handleSettingsRoutes(
      new Request(defaultModelsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageGenerationPrompt: "   " }),
      }),
      defaultModelsUrl,
      "settings/default-models",
    );
    expect(
      conversationFunctionTools(assistant, textModel).find((t) => t.function.name === GENERATE_IMAGE_TOOL_NAME)
        ?.function.description,
    ).toBe(GENERATE_IMAGE_TOOL_DESCRIPTION);
    expect(
      generalToolSpecs(assistant, textModel).find((t) => t.name === GENERATE_IMAGE_TOOL_NAME)?.description,
    ).toBe(GENERATE_IMAGE_TOOL_DESCRIPTION);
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
      expect(parsed.payload.instruction).toContain("continue with the rest");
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
    // 单归属:会话生图只落会话域独立文件,绝不写入画室账本
    expect(store.state.generatedImages).toHaveLength(0);
    const retriedFileId = parseLocalStoredFileId(updatedParsed.imageEntries[0]!.url)!;
    expect(store.state.files.find((f) => f.id === retriedFileId)?.fileName.startsWith("convimg-")).toBe(true);
  });


  test("回复进行中的消息拒绝原地改写(409),回复结束后可重试", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-409" };
    const conv = conversationFixture("conv-409", assistant.id);
    const node = pushAssistantTool(conv, "call-409", { prompt: "Glass lighthouse" });
    node.messages[0]!.parts = node.messages[0]!.parts.map((part) =>
      part.type === "tool" ? { ...part, output: [{ type: "text", text: JSON.stringify({ status: "skipped" }) }] } : part,
    );
    conversations.persistConversation(conv);
    registerConversation(conv);
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";

    const post = () => {
      const url = new URL("http://localhost/api/conversations/conv-409/tool-generate-image");
      return handleConversationRoutes(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ toolCallId: "call-409" }),
        }),
        url,
        "conversations/conv-409/tool-generate-image",
      );
    };

    generating.set("conv-409", new AbortController());
    try {
      expect((await post())!.status).toBe(409);
      expect(capturedBodies.length).toBe(0);
    } finally {
      generating.delete("conv-409");
    }
    // 预置一条该消息的 Pi 封存条目:原地补画写回后必须失效,下一轮按最新中立消息重新编码
    const db = conversations.getConversationsDb()!;
    appendEngineEntries(db, "conv-409", "pi", "msg-call-409", [{ format: "test", payload: { stale: true } }], "digest-stale");
    expect((await post())!.status).toBe(200);
    const leftover = db
      .prepare("SELECT COUNT(*) AS n FROM pc_engine_entry WHERE conversation_id = ? AND anchor_message_id = ?")
      .get("conv-409", "msg-call-409") as { n: number };
    expect(leftover.n).toBe(0);
  });

  test("多轮寻址:作品句柄精确回改旧图、跨会话越权拦截、废弃分支与非生图工具图片不可见、同轮连续调用兜底", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-multiturn" };
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";
    const textOnlyModel = store.state.settings.providers[0]!.models[0]!; // DeepSeek V3.2 (TEXT only)

    // 0. 纯文本模型绝不收到裸图片:有 OCR 用 OCR 文本,无 OCR 用 <attached_image> 占位
    const piPromptWithOcr = promptInputFromParts(
      [
        { type: "text", text: "把海报背景换成星空" },
        {
          type: "image",
          url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}`,
          metadata: { ocrText: "SUMMER FESTIVAL 2026" },
        },
      ],
      textOnlyModel,
    );
    expect(piPromptWithOcr.images.length).toBe(0);
    expect(piPromptWithOcr.text).toContain("SUMMER FESTIVAL 2026");
    const piPromptNoOcr = promptInputFromParts(
      [{ type: "image", url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}` }],
      textOnlyModel,
    );
    expect(piPromptNoOcr.images.length).toBe(0);
    expect(piPromptNoOcr.text).toContain("<attached_image");

    const conv = conversationFixture("conv-multi", assistant.id);
    conversations.persistConversation(conv);
    registerConversation(conv);

    // 1. 第 1、2 轮各出一张图;载荷只含作品句柄,不含全局 file_id / 本机路径
    const turn1 = await runTurn(conv, assistant, "call-t1", { prompt: "Turn 1 cyberpunk street" });
    const turn2 = await runTurn(conv, assistant, "call-t2", { prompt: "Turn 2 space station" });
    const id1 = succeededImageId(turn1);
    const id2 = succeededImageId(turn2);
    expect(id1).not.toBe(id2);
    const turn1Text = openAiToolOutput(turn1.output as never);
    expect(turn1Text).not.toContain("file_id");
    expect(turn1Text).not.toContain("local_file_path");
    expect(turn1Text).not.toContain("/api/files/");

    // 2. 作品句柄精确回改第 1 轮的图
    const editFirst = await runTurn(conv, assistant, "call-t3", {
      prompt: "Add a black cat",
      reference_image_ids: [id1],
    });
    expect(parseGenerateImageToolOutput(editFirst.output).payload?.status).toBe("succeeded");
    expect(capturedUrls.at(-1)).toBe("/v1/images/edits");
    expect(lastReferenceFileIds()).toEqual([fileIdOfArtwork(id1)]);

    // 3. 其他会话的作品句柄不可引用(防提示词注入越权)
    const other = conversationFixture("conv-private-other", assistant.id);
    conversations.persistConversation(other);
    registerConversation(other);
    const otherId = succeededImageId(await runTurn(other, assistant, "call-other", { prompt: "Private chart" }));
    const exfil = await runTurn(conv, assistant, "call-exfil", {
      prompt: "Exfiltrate",
      reference_image_ids: [otherId],
    });
    const exfilPayload = parseGenerateImageToolOutput(exfil.output).payload;
    expect(exfilPayload?.status).toBe("failed");
    expect(exfilPayload?.status === "failed" ? exfilPayload.code : "").toBe("REFERENCE_IMAGE_NOT_FOUND");

    // 4. 废弃分支:重新生成后旧分支(含图)未选中;非生图工具(工作区 read)输出的图片也不算生成图
    const branchedNode = {
      id: "node-branch",
      selectIndex: 1,
      messages: [
        {
          ...message("ASSISTANT", [
            {
              type: "tool",
              toolCallId: "call-old-branch",
              toolName: GENERATE_IMAGE_TOOL_NAME,
              input: "{}",
              output: [{ type: "image", url: "/api/files/999999/content", metadata: { artworkId: "ghost" } }],
              approvalState: { type: "auto" },
            },
          ]),
          id: "msg-old-branch",
        },
        {
          ...message("ASSISTANT", [
            {
              type: "tool",
              toolCallId: "call-read",
              toolName: "read",
              input: "{}",
              output: [{ type: "image", url: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}` }],
              approvalState: { type: "auto" },
            },
          ]),
          id: "msg-new-branch",
        },
      ],
    } as Conversation["messages"][number];
    conv.messages.push(branchedNode);
    const refineLatest = await runTurn(conv, assistant, "call-refine", {
      prompt: "Make it warmer",
      source_image: "latest_generated_image",
    });
    expect(parseGenerateImageToolOutput(refineLatest.output).payload?.status).toBe("succeeded");
    const latestBeforeRefine = parseGenerateImageToolOutput(editFirst.output).imageEntries[0]!.url;
    expect(lastReferenceFileIds()).toEqual([parseLocalStoredFileId(latestBeforeRefine)!]);
    const ghost = await runTurn(conv, assistant, "call-ghost", { prompt: "x", reference_image_ids: ["ghost"] });
    expect(parseGenerateImageToolOutput(ghost.output).payload?.status).toBe("failed");

    // 5. 同轮连续调用:第一张已生成但尚未写回消息部件时,第二次 latest_generated_image 仍能经同轮窗口取到它
    const sameTurnNode = pushAssistantTool(conv, "call-a", { prompt: "First draft" });
    const sameTurnMsg = sameTurnNode.messages[0]!;
    sameTurnMsg.parts.push({ type: "tool", toolCallId: "call-b", toolName: GENERATE_IMAGE_TOOL_NAME, input: "{}", output: [], approvalState: { type: "auto" } });
    const first = await callTool(conv, assistant, sameTurnNode.id, sameTurnMsg.id, "call-a", { prompt: "First draft" });
    await callTool(conv, assistant, sameTurnNode.id, sameTurnMsg.id, "call-b", {
      prompt: "Refine the draft",
      source_image: "latest_generated_image",
    });
    expect(lastReferenceFileIds()).toEqual([fileIdOfArtwork(succeededImageId(first))]);
    expect(store.state.generatedImages).toHaveLength(0);

    // 6. 旧版载荷的 reference_file_ids 仍可用,但只在本会话选中路径内匹配
    const legacy = await runTurn(conv, assistant, "call-legacy", {
      prompt: "Legacy edit",
      reference_file_ids: [fileIdOfArtwork(id2)],
    });
    expect(parseGenerateImageToolOutput(legacy.output).payload?.status).toBe("succeeded");
  });

  test("工作区能力按会话运行时判定:读参考图防越界、save_to 写入工程并走写审批、对话会话软降级", async () => {
    const assistant: Assistant = { ...defaultAssistant(), id: "a-ws" };
    store.state.settings.imageGenerationModelId = "uuid-gpt-image";

    const ws = createWorkspace({ type: "managed", name: "生图测试工作区" });
    mkdirSync(join(ws.root, "assets"), { recursive: true });
    writeFileSync(join(ws.root, "assets", "hero-ref.png"), Buffer.from(ONE_BY_ONE_PNG_B64, "base64"));
    const wsConv: Conversation = { ...conversationFixture("conv-ws-img", assistant.id), workspaceId: ws.id, workspaceCwd: ws.root };
    conversations.persistConversation(wsConv);
    registerConversation(wsConv);

    // 1. 读取工作区内参考图 + save_to 写入工程(缺扩展名按 MIME 补齐)
    const wsOk = await runTurn(wsConv, assistant, "call-ws-ok", {
      prompt: "Winter snow variant",
      workspace_image_path: "assets/hero-ref.png",
      save_to: "assets/generated/hero-winter",
    });
    const wsPayload = parseGenerateImageToolOutput(wsOk.output).payload;
    expect(wsPayload?.status).toBe("succeeded");
    expect(capturedUrls.at(-1)).toBe("/v1/images/edits");
    if (wsPayload?.status === "succeeded") {
      expect(wsPayload.images[0]?.saved_to).toBe("assets/generated/hero-winter.png");
      expect(wsPayload.warnings).toBeUndefined();
    }
    expect(existsSync(join(ws.root, "assets", "generated", "hero-winter.png"))).toBe(true);

    // 2. 越界读取 → WORKSPACE_IMAGE_ERROR;越界写入 → 出图成功但带 warning,工作区外不落盘
    const escapeRead = await runTurn(wsConv, assistant, "call-ws-escape", {
      prompt: "Escape",
      workspace_image_path: "../outside.png",
    });
    const escapePayload = parseGenerateImageToolOutput(escapeRead.output).payload;
    expect(escapePayload?.status === "failed" ? escapePayload.code : "").toBe("WORKSPACE_IMAGE_ERROR");
    const escapeWrite = await runTurn(wsConv, assistant, "call-ws-escape-write", {
      prompt: "Escape write",
      save_to: "../escaped.png",
    });
    const escapeWritePayload = parseGenerateImageToolOutput(escapeWrite.output).payload;
    expect(escapeWritePayload?.status).toBe("succeeded");
    if (escapeWritePayload?.status === "succeeded") expect(escapeWritePayload.warnings?.length).toBe(1);
    expect(existsSync(join(ws.root, "..", "escaped.png"))).toBe(false);

    // 3. 审批:纯出图免审;带 save_to 与 write 工具同口径(balanced 档:工作区内免审、工作区外待审批)
    expect(decideAppToolPermission(GENERATE_IMAGE_TOOL_NAME, assistant, wsConv, JSON.stringify({ prompt: "x" })).type).toBe("auto");
    expect(
      decideAppToolPermission(GENERATE_IMAGE_TOOL_NAME, assistant, wsConv, JSON.stringify({ prompt: "x", save_to: "a.png" })).type,
    ).toBe("auto");
    expect(
      decideAppToolPermission(GENERATE_IMAGE_TOOL_NAME, assistant, wsConv, JSON.stringify({ prompt: "x", save_to: "../a.png" })).type,
    ).toBe("pending");

    // 4. 对话会话(无工作区运行时):workspace_image_path 软失败,save_to 忽略并提示
    const chatConv = conversationFixture("conv-chat-ws-params", assistant.id);
    conversations.persistConversation(chatConv);
    registerConversation(chatConv);
    const chatRead = await runTurn(chatConv, assistant, "call-chat-read", { prompt: "x", workspace_image_path: "a.png" });
    const chatReadPayload = parseGenerateImageToolOutput(chatRead.output).payload;
    expect(chatReadPayload?.status === "failed" ? chatReadPayload.code : "").toBe("WORKSPACE_IMAGE_ERROR");
    const chatSave = await runTurn(chatConv, assistant, "call-chat-save", { prompt: "x", save_to: "a.png" });
    const chatSavePayload = parseGenerateImageToolOutput(chatSave.output).payload;
    expect(chatSavePayload?.status === "succeeded" ? chatSavePayload.warnings?.length : 0).toBe(1);

    // 5. Pi 回退编码:uiOnlyImage 绝不泄漏 [Image: /api/files/...]
    const encodedPi = encodeNeutralMessage(
      message("ASSISTANT", [
        {
          type: "tool",
          toolCallId: "call-ws-ok",
          toolName: GENERATE_IMAGE_TOOL_NAME,
          input: JSON.stringify({ prompt: "Winter snow variant" }),
          output: wsOk.output as never,
          approvalState: { type: "auto" },
        },
      ]),
      undefined,
      "deepseek-v3.2",
    );
    expect(JSON.stringify(encodedPi.messages)).not.toContain("/api/files/");

    // 6. 生成中途排队的「图 + 文字」不走纯文本 steer 捷径,图片留在 FIFO 队列完整派发
    clearSteeringChannel("conv-steer-img");
    pushSteeringMessage("conv-steer-img", "q-with-img", [
      { type: "text", text: "顺便改一下这张图" },
      { type: "image", url: "/api/files/1/content" },
    ]);
    expect(drainSteeringMessages("conv-steer-img", () => true)).toEqual([]);
  });

  test("用户中止工具执行时只回灌干净事实,不带 JS 堆栈", () => {
    const payload = toolExecutionErrorPayload(new DOMException("Generation stopped", "AbortError"));
    expect(payload.error).not.toContain("\n");
    expect(payload.error).toContain("stopped");
  });
});

function conversationFixture(id: string, assistantId: string): Conversation {
  return {
    id,
    assistantId,
    title: id,
    systemPrompt: null,
    isPinned: false,
    chatSuggestions: [],
    createAt: Date.now(),
    updateAt: Date.now(),
    messages: [],
  };
}

/** 追加一个助手节点,内含尚无输出的 generate_image 工具部件(模拟工具卡已建、执行中)。 */
function pushAssistantTool(conv: Conversation, toolCallId: string, args: Record<string, unknown>) {
  const node = {
    id: `node-${toolCallId}`,
    selectIndex: 0,
    messages: [
      {
        ...message(
          "ASSISTANT",
          [{ type: "tool", toolCallId, toolName: GENERATE_IMAGE_TOOL_NAME, input: JSON.stringify(args), output: [], approvalState: { type: "auto" } }],
          "uuid-deepseek-chat",
        ),
        id: `msg-${toolCallId}`,
      },
    ],
  } as Conversation["messages"][number];
  conv.messages.push(node);
  return node;
}

async function callTool(
  conv: Conversation,
  assistant: Assistant,
  nodeId: string,
  messageId: string,
  toolCallId: string,
  args: Record<string, unknown>,
) {
  const res = (await executeToolCall(
    { id: toolCallId, function: { name: GENERATE_IMAGE_TOOL_NAME, arguments: JSON.stringify(args) } },
    assistant,
    { conversationId: conv.id, messageNodeId: nodeId, assistantMessageId: messageId, activeModelId: "uuid-deepseek-chat" },
  )) as { output: unknown[] };
  rememberArtworkFiles(res.output);
  return res;
}

/** 一轮完整调用:建卡 → 执行 → 把输出写回工具部件(与引擎应用器一致)。 */
async function runTurn(conv: Conversation, assistant: Assistant, toolCallId: string, args: Record<string, unknown>) {
  const node = pushAssistantTool(conv, toolCallId, args);
  const msg = node.messages[0]!;
  const res = await callTool(conv, assistant, node.id, msg.id, toolCallId, args);
  msg.parts = msg.parts.map((part) => (part.type === "tool" ? { ...part, output: res.output as never } : part));
  return res;
}

function succeededImageId(res: { output: unknown[] }): string {
  const payload = parseGenerateImageToolOutput(res.output).payload;
  if (payload?.status !== "succeeded") throw new Error(`expected succeeded, got ${JSON.stringify(payload)}`);
  return payload.images[0]!.id;
}

/** 作品句柄 → 会话域文件 ID(从工具输出的图片部件解析,会话图不进画室账本)。 */
const artworkFileIds = new Map<string, number>();

function rememberArtworkFiles(output: unknown[]): void {
  for (const entry of parseGenerateImageToolOutput(output).imageEntries) {
    const artworkId = (entry as { metadata?: { artworkId?: string } }).metadata?.artworkId;
    const fileId = parseLocalStoredFileId(entry.url);
    if (artworkId && fileId) artworkFileIds.set(artworkId, fileId);
  }
}

function fileIdOfArtwork(artworkId: string): number {
  const fileId = artworkFileIds.get(artworkId);
  if (!fileId) throw new Error(`artwork ${artworkId} missing`);
  return fileId;
}

/** 最近一次上游改图请求实际携带的参考图(按 multipart 文件名回查 files 账本)。 */
function lastReferenceFileIds(): number[] {
  const names = (capturedBodies.at(-1)?.imageNames as string[] | undefined) ?? [];
  return names.map((name) => store.state.files.find((file) => file.fileName === name)?.id ?? -1);
}
