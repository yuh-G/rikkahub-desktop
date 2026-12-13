// model-providers/usage/probes/relay-auto-probe.test.ts — 同源第三方中转站静默瀑布流嗅探行为锁。
// 覆盖：NewAPI 系统令牌直查 /api/user/self、NewAPI /api/usage/token/（user_quota / 限额 / unlimited_token）、
// Sub2API /v1/usage（窗口 % 与金额自动区分）、经典 OneAPI（拦截 1 亿假占位 + 正常 90 天核算）、
// 协议指纹缓存复用与失效、以及 suppressFailureLog 不污染统计日志。

import { afterEach, describe, expect, test } from "bun:test";
import type { Provider } from "../../../foundation/types";
import { usageFetchJsonIn, type UsageHttpInit, type UsageHttpResponse } from "../http";
import { invalidateRelayProtocolCache, relayAutoProbe } from "./relay-auto-probe";

const provider = (extra: Record<string, unknown> = {}): Provider =>
  ({
    type: "openai",
    id: "relay-1",
    enabled: true,
    name: "中转站",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "sk-relay-key",
    baseUrl: "https://relay-a.example.org/v1",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...extra,
  }) as unknown as Provider;

const jsonResponse = (body: unknown, status = 200): UsageHttpResponse => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text,
    json: status >= 200 && status < 300 ? body : null,
  };
};

const FIXED_NOW = 1_733_333_333_000;
const ctxOf = (
  handler: (url: string, init?: UsageHttpInit) => UsageHttpResponse | Promise<UsageHttpResponse>,
  force = false,
) => ({
  http: (async (url: string, init?: UsageHttpInit) => await handler(url, init)) as never,
  now: () => FIXED_NOW,
  oauthCredential: (async () => ({ access: "tok" })) as never,
  force,
});

afterEach(() => {
  invalidateRelayProtocolCache();
});

describe("relayAutoProbe — 同源第三方中转站静默嗅探", () => {
  test("NewAPI 系统访问令牌已填齐 → 直查 /api/user/self 账户钱包", async () => {
    let sawUrl = "";
    let sawUser = "";
    const res = await relayAutoProbe.fetch(
      provider({
        usageOption: { credentials: { newapi_access_token: "sys-tok", newapi_user_id: "42" } },
      }),
      ctxOf((url, init) => {
        sawUrl = url;
        sawUser = init?.headers?.["New-Api-User"] ?? "";
        return jsonResponse({ success: true, data: { quota: 25_000_000, used_quota: 5_000_000 } });
      }),
    );
    expect(sawUrl).toBe("https://relay-a.example.org/api/user/self");
    expect(sawUser).toBe("42");
    expect(res.detectedProtocol).toBe("newapi");
    expect(res.amounts).toEqual([{ kind: "currency", balance: 50, spent: 10, labelKey: "wallet" }]);
  });

  test("NewAPI 推理 Key /api/usage/token/: 识别 user_quota、有限额令牌、以及 unlimited_token 结构化提示", async () => {
    const withWallet = await relayAutoProbe.fetch(
      provider({ baseUrl: "https://newapi-1.example.org/v1", type: "claude" }),
      ctxOf((url, init) => {
        expect(url).toBe("https://newapi-1.example.org/api/usage/token/");
        expect(init?.headers?.Authorization).toBe("Bearer sk-relay-key");
        return jsonResponse({
          code: true,
          data: { unlimited_quota: true, user_quota: { total_available: 40_000_000, total_used: 10_000_000 } },
        });
      }),
    );
    expect(withWallet.detectedProtocol).toBe("newapi");
    expect(withWallet.amounts).toEqual([{ kind: "currency", balance: 80, spent: 20, labelKey: "wallet" }]);

    const capped = await relayAutoProbe.fetch(
      provider({ baseUrl: "https://newapi-2.example.org/v1" }),
      ctxOf(() =>
        jsonResponse({
          code: true,
          data: { unlimited_quota: false, total_available: 15_000_000, total_used: 5_000_000, total_granted: 20_000_000 },
        }),
      ),
    );
    expect(capped.amounts).toEqual([
      { kind: "currency", balance: 30, spent: 10, spendLimit: 40, usedPercent: 25, labelKey: "token_quota" },
    ]);

    await expect(
      relayAutoProbe.fetch(
        provider({ baseUrl: "https://newapi-3.example.org/v1" }),
        ctxOf(() => jsonResponse({ code: true, data: { unlimited_quota: true, total_available: 0 } })),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable", code: "unlimited_token" });
  });

  test("Sub2API /v1/usage: 自动识别百分比窗口与余额形态", async () => {
    const calls: string[] = [];
    const res = await relayAutoProbe.fetch(
      provider({ baseUrl: "https://sub2api.example.org/v1" }),
      ctxOf((url) => {
        calls.push(url);
        if (url.endsWith("/api/usage/token/")) return jsonResponse("not found", 404);
        return jsonResponse({
          planName: "Pro",
          windows: [{ kind: "5h", usedPercent: 32, resetsAt: FIXED_NOW + 3_600_000 }],
          remaining: 18.5,
          currency: "USD",
        });
      }),
    );
    expect(calls).toEqual(["https://sub2api.example.org/api/usage/token/", "https://sub2api.example.org/v1/usage"]);
    expect(res.detectedProtocol).toBe("sub2api");
    expect(res.planType).toBe("Pro");
    expect(res.windows).toEqual([{ kind: "session", usedPercent: 32, windowMinutes: 300, resetsAt: FIXED_NOW + 3_600_000 }]);
    expect(res.amounts).toEqual([{ kind: "currency", balance: 18.5, currencyCode: "USD", labelKey: "wallet" }]);

    // 协议指纹已缓存：第二次刷新直接打 /v1/usage，不再重发 /api/usage/token/ 404！
    calls.length = 0;
    await relayAutoProbe.fetch(
      provider({ baseUrl: "https://sub2api.example.org/v1" }),
      ctxOf((url) => {
        calls.push(url);
        return jsonResponse({ remaining: 18.5, currency: "USD" });
      }),
    );
    expect(calls).toEqual(["https://sub2api.example.org/v1/usage"]);
  });

  test("经典 OneAPI Billing: 严格拦截 >= 1_000_000 假无限额占位；正常限额计算 90 天净余额", async () => {
    // 1 亿假占位直接视为未命中 → not_supported
    await expect(
      relayAutoProbe.fetch(
        provider({ baseUrl: "https://fake-unlimited.example.org/v1" }),
        ctxOf((url) => {
          if (url.endsWith("/dashboard/billing/subscription")) {
            return jsonResponse({ hard_limit_usd: 100_000_000 });
          }
          return jsonResponse("not found", 404);
        }),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable", code: "not_supported" });

    // 正常限额 $20，90 天消耗 450 美分 ($4.50) → 余额 $15.50
    const res = await relayAutoProbe.fetch(
      provider({ baseUrl: "https://oneapi-ok.example.org/v1" }),
      ctxOf((url) => {
        if (url.endsWith("/dashboard/billing/subscription")) return jsonResponse({ hard_limit_usd: 20 });
        if (url.includes("/dashboard/billing/usage?")) return jsonResponse({ total_usage: 450 });
        return jsonResponse("not found", 404);
      }),
    );
    expect(res.detectedProtocol).toBe("oneapi");
    expect(res.amounts).toEqual([
      { kind: "currency", balance: 15.5, spent: 4.5, spendLimit: 20, usedPercent: 22.5, currencyCode: "USD", labelKey: "wallet" },
    ]);
  });

  test("本地/局域网/非 HTTPS 地址直接 not_supported 且 0 网络请求；none 缓存命中后后台跳过，force 可重探", async () => {
    let calls = 0;
    await expect(
      relayAutoProbe.fetch(
        provider({ baseUrl: "http://127.0.0.1:8080/v1" }),
        ctxOf(() => {
          calls += 1;
          return jsonResponse({});
        }),
      ),
    ).rejects.toMatchObject({ code: "not_supported" });
    expect(calls).toBe(0);

    // 全部 404 后写入 "none" 缓存
    const p = provider({ baseUrl: "https://none-site.example.org/v1" });
    await expect(
      relayAutoProbe.fetch(
        p,
        ctxOf(() => {
          calls += 1;
          return jsonResponse("404", 404);
        }),
      ),
    ).rejects.toMatchObject({ code: "not_supported" });
    expect(calls).toBe(3);

    // 后台刷新命中 none 缓存：0 请求
    await expect(
      relayAutoProbe.fetch(
        p,
        ctxOf(() => {
          calls += 1;
          return jsonResponse("404", 404);
        }, false),
      ),
    ).rejects.toMatchObject({ code: "not_supported" });
    expect(calls).toBe(3);

    // 失效后或 force:true 允许重新嗅探
    invalidateRelayProtocolCache(p.id);
    await expect(
      relayAutoProbe.fetch(
        p,
        ctxOf(() => {
          calls += 1;
          return jsonResponse("404", 404);
        }, false),
      ),
    ).rejects.toMatchObject({ code: "not_supported" });
    expect(calls).toBe(6);
  });

  test("usageFetchJsonIn suppressFailureLog: 404 试探未命中不写入统计日志，2xx 命中正常记录", async () => {
    const logged: Array<{ ok: boolean; status: number; url: string }> = [];
    const recordLog = ((entry: { ok: boolean; status: number; url: string }) => {
      logged.push({ ok: entry.ok, status: entry.status, url: entry.url });
    }) as never;
    const srv = Bun.serve({
      port: 0,
      fetch: (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/miss") return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    try {
      const p = provider({ baseUrl: `http://127.0.0.1:${srv.port}/v1` });
      const miss = await usageFetchJsonIn(p, `http://127.0.0.1:${srv.port}/miss`, { suppressFailureLog: true }, recordLog);
      expect(miss.status).toBe(404);
      expect(logged.length).toBe(0);

      const hit = await usageFetchJsonIn(p, `http://127.0.0.1:${srv.port}/hit`, { suppressFailureLog: true }, recordLog);
      expect(hit.ok).toBe(true);
      expect(logged.length).toBe(1);
      expect(logged[0]?.status).toBe(200);
    } finally {
      srv.stop(true);
    }
  });
});
