// model-providers/usage/catalog-quota-contract.test.ts — 编译期与架构级单测门禁：
// 1. 全部 22 家预置目录项均声明合法 quotaStrategy；
// 2. 窗口探针零 placeholder，且 USAGE_PROBE_META_LIST 与 USAGE_WINDOW_PROBES 1:1 对齐；
// 3. OAuth 订阅项只能是 oauth-window（且对应探针匹配登录态）或白名单内 openai-chatgpt；
// 4. amount / window / hybrid 项绑定的探针真实存在且对出厂 baseUrl 命中；
// 5. 所有带 balanceOption 的预置项，其 resultPath 通过 isJsonExprValid 语法校验。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../../foundation/types";
import { isJsonExprValid } from "../../foundation/json-expression";
import {
  ANTHROPIC_PROVIDER_ID,
  OPENAI_PROVIDER_ID,
  PROVIDER_CATALOG,
  STEPFUN_PROVIDER_ID,
  type ProviderCatalogEntry,
  type ProviderProtocolKind,
} from "../catalog";
import { DEFAULT_BASE_URLS } from "../base-urls";
import { endpointFor } from "../checks";
import { resolveModelsEndpoint } from "../models-endpoint";
import {
  isUpstreamUnexposedFor,
  resolveFirstPartyBalanceProbeId,
  resolveUsageCapability,
  USAGE_PROBE_META_LIST,
} from "./probe-meta";
import { USAGE_WINDOW_PROBES } from "./registry";
import { FIRST_PARTY_BALANCE_PROBES } from "./probes/first-party-balance";

const OAUTH_UNEXPOSED_ALLOWLIST = new Set(["openai-chatgpt"]);
// 已知个别厂商的特定格式镜像对应独立的无查账接口订阅通道（阶跃星辰 claude=/step_plan 为 Step Plan 订阅，官方无查账口）。
const FORMAT_VARIANT_UNEXPOSED_ALLOWLIST = new Set([`${STEPFUN_PROVIDER_ID}:claude`]);

function providerFromEntry(entry: ProviderCatalogEntry): Provider {
  return {
    id: entry.id,
    presetId: entry.id,
    type: entry.type,
    enabled: true,
    name: entry.name,
    builtIn: true,
    shortDescription: entry.shortDescription,
    description: entry.description ?? "",
    apiKey: entry.authMode === "oauth" ? "" : "sk-test-key",
    baseUrl: entry.baseUrl,
    ...(entry.authMode ? { authMode: entry.authMode } : {}),
    ...(entry.oauthFlow
      ? {
          oauthFlow: entry.oauthFlow,
          oauth: {
            flow: entry.oauthFlow,
            credential: { access: "tok", refresh: "ref", expires: Date.now() + 3_600_000 },
            signedInAt: 1_700_000_000_000,
          },
        }
      : {}),
    models: [],
    balanceOption: entry.balanceOption
      ? { ...entry.balanceOption }
      : { enabled: false, apiPath: "/credits", resultPath: "data.total_usage" },
  } as unknown as Provider;
}

describe("PROVIDER_CATALOG 额度契约门禁", () => {
  test("全部 22 家预置项均声明了合法 quotaStrategy", () => {
    expect(PROVIDER_CATALOG.length).toBe(22);
    for (const entry of PROVIDER_CATALOG) {
      expect(entry.quotaStrategy).toBeDefined();
      expect(typeof entry.quotaStrategy.kind).toBe("string");
    }
  });

  test("窗口探针注册表零 placeholder，且与元数据表严格 1:1 同序", () => {
    expect(USAGE_WINDOW_PROBES.map((p) => p.meta.id)).toEqual(USAGE_PROBE_META_LIST.map((m) => m.id));
    for (const meta of USAGE_PROBE_META_LIST) {
      expect("placeholder" in meta).toBe(false);
    }
  });

  test("OAuth 订阅项均已确定性绑定真实窗口探针或显式白名单 upstream-unexposed", () => {
    const oauthEntries = PROVIDER_CATALOG.filter((entry) => entry.tier === "oauth");
    expect(oauthEntries.length).toBe(6);
    for (const entry of oauthEntries) {
      const sample = providerFromEntry(entry);
      const cap = resolveUsageCapability(sample);
      expect(cap.advancedProfile).toBe("none");
      const strategy = entry.quotaStrategy;
      if (strategy.kind === "upstream-unexposed") {
        expect(OAUTH_UNEXPOSED_ALLOWLIST.has(entry.oauthFlow ?? "")).toBe(true);
        expect(isUpstreamUnexposedFor(sample)).toBe(true);
        expect(cap.autoWindowProbe).toBeNull();
      } else {
        expect(strategy.kind).toBe("oauth-window");
        if (strategy.kind !== "oauth-window") continue;
        const probeId = strategy.probeId;
        const probe = USAGE_WINDOW_PROBES.find((p) => p.meta.id === probeId);
        expect(probe).toBeDefined();
        expect(probe!.matches(sample)).toBe(true);
        expect(cap.routeKind).toBe("oauth-window");
      }
    }
  });

  test("所有 amount / window / hybrid / relay-auto / upstream-unexposed 预置项出厂地址路由 100% 吻合", () => {
    for (const entry of PROVIDER_CATALOG) {
      if (entry.tier === "oauth") continue;
      const sample = providerFromEntry(entry);
      const cap = resolveUsageCapability(sample);
      const strategy = entry.quotaStrategy;
      switch (strategy.kind) {
        case "amount": {
          const probe = FIRST_PARTY_BALANCE_PROBES[strategy.probeId];
          expect(probe).toBeDefined();
          expect(resolveFirstPartyBalanceProbeId(sample)).toBe(strategy.probeId);
          expect(probe.matches(sample)).toBe(true);
          expect(cap.routeKind).toBe("first-party");
          break;
        }
        case "window": {
          const probeId = strategy.probeId;
          const probe = USAGE_WINDOW_PROBES.find((p) => p.meta.id === probeId);
          expect(probe).toBeDefined();
          expect(probe!.matches(sample)).toBe(true);
          expect(cap.routeKind).toBe("first-party");
          if (strategy.requiresCredentials) {
            expect(cap.autoQueryable).toBe(false);
          } else {
            expect(cap.autoQueryable).toBe(true);
          }
          break;
        }
        case "hybrid": {
          const windowProbeId = strategy.windowProbeId;
          const winProbe = USAGE_WINDOW_PROBES.find((p) => p.meta.id === windowProbeId);
          const balProbe = FIRST_PARTY_BALANCE_PROBES[strategy.balanceProbeId];
          expect(winProbe).toBeDefined();
          expect(balProbe).toBeDefined();
          expect(winProbe!.matches(sample)).toBe(true);
          expect(balProbe.matches(sample)).toBe(true);
          expect(cap.routeKind).toBe("first-party");
          break;
        }
        case "relay-auto": {
          expect(cap.routeKind).toBe("relay-auto");
          expect(cap.autoQueryable).toBe(true);
          break;
        }
        case "upstream-unexposed": {
          expect(isUpstreamUnexposedFor(sample)).toBe(true);
          expect(cap.routeKind).toBe("upstream-unexposed");
          expect(cap.autoQueryable).toBe(false);
          expect(cap.advancedProfile).toBe("none");
          break;
        }
      }
    }
  });

  test("所有带 balanceOption 预置模板的 resultPath 均通过 DSL 语法校验", () => {
    for (const entry of PROVIDER_CATALOG) {
      if (!entry.balanceOption) continue;
      expect(isJsonExprValid(entry.balanceOption.resultPath)).toBe(true);
    }
  });

  test("多协议全生命周期门禁：每家预置项在全部 formatBases / autoHealBaseUrls 与多开副本下，推理/模型/额度三面 100% 一致", () => {
    const GEMINI_PROVIDER_ID = "6ab18148-c138-4394-a46f-1cd8c8ceaa6d";
    const big3Ids = new Set([OPENAI_PROVIDER_ID, ANTHROPIC_PROVIDER_ID, GEMINI_PROVIDER_ID]);
    const big3Hosts = new Set(Object.values(DEFAULT_BASE_URLS).map((u) => new URL(u).hostname));
    const knownUnexposedAnthropicModels = new Set([
      "https://api.moonshot.cn/anthropic/v1/models",
      "https://api.moonshot.ai/anthropic/v1/models",
      "https://dashscope.aliyuncs.com/apps/anthropic/v1/models",
      "https://dashscope-intl.aliyuncs.com/apps/anthropic/v1/models",
      "https://api.xiaomimimo.com/anthropic/v1/models",
      "https://token-plan-cn.xiaomimimo.com/anthropic/v1/models",
    ]);

    for (const entry of PROVIDER_CATALOG) {
      // ① 目录 URL 卫生校验：全部 HTTPS、无尾斜杠、formatBases 不与出厂 baseUrl 自相矛盾、非御三家不指向御三家默认域。
      const allUrls = [
        entry.baseUrl,
        ...Object.values(entry.formatBases ?? {}),
        ...(entry.autoHealBaseUrls ?? []),
        ...(entry.legacyBaseUrls ?? []),
      ].filter((u): u is string => typeof u === "string");

      for (const rawUrl of allUrls) {
        expect(rawUrl.endsWith("/")).toBe(false);
        const parsed = new URL(rawUrl);
        expect(parsed.protocol).toBe("https:");
        if (entry.tier !== "oauth" && !big3Ids.has(entry.id)) {
          expect(big3Hosts.has(parsed.hostname)).toBe(false);
        }
      }
      if (entry.formatBases?.[entry.type]) {
        expect(entry.formatBases[entry.type]).toBe(entry.baseUrl);
      }

      if (entry.tier === "oauth") continue;

      // ② 构造全部官方协议变体（出厂 + 全部 formatBases + 迁域旧地址），并叠加多开副本逐一验证三面一致。
      const variants: Array<{ kind: ProviderProtocolKind; baseUrl: string; label: string }> = [
        { kind: entry.type, baseUrl: entry.baseUrl, label: "factory" },
        ...Object.entries(entry.formatBases ?? {}).map(([kind, baseUrl]) => ({
          kind: kind as ProviderProtocolKind,
          baseUrl: baseUrl!,
          label: `formatBases.${kind}`,
        })),
        ...(entry.autoHealBaseUrls ?? []).map((baseUrl, i) => ({
          kind: entry.type,
          baseUrl,
          label: `autoHeal[${i}]`,
        })),
      ];

      for (const variant of variants) {
        const samples = [
          { ...providerFromEntry(entry), type: variant.kind, baseUrl: variant.baseUrl },
          {
            ...providerFromEntry(entry),
            id: `dup-${entry.id}`,
            presetId: entry.id,
            type: variant.kind,
            baseUrl: variant.baseUrl,
          },
        ] as unknown as Provider[];

        for (const sample of samples) {
          // 推理端点与模型列表端点合法、无 /v1/v1 双重路径、不落已知 404 的 /anthropic/v1/models。
          const chatUrl = endpointFor(sample);
          const modelsResolved = resolveModelsEndpoint(sample.type, sample.baseUrl);
          expect(new URL(chatUrl).protocol).toBe("https:");
          expect(new URL(modelsResolved.endpoint).protocol).toBe("https:");
          expect(chatUrl.includes("/v1/v1/")).toBe(false);
          expect(modelsResolved.endpoint.includes("/v1/v1/")).toBe(false);
          expect(knownUnexposedAnthropicModels.has(modelsResolved.endpoint)).toBe(false);

          // 额度策略在切换任意官方协议格式与多开副本后不得漂移或退化（显式白名单内的无查账订阅通道除外）。
          const cap = resolveUsageCapability(sample);
          const strategy = entry.quotaStrategy;
          if (FORMAT_VARIANT_UNEXPOSED_ALLOWLIST.has(`${entry.id}:${variant.kind}`)) {
            expect(isUpstreamUnexposedFor(sample)).toBe(true);
            expect(cap.routeKind).toBe("upstream-unexposed");
          } else if (strategy.kind === "amount") {
            expect(resolveFirstPartyBalanceProbeId(sample)).toBe(strategy.probeId);
            expect(cap.routeKind).toBe("first-party");
          } else if (strategy.kind === "window") {
            const probe = USAGE_WINDOW_PROBES.find((p) => p.meta.id === strategy.probeId);
            expect(probe?.matches(sample)).toBe(true);
            expect(cap.routeKind).toBe("first-party");
          } else if (strategy.kind === "hybrid") {
            const winProbe = USAGE_WINDOW_PROBES.find((p) => p.meta.id === strategy.windowProbeId);
            const balProbe = FIRST_PARTY_BALANCE_PROBES[strategy.balanceProbeId];
            expect(winProbe?.matches(sample)).toBe(true);
            expect(balProbe.matches(sample)).toBe(true);
            expect(cap.routeKind).toBe("first-party");
          } else if (strategy.kind === "relay-auto") {
            expect(cap.routeKind).toBe("relay-auto");
          } else if (strategy.kind === "upstream-unexposed") {
            expect(isUpstreamUnexposedFor(sample)).toBe(true);
            expect(cap.routeKind).toBe("upstream-unexposed");
          }
        }
      }
    }
  });
});
