// persistence/minimax-domain-migration.test.ts — MiniMax 出厂域名迁移
// (2026-12-11,官方文档域 api.minimaxi.com → api.minimax.cn;用户拍板老用户新用户一起变)
// 的行为锁。锁四条:①MiniMax 预置族(本体行+多开副本)的旧出厂地址(含不带 /v1 与带尾
// 斜杠形态)启动即改写为新出厂;②自定义地址一字节不动(D7);③非 MiniMax 预置行即便
// base 恰好同值也不越权改写;④幂等:改写后再跑不再变化(无迁移标记的自愈语义)。

import { describe, expect, test } from "bun:test";
import { MINIMAX_PROVIDER_ID } from "../model-providers";
import { normalizeState } from "./state-load";

const NEW_BASE = "https://api.minimax.cn/anthropic/v1";
const OTHER_PRESET = "3bc40dc1-b11a-46fa-863b-6306971223be"; // 智谱

const row = (id: string, baseUrl: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: "MiniMax", apiKey: "sk-x", baseUrl, ...extra }) as any;

function stateWith(providers: any[]) {
  return { appliedMigrations: [], settings: { providers, assistants: [] } } as any;
}

describe("MiniMax 出厂域名迁移(api.minimaxi.com → api.minimax.cn)", () => {
  test("预置族旧出厂地址(本体行/多开副本/不带 /v1/带尾斜杠)全部改写为新出厂", () => {
    const state = normalizeState(stateWith([
      row(MINIMAX_PROVIDER_ID, "https://api.minimaxi.com/anthropic/v1"),
      row("minimax-copy-1", "https://api.minimaxi.com/anthropic", { presetId: MINIMAX_PROVIDER_ID }),
      row("minimax-copy-2", "https://api.minimaxi.com/anthropic/v1/", { presetId: MINIMAX_PROVIDER_ID }),
    ]));
    const byId = new Map(state.settings.providers.map((p) => [p.id, p.baseUrl as string]));
    expect(byId.get(MINIMAX_PROVIDER_ID)).toBe(NEW_BASE);
    expect(byId.get("minimax-copy-1")).toBe(NEW_BASE);
    expect(byId.get("minimax-copy-2")).toBe(NEW_BASE);
  });

  test("自定义地址一字节不动(即便挂着 MiniMax 预置身份)", () => {
    const custom = "https://my-relay.example.com/anthropic";
    const state = normalizeState(stateWith([
      row(MINIMAX_PROVIDER_ID, custom),
      row("minimax-copy-3", "https://api.minimaxi.com/v1/messages", { presetId: MINIMAX_PROVIDER_ID }),
    ]));
    const byId = new Map(state.settings.providers.map((p) => [p.id, p.baseUrl as string]));
    expect(byId.get(MINIMAX_PROVIDER_ID)).toBe(custom);
    expect(byId.get("minimax-copy-3")).toBe("https://api.minimaxi.com/v1/messages");
  });

  test("非 MiniMax 预置行/纯自定义行即便 base 恰好同值也不越权改写", () => {
    const legacyBase = "https://api.minimaxi.com/anthropic/v1";
    const state = normalizeState(stateWith([
      row(OTHER_PRESET, legacyBase),
      row("user-custom", legacyBase),
    ]));
    const byId = new Map(state.settings.providers.map((p) => [p.id, p.baseUrl as string]));
    expect(byId.get(OTHER_PRESET)).toBe(legacyBase);
    expect(byId.get("user-custom")).toBe(legacyBase);
  });

  test("幂等:已改写的 state 再跑一遍 normalize,地址与内容不再变化", () => {
    const once = normalizeState(stateWith([
      row(MINIMAX_PROVIDER_ID, "https://api.minimaxi.com/anthropic/v1"),
    ]));
    const twice = normalizeState(structuredClone(once) as any);
    expect(twice.settings.providers.find((p) => p.id === MINIMAX_PROVIDER_ID)?.baseUrl).toBe(NEW_BASE);
    expect(twice.settings.providers.find((p) => p.id === MINIMAX_PROVIDER_ID)?.baseUrl)
      .toBe(once.settings.providers.find((p) => p.id === MINIMAX_PROVIDER_ID)?.baseUrl);
  });

  test("全新用户:出厂清单即新域名(不经迁移路径)", () => {
    const state = normalizeState({ settings: { providers: [], assistants: [] } } as any);
    expect(state.settings.providers.find((p) => p.id === MINIMAX_PROVIDER_ID)?.baseUrl).toBe(NEW_BASE);
  });
});
