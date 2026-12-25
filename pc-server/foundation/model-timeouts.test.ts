import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MODEL_IDLE_TIMEOUT_MS,
  MAX_MODEL_IDLE_TIMEOUT_MS,
  MIN_MODEL_IDLE_TIMEOUT_MS,
  fetchWithModelWatchdog,
  normalizeModelFetchInput,
  parseModelIdleTimeoutMs,
  wrapResponseBodyWithIdleTimeout,
} from "./model-timeouts";

describe("foundation/model-timeouts", () => {
  test("环境变量解析：支持 0 / disabled 关闭语义（对齐 Pi #5294），正整数限制在 [5000, 2147483647] 防秒/毫秒误填", () => {
    expect(parseModelIdleTimeoutMs("0")).toBe(0);
    expect(parseModelIdleTimeoutMs(" disabled ")).toBe(0);
    expect(parseModelIdleTimeoutMs("DISABLED")).toBe(0);

    for (const invalid of [
      undefined,
      "",
      "   ",
      "-1",
      "1",
      "600", // 常见把 600s 误填为 600ms 的陷阱
      "3600",
      "4999",
      "1.5",
      "Infinity",
      "1e5",
      "600s",
      "2147483648",
    ]) {
      expect(parseModelIdleTimeoutMs(invalid)).toBeUndefined();
    }
    expect(parseModelIdleTimeoutMs(String(MIN_MODEL_IDLE_TIMEOUT_MS))).toBe(MIN_MODEL_IDLE_TIMEOUT_MS);
    expect(parseModelIdleTimeoutMs(" 1800000 ")).toBe(1_800_000);
    expect(parseModelIdleTimeoutMs(String(MAX_MODEL_IDLE_TIMEOUT_MS))).toBe(MAX_MODEL_IDLE_TIMEOUT_MS);
    expect(DEFAULT_MODEL_IDLE_TIMEOUT_MS).toBe(600_000);
  });

  test("idleTimeoutMs = 0（disabled）时零定时器直通，不包装响应流", async () => {
    const raw = new Response("ok", { status: 200, headers: { "content-type": "text/event-stream" } });
    expect(wrapResponseBodyWithIdleTimeout(raw, 0)).toBe(raw);
    const res = await fetchWithModelWatchdog((async () => raw) as unknown as typeof fetch, "http://localhost/ok", undefined, {
      idleTimeoutMs: 0,
    });
    expect(res).toBe(raw);
  });

  test("两阶段空闲看门狗：响应头超时前无响应即中止；响应头到达后头定时器立即解除，正常吐字长流不受总时长限制", async () => {
    const slowHeaderFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), {
          once: true,
        });
      })) as typeof fetch;

    await expect(
      fetchWithModelWatchdog(slowHeaderFetch, "http://localhost/test", undefined, {
        idleTimeoutMs: 30,
      }),
    ).rejects.toThrow(/响应头超时/);

    // 单一 idleTimeoutMs = 45ms：头 5ms 内到达，之后 5 个分片各间隔 15ms（总长 75ms > 45ms，但单次静默 15ms < 45ms），必须完整读完
    const encoder = new TextEncoder();
    const steadyStreamFetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const token of ["a", "b", "c", "d", "e"]) {
            await Bun.sleep(15);
            controller.enqueue(encoder.encode(token));
          }
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const res = await fetchWithModelWatchdog(steadyStreamFetch, "http://localhost/stream", undefined, {
      idleTimeoutMs: 45,
    });
    expect(await res.text()).toBe("abcde");
  });

  test("highWaterMark: 0 按需拉取：未读取响应体时不启动悬空定时器；读取途中静默超限取消 reader 并联动 abort 底层连接", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    let socketAborted = false;

    const stalledFetch = (async (_input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        socketAborted = true;
      });
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stalledStream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const unreadRes = await fetchWithModelWatchdog(stalledFetch, "http://localhost/unread", undefined, {
      idleTimeoutMs: 25,
    });
    await Bun.sleep(45);
    // 尚未开始读流：不应提前触发超时 abort
    expect(socketAborted).toBe(false);
    expect(unreadRes.status).toBe(200);

    const reader = unreadRes.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    await expect(reader.read()).rejects.toThrow(/流空闲超时/);
    expect(cancelled).toBe(true);
    expect(socketAborted).toBe(true);

    const errRes = new Response('{"error":"bad"}', { status: 400 });
    expect(wrapResponseBodyWithIdleTimeout(errRes, 35)).toBe(errRes);
  });

  test("normalizeModelFetchInput 将 Request / URL 拆成字符串 URL + Headers，避免绕过 net.ts 拦截器", async () => {
    const req = new Request("https://api.example.com/v1/models", {
      method: "POST",
      headers: { "x-test": "1" },
      body: '{"hello":"world"}',
    });
    const normalized = await normalizeModelFetchInput(req, { headers: { "x-test": "2" } });
    expect(normalized.url).toBe("https://api.example.com/v1/models");
    expect(normalized.init.method).toBe("POST");
    expect(normalized.init.body).toBe('{"hello":"world"}');
    expect((normalized.init.headers as Headers).get("x-test")).toBe("2");
  });

  test("独立子进程启动读取 RIKKAHUB_MODEL_IDLE_TIMEOUT_MS：全链路（对话引擎 + Pi 资源装配）同步生效，支持 disabled=0", async () => {
    const probe = async (envValue: string) => {
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
            import { MODEL_IDLE_TIMEOUT_MS } from "./foundation/model-timeouts";
            import { STREAM_IDLE_TIMEOUT_MS } from "./inference-engine/tool-loop";
            import { createPiSessionResources } from "./pi-engine/resources";
            const { settingsManager } = await createPiSessionResources({
              cwd: process.cwd(),
              root: process.cwd(),
              instructions: { systemPrompt: [], globalAgentsFile: null, skills: { dir: process.cwd(), enabled: [] } },
            });
            console.log(JSON.stringify({
              idle: MODEL_IDLE_TIMEOUT_MS,
              stream: STREAM_IDLE_TIMEOUT_MS,
              pi: settingsManager.getHttpIdleTimeoutMs(),
            }));
          `,
        ],
        {
          cwd: join(import.meta.dir, ".."),
          env: { ...process.env, RIKKAHUB_MODEL_IDLE_TIMEOUT_MS: envValue },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) throw new Error(`probe failed (${exitCode}): ${stderr}`);
      return JSON.parse(stdout.trim()) as { idle: number; stream: number; pi: number };
    };

    expect(await probe("1800000")).toEqual({ idle: 1_800_000, stream: 1_800_000, pi: 1_800_000 });
    expect(await probe("disabled")).toEqual({ idle: 0, stream: 0, pi: 0 });
  });
});
