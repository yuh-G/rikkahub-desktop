// app/tests/usage-option.test.ts — 供应商额度自动识别前端辅助与能力预解析行为锁：
// usageOptionOf 缺省与 mode 读写、isReadyForAutoQuota 门控、resetDurationParts 倒计时拆解、
// resolveUsageCapability 高级设置分层（none / volcengine / zhipu / openrouter / configurable）。

import { describe, expect, test } from "bun:test";
import type { ProviderProfile } from "~/types";
import {
  isReadyForAutoQuota,
  modelListEndpointPreview,
  normalizeKindPatch,
  resetDurationParts,
  usageOptionOf,
  windowRemainingPercent,
} from "~/components/settings/providers/common";
import { resolveUsageCapability } from "~/services/usage-api";

const profile = (usageOption: unknown, extra: Partial<ProviderProfile> = {}): ProviderProfile =>
  ({
    id: "p",
    enabled: true,
    name: "测试",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    usageOption,
    ...extra,
  }) as unknown as ProviderProfile;

describe("usageOptionOf — 安全视图", () => {
  test("缺省/未配置 = 启用 + 自动模式 + 空凭据", () => {
    expect(usageOptionOf(profile(undefined))).toEqual({ enabled: true, adapter: "", credentials: {} });
    expect(usageOptionOf(profile(null))).toEqual({ enabled: true, adapter: "", credentials: {} });
    expect(usageOptionOf(profile("junk"))).toEqual({ enabled: true, adapter: "", credentials: {} });
  });

  test("mode / enabled / adapter / credentials 原样读出，非对象 credentials 回落空", () => {
    expect(
      usageOptionOf(
        profile({
          mode: "custom",
          enabled: false,
          adapter: "zhipu-coding-plan-team",
          credentials: { zhipu_organization_id: "org" },
        }),
      ),
    ).toEqual({
      mode: "custom",
      enabled: false,
      adapter: "zhipu-coding-plan-team",
      credentials: { zhipu_organization_id: "org" },
    });
    expect(usageOptionOf(profile({ credentials: ["bad"] } as unknown)).credentials).toEqual({});
  });
});

describe("resetDurationParts — 重置倒计时拆解", () => {
  const now = 1_700_000_000_000;
  test("按剩余时长拆为天/时/分；过期与无值返回 null", () => {
    expect(resetDurationParts(now + 3 * 86_400_000 + 5 * 3_600_000, now)).toEqual({ days: 3, hours: 5, minutes: 0 });
    expect(resetDurationParts(now + 5 * 3_600_000 + 12 * 60_000, now)).toEqual({ days: 0, hours: 5, minutes: 12 });
    expect(resetDurationParts(now + 7 * 60_000, now)).toEqual({ days: 0, hours: 0, minutes: 7 });
    expect(resetDurationParts(now - 1, now)).toBeNull();
    expect(resetDurationParts(undefined, now)).toBeNull();
    expect(resetDurationParts(Number.NaN, now)).toBeNull();
  });
});

describe("windowRemainingPercent & modelListEndpointPreview", () => {
  test("剩余百分比按四舍五入后互补，防边界偏差", () => {
    expect(windowRemainingPercent(0)).toBe(100);
    expect(windowRemainingPercent(13)).toBe(87);
    expect(windowRemainingPercent(20.4)).toBe(80);
    expect(windowRemainingPercent(20.6)).toBe(79);
    expect(windowRemainingPercent(100)).toBe(0);
    expect(windowRemainingPercent(-5)).toBe(100);
    expect(windowRemainingPercent(105)).toBe(0);
    expect(windowRemainingPercent(Number.NaN)).toBe(0);
  });

  test("Anthropic 兼容镜像预览与后端真实请求 URL 一致", () => {
    expect(
      modelListEndpointPreview(
        profile(undefined, { type: "claude", baseUrl: "https://api.moonshot.cn/anthropic" }),
      ),
    ).toBe("https://api.moonshot.cn/v1/models");
    expect(
      modelListEndpointPreview(
        profile(undefined, { type: "claude", baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic" }),
      ),
    ).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/models");
    expect(
      modelListEndpointPreview(
        profile(undefined, { type: "claude", baseUrl: "https://api.anthropic.com/v1" }),
      ),
    ).toBe("https://api.anthropic.com/v1/models");
  });

  test("多开副本切换 API 格式按 presetId 留在自家地址族，绝不跳去御三家", () => {
    const moonshotDup = profile(undefined, {
      id: "dup-moonshot-random",
      presetId: "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3",
      type: "openai",
      baseUrl: "https://api.moonshot.cn/v1",
    });
    const toClaude = normalizeKindPatch(moonshotDup, "claude");
    expect(toClaude.baseUrl).toBe("https://api.moonshot.cn/anthropic");
    expect(normalizeKindPatch(toClaude, "openai").baseUrl).toBe("https://api.moonshot.cn/v1");
  });
});

describe("resolveUsageCapability & isReadyForAutoQuota — 前端能力与自动触发门控", () => {
  test("火山引擎未填 AK/SK 时 autoQueryable=false，填齐后自动转 true 并匹配 volcengine 分层", () => {
    const emptyVolc = profile(undefined, {
      id: "3dfd6f9b-f9d9-417f-80c1-ff8d77184191",
      type: "openai",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: "ark-key",
    });
    const capEmpty = resolveUsageCapability(emptyVolc);
    expect(capEmpty.advancedProfile).toBe("volcengine");
    expect(capEmpty.autoQueryable).toBe(false);
    expect(isReadyForAutoQuota(emptyVolc, capEmpty)).toBe(false);

    const readyVolc = profile(
      { credentials: { volcengine_access_key_id: "ak", volcengine_secret_access_key: "sk" } },
      {
        id: "3dfd6f9b-f9d9-417f-80c1-ff8d77184191",
        type: "openai",
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: "ark-key",
      },
    );
    const capReady = resolveUsageCapability(readyVolc);
    expect(capReady.autoQueryable).toBe(true);
    expect(isReadyForAutoQuota(readyVolc, capReady)).toBe(true);
  });

  test("OAuth 订阅高级设置零配置项，仅已登录且非 openai-chatgpt 时自动查询", () => {
    const claudeSignedIn = profile(undefined, {
      id: "d4f86913-80d5-45e4-84ea-3e652ac63cda",
      type: "claude",
      authMode: "oauth",
      oauthStatus: { flow: "anthropic", signedIn: true, signedInAt: 1 },
    });
    const capClaude = resolveUsageCapability(claudeSignedIn);
    expect(capClaude.balanceAxisSupported).toBe(false);
    expect(capClaude.advancedProfile).toBe("none");
    expect(capClaude.activeWindowProbe?.id).toBe("claude-oauth-usage");
    expect(isReadyForAutoQuota(claudeSignedIn, capClaude)).toBe(true);

    const chatgptDirect = profile(undefined, {
      id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
      type: "openai",
      authMode: "oauth",
      oauthStatus: { flow: "openai-chatgpt", signedIn: true, signedInAt: 1 },
    });
    const capDirect = resolveUsageCapability(chatgptDirect);
    expect(capDirect.routeKind).toBe("upstream-unexposed");
    expect(capDirect.advancedProfile).toBe("none");
    expect(isReadyForAutoQuota(chatgptDirect, capDirect)).toBe(false);
  });

  test("官方无接口大厂原域名零配置项；改填公网中转站 URL 后自动进入 configurable + relay-auto", () => {
    const officialOpenAi = profile(undefined, {
      id: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-real",
    });
    const capOfficial = resolveUsageCapability(officialOpenAi);
    expect(capOfficial.advancedProfile).toBe("none");
    expect(capOfficial.routeKind).toBe("upstream-unexposed");
    expect(isReadyForAutoQuota(officialOpenAi, capOfficial)).toBe(false);

    const relayOpenAi = profile(undefined, {
      id: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e",
      type: "claude",
      baseUrl: "https://my-relay.example.org/v1",
      apiKey: "sk-relay",
    });
    const capRelay = resolveUsageCapability(relayOpenAi);
    expect(capRelay.advancedProfile).toBe("configurable");
    expect(capRelay.routeKind).toBe("relay-auto");
    expect(isReadyForAutoQuota(relayOpenAi, capRelay)).toBe(true);
  });
});
