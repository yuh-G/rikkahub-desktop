// provider-base-urls.test.ts — API 格式切换 base 换算的行为锁（由 PROVIDER_CATALOG 动态驱动）。
// 核心锁的是三条用户可见不变量：
//   R1 往返不漂移：任意预置供应商在全部格式间反复切换，base 始终留在自家地址族（出厂+登记）；
//   R2 自定义不覆写：用户填过的地址（中转站/自建网关）在任何切换下一字节不动；
//   R3 多开副本同权：新建多开副本（随机 id + presetId）切格式与原始预置项 100% 等价，绝不漂移去御三家。

import { describe, expect, test } from "bun:test";
import {
  BUILTIN_BASE_URLS,
  DEFAULT_BASE_URLS,
  PROVIDER_FORMAT_BASES,
  baseUrlForKindSwitch,
} from "../model-providers/base-urls";
import {
  DEEPSEEK_PROVIDER_ID,
  MINIMAX_PROVIDER_ID,
  MIMO_PROVIDER_ID,
  MOONSHOT_PROVIDER_ID,
  OPENAI_PROVIDER_ID,
  PROVIDER_CATALOG,
} from "../model-providers/catalog";

const KINDS = ["openai", "claude", "google"] as const;
const NON_OAUTH_PRESETS = PROVIDER_CATALOG.filter((entry) => entry.tier !== "oauth");

// 每家供应商切换后允许出现的地址集合：出厂 + 全部登记格式。御三家供应商（出厂地址即
// 协议默认）额外放开全部协议默认——它们互切就是换用另一家官方协议服务。
function allowedAddresses(id: string): Set<string> {
  const set = new Set<string>();
  const builtin = BUILTIN_BASE_URLS[id];
  if (builtin) set.add(builtin);
  for (const v of Object.values(PROVIDER_FORMAT_BASES[id] ?? {})) if (v) set.add(v);
  if (!builtin || Object.values(DEFAULT_BASE_URLS).includes(builtin)) {
    for (const v of Object.values(DEFAULT_BASE_URLS)) set.add(v);
  }
  return set;
}

describe("baseUrlForKindSwitch — R1 往返不漂移（全目录动态覆盖）", () => {
  test("全部非订阅预置项（含多开副本），从出厂地址出发在全部格式间游走 6 轮，始终留在自家地址族", () => {
    expect(NON_OAUTH_PRESETS.length).toBeGreaterThanOrEqual(16);
    for (const entry of NON_OAUTH_PRESETS) {
      const allowed = allowedAddresses(entry.id);
      const targets = [entry.id, { id: `dup-${entry.id}`, presetId: entry.id }] as const;
      for (const target of targets) {
        let current = entry.baseUrl;
        for (let round = 0; round < 6; round++) {
          for (const kind of KINDS) {
            current = baseUrlForKindSwitch(target, current, kind);
            if (!allowed.has(current)) {
              throw new Error(
                `${entry.name} (${typeof target === "string" ? "主项" : "多开副本"}) 切到 ${kind} 后漂移到 ${current}（允许集合: ${[...allowed].join(", ")}）`,
              );
            }
          }
        }
        // 最后一轮以 google 结束，再切回出厂格式必回出厂地址（御三家各自对应协议默认）。
        const restored = baseUrlForKindSwitch(target, current, entry.type);
        expect(restored).toBe(entry.baseUrl);
      }
    }
  });

  test("①类镜像直达：DeepSeek / 月之暗面 / MiniMax / MIMO 官方双协议往返", () => {
    expect(baseUrlForKindSwitch(DEEPSEEK_PROVIDER_ID, "https://api.deepseek.com/v1", "claude")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(baseUrlForKindSwitch(DEEPSEEK_PROVIDER_ID, "https://api.deepseek.com/anthropic", "openai")).toBe(
      "https://api.deepseek.com/v1",
    );
    expect(
      baseUrlForKindSwitch({ id: "moonshot-copy-2", presetId: MOONSHOT_PROVIDER_ID }, "https://api.moonshot.cn/v1", "claude"),
    ).toBe("https://api.moonshot.cn/anthropic");
    expect(
      baseUrlForKindSwitch({ id: "moonshot-copy-2", presetId: MOONSHOT_PROVIDER_ID }, "https://api.moonshot.cn/anthropic", "openai"),
    ).toBe("https://api.moonshot.cn/v1");
    expect(baseUrlForKindSwitch(MINIMAX_PROVIDER_ID, "https://api.minimax.cn/anthropic/v1", "openai")).toBe(
      "https://api.minimax.cn/v1",
    );
    expect(baseUrlForKindSwitch(MINIMAX_PROVIDER_ID, "https://api.minimax.cn/v1", "claude")).toBe(
      "https://api.minimax.cn/anthropic/v1",
    );
    expect(baseUrlForKindSwitch(MIMO_PROVIDER_ID, "https://api.xiaomimimo.com/v1", "claude")).toBe(
      "https://api.xiaomimimo.com/anthropic",
    );
    expect(baseUrlForKindSwitch(MIMO_PROVIDER_ID, "https://api.xiaomimimo.com/anthropic", "openai")).toBe(
      "https://api.xiaomimimo.com/v1",
    );
  });

  test("②类同base：OpenRouter / xAI / Vercel / 钠API 切 claude 后 base 仍是自家出厂", () => {
    for (const id of [
      "d5734028-d39b-4d41-9841-fd648d65440e", // OpenRouter
      "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // xAI
      "386e0f29-8228-4512-affe-8fd8add82d88", // Vercel Gateway
      "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04", // 钠API
    ]) {
      const builtin = BUILTIN_BASE_URLS[id]!;
      for (const kind of KINDS) {
        expect(baseUrlForKindSwitch(id, builtin, kind)).toBe(builtin);
      }
    }
  });

  test("旧 bug 污染自愈：DeepSeek base 已被覆写成 anthropic 官方地址，切 claude 直达镜像，切 openai 回家", () => {
    expect(baseUrlForKindSwitch(DEEPSEEK_PROVIDER_ID, "https://api.anthropic.com/v1", "claude")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(baseUrlForKindSwitch(DEEPSEEK_PROVIDER_ID, "https://api.anthropic.com/v1", "openai")).toBe(
      "https://api.deepseek.com/v1",
    );
  });

  test("MiniMax 旧出厂地址（2026-12 迁域前的 minimaxi.com 形态）仍算机器地址，切换自愈到对应协议新地址", () => {
    for (const legacy of ["https://api.minimaxi.com/anthropic/v1", "https://api.minimaxi.com/anthropic"]) {
      expect(baseUrlForKindSwitch(MINIMAX_PROVIDER_ID, legacy, "claude")).toBe("https://api.minimax.cn/anthropic/v1");
      expect(baseUrlForKindSwitch(MINIMAX_PROVIDER_ID, legacy, "openai")).toBe("https://api.minimax.cn/v1");
    }
  });

  test("Gemini：原生 ↔ openai 兼容层往返", () => {
    const id = "6ab18148-c138-4394-a46f-1cd8c8ceaa6d";
    expect(baseUrlForKindSwitch(id, "https://generativelanguage.googleapis.com/v1beta", "openai")).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
    expect(
      baseUrlForKindSwitch(id, "https://generativelanguage.googleapis.com/v1beta/openai", "google"),
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
  });

  test("御三家互切：协议默认互换（出厂=协议默认）", () => {
    expect(baseUrlForKindSwitch(OPENAI_PROVIDER_ID, DEFAULT_BASE_URLS.openai, "claude")).toBe(
      DEFAULT_BASE_URLS.claude,
    );
    expect(
      baseUrlForKindSwitch("b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", DEFAULT_BASE_URLS.claude, "openai"),
    ).toBe(DEFAULT_BASE_URLS.openai);
  });
});

describe("baseUrlForKindSwitch — R2 自定义不覆写", () => {
  test("中转站地址在任何供应商、任何格式下都一字节不动（含尾斜杠归一化）", () => {
    const custom = "https://my-relay.example.com/v1";
    for (const id of [...NON_OAUTH_PRESETS.map((e) => e.id), "user-custom-provider"]) {
      for (const kind of KINDS) {
        expect(baseUrlForKindSwitch(id, custom, kind)).toBe(custom);
      }
    }
    expect(
      baseUrlForKindSwitch(DEEPSEEK_PROVIDER_ID, "https://relay.example.com/", "google"),
    ).toBe("https://relay.example.com");
  });

  test("自定义供应商（无出厂）空地址 → 填协议默认", () => {
    for (const kind of KINDS) {
      expect(baseUrlForKindSwitch("user-custom", "", kind)).toBe(DEFAULT_BASE_URLS[kind]);
    }
  });
});
