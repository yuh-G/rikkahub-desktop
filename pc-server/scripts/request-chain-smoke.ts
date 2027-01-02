import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type AnyRecord = Record<string, any>;

const rootDir = resolve(import.meta.dir, "../..");
const serverDir = join(rootDir, "pc-server");
const tempDir = join(rootDir, "pc-data", "smoke-request-chain");
const pcPort = Number(process.env.SMOKE_PC_PORT ?? 18181);
const mockPort = Number(process.env.SMOKE_MOCK_PORT ?? 18182);
const mcpPort = Number(process.env.SMOKE_MCP_PORT ?? 18184);
const webDavPort = Number(process.env.SMOKE_WEBDAV_PORT ?? 18186);
const baseUrl = `http://127.0.0.1:${pcPort}`;
const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`;
const mcpBaseUrl = `http://127.0.0.1:${mcpPort}/mcp`;
const webDavBaseUrl = `http://127.0.0.1:${webDavPort}/dav`;

const requests: Array<{ path: string; body: AnyRecord }> = [];
const mcpRequests: Array<{ method: string; body: AnyRecord }> = [];
const webDavRequests: Array<{ method: string; path: string; auth: string }> = [];
const webDavFiles = new Map<string, Uint8Array>();
const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQSCdAAAAABJRU5ErkJggg==";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type SseItem = string | AnyRecord | { payload: string | AnyRecord; delayMs?: number };

function sse(payloads: SseItem[]) {
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const item of payloads) {
          const payload = typeof item === "object" && item !== null && "payload" in item ? item.payload : item;
          const delayMs = typeof item === "object" && item !== null && "payload" in item ? item.delayMs ?? 15 : 15;
          const text = typeof payload === "string" ? payload : JSON.stringify(payload);
          controller.enqueue(new TextEncoder().encode(`data: ${text}\n\n`));
          await Bun.sleep(delayMs);
        }
        controller.close();
      },
    }),
    {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    },
  );
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function requestJson(req: Request) {
  return req.json().catch(() => ({})) as Promise<AnyRecord>;
}

/** 会话事件流中的 engine-status 帧序列(压缩/重试状态条的服务端广播,事件名带连字符)。 */
function eventsToEngineStatusFrames(events: AnyRecord[]): AnyRecord[] {
  return events
    .filter((event) => event.event === "engine-status")
    .map((event) => (event.data ?? {}) as AnyRecord);
}

function promptTextFromChatBody(body: AnyRecord) {
  return (body.messages ?? [])
    .map((item: AnyRecord) => typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? ""))
    .join("\n");
}

function promptTextFromResponseBody(body: AnyRecord) {
  return (body.input ?? [])
    .map((item: AnyRecord) => typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? ""))
    .join("\n");
}

const mockServer = Bun.serve({
  port: mockPort,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") {
      return json({
        data: [
          { id: "mock-chat-tool", input_modalities: ["text"], output_modalities: ["text"] },
          { id: "mock-response-tool", input_modalities: ["text"], output_modalities: ["text"] },
          { id: "mimo-v2.5-pro", input_modalities: ["text"], output_modalities: ["text"] },
        ],
      });
    }
    if (url.pathname === "/v1/chat/completions") {
      const body = await requestJson(req);
      requests.push({ path: url.pathname, body });
        if (body.stream) {
          const promptText = promptTextFromChatBody(body);
          if (promptText.includes("<source_text>") || promptText.includes("Please translate")) {
            return sse([
              { choices: [{ delta: { content: "Translated " } }] },
              { payload: { choices: [{ delta: { content: "smoke text." } }] }, delayMs: 80 },
              "[DONE]",
            ]);
          }
          if (promptText.includes("conversation compression assistant") || promptText.includes("<conversation>")) {
            // 压缩请求走辅助模型;带"保留工具调用结论"指示的请求挂起 2s,给进行中互斥
            // 冒烟(双发起 409)制造确定性窗口——普通压缩请求保持快返回。
            if (promptText.includes("保留工具调用结论")) {
              await Bun.sleep(2000);
            }
            return sse([
              { choices: [{ delta: { content: "Compressed " } }] },
              { payload: { choices: [{ delta: { content: "conversation summary." } }] }, delayMs: 80 },
              "[DONE]",
            ]);
          }
          if (promptText.includes("慢慢回答")) {
            return sse([
              { choices: [{ delta: { content: "第一段" } }] },
            { payload: { choices: [{ delta: { content: "第二段" } }] }, delayMs: 500 },
            { payload: { choices: [{ delta: { content: "第三段" } }] }, delayMs: 500 },
            "[DONE]",
          ]);
        }
        if (promptText.includes("并发隔离 A")) {
          return sse([
            { choices: [{ delta: { content: "A_ONLY_" } }] },
            { payload: { choices: [{ delta: { content: "REPLY" } }] }, delayMs: 220 },
            "[DONE]",
          ]);
        }
        if (promptText.includes("并发隔离 B")) {
          return sse([
            { choices: [{ delta: { content: "B_ONLY_" } }] },
            { payload: { choices: [{ delta: { content: "REPLY" } }] }, delayMs: 80 },
            "[DONE]",
          ]);
        }
        if (body.messages?.some((item: AnyRecord) => item.role === "tool")) {
          const toolText = body.messages
            .filter((item: AnyRecord) => item.role === "tool")
            .map((item: AnyRecord) => String(item.content ?? ""))
            .join("\n");
          if (toolText.includes("MCP_IMAGE_RESULT")) {
            return sse([
              { choices: [{ delta: { content: "MCP 图片工具结果已收到" } }] },
              { choices: [{ delta: { content: "，继续回复。" } }] },
              "[DONE]",
            ]);
          }
          if (toolText.includes("MCP_RESULT")) {
            return sse([
              { choices: [{ delta: { content: "MCP 工具结果已收到" } }] },
              { choices: [{ delta: { content: "，继续回复。" } }] },
              "[DONE]",
            ]);
          }
          if (toolText.includes("search.example.com") || toolText.includes("SCRAPE_RESULT")) {
            return sse([
              { choices: [{ delta: { content: "搜索工具结果已收到" } }] },
              { choices: [{ delta: { content: "，继续回复。" } }] },
              "[DONE]",
            ]);
          }
          if (toolText.includes("User likes smoke memory") || toolText.includes("\"result\":\"42\"")) {
            return sse([
              { choices: [{ delta: { content: "记忆和时间工具结果已收到" } }] },
              { choices: [{ delta: { content: "，继续回复。" } }] },
              "[DONE]",
            ]);
          }
          if (toolText.includes("Invalid tool arguments JSON")) {
            return sse([
              { choices: [{ delta: { content: "工具参数错误已收到" } }] },
              "[DONE]",
            ]);
          }
          return sse([
            { choices: [{ delta: { content: "工具结果已收到" } }] },
            { choices: [{ delta: { content: "，继续回复。" } }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
            "[DONE]",
          ]);
        }
        if (body.tools?.some((tool: AnyRecord) => tool.function?.name === "mcp__smoke_image_tool") && promptText.includes("smoke_image_tool")) {
          return sse([
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_mcp_image_1",
                    type: "function",
                    function: { name: "mcp__smoke_image_tool", arguments: "{\"label\":\"smoke-img\"}" },
                  }],
                },
              }],
            },
            "[DONE]",
          ]);
        }
        if (body.tools?.some((tool: AnyRecord) => tool.function?.name === "mcp__smoke_lookup")) {
          return sse([
            { choices: [{ delta: { reasoning_content: "准备调用 MCP smoke_lookup。" } }] },
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_mcp_smoke_1",
                    type: "function",
                    function: { name: "mcp__smoke_lookup", arguments: "{\"query\":\"rikkahub\"}" },
                  }],
                },
              }],
            },
            "[DONE]",
          ]);
        }
        if (body.tools?.some((tool: AnyRecord) => tool.function?.name === "search_web") && promptText.includes("搜索工具")) {
          return sse([
            { choices: [{ delta: { reasoning_content: "准备调用联网搜索。" } }] },
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_search_1",
                    type: "function",
                    function: { name: "search_web", arguments: "{\"query\":\"RikkaHub PC smoke\",\"max_results\":2}" },
                  }],
                },
              }],
            },
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 1,
                    id: "call_scrape_1",
                    type: "function",
                    function: { name: "scrape_web", arguments: "{\"url\":\"https://search.example.com/rikkahub\"}" },
                  }],
                },
              }],
            },
            "[DONE]",
          ]);
        }
        if (body.tools?.some((tool: AnyRecord) => tool.function?.name === "save_memory") && promptText.includes("记忆和时间工具")) {
          return sse([
            { choices: [{ delta: { reasoning_content: "准备写入记忆并读取时间。" } }] },
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_memory_1",
                    type: "function",
                    function: { name: "save_memory", arguments: "{\"content\":\"User likes smoke memory.\"}" },
                  }],
                },
              }],
            },
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 1,
                    id: "call_js_1",
                    type: "function",
                    function: { name: "get_time_info", arguments: "{}" },
                  }],
                },
              }],
            },
            "[DONE]",
          ]);
        }
        if (promptText.includes("坏工具参数")) {
          return sse([
            { choices: [{ delta: { reasoning_content: "准备测试坏工具参数。" } }] },
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_invalid_args_1",
                    type: "function",
                    function: { name: "get_time_info", arguments: "{" },
                  }],
                },
              }],
            },
            "[DONE]",
          ]);
        }
        return sse([
          { choices: [{ delta: { reasoning_content: "先检查本地时间工具。" } }] },
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_time_1",
                  type: "function",
                  function: { name: "get_time_info", arguments: "{}" },
                }],
              },
            }],
          },
          "[DONE]",
        ]);
      }
      const hasToolChoice = body.tools?.some((tool: AnyRecord) => tool.function?.name === "get_current_time");
      return json({
        choices: [{
          message: {
            role: "assistant",
            content: hasToolChoice
              ? ""
              : body.messages?.[0]?.content?.includes("<content>")
              ? "本地回归标题"
              : "非流式测试通过",
            tool_calls: hasToolChoice
              ? [{ id: "test_time_1", type: "function", function: { name: "get_current_time", arguments: "{}" } }]
              : undefined,
          },
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      });
    }
    if (url.pathname === "/v1/images/generations") {
      const body = await requestJson(req);
      requests.push({ path: url.pathname, body });
      return json({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: tinyPngBase64 }],
      });
    }
    if (url.pathname === "/v1/images/edits") {
      const form = await req.formData();
      const body: AnyRecord = {};
      for (const [key, value] of form.entries()) {
        if (typeof value === "string") {
          body[key] = value;
        } else {
          const file = value as File;
          const current = Array.isArray(body[key]) ? body[key] : body[key] ? [body[key]] : [];
          current.push({ name: file.name, type: file.type, size: file.size });
          body[key] = current;
        }
      }
      requests.push({ path: url.pathname, body });
      return json({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: tinyPngBase64 }],
      });
    }
    if (url.pathname === "/google/v1/models/gemini-2.5-flash-image:generateContent") {
      const body = await requestJson(req);
      requests.push({ path: url.pathname, body });
      return json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: tinyPngBase64,
                  },
                },
              ],
            },
          },
        ],
      });
    }
    if (url.pathname === "/v1/responses") {
      const body = await requestJson(req);
      requests.push({ path: url.pathname, body });
        if (body.stream) {
          const promptText = promptTextFromResponseBody(body);
          if (promptText.includes("<source_text>") || promptText.includes("Please translate")) {
            return sse([
              { type: "response.output_text.delta", delta: "Translated " },
              { payload: { type: "response.output_text.delta", delta: "smoke text." }, delayMs: 80 },
              "[DONE]",
            ]);
          }
          if (promptText.includes("conversation compression assistant") || promptText.includes("<conversation>")) {
            return sse([
              { type: "response.output_text.delta", delta: "Compressed " },
              { payload: { type: "response.output_text.delta", delta: "conversation summary." }, delayMs: 80 },
              "[DONE]",
            ]);
          }
          if (promptText.includes("慢慢回答")) {
            return sse([
              { type: "response.output_text.delta", delta: "第一段" },
            { payload: { type: "response.output_text.delta", delta: "第二段" }, delayMs: 500 },
            { payload: { type: "response.output_text.delta", delta: "第三段" }, delayMs: 500 },
            "[DONE]",
          ]);
        }
        if (body.input?.some((item: AnyRecord) => item.type === "function_call_output")) {
          return sse([
            { type: "response.output_text.delta", delta: "Response 工具结果已收到" },
            { type: "response.output_text.delta", delta: "，继续回复。" },
            { type: "response.completed", response: { usage: { input_tokens: 13, output_tokens: 6, total_tokens: 19 } } },
            "[DONE]",
          ]);
        }
        return sse([
          {
            type: "response.output_item.added",
            item: {
              type: "reasoning",
              id: "rs_1",
              summary: [{ type: "summary_text", text: "先检查本地时间工具。" }],
              encrypted_content: "enc-smoke",
            },
          },
          { type: "response.reasoning_summary_text.delta", delta: "先检查本地时间工具。" },
          {
            type: "response.output_item.added",
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_time_response_1",
              name: "get_time_info",
              arguments: "",
            },
          },
          { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{}" },
          { type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{}" },
          "[DONE]",
        ]);
      }
      return json({
        output_text: "Response 非流式测试通过",
        output: [{ type: "message", content: [{ type: "output_text", text: "Response 非流式测试通过" }] }],
      });
    }
    return json({ error: "not found", path: url.pathname }, 404);
  },
});

const mcpServer = Bun.serve({
  port: mcpPort,
  async fetch(req) {
    const body = await requestJson(req);
    mcpRequests.push({ method: String(body.method ?? ""), body });
    if (body.method === "initialize") {
      return json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: body.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "smoke-mcp", version: "1.0.0" },
          },
        },
        200,
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 204 });
    }
    if (body.method === "tools/list") {
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            {
              name: "smoke_lookup",
              description: "Return deterministic smoke MCP data",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
              },
            },
            {
              name: "smoke_image_tool",
              description: "Return a tiny image as MCP content block",
              inputSchema: {
                type: "object",
                properties: { label: { type: "string" } },
                required: ["label"],
              },
            },
          ],
        },
      });
    }
    if (body.method === "tools/call") {
      if (body.params?.name === "smoke_image_tool") {
        return json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              { type: "text", text: `MCP_IMAGE_RESULT:${body.params?.arguments?.label ?? ""}` },
              { type: "image", data: tinyPngBase64, mimeType: "image/png" },
            ],
          },
        });
      }
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [{ type: "text", text: `MCP_RESULT:${body.params?.arguments?.query ?? ""}` }],
        },
      });
    }
    return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } }, 200);
  },
});

function webDavMultistatus(items: Array<{ href: string; displayName: string; size?: number; lastModified?: string; collection?: boolean }>) {
  const body = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${items.map((item) => `  <D:response>
    <D:href>${item.href}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${item.displayName}</D:displayname>
        <D:getcontentlength>${item.size ?? 0}</D:getcontentlength>
        <D:getlastmodified>${item.lastModified ?? new Date().toUTCString()}</D:getlastmodified>
        <D:resourcetype>${item.collection ? "<D:collection/>" : ""}</D:resourcetype>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`).join("\n")}
</D:multistatus>`;
  return new Response(body, {
    status: 207,
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
}

const webDavServer = Bun.serve({
  port: webDavPort,
  async fetch(req) {
    const url = new URL(req.url);
    const auth = req.headers.get("authorization") ?? "";
    webDavRequests.push({ method: req.method, path: url.pathname, auth });
    const expectedAuth = `Basic ${btoa("smoke:secret")}`;
    if (auth !== expectedAuth) return new Response("unauthorized", { status: 401 });
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const fileName = segments.length >= 3 ? segments[segments.length - 1] : "";
    if (req.method === "PROPFIND") {
      const depth = req.headers.get("depth") ?? "0";
      if (depth === "1") {
        const items = [
          { href: "/dav/rikkahub_backups/", displayName: "rikkahub_backups", collection: true },
          ...[...webDavFiles.entries()].map(([name, content]) => ({
            href: `/dav/rikkahub_backups/${encodeURIComponent(name)}`,
            displayName: name,
            size: content.byteLength,
          })),
        ];
        return webDavMultistatus(items);
      }
      return webDavMultistatus([{ href: "/dav/rikkahub_backups/", displayName: "rikkahub_backups", collection: true }]);
    }
    if (req.method === "MKCOL") return new Response(null, { status: 201 });
    if (req.method === "PUT") {
      if (!fileName) return new Response("missing file name", { status: 400 });
      // Backups are binary zips since 2026-05; store raw bytes so GET round-trips losslessly
      // (req.text() would corrupt non-UTF-8 sequences into U+FFFD and break the restore path).
      webDavFiles.set(fileName, new Uint8Array(await req.arrayBuffer()));
      return new Response(null, { status: 201 });
    }
    if (req.method === "GET") {
      const content = webDavFiles.get(fileName);
      if (!content) return new Response("not found", { status: 404 });
      return new Response(content as BodyInit, { headers: { "Content-Type": "application/zip" } });
    }
    if (req.method === "DELETE") {
      if (!webDavFiles.delete(fileName)) return new Response("not found", { status: 404 });
      return new Response(null, { status: 204 });
    }
    return new Response("method not allowed", { status: 405 });
  },
});

function spawnPcServer() {
  return Bun.spawn(["bun", "run", "server.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(pcPort),
      RIKKAHUB_PC_DATA_DIR: tempDir,
      BROWSER: "none",
      // 假新用户专题:冒烟 spawn 的 server 不得上报(否则一次冒烟记一个假新用户)。
      // 即便宿主机环境误设了 RIKKAHUB_ANALYTICS=1,这里也要显式压成 0。
      RIKKAHUB_ANALYTICS: "0",
      // I-2(专题2):压小快照窗口,runWindowedSnapshotSmoke 用 4 轮(8 节点)会话
      // 触发窗口化路径;其余用例会话 ≤6 节点,行为与默认窗口(60)完全一致。
      RIKKA_SNAPSHOT_NODE_WINDOW: "6",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitForHealth(timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Server still booting.
    }
    await Bun.sleep(200);
  }
  throw new Error("PC server did not become healthy");
}

async function api(path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path} failed: ${response.status} ${text}`);
  return data;
}

/** 日志列表不带正文(PF.4),要看正文就按 id 逐条取详情。 */
async function logsWithBodies(): Promise<AnyRecord[]> {
  const list = await api("/api/logs");
  return Promise.all(list.map((log: AnyRecord) => api(`/api/logs/${encodeURIComponent(log.id)}`)));
}

async function uploadFile(path: string, file: File) {
  const form = new FormData();
  form.append("files", file);
  const response = await fetch(`${baseUrl}${path}`, { method: "POST", body: form });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`upload ${path} failed: ${response.status} ${text}`);
  return data;
}

async function uploadFiles(path: string, files: File[]) {
  const form = new FormData();
  for (const file of files) form.append("files", file);
  const response = await fetch(`${baseUrl}${path}`, { method: "POST", body: form });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`upload ${path} failed: ${response.status} ${text}`);
  return data;
}

// 跨平台构造一个 zip(PK 格式):Windows 用 PowerShell System.IO.Compression,Linux/macOS
// 用 zip 命令 —— 跟后端 createSettingsBackupZipToPath 的打包方式对称。Bun 无内置 Bun.zip,
// 测试脚本自包含复制这套逻辑,不依赖后端内部函数。
function createZipFile(entries: Array<[string, string]>): Buffer {
  const tmpRoot = join(tempDir, `smoke-zip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const stageDir = join(tmpRoot, "stage");
  mkdirSync(stageDir, { recursive: true });
  for (const [name, content] of entries) {
    const fullPath = join(stageDir, ...name.split("/"));
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
  const zipPath = join(tmpRoot, "out.zip");
  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[System.IO.Compression.ZipFile]::CreateFromDirectory('${stageDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}')`,
    ].join("; ");
    const proc = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { timeout: 60_000 });
    if (proc.exitCode !== 0) {
      throw new Error(`createZipFile powershell failed: ${new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 200)}`);
    }
  } else {
    const proc = Bun.spawnSync(["zip", "-rq", zipPath, "."], { cwd: stageDir, timeout: 60_000 });
    if (proc.exitCode !== 0) {
      throw new Error(`createZipFile zip failed: ${new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 200)}`);
    }
  }
  const buf = readFileSync(zipPath);
  rmSync(tmpRoot, { recursive: true, force: true });
  return buf;
}

async function expectApiError(path: string, init: RequestInit, expected: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  assert(!response.ok, `${init.method ?? "GET"} ${path} should have failed`);
  assert(text.includes(expected), `expected error to include "${expected}", got: ${text}`);
  return text;
}

async function waitForConversation(id: string, predicate: (conversation: AnyRecord) => boolean, label: string, timeoutMs = 20_000) {
  const started = Date.now();
  let last: AnyRecord | null = null;
  while (Date.now() - started < timeoutMs) {
    last = (await api(`/api/conversations/${id}`)) as AnyRecord;
    if (predicate(last)) return last;
    await Bun.sleep(250);
  }
  throw new Error(`${label} timed out. Last conversation: ${JSON.stringify(last, null, 2)}`);
}

async function collectConversationEvents(id: string, stop: (events: AnyRecord[]) => boolean, timeoutMs = 20_000, query = "") {
  const response = await fetch(`${baseUrl}/api/conversations/${id}/stream${query ? `?${query}` : ""}`);
  if (!response.ok) throw new Error(`conversation stream failed: ${response.status} ${await response.text()}`);
  const reader = response.body?.getReader();
  assert(reader, "conversation stream reader missing");
  const events: AnyRecord[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const started = Date.now();
  // 待决 read 跨迭代持有:Promise.race 只是"这一轮不等它",绝不能丢掉它。
  // 曾经每轮新建 reader.read() 去 race,空闲超时那一轮的 read 被弃置——但它已经在
  // 排队消费流,后续到达的那个 chunk 落进被弃 promise 里永久丢失(ReadableStream 的
  // 并发 read 按序各自兑现)。丢的 chunk 恰是关键帧/尾帧时,断言看到的就是"缺中间态
  // 关键帧""缺 text_delta""stop 条件永不满足致 20s 超时"三种随机表现——本 smoke 的
  // 长期偶发红全部出自此处,与被测代码无关。
  let pending: ReturnType<typeof reader.read> | null = null;
  try {
    for (;;) {
      if (Date.now() - started > timeoutMs) throw new Error(`conversation stream timeout: ${JSON.stringify(events.slice(-5), null, 2)}`);
      const current = (pending ??= reader.read());
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        current.then((value) => ({ idle: false as const, value })),
        new Promise<{ idle: true }>((resolve) => { idleTimer = setTimeout(() => resolve({ idle: true }), 1000); }),
      ]).finally(() => clearTimeout(idleTimer));
      if (raced.idle) continue; // 本轮空闲:pending 保留,下一轮继续等同一个 read
      pending = null;
      const read = raced.value;
      if (read.done) break;
      buffer += decoder.decode(read.value, { stream: true });
      const blocks = buffer.split(/\n\n+/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        if (!block.trim() || block.trim().startsWith(":")) continue;
        const event = block.split(/\r?\n/).find((line) => line.startsWith("event:"))?.replace(/^event:\s*/, "").trim() ?? "message";
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.replace(/^data:\s?/, ""))
          .join("\n");
        if (data) events.push({ event, data: JSON.parse(data) });
      }
      if (stop(events)) return events;
    }
  } finally {
    await reader.cancel().catch((): undefined => undefined);
  }
  return events;
}

function textFromParts(parts: AnyRecord[]) {
  return parts.map((part) => part?.type === "text" ? String(part.text ?? "") : "").join("");
}

function selectedMessages(conversation: AnyRecord) {
  return (conversation.messages ?? []).map((node: AnyRecord) => node.messages[node.selectIndex] ?? node.messages[0]);
}

async function configure(useResponseApi: boolean) {
  const settings = await api("/api/settings");
  const modelId = useResponseApi ? "smoke-response-model-id" : "smoke-chat-model-id";
  const providerId = useResponseApi ? "smoke-response-provider" : "smoke-chat-provider";
  const assistantId = settings.assistantId;
  const model = {
    id: modelId,
    modelId: useResponseApi ? "mock-response-tool" : "mock-chat-tool",
    displayName: useResponseApi ? "Mock Response Tool" : "Mock Chat Tool",
    type: "CHAT",
    inputModalities: ["TEXT"],
    outputModalities: ["TEXT"],
    abilities: ["TOOL", "REASONING"],
    tools: [] as unknown[],
  };
  await api("/api/settings/provider", {
    method: "POST",
    body: JSON.stringify({
      type: "openai",
      id: providerId,
      enabled: true,
      name: useResponseApi ? "Mock Response Provider" : "Mock Chat Provider",
      builtIn: false,
      shortDescription: "local smoke provider",
      description: "local smoke provider",
      apiKey: "smoke-key",
      baseUrl: mockBaseUrl,
      chatCompletionsPath: "/chat/completions",
      useResponseApi,
      promptCaching: false,
      promptCacheTtl: "5m",
      testPassed: true,
      testPassedAt: Date.now(),
      models: [model],
      balanceOption: { enabled: false, apiPath: "/credits", resultPath: "balance" },
    }),
  });
  const assistant = settings.assistants.find((item: AnyRecord) => item.id === assistantId);
  await api("/api/settings/assistant/detail", {
    method: "POST",
    body: JSON.stringify({
      ...assistant,
      chatModelId: modelId,
      name: useResponseApi ? "Response Smoke" : "Chat Smoke",
      systemPrompt: "You are a smoke-test assistant. Time: {{cur_datetime}}.",
      messageTemplate: "{{ message }}",
      presetMessages: [],
      regexes: [],
      streamOutput: true,
      enableMemory: false,
      useGlobalMemory: false,
      enableRecentChatsReference: false,
      enableTimeReminder: false,
      reasoningLevel: "low",
      localTools: [{ type: "time_info" }],
      enabledSkills: [],
      mcpServers: [],
      modeInjectionIds: [],
      lorebookIds: [],
      quickMessageIds: [],
      allowConversationSystemPrompt: true,
    }),
  });
  await api("/api/settings/default-models", {
    method: "POST",
    body: JSON.stringify({
      chatModelId: modelId,
      fastModelId: modelId,
      translateModeId: modelId,
      compressModelId: modelId,
    }),
  }).catch(async () => {
    const current = await api("/api/settings");
    await api("/api/settings/defaults", {
      method: "POST",
      body: JSON.stringify({
        ...current,
        chatModelId: modelId,
        fastModelId: modelId,
        translateModeId: modelId,
        compressModelId: modelId,
      }),
    });
  });
  return { modelId, providerId };
}

async function configureImageProvider(providerType: "openai" | "google" | "dalle3") {
  const settings = await api("/api/settings");
  const actualType = providerType === "dalle3" ? "openai" : providerType;
  const providerId =
    providerType === "openai"
      ? "smoke-image-openai-provider"
      : providerType === "dalle3"
        ? "smoke-image-dalle3-provider"
        : "smoke-image-google-provider";
  const modelId =
    providerType === "openai"
      ? "smoke-image-openai-model"
      : providerType === "dalle3"
        ? "smoke-image-dalle3-model"
        : "smoke-image-google-model";
  const model: AnyRecord = {
    id: modelId,
    modelId:
      providerType === "openai"
        ? "gpt-image-2"
        : providerType === "dalle3"
          ? "dall-e-3"
          : "gemini-2.5-flash-image",
    displayName:
      providerType === "openai"
        ? "Mock GPT Image"
        : providerType === "dalle3"
          ? "Mock DALL-E 3"
          : "Mock Gemini Image",
    type: "IMAGE",
    inputModalities: providerType === "dalle3" ? ["TEXT"] : ["TEXT", "IMAGE"],
    outputModalities: ["IMAGE"],
    abilities: [],
    tools: actualType === "openai" ? [{ type: "image_generation" }] : [],
  };
  const provider: AnyRecord = {
    type: actualType,
    id: providerId,
    enabled: true,
    name:
      providerType === "openai"
        ? "Mock OpenAI Image Provider"
        : providerType === "dalle3"
          ? "Mock DALL-E 3 Provider"
          : "Mock Google Image Provider",
    builtIn: false,
    shortDescription: "local smoke image provider",
    description: "local smoke image provider",
    apiKey: "smoke-key",
    baseUrl: actualType === "openai" ? mockBaseUrl : `${mockBaseUrl.replace(/\/v1$/, "")}/google/v1`,
    chatCompletionsPath: "/chat/completions",
    useResponseApi: false,
    promptCaching: false,
    promptCacheTtl: "5m",
    testPassed: true,
    testPassedAt: Date.now(),
    models: [model],
    balanceOption: { enabled: false, apiPath: "/credits", resultPath: "balance" },
  };
  await api("/api/settings/provider", { method: "POST", body: JSON.stringify(provider) });
  await api("/api/settings/default-models", {
    method: "POST",
    body: JSON.stringify({
      chatModelId: settings.chatModelId,
      fastModelId: settings.fastModelId,
      translateModeId: settings.translateModeId,
      compressModelId: settings.compressModelId,
      ocrModelId: settings.ocrModelId,
      imageGenerationModelId: modelId,
      titlePrompt: settings.titlePrompt,
      translatePrompt: settings.translatePrompt,
      suggestionPrompt: settings.suggestionPrompt,
      ocrPrompt: settings.ocrPrompt,
      compressPrompt: settings.compressPrompt,
    }),
  });
  return { providerId, modelId };
}

async function configureAssistantPatch(patch: AnyRecord) {
  const settings = await api("/api/settings");
  const assistant = settings.assistants.find((item: AnyRecord) => item.id === settings.assistantId);
  assert(assistant, "current assistant missing");
  await api("/api/settings/assistant/detail", {
    method: "POST",
    body: JSON.stringify({ ...assistant, ...patch }),
  });
}

async function findSettingsModel(modelId: string) {
  const settings = await api("/api/settings");
  for (const provider of settings.providers ?? []) {
    const model = (provider.models ?? []).find((item: AnyRecord) => item.id === modelId || item.modelId === modelId);
    if (model) return { settings, provider, model };
  }
  throw new Error(`model not found in settings: ${modelId}`);
}

async function runConversation(useResponseApi: boolean) {
  const beforeCount = requests.length;
  await configure(useResponseApi);
  const conversationId = `smoke-${useResponseApi ? "response" : "chat"}-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/system-prompt`, {
    method: "POST",
    body: JSON.stringify({ systemPrompt: "Conversation scoped smoke prompt" }),
  }).catch((): undefined => undefined);
  const streamEventsPromise = collectConversationEvents(
    conversationId,
    (events) => events.some((event) => {
      if (event.event === "node_update") {
        const node = event.data?.node;
        const msg = node?.messages?.[node?.selectIndex ?? 0] ?? node?.messages?.[0];
        return textFromParts(msg?.parts ?? []).includes("继续回复");
      }
      if (event.event === "snapshot") {
        const conversation = event.data?.conversation;
        return conversation?.isGenerating === false && selectedMessages(conversation).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("继续回复"));
      }
      return false;
    }),
  );
  await Bun.sleep(50);
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用本地时间工具，然后回答。"}] }),
  });
  const streamEvents = await streamEventsPromise;
  const conversation = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && selectedMessages(item).some((msg: AnyRecord) => msg.role === "ASSISTANT" && textFromParts(msg.parts).includes("继续回复")),
    useResponseApi ? "response conversation" : "chat conversation",
  );
  const messages = selectedMessages(conversation);
  const assistantMessage = messages.find((msg: AnyRecord) => msg.role === "ASSISTANT");
  assert(assistantMessage, "assistant message missing");
  assert(streamEvents.some((item) => item.event === "node_update"), "conversation SSE did not emit node_update events");
  assert(streamEvents.some((item) => item.event === "snapshot" && item.data?.conversation?.isGenerating === false), "conversation SSE did not emit final non-generating snapshot");
  assert(assistantMessage.parts.some((part: AnyRecord) => part.type === "tool" && part.toolName === "get_time_info" && Array.isArray(part.output) && part.output.length > 0), "tool result was not persisted in assistant parts");
  // 一次调用一张卡:Responses 的 function_call 带两个 id(item.id=fc_… / call_id=call_…),
  // 参数帧只带 item_id。误把 item_id 当调用 id 会落库两张卡(空参的 call_ 卡 + 有参的 fc_ 卡),
  // 空参卡进下一问历史即 400 input.arguments(2026-09-07 内测报障)。上面那条"有输出的卡存在"
  // 断言对幽灵卡免疫,故必须单独锁卡数与参数非空。
  const timeToolParts = assistantMessage.parts.filter((part: AnyRecord) => part.type === "tool" && part.toolName === "get_time_info");
  assert(timeToolParts.length === 1, `expected exactly 1 get_time_info tool card, got ${timeToolParts.length} (ghost card from tool-call id mix-up?)`);
  assert(String(timeToolParts[0]?.input ?? "").trim().length > 0, "tool card input must not be empty (empty arguments 400s on strict endpoints)");
  assert(textFromParts(assistantMessage.parts).includes("继续回复"), "assistant final text missing");
  const captured = requests.slice(beforeCount);
  const streamCaptured = captured.filter((item) => item.body?.stream === true);
  assert(streamCaptured.length >= 2, "expected initial tool round and follow-up round");
  if (useResponseApi) {
    const first = streamCaptured.find((item) => item.path === "/v1/responses")?.body;
    const follow = streamCaptured.filter((item) => item.path === "/v1/responses").at(-1)?.body;
    assert(first?.instructions?.includes("Conversation scoped smoke prompt"), "Response API instructions did not include conversation system prompt");
    assert(first?.reasoning?.summary === "auto", "Response API reasoning summary was not sent");
    assert(Array.isArray(follow?.input), "Response API follow-up input missing");
    assert(follow.input.some((item: AnyRecord) => item.type === "function_call"), "Response API follow-up missing function_call history item");
    assert(follow.input.some((item: AnyRecord) => item.type === "function_call_output"), "Response API follow-up missing function_call_output item");
    // 回传的 call_id 必须是模型给的 call_…(工具调用配对 id),不能是 fc_…(输出条目 id);
    // arguments 必须非空。两者皆为火山等严格端点 400 的直接触发物。
    for (const item of follow.input.filter((entry: AnyRecord) => entry.type === "function_call")) {
      assert(String(item.call_id ?? "") === "call_time_response_1", `function_call call_id must be the model call id, got ${String(item.call_id)}`);
      assert(String(item.arguments ?? "").trim().length > 0, "function_call arguments must not be empty");
    }
    for (const item of follow.input.filter((entry: AnyRecord) => entry.type === "function_call_output")) {
      assert(String(item.call_id ?? "") === "call_time_response_1", `function_call_output call_id must pair with the call, got ${String(item.call_id)}`);
    }
  } else {
    const first = streamCaptured.find((item) => item.path === "/v1/chat/completions")?.body;
    const follow = streamCaptured.filter((item) => item.path === "/v1/chat/completions").at(-1)?.body;
    assert(first?.messages?.some((item: AnyRecord) => item.role === "system" && item.content.includes("Conversation scoped smoke prompt")), "Chat Completions system prompt missing");
    assert(first?.tools?.some((tool: AnyRecord) => tool.function?.name === "get_time_info"), "Chat Completions local tool missing");
    assert(follow?.messages?.some((item: AnyRecord) => item.role === "assistant" && item.reasoning_content), "Chat Completions follow-up missing assistant reasoning_content");
    assert(follow?.messages?.some((item: AnyRecord) => item.role === "tool"), "Chat Completions follow-up missing tool message");
  }
  return { conversation, captured, streamEvents: streamEvents.length };
}

async function runInjectionChainSmoke() {
  await configure(false);
  const settings = await api("/api/settings");
  const assistantId = settings.assistantId;
  const mode = await api("/api/settings/mode-injection/detail", {
    method: "POST",
    body: JSON.stringify({
      id: "smoke-mode-injection",
      name: "Smoke Mode",
      enabled: true,
      priority: 20,
      position: "after_system_prompt",
      content: "MODE_INJECTION_SMOKE",
      role: "USER",
    }),
  });
  const lorebook = await api("/api/settings/lorebook/detail", {
    method: "POST",
    body: JSON.stringify({
      id: "smoke-lorebook",
      name: "Smoke Lorebook",
      enabled: true,
      entries: [{
        id: "smoke-lore-entry",
        enabled: true,
        priority: 10,
        keywords: ["lore-trigger"],
        content: "LOREBOOK_SMOKE",
        position: "top_of_chat",
        role: "USER",
        scanDepth: 4,
      }],
    }),
  });
  await api("/api/settings/assistant/injections", {
    method: "POST",
    body: JSON.stringify({
      assistantId,
      modeInjectionIds: [mode.item.id],
      lorebookIds: [lorebook.item.id],
      quickMessageIds: [],
    }),
  });
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    enabledSkills: [],
    localTools: [],
    mcpServers: [],
    allowConversationSystemPrompt: false,
  });
  const beforeCount = requests.length;
  const conversationId = `smoke-injection-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "lore-trigger 请普通回答。"}] }),
  });
  await waitForConversation(conversationId, (item) => !item.isGenerating, "injection conversation");
  const first = requests.slice(beforeCount).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(first, "injection chat request missing");
  const requestText = promptTextFromChatBody(first!);
  assert(requestText.includes("MODE_INJECTION_SMOKE"), "mode injection did not enter request body");
  assert(requestText.includes("LOREBOOK_SMOKE"), "lorebook injection did not enter request body");
  return { mode: mode.item.id, lorebook: lorebook.item.id };
}

async function runSkillChainSmoke() {
  await configure(false);
  const skillContent = `---\nname: smoke-skill\ndescription: Use when smoke skill is requested\n---\n\nSMOKE_SKILL_BODY`;
  await api("/api/skills/detail", {
    method: "POST",
    body: JSON.stringify({ name: "smoke-skill", content: skillContent }),
  });
  const settings = await api("/api/settings");
  await api("/api/settings/assistant/skills", {
    method: "POST",
    body: JSON.stringify({ assistantId: settings.assistantId, enabledSkills: ["smoke-skill"] }),
  });
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    localTools: [],
    mcpServers: [],
  });
  const beforeCount = requests.length;
  const conversationId = `smoke-skill-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请看看 smoke skill 是否可用。"}] }),
  });
  await waitForConversation(conversationId, (item) => !item.isGenerating, "skill context conversation");
  const first = requests.slice(beforeCount).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(first, "skill chat request missing");
  const requestText = promptTextFromChatBody(first!);
  assert(requestText.includes("<name>smoke-skill</name>"), "enabled skill did not enter system context");
  assert(first.tools?.some((tool: AnyRecord) => tool.function?.name === "use_skill"), "use_skill tool was not exposed when skill is enabled");
  await expectApiError(
    "/api/settings/assistant/skills",
    { method: "POST", body: JSON.stringify({ assistantId: settings.assistantId, enabledSkills: ["missing-skill"] }) },
    "unknown skill",
  );
  await api("/api/skills/smoke-skill", { method: "DELETE", body: "{}" });
  return "smoke-skill";
}

async function runTemplateTimeAndSettingsSmoke() {
  const { modelId } = await configure(false);
  const oldUserAt = new Date(Date.now() - 7_200_000).toISOString();
  const oldAssistantAt = new Date(Date.now() - 5_400_000).toISOString();
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    messageTemplate: "WRAPPED({{ role }}): {{ message }}",
    enableTimeReminder: true,
    streamOutput: true,
    localTools: [],
    enabledSkills: [],
    mcpServers: [],
    presetMessages: [
      {
        role: "USER",
        createdAt: oldUserAt,
        content: "很早以前的用户消息。",
      },
      {
        role: "ASSISTANT",
        createdAt: oldAssistantAt,
        content: "很早以前的助手回复。",
      },
    ],
  });
  const beforeCount = requests.length;
  const conversationId = `smoke-template-time-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "模板和时间提醒 smoke。"}] }),
  });
  await waitForConversation(conversationId, (item) => !item.isGenerating, "template time conversation");
  const first = requests.slice(beforeCount).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(first, "template/time chat request missing");
  const requestText = promptTextFromChatBody(first!);
  assert(requestText.includes("WRAPPED(user): 模板和时间提醒 smoke。"), "message template did not wrap user content");
  assert(requestText.includes("<time_reminder>Current time:"), "time reminder was not injected for first user message");
  assert(requestText.includes("since last message"), "time reminder did not inject the gap branch for later user messages");
  const reminderCount = (requestText.match(/<time_reminder>/g) ?? []).length;
  assert(reminderCount === 2, `time reminder should inject exactly first-user and gap reminders, got ${reminderCount}`);

  await api("/api/settings/favorite-models", {
    method: "POST",
    body: JSON.stringify({ modelIds: [modelId] }),
  });
  await api("/api/settings/model/built-in-tool", {
    method: "POST",
    body: JSON.stringify({ modelId, tool: "search", enabled: true }),
  });
  let modelInfo = await findSettingsModel(modelId);
  assert(modelInfo.settings.favoriteModels.includes(modelId), "favorite model setting did not persist");
  assert((modelInfo.model.tools ?? []).some((tool: AnyRecord | string) => typeof tool === "string" ? tool === "search" : tool?.type === "search"), "built-in search tool did not persist");
  await api("/api/settings/model/built-in-tool", {
    method: "POST",
    body: JSON.stringify({ modelId, tool: "search", enabled: false }),
  });
  modelInfo = await findSettingsModel(modelId);
  assert(!(modelInfo.model.tools ?? []).some((tool: AnyRecord | string) => typeof tool === "string" ? tool === "search" : tool?.type === "search"), "built-in search tool did not disable");

  await api("/api/settings/display", {
    method: "POST",
    body: JSON.stringify({ userNickname: "Smoke User", showTokenUsage: true }),
  });
  const afterDisplay = await api("/api/settings");
  assert(afterDisplay.displaySetting.userNickname === "Smoke User", "display setting did not persist");
  assert(afterDisplay.displaySetting.showTokenUsage === true, "display token setting did not persist");
  return { modelId, template: true, timeReminder: true };
}

async function runQuickMessageBindingSmoke() {
  await configure(false);
  const settings = await api("/api/settings");
  const assistantId = settings.assistantId;
  const quick = await api("/api/settings/quick-message/detail", {
    method: "POST",
    body: JSON.stringify({ id: "smoke-quick-message", title: "Smoke Quick", content: "快速消息 smoke 内容" }),
  });
  await api("/api/settings/assistant/injections", {
    method: "POST",
    body: JSON.stringify({
      assistantId,
      modeInjectionIds: [],
      lorebookIds: [],
      quickMessageIds: [quick.item.id],
    }),
  });
  let after = await api("/api/settings");
  let assistant = after.assistants.find((item: AnyRecord) => item.id === assistantId);
  assert(after.quickMessages.some((item: AnyRecord) => item.id === quick.item.id), "quick message was not saved");
  assert(assistant.quickMessageIds.includes(quick.item.id), "quick message binding did not persist");
  await api(`/api/settings/quick-message/${encodeURIComponent(quick.item.id)}`, { method: "DELETE", body: "{}" });
  after = await api("/api/settings");
  assistant = after.assistants.find((item: AnyRecord) => item.id === assistantId);
  assert(!after.quickMessages.some((item: AnyRecord) => item.id === quick.item.id), "quick message was not deleted");
  assert(!assistant.quickMessageIds.includes(quick.item.id), "deleted quick message binding was not cleaned from assistant");
  return quick.item.id;
}

async function runMcpChainSmoke() {
  await configure(false);
  const settings = await api("/api/settings");
  const assistantId = settings.assistantId;
  const server = await api("/api/settings/mcp-server/detail", {
    method: "POST",
    body: JSON.stringify({
      id: "smoke-mcp-server",
      type: "streamable_http",
      url: mcpBaseUrl,
      commonOptions: {
        enable: true,
        name: "Smoke MCP",
        headers: [],
        tools: [],
      },
    }),
  });
  const tools = server.server?.commonOptions?.tools ?? [];
  assert(tools.some((tool: AnyRecord) => tool.name === "smoke_lookup"), "MCP tools/list did not sync smoke_lookup");
  await api("/api/settings/assistant/mcp", {
    method: "POST",
    body: JSON.stringify({ assistantId, mcpServers: ["smoke-mcp-server"] }),
  });
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    localTools: [],
    enabledSkills: [],
    mcpServers: ["smoke-mcp-server"],
  });
  const beforeCount = requests.length;
  const conversationId = `smoke-mcp-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用 smoke MCP。"}] }),
  });
  const conversation = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("MCP 工具结果已收到")),
    "mcp tool conversation",
  );
  const assistant = assistantMessages(conversation)[0];
  assert(assistant.parts.some((part: AnyRecord) => part.type === "tool" && part.toolName === "mcp__smoke_lookup" && JSON.stringify(part.output ?? []).includes("MCP_RESULT:rikkahub")), "MCP tool output was not persisted in assistant message");
  const first = requests.slice(beforeCount).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(first?.tools?.some((tool: AnyRecord) => tool.function?.name === "mcp__smoke_lookup"), "MCP tool was not exposed to provider request");
  assert(mcpRequests.some((item) => item.method === "initialize"), "MCP initialize was not called");
  assert(mcpRequests.some((item) => item.method === "tools/list"), "MCP tools/list was not called");
  assert(mcpRequests.some((item) => item.method === "tools/call"), "MCP tools/call was not called");
  return { tool: "smoke_lookup", calls: mcpRequests.length };
}

async function runMcpImageToolSmoke() {
  // Verify Android 2.1.11 fix: MCP tool returning image content block is forwarded to the provider
  // as an image in the tool_result, and the image part is persisted on the assistant message.
  await configure(false);
  const server = await api("/api/settings/mcp-server/detail", {
    method: "POST",
    body: JSON.stringify({
      id: "smoke-mcp-server",
      type: "streamable_http",
      url: mcpBaseUrl,
      commonOptions: { enable: true, name: "Smoke MCP", headers: [], tools: [] },
    }),
  });
  const tools = server.server?.commonOptions?.tools ?? [];
  assert(tools.some((tool: AnyRecord) => tool.name === "smoke_image_tool"), "MCP tools/list did not sync smoke_image_tool");
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    localTools: [],
    enabledSkills: [],
    mcpServers: ["smoke-mcp-server"],
  });
  const beforeCount = requests.length;
  const mcpBefore = mcpRequests.length;
  const conversationId = `smoke-mcp-img-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用 smoke_image_tool。" }] }),
  });
  const conversation = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("MCP 图片工具结果已收到")),
    "mcp image tool conversation",
  );
  const assistant = assistantMessages(conversation)[0];
  // Tool part must be persisted with an image in its output
  const toolPart = assistant.parts.find((part: AnyRecord) => part.type === "tool" && part.toolName === "mcp__smoke_image_tool");
  assert(toolPart, "MCP image tool part was not persisted on assistant message");
  const outputParts = Array.isArray(toolPart.output) ? toolPart.output : [];
  assert(outputParts.some((p: AnyRecord) => p.type === "image"), "MCP image tool output did not contain an image part");
  // The follow-up chat request must include the textual prelude from the tool output.
  // (For OpenAI Chat Completions, tool messages canonically carry a string — the image part
  // is preserved on the assistant UIMessage and is forwarded as a real image block on the
  // Claude path; that conversion is exercised by the live Claude-MCP integration test.)
  const captured = requests.slice(beforeCount);
  const toolResultRound = captured.filter((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)
    .find((item) => item.body?.messages?.some((m: AnyRecord) => m.role === "tool"));
  assert(toolResultRound, "No tool_result follow-up request found");
  const toolMsg = toolResultRound.body.messages.find((m: AnyRecord) => m.role === "tool");
  const toolContentText = typeof toolMsg?.content === "string"
    ? toolMsg.content
    : Array.isArray(toolMsg?.content)
      ? toolMsg.content.map((c: AnyRecord) => typeof c === "string" ? c : String(c?.text ?? "")).join("")
      : String(toolMsg?.content ?? "");
  assert(toolContentText.includes("MCP_IMAGE_RESULT"), "Tool result follow-up did not carry tool textual output");
  assert(mcpRequests.slice(mcpBefore).some((item) => item.method === "tools/call" && item.body?.params?.name === "smoke_image_tool"), "MCP tools/call for smoke_image_tool was not called");
  return { imagePersisted: true, mcpCalled: true };
}

async function runSearchToolChainSmoke() {
  await configure(false);
  const customSearch = {
    id: "smoke-custom-js-search",
    type: "custom_js",
    name: "Smoke Custom Search",
    resultSize: 2,
    searchScript: `
async function search(query, maxResults) {
  return {
    answer: "SMOKE_SEARCH_ANSWER",
    items: [
      { title: "RikkaHub PC Smoke", url: "https://search.example.com/rikkahub", text: "Smoke search snippet for " + query },
      { title: "RikkaHub Docs", url: "https://docs.example.com/rikkahub", text: "Documentation snippet" }
    ].slice(0, maxResults)
  };
}`,
    scrapeScript: `
async function scrape(urls) {
  return {
    urls: urls.map((url) => ({
      url,
      content: "SCRAPE_RESULT for " + url,
      metadata: { title: "Smoke Scraped Page", description: "Smoke scrape description", language: "en" }
    }))
  };
}`,
  };
  await api("/api/settings/search/service/detail", {
    method: "POST",
    body: JSON.stringify(customSearch),
  });
  await api("/api/settings/search/enabled", {
    method: "POST",
    body: JSON.stringify({ enabled: true }),
  });
  const settings = await api("/api/settings");
  const selectedIndex = settings.searchServices.findIndex((item: AnyRecord) => item.id === customSearch.id);
  assert(selectedIndex >= 0, "custom search service was not saved");
  await api("/api/settings/search/service", {
    method: "POST",
    body: JSON.stringify({ index: selectedIndex }),
  });
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    localTools: [],
    enabledSkills: [],
    mcpServers: [],
    enableMemory: false,
  });

  const beforeCount = requests.length;
  const conversationId = `smoke-search-tool-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用搜索工具查 RikkaHub PC smoke。"}] }),
  });
  const conversation = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("搜索工具结果已收到")),
    "search tool conversation",
  );
  const assistant = assistantMessages(conversation)[0];
  assert(assistant.parts.some((part: AnyRecord) => part.type === "tool" && part.toolName === "search_web" && JSON.stringify(part.output ?? []).includes("search.example.com")), "search_web output was not persisted");
  assert(assistant.parts.some((part: AnyRecord) => part.type === "tool" && part.toolName === "scrape_web" && JSON.stringify(part.output ?? []).includes("SCRAPE_RESULT")), "scrape_web output was not persisted");
  const first = requests.slice(beforeCount).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(first?.tools?.some((tool: AnyRecord) => tool.function?.name === "search_web"), "search_web was not exposed to provider request");
  assert(first?.tools?.some((tool: AnyRecord) => tool.function?.name === "scrape_web"), "scrape_web was not exposed to provider request");
  const requestText = promptTextFromChatBody(first!);
  assert(requestText.includes("Available tools: search_web, scrape_web"), "search context was not injected into provider request");
  const stats = await api("/api/stats");
  assert((stats.requestGroups ?? []).some((item: AnyRecord) => item.name === "搜索引擎请求" && Number(item.ok ?? 0) + Number(item.failed ?? 0) >= 2), "stats did not count search/scrape requests");
  return { service: customSearch.id, toolParts: assistant.parts.filter((part: AnyRecord) => part.type === "tool").length };
}

async function runLocalToolsMemorySmoke() {
  await configure(false);
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    localTools: [{ type: "time_info" }],
    enabledSkills: [],
    mcpServers: [],
    enableMemory: true,
    useGlobalMemory: false,
  });
  // save_memory(1.3.2)默认 writeStrategy=ask 会进待确认队列,smoke 要验证记忆落盘 + 后续注入,
  // 改用 always_assistant 让 save_memory 直接存助手层(对称旧 memory_tool create 的即写即落盘行为)。
  await api("/api/settings/memory-settings", {
    method: "POST",
    body: JSON.stringify({ writeStrategy: "always_assistant" }),
  });
  const beforeCount = requests.length;
  const conversationId = `smoke-local-tools-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用记忆和时间工具。"}] }),
  });
  const conversation = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("记忆和时间工具结果已收到")),
    "local tools conversation",
  );
  const assistantMessage = assistantMessages(conversation)[0];
  assert(assistantMessage.parts.some((part: AnyRecord) => part.type === "tool" && part.toolName === "save_memory" && JSON.stringify(part.output ?? []).includes("User likes smoke memory")), "save_memory output was not persisted");
  assert(assistantMessage.parts.some((part: AnyRecord) => part.type === "tool" && part.toolName === "get_time_info" && JSON.stringify(part.output ?? []).includes("timestamp_ms")), "get_time_info output was not persisted");
  const first = requests.slice(beforeCount).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(first?.tools?.some((tool: AnyRecord) => tool.function?.name === "save_memory"), "save_memory was not exposed to provider request");
  assert(first?.tools?.some((tool: AnyRecord) => tool.function?.name === "get_time_info"), "get_time_info was not exposed to provider request");

  const followBefore = requests.length;
  const followConversationId = `smoke-memory-context-${Date.now()}`;
  await api(`/api/conversations/${followConversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "检查已有记忆是否注入。"}] }),
  });
  await waitForConversation(followConversationId, (item) => !item.isGenerating, "memory context conversation");
  const followFirst = requests.slice(followBefore).find((item) => item.path === "/v1/chat/completions" && item.body?.stream === true)?.body;
  assert(promptTextFromChatBody(followFirst!).includes("User likes smoke memory"), "stored memory did not enter later provider request");
  // 新端点(1.3.2):记忆由 memoryStore 管理,查 memory/assistant/:id。smoke 用 always_assistant,
  // 记忆落在当前助手层。旧 GET /api/settings/memories 已随 memory_tool 旧链路一并废弃(I3 清理)。
  const settingsNow = await api("/api/settings") as AnyRecord;
  const memResp = await api(`/api/memory/assistant/${settingsNow.assistantId}`) as AnyRecord;
  const memoriesNow = (memResp.memories ?? []) as AnyRecord[];
  assert(memoriesNow.some((item: AnyRecord) => item.content === "User likes smoke memory."), "memory record was not persisted via memory API");
  return { memoryCount: memoriesNow.length };
}

async function runInvalidToolArgumentsSmoke() {
  await configure(false);
  await configureAssistantPatch({
    systemPrompt: "Base system prompt.",
    streamOutput: true,
    localTools: [{ type: "time_info" }],
    enabledSkills: [],
    mcpServers: [],
    enableMemory: false,
  });
  const conversationId = `smoke-invalid-tool-args-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请触发坏工具参数。"}] }),
  });
  const conversation = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("工具参数错误已收到")),
    "invalid tool arguments conversation",
  );
  const assistant = assistantMessages(conversation)[0];
  assert(assistant.parts.some((part: AnyRecord) =>
    part.type === "tool" &&
    part.toolName === "get_time_info" &&
    JSON.stringify(part.output ?? []).includes("Invalid tool arguments JSON")
  ), "invalid tool arguments error was not persisted as tool output");
  return { retainedError: true };
}

async function runProviderTestSmoke() {
  await configure(false);
  const streamedEvents: AnyRecord[] = [];
  const response = await fetch(`${baseUrl}/api/settings/provider/test/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "smoke-chat-provider", modelId: "mock-chat-tool" }),
  });
  if (!response.ok) {
    throw new Error(`provider test stream failed: ${response.status} ${await response.text()}`);
  }
  const reader = response.body?.getReader();
  assert(reader, "provider test stream response body missing");
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\n\n+/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const event = block.split(/\r?\n/).find((line) => line.startsWith("event:"))?.replace(/^event:\s*/, "").trim() ?? "message";
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.replace(/^data:\s?/, ""))
        .join("\n");
      if (data) streamedEvents.push({ event, data: JSON.parse(data) });
    }
  }
  const checks = streamedEvents.filter((item) => item.event === "check").map((item) => item.data);
  assert(checks.some((item) => item.mode === "non_stream" && item.ok), "provider non-stream test did not pass");
  assert(checks.some((item) => item.mode === "stream" && item.ok), "provider stream test did not pass");
  assert(checks.some((item) => item.mode === "tools" && item.ok), "provider tools test did not pass");
  return checks;
}

async function runModelRegistryParitySmoke() {
  const { providerId } = await configure(false);
  const fetched = await api("/api/settings/provider/models", {
    method: "POST",
    body: JSON.stringify({ providerId }),
  });
  const mimo = fetched.models?.find((item: AnyRecord) => item.modelId === "mimo-v2.5-pro");
  assert(mimo, "mock MiMo v2.5 model missing from fetched model list");
  assert(mimo.inputModalities?.includes("IMAGE"), "MiMo v2.5 model should infer IMAGE input like Android ModelRegistry");
  assert(mimo.abilities?.includes("REASONING"), "MiMo v2.5 model should infer reasoning ability");
  return { mimoInputModalities: mimo.inputModalities, mimoAbilities: mimo.abilities };
}

function assistantMessages(conversation: AnyRecord) {
  return selectedMessages(conversation).filter((msg: AnyRecord) => msg.role === "ASSISTANT");
}

function assertPlainAuxiliaryChatRequest(body: AnyRecord, label: string) {
  assert(Array.isArray(body.messages), `${label} auxiliary request should use messages array`);
  assert(body.messages.length === 1, `${label} auxiliary request should only include the dedicated prompt message`);
  assert(body.messages[0]?.role === "user", `${label} auxiliary request should be a user prompt`);
  assert(!body.messages.some((item: AnyRecord) => item.role === "tool"), `${label} auxiliary request leaked tool messages`);
  assert(!body.messages.some((item: AnyRecord) => item.tool_calls), `${label} auxiliary request leaked assistant tool calls`);
  assert(!body.tools, `${label} auxiliary request should not expose tools`);
}

async function runStopKeepsPartialSmoke() {
  await configure(false);
  const conversationId = `smoke-stop-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请慢慢回答，我会中途停止。"}] }),
  });
  await waitForConversation(
    conversationId,
    (item) => assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("第一段")),
    "partial text before stop",
    10_000,
  );
  await api(`/api/conversations/${conversationId}/stop`, { method: "POST", body: "{}" });
  const stopped = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("第一段")),
    "stopped conversation",
    10_000,
  );
  const msg = assistantMessages(stopped)[0];
  assert(msg.finishedAt, "stopped assistant message should be marked finished");
  assert(textFromParts(msg.parts).includes("第一段"), "stopped assistant message lost partial content");
  return stopped;
}

async function runDeleteWhileGeneratingSmoke() {
  await configure(false);
  const conversationId = `smoke-delete-${Date.now()}`;
  const beforeList = await api("/api/conversations");
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请慢慢回答，随后我会删除会话。"}] }),
  });
  await waitForConversation(
    conversationId,
    (item) => assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("第一段")),
    "partial text before delete",
    10_000,
  );
  await fetch(`${baseUrl}/api/conversations/${conversationId}`, { method: "DELETE" });
  await Bun.sleep(1200);
  const list = await api("/api/conversations");
  assert(!list.some((item: AnyRecord) => item.id === conversationId), "deleted generating conversation still appears in list");
  assert(list.length <= beforeList.length, "delete while generating left an extra ghost conversation");
  return list.length;
}

async function runRegenerateSmoke() {
  await configure(false);
  const conversationId = `smoke-regenerate-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用本地时间工具，然后回答。"}] }),
  });
  const first = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("继续回复")),
    "first answer before regenerate",
  );
  const firstAssistantCount = assistantMessages(first).length;
  const assistantMessageId = assistantMessages(first)[0].id;
  await api(`/api/conversations/${conversationId}/regenerate`, {
    method: "POST",
    body: JSON.stringify({ messageId: assistantMessageId }),
  });
  const regenerated = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("继续回复")),
    "regenerated answer",
  );
  // 对齐安卓 regenerateAtMessage:重新生成 ASSISTANT 在原 node 追加新分支,旧回复保留。
  // assistantMessages 按 node 取 selectIndex,故"当前选中链"长度不变(没有产生额外 node);
  // 但 assistant node 自身的 messages 应有 2 条候选,selectIndex 指向新分支。
  assert(assistantMessages(regenerated).length === firstAssistantCount, "regenerate should not append an extra assistant node");
  const branchedNode = (regenerated.messages ?? []).find(
    (node: AnyRecord) => Array.isArray(node.messages) && node.messages.length > 1,
  );
  assert(branchedNode, "regenerate should keep the old reply as a branch (node.messages.length > 1)");
  assert(branchedNode.selectIndex === branchedNode.messages.length - 1, "regenerate should select the newly created branch");
  assert(branchedNode.messages[0].id !== branchedNode.messages[1].id, "new branch must be a distinct message");
  return regenerated;
}

async function runRegenerateTitleOrderingSmoke() {
  await configure(false);
  const olderId = `smoke-title-older-${Date.now()}`;
  const newerId = `smoke-title-newer-${Date.now()}`;
  await api(`/api/conversations/${olderId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "第一条会话，请生成标题。"}] }),
  });
  await waitForConversation(olderId, (item) => !item.isGenerating, "older title conversation");
  await Bun.sleep(20);
  await api(`/api/conversations/${newerId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "第二条会话，请生成标题。"}] }),
  });
  await waitForConversation(newerId, (item) => !item.isGenerating, "newer title conversation");
  const before = await api("/api/conversations");
  const beforeOlder = before.find((item: AnyRecord) => item.id === olderId);
  assert(beforeOlder, "older conversation missing before title regenerate");
  const beforeUpdateAt = beforeOlder.updateAt;
  await api(`/api/conversations/${olderId}/regenerate-title`, { method: "POST", body: "{}" });
  const after = await api("/api/conversations");
  const afterOlder = after.find((item: AnyRecord) => item.id === olderId);
  assert(afterOlder, "older conversation missing after title regenerate");
  assert(afterOlder.updateAt === beforeUpdateAt, "regenerate-title should not bump updateAt or move conversation ordering");
  const newerIndex = after.findIndex((item: AnyRecord) => item.id === newerId);
  const olderIndex = after.findIndex((item: AnyRecord) => item.id === olderId);
  assert(newerIndex >= 0 && olderIndex >= 0 && newerIndex < olderIndex, "regenerate-title changed conversation list ordering");
  return afterOlder.title;
}

async function runMultiAssistantConcurrencySmoke() {
  const { modelId } = await configure(false);
  const settings = await api("/api/settings");
  const baseAssistant = settings.assistants.find((item: AnyRecord) => item.id === settings.assistantId);
  assert(baseAssistant, "base assistant missing for concurrency smoke");
  const assistantA = {
    ...baseAssistant,
    id: "smoke-assistant-a",
    name: "Smoke Assistant A",
    chatModelId: modelId,
    systemPrompt: "并发隔离 A system",
    localTools: [],
    enabledSkills: [],
    mcpServers: [],
    streamOutput: true,
  };
  const assistantB = {
    ...baseAssistant,
    id: "smoke-assistant-b",
    name: "Smoke Assistant B",
    chatModelId: modelId,
    systemPrompt: "并发隔离 B system",
    localTools: [],
    enabledSkills: [],
    mcpServers: [],
    streamOutput: true,
  };
  await api("/api/settings/assistant/detail", { method: "POST", body: JSON.stringify(assistantA) });
  await api("/api/settings/assistant/detail", { method: "POST", body: JSON.stringify(assistantB) });

  const conversationA = `smoke-concurrent-a-${Date.now()}`;
  const conversationB = `smoke-concurrent-b-${Date.now()}`;
  await api("/api/settings/assistant", {
    method: "POST",
    body: JSON.stringify({ assistantId: assistantA.id }),
  });
  await api(`/api/conversations/${conversationA}/system-prompt`, {
    method: "POST",
    body: JSON.stringify({ systemPrompt: "" }),
  });
  await api("/api/settings/assistant", {
    method: "POST",
    body: JSON.stringify({ assistantId: assistantB.id }),
  });
  await api(`/api/conversations/${conversationB}/system-prompt`, {
    method: "POST",
    body: JSON.stringify({ systemPrompt: "" }),
  });
  const streamA = collectConversationEvents(
    conversationA,
    (events) => events.some((event) => event.event === "snapshot" && event.data?.conversation?.isGenerating === false),
    20_000,
  );
  const streamB = collectConversationEvents(
    conversationB,
    (events) => events.some((event) => event.event === "snapshot" && event.data?.conversation?.isGenerating === false),
    20_000,
  );
  await Bun.sleep(50);
  await Promise.all([
    api(`/api/conversations/${conversationA}/messages`, {
      method: "POST",
      body: JSON.stringify({ parts: [{ type: "text", text: "请执行并发隔离 A。"}] }),
    }),
    api(`/api/conversations/${conversationB}/messages`, {
      method: "POST",
      body: JSON.stringify({ parts: [{ type: "text", text: "请执行并发隔离 B。"}] }),
    }),
  ]);
  const [eventsA, eventsB] = await Promise.all([streamA, streamB]);
  const [resultA, resultB] = await Promise.all([
    waitForConversation(
      conversationA,
      (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("A_ONLY_REPLY")),
      "concurrent assistant A conversation",
    ),
    waitForConversation(
      conversationB,
      (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("B_ONLY_REPLY")),
      "concurrent assistant B conversation",
    ),
  ]);
  assert(resultA.assistantId === assistantA.id, "conversation A assistantId changed during concurrent generation");
  assert(resultB.assistantId === assistantB.id, "conversation B assistantId changed during concurrent generation");
  assert(!selectedMessages(resultA).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("B_ONLY_REPLY")), "conversation A received conversation B content");
  assert(!selectedMessages(resultB).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("A_ONLY_REPLY")), "conversation B received conversation A content");
  assert(eventsA.every((event) => event.data?.conversation?.id === conversationA || event.event === "node_update" || (event.event === "text_delta" && event.data?.conversationId === conversationA)), "conversation A stream received foreign snapshots");
  assert(eventsB.every((event) => event.data?.conversation?.id === conversationB || event.event === "node_update" || (event.event === "text_delta" && event.data?.conversationId === conversationB)), "conversation B stream received foreign snapshots");
  return { assistantA: resultA.assistantId, assistantB: resultB.assistantId, eventsA: eventsA.length, eventsB: eventsB.length };
}

async function runTranslationSmoke() {
  await configure(false);
  const beforeCount = requests.length;
  const conversationId = `smoke-translate-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用本地时间工具，然后回答。"}] }),
  });
  const answered = await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("继续回复")),
    "answer before translation",
  );
  const assistantMessage = assistantMessages(answered)[0];
  const translationEventsPromise = collectConversationEvents(
    conversationId,
    (events) => events.some((event) =>
      event.event === "snapshot" &&
      selectedMessages(event.data?.conversation ?? {}).some((msg: AnyRecord) => String(msg.translation ?? "").includes("Translated smoke text."))
    ),
    15_000,
  );
  await Bun.sleep(50);
  const accepted = await api(`/api/conversations/${conversationId}/messages/${assistantMessage.id}/translate`, {
    method: "POST",
    body: JSON.stringify({ targetLanguage: "en-US" }),
  });
  assert(accepted.status === "accepted", "translation route should accept async work");
  const translationEvents = await translationEventsPromise;
  const translated = await waitForConversation(
    conversationId,
    (item) => assistantMessages(item).some((msg: AnyRecord) => String(msg.translation ?? "").includes("Translated smoke text.")),
    "translated message",
  );
  assert(translationEvents.some((event) =>
    event.event === "snapshot" &&
    selectedMessages(event.data?.conversation ?? {}).some((msg: AnyRecord) => String(msg.translation ?? "").includes("正在翻译"))
  ), "translation did not broadcast pending state");
  assert(translationEvents.some((event) =>
    event.event === "snapshot" &&
    selectedMessages(event.data?.conversation ?? {}).some((msg: AnyRecord) => String(msg.translation ?? "").includes("Translated smoke text."))
  ), "translation did not broadcast final streamed text");
  const translationRequest = requests
    .slice(beforeCount)
    .reverse()
    .find((item) => item.path === "/v1/chat/completions" && promptTextFromChatBody(item.body).includes("Please translate"));
  assert(translationRequest, "translation auxiliary provider request missing");
  assertPlainAuxiliaryChatRequest(translationRequest.body, "translation");
  return assistantMessages(translated)[0].translation;
}

async function runCompressionSmoke() {
  await configure(false);
  const beforeCount = requests.length;
  const conversationId = `smoke-compress-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请调用本地时间工具，然后回答。"}] }),
  });
  await waitForConversation(
    conversationId,
    (item) => !item.isGenerating && assistantMessages(item).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("继续回复")),
    "answer before compression",
  );
  // ① 完成态幂等:无 compaction_boundary 的新会话先来一次降级压缩(keep 32 > 消息数
  //   自动折半)——回归锁:降级逻辑活着;若未来恢复"不足即拒绝",这里红。
  //   此压缩挂在 mock 的 2s 延迟窗上(带"保留工具调用结论"指示),顺势充当 ② 的
  //   在飞压缩:进行时撞第二次,服务端权威 compressing 注册表必须 409。
  const inFlightCompression = fetch(`${baseUrl}/api/conversations/${conversationId}/compress`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keepRecentMessages: 32, targetTokens: 512, additionalPrompt: "保留工具调用结论" }),
  }).then(async (response) => {
    assert(response.ok, `first compression should succeed via keep-recent degradation, got ${response.status}: ${await response.text()}`);
  });
  // 等第一次压缩确实进入服务端注册表再撞第二次(mock 的 2s 延迟给了充足窗口)。
  await Bun.sleep(150);
  const conflictResponse = await fetch(`${baseUrl}/api/conversations/${conversationId}/compress`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keepRecentMessages: 0, targetTokens: 512, additionalPrompt: "保留工具调用结论" }),
  });
  assert(conflictResponse.status === 409, `concurrent compression should 409, got ${conflictResponse.status}: ${await conflictResponse.text()}`);
  await inFlightCompression;
  // engine-status 帧是瞬态广播(不进快照),只在压缩生命周期内订阅才能收到;
  // 收集器必须挂在带延迟窗的最终压缩上(keep 0 → 压全部 → 走 mock 的 2s 延迟)。
  // 注意:busy:false 兜底清条只在 pi 引擎生成路径广播(编排器 isRunAndSuspend),
  // 对话模式手动压缩只发"压缩相"帧——终止条件锁定压缩相帧本身。
  const compressionEventsPromise = collectConversationEvents(
    conversationId,
    (events) => eventsToEngineStatusFrames(events).some((frame) => frame.phase === "compacting"),
    15_000,
  );
  await Bun.sleep(50);
  const result = await api(`/api/conversations/${conversationId}/compress`, {
    method: "POST",
    body: JSON.stringify({ keepRecentMessages: 0, targetTokens: 512, additionalPrompt: "保留工具调用结论" }),
  });
  assert(result.status === "compressed", "compression route should return compressed status");
  const compressionEvents = await compressionEventsPromise;
  // 压缩进度经 engine-status 帧呈现(状态条"正在压缩上下文 (n/m)"),原实现借
  // chatSuggestions 建议条的 hack 已随 R7-4 退役——断言改为:压缩期间广播过
  // engine-status 压缩相,且结束后广播 busy:false 清条。
  const engineStatusFrames = eventsToEngineStatusFrames(compressionEvents);
  assert(
    engineStatusFrames.some((frame) => frame.phase === "compacting" && frame.busy === true),
    "compression did not broadcast engine-status compacting phase",
  );
  const compressed = await api(`/api/conversations/${conversationId}`);
  assert(selectedMessages(compressed).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("Compressed conversation summary.")), "compressed summary was not written back as context");
  const compressionRequest = requests
    .slice(beforeCount)
    .reverse()
    .find((item) => item.path === "/v1/chat/completions" && promptTextFromChatBody(item.body).includes("conversation compression assistant"));
  assert(compressionRequest, "compression auxiliary provider request missing");
  assertPlainAuxiliaryChatRequest(compressionRequest.body, "compression");
  return result.summaries;
}

async function runDeletedConversationSearchSmoke() {
  await configure(false);
  const conversationId = `smoke-search-delete-${Date.now()}`;
  const unique = `unique-search-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: unique }] }),
  });
  await waitForConversation(conversationId, (item) => !item.isGenerating, "search-delete conversation");
  const before = await api(`/api/conversations/search?query=${encodeURIComponent(unique)}`);
  assert(before.some((item: AnyRecord) => item.conversationId === conversationId), "search should find existing conversation");
  await fetch(`${baseUrl}/api/conversations/${conversationId}`, { method: "DELETE" });
  const after = await api(`/api/conversations/search?query=${encodeURIComponent(unique)}`);
  assert(!after.some((item: AnyRecord) => item.conversationId === conversationId), "search returned deleted conversation");
  return { before: before.length, after: after.length };
}

async function runBackupRoundtripSmoke() {
  // /api/data/export 自 2026-05 起从 JSON 改为流式 zip(修大附件库 OOM,见 backup/archive/zip-writer.ts)。
  //
  // 场景一 — 真实 zip round-trip:创建 skill → 导出 zip(校验类型/魔数,不再是 JSON)→
  //   删除 skill → octet-stream 导入 zip → 校验 skill 经 pc-backup.json 路径恢复。
  //
  // 场景二 — 含嵌套文件的 skill zip 导入(对齐安卓 importSkillsFromZipBuffer):构造一个
  //   带 SKILL.md + references/example.txt 的 zip,走 /api/skills/import-file 校验嵌套文件落地。
  //   用 skills/import-file 而非 data/import —— 后者会整体替换 state,破坏后续 smoke。

  // --- 场景一:zip round-trip ---
  const skillName = `smoke-backup-skill-${Date.now()}`;
  const marker = `unique-marker-${skillName}`;
  const created = await api("/api/skills/detail", {
    method: "POST",
    body: JSON.stringify({
      name: skillName,
      content: `---\nname: ${skillName}\ndescription: smoke backup roundtrip marker\n---\n\n# Smoke Backup Skill\n${marker}\n`,
    }),
  });
  assert(created.skill?.name === skillName, "pre-export skill creation failed");

  const exportRes = await fetch(`${baseUrl}/api/data/export`);
  assert(exportRes.ok, `export request failed: ${exportRes.status}`);
  assert((exportRes.headers.get("Content-Type") ?? "").startsWith("application/zip"), "export Content-Type should be application/zip");
  const exportFilename = exportRes.headers.get("X-Export-Filename") ?? "";
  assert(/^rikkahub-backup-.*\.zip$/.test(exportFilename), `export filename unexpected: ${exportFilename}`);
  const zipBytes = new Uint8Array(await exportRes.arrayBuffer());
  assert(zipBytes.length > 4 && zipBytes[0] === 0x50 && zipBytes[1] === 0x4b, "export body is not a zip (bad PK magic)");

  await fetch(`${baseUrl}/api/skills/${encodeURIComponent(skillName)}`, { method: "DELETE" });
  assert(!(await api("/api/skills")).some((s: AnyRecord) => s.name === skillName), "skill should be gone after delete");

  const importRes = await fetch(`${baseUrl}/api/data/import`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(exportFilename) },
    body: zipBytes,
  });
  const imported = await importRes.json();
  assert(importRes.ok && imported.status === "imported", `zip import failed: ${importRes.status} ${JSON.stringify(imported)}`);
  assert((await api("/api/skills")).some((s: AnyRecord) => s.name === skillName), "zip import did not restore skill");
  const restored = await api(`/api/skills/${encodeURIComponent(skillName)}`);
  assert(String(restored.content ?? "").includes(marker), "restored skill content mismatch");
  await fetch(`${baseUrl}/api/skills/${encodeURIComponent(skillName)}`, { method: "DELETE" });

  // --- 场景二:嵌套文件 skill zip 导入 ---
  const nestedSkillName = `smoke-import-file-list-${Date.now()}`;
  const nestedZip = createZipFile([
    ["SKILL.md", `---\nname: ${nestedSkillName}\ndescription: file list import compatibility\n---\n\n# File List Skill\n`],
    ["references/example.txt", "nested reference file"],
  ]);
  const form = new FormData();
  form.append("file", new File([nestedZip as BlobPart], "skill.zip", { type: "application/zip" }));
  const importFileRes = await fetch(`${baseUrl}/api/skills/import-file`, { method: "POST", body: form });
  const importFileBody = await importFileRes.json();
  assert(importFileRes.ok && Array.isArray(importFileBody.imported) && importFileBody.imported.includes(nestedSkillName), `skills/import-file failed: ${importFileRes.status} ${JSON.stringify(importFileBody)}`);
  const importedSkillFiles = await api(`/api/skills/${encodeURIComponent(nestedSkillName)}/files`);
  assert(importedSkillFiles.files?.some((f: AnyRecord) => f.path === "references/example.txt"), "skills/import-file did not restore nested skill files");
  await fetch(`${baseUrl}/api/skills/${encodeURIComponent(nestedSkillName)}`, { method: "DELETE" });

  return { exportFilename, zipBytes: zipBytes.length, restoredSkill: skillName, nestedSkill: nestedSkillName };
}

async function runWebDavBackupSmoke() {
  const config = {
    url: webDavBaseUrl,
    username: "smoke",
    password: "secret",
    path: "rikkahub_backups",
    items: ["DATABASE", "FILES"],
  };
  const saved = await api("/api/data/webdav/config", {
    method: "POST",
    body: JSON.stringify(config),
  });
  assert(saved.config?.url === config.url, "WebDAV config did not persist url");
  const test = await api("/api/data/webdav/test", {
    method: "POST",
    body: JSON.stringify({ config }),
  });
  assert(test.status === "ok", "WebDAV test did not pass against mock server");
  const backup = await api("/api/data/webdav/backup", { method: "POST", body: "{}" });
  assert(backup.status === "ok" && /^backup_.*\.zip$/.test(backup.fileName), "WebDAV backup did not create a backup file");
  assert(webDavFiles.has(backup.fileName), "mock WebDAV server did not receive backup payload");
  const backupBytes = webDavFiles.get(backup.fileName);
  assert(backupBytes && backupBytes.length > 4 && backupBytes[0] === 0x50 && backupBytes[1] === 0x4b, "WebDAV backup payload is not a zip");
  const listed = await api("/api/data/webdav/list");
  assert(listed.items?.some((item: AnyRecord) => item.displayName === backup.fileName), "WebDAV list did not include backup file");
  const beforeSettings = await api("/api/settings");
  await api("/api/settings/display", {
    method: "POST",
    body: JSON.stringify({ userNickname: "Changed Before Restore" }),
  });
  const changed = await api("/api/settings");
  assert(changed.displaySetting.userNickname === "Changed Before Restore", "display setting did not change before restore");
  const restored = await api("/api/data/webdav/restore", {
    method: "POST",
    body: JSON.stringify({ fileName: backup.fileName }),
  });
  assert(restored.status === "restored", "WebDAV restore did not report restored");
  const afterRestore = await api("/api/settings");
  assert(afterRestore.displaySetting.userNickname === beforeSettings.displaySetting.userNickname, "WebDAV restore did not apply backed-up state");
  const deleted = await api("/api/data/webdav/delete", {
    method: "POST",
    body: JSON.stringify({ fileName: backup.fileName }),
  });
  assert(deleted.status === "deleted", "WebDAV delete did not report deleted");
  assert(!webDavFiles.has(backup.fileName), "mock WebDAV file was not deleted");
  assert(webDavRequests.some((item) => item.method === "PUT"), "WebDAV PUT was not called");
  assert(webDavRequests.some((item) => item.method === "GET"), "WebDAV GET was not called");
  assert(webDavRequests.some((item) => item.method === "DELETE"), "WebDAV DELETE was not called");
  return { fileName: backup.fileName, requests: webDavRequests.length };
}

async function runImageGenerationSmoke() {
  const beforeCount = requests.length;
  const { modelId } = await configureImageProvider("openai");
  const generated = await api("/api/images/generate", {
    method: "POST",
    body: JSON.stringify({ prompt: "smoke generated image", numberOfImages: 1, aspectRatio: "landscape" }),
  });
  assert(generated.status === "ok" && generated.images?.length === 1, "image generation did not return one generated image");
  assert(generated.images[0].type === "image_generation", "generated image type should be image_generation");
  assert(generated.images[0].modelId === modelId, "generated image did not preserve model id");
  const generationRequest = requests.slice(beforeCount).find((item) => item.path === "/v1/images/generations");
  assert(generationRequest, "OpenAI image generation request was not sent to provider");
  assert(generationRequest.body.model === "gpt-image-2", "image generation request used wrong model");
  assert(generationRequest.body.size === "1536x1024", "landscape image generation size was not mapped");

  const uploaded = await uploadFiles("/api/files/upload", [
    new File([Buffer.from(tinyPngBase64, "base64")], "reference.png", { type: "image/png" }),
  ]);
  const referenceId = uploaded.files?.[0]?.id;
  assert(Number.isFinite(referenceId), "reference image upload failed");
  const edited = await api("/api/images/generate", {
    method: "POST",
    body: JSON.stringify({ prompt: "smoke edited image", numberOfImages: 1, aspectRatio: "portrait", referenceFileIds: [referenceId] }),
  });
  assert(edited.status === "ok" && edited.images?.length === 1, "image edit did not return one edited image");
  assert(edited.images[0].type === "image_edit", "edited image type should be image_edit");
  assert(edited.images[0].sourceFileIds?.[0] === referenceId, "image edit did not preserve reference file id");
  const editRequest = requests.slice(beforeCount).find((item) => item.path === "/v1/images/edits");
  assert(editRequest, "OpenAI image edit request was not sent to provider");
  assert(editRequest.body.model === "gpt-image-2", "image edit request used wrong model");
  assert(editRequest.body.size === "1024x1536", "portrait image edit size was not mapped");
  assert(Array.isArray(editRequest.body.image) && editRequest.body.image[0]?.name === "reference.png", "image edit did not upload reference file");

  await configureImageProvider("google");
  const geminiEdited = await api("/api/images/generate", {
    method: "POST",
    body: JSON.stringify({
      prompt: "smoke gemini native edit",
      aspectRatio: "16:9",
      referenceFileIds: [referenceId],
    }),
  });
  assert(geminiEdited.status === "ok" && geminiEdited.images?.length === 1, "Gemini native image edit did not return one edited image");
  assert(geminiEdited.images[0].type === "image_edit", "Gemini native edit type should be image_edit");
  const geminiReq = requests
    .slice(beforeCount)
    .find((item) => item.path === "/google/v1/models/gemini-2.5-flash-image:generateContent");
  assert(geminiReq, "Gemini native :generateContent request was not sent to provider");
  assert(
    Array.isArray(geminiReq.body?.generationConfig?.responseModalities) &&
      geminiReq.body.generationConfig.responseModalities.includes("IMAGE"),
    "Gemini native :generateContent missing IMAGE responseModality",
  );

  await configureImageProvider("dalle3");
  await expectApiError(
    "/api/images/generate",
    { method: "POST", body: JSON.stringify({ prompt: "blocked edit", referenceFileIds: [referenceId] }) },
    "不支持参考图编辑",
  );
  // state.json 落盘走 scheduleThrottledSaveState(200ms 节流)——直接读文件可能早于落盘。
  await Bun.sleep(600);
  const stateAfter = JSON.parse(readFileSync(join(tempDir, "state.json"), "utf8"));
  assert(stateAfter.generatedImages.some((item: AnyRecord) => item.type === "image_generation" && item.prompt === "smoke generated image"), "generated image was not persisted");
  assert(stateAfter.generatedImages.some((item: AnyRecord) => item.type === "image_edit" && item.sourceFileIds?.[0] === referenceId), "edited image reference was not persisted");
  const imageLogs = await logsWithBodies();
  assert(imageLogs.some((log: AnyRecord) => log.kind === "provider:image:generation" && log.requestBody?.includes("smoke generated image")), "image generation log missing request body");
  assert(imageLogs.some((log: AnyRecord) => log.kind === "provider:image:edit" && log.requestBody?.includes("reference.png")), "image edit log missing multipart reference body");
  return { generated: generated.images.length, edited: edited.images.length, referenceId };
}

function minimalEpubBytes() {
  const files = [
    {
      name: "mimetype",
      content: new TextEncoder().encode("application/epub+zip"),
      method: 0,
    },
    {
      name: "OEBPS/chapter1.xhtml",
      content: new TextEncoder().encode(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Smoke EPUB</h1><p>EPUB extraction smoke text.</p></body></html>`),
      method: 0,
    },
  ];
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const pushU16 = (view: DataView, pos: number, value: number) => view.setUint16(pos, value, true);
  const pushU32 = (view: DataView, pos: number, value: number) => view.setUint32(pos, value, true);
  for (const file of files) {
    const name = new TextEncoder().encode(file.name);
    const local = new Uint8Array(30 + name.length);
    const localView = new DataView(local.buffer);
    pushU32(localView, 0, 0x04034b50);
    pushU16(localView, 8, file.method);
    pushU32(localView, 18, file.content.length);
    pushU32(localView, 22, file.content.length);
    pushU16(localView, 26, name.length);
    local.set(name, 30);
    chunks.push(local, file.content);

    const centralHeader = new Uint8Array(46 + name.length);
    const centralView = new DataView(centralHeader.buffer);
    pushU32(centralView, 0, 0x02014b50);
    pushU16(centralView, 10, file.method);
    pushU32(centralView, 20, file.content.length);
    pushU32(centralView, 24, file.content.length);
    pushU16(centralView, 28, name.length);
    pushU32(centralView, 42, offset);
    centralHeader.set(name, 46);
    central.push(centralHeader);
    offset += local.length + file.content.length;
  }
  const centralOffset = offset;
  const centralSize = central.reduce((sum, item) => sum + item.length, 0);
  chunks.push(...central);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  pushU32(endView, 0, 0x06054b50);
  pushU16(endView, 8, files.length);
  pushU16(endView, 10, files.length);
  pushU32(endView, 12, centralSize);
  pushU32(endView, 16, centralOffset);
  chunks.push(end);
  const total = chunks.reduce((sum, item) => sum + item.length, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

async function runEpubStatsLogsSmoke() {
  const upload = await uploadFile("/api/files/upload", new File([minimalEpubBytes()], "smoke.epub", { type: "application/epub+zip" }));
  const uploaded = upload.files?.[0];
  // 专题4:上传即时返回、提取转后台子进程。这里轮询提取端点直到旁车写完——
  // 顺带端到端验证"单命令自孵化 worker"在当前启动方式下真的能跑通。
  assert(uploaded?.extraction === "pending", "EPUB upload should report extraction pending");
  let extraction: AnyRecord = { status: "pending" };
  for (let i = 0; i < 100 && extraction.status === "pending"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    extraction = await api(`/api/files/${uploaded.id}/extraction`);
  }
  assert(extraction.status === "done", `EPUB extraction did not complete: ${JSON.stringify(extraction)}`);
  const stats = await api("/api/stats");
  const groupNames = (stats.requestGroups ?? []).map((item: AnyRecord) => item.name);
  assert(groupNames.includes("模型请求"), "stats missing model request group");
  assert(stats.totals?.requests > 0, "stats missing request totals");
  const logs = await logsWithBodies();
  // logs 已改为内存态(最近 100 条,对齐移动端)。备份导入会重置 logs/stats,此时只剩
  // imageGen + epub 产生的新日志。验证完整 body + method/headers 字段对齐移动端。
  assert(logs.some((log: AnyRecord) => log.requestBody && log.responseBody), "logs missing request/response body");
  assert(logs.some((log: AnyRecord) => log.method && log.requestHeaders && log.responseHeaders), "logs missing method/headers");
  return { epubExtraction: extraction.status, requestGroups: groupNames, logCount: logs.length };
}

// I-1 回归防线(专题2):快照协商。带正确令牌重开流,首帧必须是轻量 snapshot_meta
// 而非全量快照;令牌陈旧/未携带则必须回退全量快照(协商失败的安全底)。
async function runSnapshotNegotiationSmoke() {
  const conversationId = `smoke-negotiation-${Date.now()}`;
  await api(`/api/conversations/${conversationId}/system-prompt`, {
    method: "POST",
    body: JSON.stringify({ systemPrompt: "Negotiation smoke prompt" }),
  });
  const first = await collectConversationEvents(conversationId, (events) => events.some((event) => event.event === "snapshot"));
  const snapshot = first.find((event) => event.event === "snapshot");
  const token = String(snapshot?.data?.negotiationToken ?? "");
  assert(token.length > 0, "snapshot frame missing negotiationToken (I-1)");
  const hit = await collectConversationEvents(conversationId, (events) => events.length > 0, 20_000, `token=${encodeURIComponent(token)}`);
  assert(hit[0]?.event === "snapshot_meta", `negotiated reconnect did not return snapshot_meta: ${JSON.stringify(hit[0]?.event)}`);
  assert(hit[0]?.data?.negotiationToken === token, "snapshot_meta token mismatch");
  const miss = await collectConversationEvents(conversationId, (events) => events.length > 0, 20_000, "token=stale");
  assert(miss[0]?.event === "snapshot", "stale-token reconnect did not return full snapshot");
  return { metaHit: true, staleFallback: true };
}

// P0-2 回归防线:纯文本(无工具)会话必须在流式期间收到"中间态"node_update 帧。
// mock 的"慢慢回答"分支输出 第一段/第二段/第三段(500ms 间隔);若 applyEvent 的
// text_delta 丢失 touchStream(5.3g 曾发生),则只剩开场占位帧与收尾整段帧,不存在
// 携带部分文本的中间帧——本断言直接命中该回归。工具场景覆盖不到 text 路径(收官审查教训)。
async function runPlainTextStreamingSmoke() {
  const conversationId = `smoke-plain-text-${Date.now()}`;
  // 订阅前先把会话建出来(与 runConversation 同法):/stream 对不存在的会话返回 404。
  await api(`/api/conversations/${conversationId}/system-prompt`, {
    method: "POST",
    body: JSON.stringify({ systemPrompt: "Plain text smoke prompt" }),
  }).catch((): undefined => undefined);
  const streamEventsPromise = collectConversationEvents(
    conversationId,
    (events) => events.some((event) => {
      if (event.event !== "snapshot") return false;
      const conversation = event.data?.conversation;
      return conversation?.isGenerating === false && selectedMessages(conversation).some((msg: AnyRecord) => textFromParts(msg.parts ?? []).includes("第三段"));
    }),
  );
  await Bun.sleep(50);
  await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "请慢慢回答这个问题。" }] }),
  });
  const streamEvents = await streamEventsPromise;
  const nodeTexts = streamEvents
    .filter((item) => item.event === "node_update")
    .map((item) => {
      const node = item.data?.node;
      const msg = node?.messages?.[node?.selectIndex ?? 0] ?? node?.messages?.[0];
      return textFromParts(msg?.parts ?? []);
    });
  // H-b 后流式中间态 = 结构变化的 node_update 关键帧(首个文本 part 出现时必有一帧,
  // 携带部分文本)+ 纯文本追加的 text_delta 帧。两类都必须出现,缺一即回归:
  // - 无部分文本关键帧 → touchStream 丢失(P0-2)或关键帧判定失效;
  // - 无 text_delta → 增量协议失效,退化回每帧全量(专题2 H-b 回归)。
  assert(
    nodeTexts.some((text) => text.includes("第一段") && !text.includes("第三段")),
    `plain-text streaming emitted no partial-text keyframes (P0-2 regression): ${JSON.stringify(nodeTexts)}`,
  );
  const deltaText = streamEvents
    .filter((item) => item.event === "text_delta")
    .flatMap((item) => (item.data?.deltas ?? []) as AnyRecord[])
    .map((delta) => String(delta.text ?? ""))
    .join("");
  // 锁"增量协议活着",不锁"哪一段一定走增量":生成收尾的 broadcastNodeUpdate 是关键帧,
  // 若最后一段的 33ms 合帧窗口尚未到就收尾,该段会被关键帧吸收(客户端拿到全量,行为正确)。
  // 断言写成"末段必是 text_delta"曾让本子测偶发红——那是测试对时序的错误假设,不是回归。
  // H-b 真正的回归形态是"一个 text_delta 都没有"(退化回每帧全量);末态含第三段由上面的
  // stop 条件(snapshot isGenerating=false 且含第三段)保证。
  assert(
    deltaText.length > 0,
    `plain-text streaming emitted no text_delta frames (H-b regression): ${JSON.stringify(deltaText)}`,
  );
  return nodeTexts.length + streamEvents.filter((item) => item.event === "text_delta").length;
}
// J 族(专题2)回归护栏:paged 端点 SQL 分页后,排序(置顶优先→updateAt 倒序)、
// 跨页拼接、hasMore/nextOffset 契约必须与全量列表推导结果一致。
async function runPagedListSmoke() {
  const full = (await api("/api/conversations")) as AnyRecord[];
  assert(full.length >= 3, "paged smoke expects at least 3 conversations from prior sub-tests");
  const expected = [...full]
    .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || (b.updateAt as number) - (a.updateAt as number))
    .map((item) => item.id as string);
  const p1 = await api("/api/conversations/paged?offset=0&limit=2");
  const p2 = await api(`/api/conversations/paged?offset=${p1.nextOffset}&limit=${full.length}`);
  const stitched = [...p1.items, ...p2.items].map((item: AnyRecord) => item.id as string);
  assert(p1.items.length === 2 && p1.hasMore === true && p1.nextOffset === 2, "paged first page contract mismatch");
  assert(p2.hasMore === false && p2.nextOffset === null, "paged last page contract mismatch");
  assert(JSON.stringify(stitched) === JSON.stringify(expected), `paged ordering/stitching mismatch: ${JSON.stringify(stitched)} vs ${JSON.stringify(expected)}`);
  return stitched.length;
}

// I-2(专题2)回归护栏:窗口化快照(SSE)、分片端点、REST 全量三方一致性 + 结构漂移守卫。
async function runWindowedSnapshotSmoke() {
  await configure(false);
  const conversationId = `smoke-windowed-${Date.now()}`;
  for (let i = 0; i < 4; i++) {
    await api(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      body: JSON.stringify({ parts: [{ type: "text", text: `第 ${i + 1} 轮:请直接回答。` }] }),
    });
    await waitForConversation(
      conversationId,
      (item) => !item.isGenerating && ((item.messages as AnyRecord[])?.length ?? 0) === (i + 1) * 2,
      `windowed round ${i + 1}`,
    );
  }
  const full = await api(`/api/conversations/${conversationId}`);
  assert(full.messages.length === 8, `expected 8 nodes, got ${full.messages.length}`);
  assert(full.nodesOffset === 0 && Array.isArray(full.nodeStamps) && full.nodeStamps.length === 8, "REST detail must stay full and carry the stamps manifest");

  const events = await collectConversationEvents(conversationId, (evs) => evs.some((e) => e.event === "snapshot"));
  const snap = events.find((e) => e.event === "snapshot")!.data!.conversation as AnyRecord;
  assert(snap.nodesOffset === 2, `windowed snapshot offset expected 2, got ${snap.nodesOffset}`);
  assert((snap.messages as AnyRecord[]).length === 6, "windowed snapshot must carry exactly the last 6 nodes");
  assert((snap.nodeStamps as string[]).length === 8, "snapshot manifest must cover all nodes");
  assert((snap.messages as AnyRecord[])[0]!.id === (full.messages as AnyRecord[])[2]!.id, "window must be the tail suffix of the node list");
  assert(JSON.stringify(snap.nodeStamps) === JSON.stringify(full.nodeStamps), "SSE and REST manifests must agree on unchanged content");

  const firstLoadedId = String((snap.messages as AnyRecord[])[0]!.id);
  const page = await api(`/api/conversations/${conversationId}/nodes?before=2&beforeId=${encodeURIComponent(firstLoadedId)}`);
  assert(page.offset === 0 && page.nodes.length === 2 && page.stamps.length === 2, "nodes page must return the adjacent earlier prefix");
  assert(page.nodes[0].id === (full.messages as AnyRecord[])[0]!.id, "page content must match the full detail prefix");
  assert(JSON.stringify(page.stamps) === JSON.stringify((full.nodeStamps as string[]).slice(0, 2)), "page stamps must align with the manifest");

  const conflict = await fetch(`${baseUrl}/api/conversations/${conversationId}/nodes?before=2&beforeId=wrong`);
  assert(conflict.status === 409, `expected 409 for drifted beforeId, got ${conflict.status}`);
  return { total: full.messages.length, window: (snap.messages as AnyRecord[]).length, offset: snap.nodesOffset as number };
}

async function main() {
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  const pc = spawnPcServer();
  let stdout = "";
  let stderr = "";
  void new Response(pc.stdout).text().then((text) => { stdout = text; });
  void new Response(pc.stderr).text().then((text) => { stderr = text; });
  try {
    await waitForHealth();
    const chat = await runConversation(false);
    const response = await runConversation(true);
    const plainTextFrames = await runPlainTextStreamingSmoke();
    const snapshotNegotiation = await runSnapshotNegotiationSmoke();
    assert(plainTextFrames >= 2, "plain-text streaming produced fewer than 2 node_update frames");
    const injections = await runInjectionChainSmoke();
    const skill = await runSkillChainSmoke();
    const templateTimeAndSettings = await runTemplateTimeAndSettingsSmoke();
    const quickMessage = await runQuickMessageBindingSmoke();
    const mcp = await runMcpChainSmoke();
    const mcpImageTool = await runMcpImageToolSmoke();
    const searchTools = await runSearchToolChainSmoke();
    const localTools = await runLocalToolsMemorySmoke();
    const invalidToolArguments = await runInvalidToolArgumentsSmoke();
    const providerChecks = await runProviderTestSmoke();
    const modelRegistryParity = await runModelRegistryParitySmoke();
    await runStopKeepsPartialSmoke();
    const deleteListCount = await runDeleteWhileGeneratingSmoke();
    await runRegenerateSmoke();
    const regeneratedTitle = await runRegenerateTitleOrderingSmoke();
    const multiAssistantConcurrency = await runMultiAssistantConcurrencySmoke();
    const translation = await runTranslationSmoke();
    const compressionSummaries = await runCompressionSmoke();
    const searchDelete = await runDeletedConversationSearchSmoke();
    const pagedList = await runPagedListSmoke();
    const windowedSnapshot = await runWindowedSnapshotSmoke();
    // 备份导入会重置 stats(pc-backup.json 不含统计累加器),在此之前验证前面 20+ 个
    // 子测试的请求都被持久化累加器计入了(对齐移动端"安装以来累计"语义)。
    {
      const preBackupStats = await api("/api/stats");
      assert((preBackupStats.totals?.requests ?? 0) >= 10, "stats accumulator did not count requests from prior sub-tests");
    }
    const backupRoundtrip = await runBackupRoundtripSmoke();
    const webDavBackup = await runWebDavBackupSmoke();
    const imageGeneration = await runImageGenerationSmoke();
    const epubStatsLogs = await runEpubStatsLogsSmoke();
    const logs = await logsWithBodies();
    assert(logs.some((log: AnyRecord) => log.requestBody), "no request log with body captured");
    assert(logs.some((log: AnyRecord) => log.method && log.requestHeaders), "no request log with method/headers captured");
    console.log(JSON.stringify({
      ok: true,
      chatRequests: chat.captured.length,
      responseRequests: response.captured.length,
      injections,
      skill,
      templateTimeAndSettings,
      quickMessage,
      mcp,
      mcpImageTool,
      searchTools,
      localTools,
      invalidToolArguments,
      modelRegistryParity,
      snapshotNegotiation,
      chatStreamEvents: chat.streamEvents,
      responseStreamEvents: response.streamEvents,
      providerChecks: providerChecks.map((item) => `${item.mode}:${item.ok ? "ok" : "failed"}`),
      deleteListCount,
      regeneratedTitle,
      multiAssistantConcurrency,
      translation,
      compressionSummaries,
      searchDelete,
      pagedList,
      windowedSnapshot,
      backupRoundtrip,
      webDavBackup,
      imageGeneration,
      epubStatsLogs,
      logCount: logs.length,
      dataDir: tempDir,
    }, null, 2));
  } finally {
    pc.kill();
    await pc.exited.catch((): undefined => undefined);
    mockServer.stop(true);
    mcpServer.stop(true);
    webDavServer.stop(true);
    if (stdout.trim()) console.error(stdout.trim());
    if (stderr.trim()) console.error(stderr.trim());
  }
}

main().catch((error) => {
  mockServer.stop(true);
  mcpServer.stop(true);
  webDavServer.stop(true);
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
