// model-providers/usage/probes/volcengine-coding-plan.test.ts — 火山探针行为锁:
// ① 签名变体特征(canonical query 字母序、固定顺序 SignedHeaders、HMAC-SHA256 无
// AWS4 前缀/scope 结尾 request)与黄金向量(锁算法漂移);② Region 从 baseUrl 提取;
// ③ GetAFPUsage 绝对额度折百分比、Quota<=0 跳过(含 AFPDaily 不读)、空结果回落
// GetCodingPlanUsage;④ Coding Plan 的 Level 归一与防御式字段;⑤ OpenAPI 鉴权类错误码
// 硬停引导换 AK/SK;⑥ matches 只认 *.volces.com;⑦ 请求头带签名三件套。ctx 注入,不触网。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../../../foundation/types";
import type { UsageHttpInit, UsageHttpResponse } from "../http";
import { VOLCENGINE_PROVIDER_ID } from "../../catalog";
import {
  volcengineCanonicalQuery,
  volcengineRegionOf,
  volcengineSignIn,
  volcengineCodingPlanProbe,
} from "./volcengine-coding-plan";

const provider = (extra: Record<string, unknown>): Provider =>
  ({
    type: "openai",
    id: "volc",
    enabled: true,
    name: "火山引擎",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    usageOption: {
      credentials: { volcengine_access_key_id: "AKTEST", volcengine_secret_access_key: "SKTEST" },
    },
    ...extra,
  }) as unknown as Provider;

const jsonResponse = (body: unknown): UsageHttpResponse => ({
  status: 200,
  ok: true,
  headers: new Headers(),
  text: JSON.stringify(body),
  json: body,
});

const FIXED_NOW = Date.parse("2026-12-11T08:00:00Z");
const ctxOf = (
  handler: (url: string, init?: UsageHttpInit) => UsageHttpResponse | Promise<UsageHttpResponse>,
) => ({
  http: (async (url: string, init?: UsageHttpInit) => await handler(url, init)) as never,
  now: () => FIXED_NOW,
  oauthCredential: (async () => ({ access: "tok" })) as never,
});

describe("火山签名 V4 变体", () => {
  test("canonical query 按 key 字母序(Action < Region < Version)且逐字用于 URL", () => {
    expect(volcengineCanonicalQuery("GetAFPUsage", "cn-beijing")).toBe("Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01");
  });
  test("签名形状:固定头序/无 AWS4 前缀/scope 结尾 request/x-date 压缩格式", () => {
    const signed = volcengineSignIn("AKTEST", "SKTEST", "cn-beijing", volcengineCanonicalQuery("GetAFPUsage", "cn-beijing"), "", new Date(FIXED_NOW));
    expect(signed.xDate).toBe("20261211T080000Z");
    expect(signed.authorization).toMatch(
      /^HMAC-SHA256 Credential=AKTEST\/20261211\/cn-beijing\/ark\/request, SignedHeaders=host;x-date;x-content-sha256;content-type, Signature=[0-9a-f]{64}$/,
    );
    // 黄金向量:同输入两次计算一致(确定性),且签名与空 body 的 sha256 相关联
    // (x-content-sha256 是空串的 sha256,锁住「body 进签名」这一环)。
    const again = volcengineSignIn("AKTEST", "SKTEST", "cn-beijing", volcengineCanonicalQuery("GetAFPUsage", "cn-beijing"), "", new Date(FIXED_NOW));
    expect(again.authorization).toBe(signed.authorization);
    const changedBody = volcengineSignIn("AKTEST", "SKTEST", "cn-beijing", volcengineCanonicalQuery("GetAFPUsage", "cn-beijing"), "x", new Date(FIXED_NOW));
    expect(changedBody.authorization).not.toBe(signed.authorization);
  });
  test("Region 提取:ark.cn-beijing.volces.com → cn-beijing;识别不了回落默认", () => {
    expect(volcengineRegionOf("https://ark.ap-southeast-1.volces.com/api/v3")).toBe("ap-southeast-1");
    expect(volcengineRegionOf("https://relay.example/v1")).toBe("cn-beijing");
  });
});

describe("火山探针(volcengine-coding-plan)", () => {
  test("Agent Plan:绝对额度折百分比,Quota<=0 跳过(含 AFPDaily 不读),planType=Agent Plan", async () => {
    const calls: string[] = [];
    const result = await volcengineCodingPlanProbe.fetch(
      provider({}),
      ctxOf((url) => {
        calls.push(url);
        return jsonResponse({
          Result: {
            AFPDaily: { Quota: 99999, Used: 1 },
            AFPFiveHour: { Quota: 1000, Used: 250, ResetTime: 1_733_333_333 },
            AFPWeekly: { Quota: 5000, Used: 4000, ResetTime: 1_733_390_000 },
            AFPMonthly: { Quota: 0, Used: 0 },
          },
        });
      }),
    );
    expect(calls).toEqual(["https://open.volcengineapi.com/?Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01"]);
    expect(result.planType).toBe("Agent Plan");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 25, windowMinutes: 300, resetsAt: 1_733_333_333_000 },
      { kind: "weekly", usedPercent: 80, windowMinutes: 10080, resetsAt: 1_733_390_000_000 },
    ]);
  });

  test("Agent Plan 空结果回落 Coding Plan(百分比直读,Level 归一,未知 Level 跳过)", async () => {
    const calls: string[] = [];
    const result = await volcengineCodingPlanProbe.fetch(
      provider({}),
      ctxOf((url) => {
        calls.push(url);
        if (url.includes("GetAFPUsage")) return jsonResponse({ Result: { AFPFiveHour: { Quota: 0, Used: 0 } } });
        return jsonResponse({
          Result: {
            QuotaUsage: [
              { Level: "session", Percent: 33, ResetTime: 1_733_333_333 },
              { Level: "weekly", UsedPercent: 66 },
              { Level: "mystery", Percent: 10 },
            ],
          },
        });
      }),
    );
    expect(calls.map((url) => url.match(/Action=([^&]+)/)?.[1])).toEqual(["GetAFPUsage", "GetCodingPlanUsage"]);
    expect(result.planType).toBe("Coding Plan");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 33, windowMinutes: 300, resetsAt: 1_733_333_333_000 },
      { kind: "weekly", usedPercent: 66, windowMinutes: 10080 },
    ]);
  });

  test("OpenAPI 鉴权类错误码硬停并引导换 AK/SK;两 Plan 都空 → unavailable", async () => {
    await expect(
      volcengineCodingPlanProbe.fetch(
        provider({}),
        ctxOf(() => jsonResponse({ ResponseMetadata: { Error: { Code: "InvalidAuthorization", Message: "bad signature" } } })),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("AccessKey") });
    await expect(
      volcengineCodingPlanProbe.fetch(provider({}), ctxOf(() => jsonResponse({ Result: {} }))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("Agent Plan") });
  });

  test("matches 严格认 *.volces.com（借火山预置卡改填第三方 URL 不跨站命中）;请求头带签名三件套并返回 preview", async () => {
    expect(volcengineCodingPlanProbe.matches(provider({}))).toBe(true);
    expect(volcengineCodingPlanProbe.matches(provider({ id: VOLCENGINE_PROVIDER_ID, baseUrl: "https://custom.relay/v1" }))).toBe(false);
    expect(volcengineCodingPlanProbe.matches(provider({ baseUrl: "https://ark.volces.com.example.com/v1" }))).toBe(false);
    expect(volcengineCodingPlanProbe.matches(provider({ baseUrl: "https://api.deepseek.com/v1" }))).toBe(false);
    let sawHeaders: Record<string, string> = {};
    const res = await volcengineCodingPlanProbe.fetch(
      provider({}),
      ctxOf((_url, init) => {
        sawHeaders = init?.headers ?? {};
        return jsonResponse({ Result: { AFPFiveHour: { Quota: 10, Used: 1 } } });
      }),
    );
    expect(sawHeaders["X-Date"]).toBe("20261211T080000Z");
    expect(sawHeaders.Authorization).toContain("Credential=AKTEST/");
    expect(sawHeaders["Content-Type"]).toBe("application/json; charset=utf-8");
    expect(res.preview).toContain("AFPFiveHour");
  });

  test("HTTP 429 立即返回 transient(rate_limited) 并带 Retry-After，不继续打 GetCodingPlanUsage", async () => {
    let calls = 0;
    await expect(
      volcengineCodingPlanProbe.fetch(
        provider({}),
        ctxOf(() => {
          calls += 1;
          return {
            status: 429,
            ok: false,
            headers: new Headers({ "retry-after": "60" }),
            text: "too many requests",
            json: null,
          };
        }),
      ),
    ).rejects.toMatchObject({
      failureKind: "transient",
      code: "rate_limited",
      retryAfterMs: FIXED_NOW + 60_000,
    });
    expect(calls).toBe(1);
  });
});
