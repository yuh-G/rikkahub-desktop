// persistence/na-api-balance-retirement.test.ts — 钠API 坏余额模板收回的行为锁
// (2026-12-11 用户实测证伪:/v1/credits 官方不存在,OpenAI 兼容 billing 双端点也拿不到
// 账户剩余余额)。锁四条:①钠API 预置族的旧出厂模板(enabled:true + /credits +
// data.total_credits)启动即翻为禁用;②用户改过任一字段的模板一字节不动;③OpenRouter
// 预置行(同 /credits 前缀、resultPath 不同)不受牵连;④非钠API 行即便字段恰好同值
// 也不越权;⑤幂等。

import { describe, expect, test } from "bun:test";
import { NA_API_PROVIDER_ID, OPENAI_PROVIDER_ID } from "../model-providers";
import { normalizeState } from "./state-load";

const OPENROUTER = "d5734028-d39b-4d41-9841-fd648d65440e";
const LEGACY_TEMPLATE = { enabled: true, apiPath: "/credits", resultPath: "data.total_credits" };

const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: "钠API", apiKey: "sk-x", ...extra }) as any;

function stateWith(providers: any[]) {
  return { appliedMigrations: [], settings: { providers, assistants: [] } } as any;
}

const balanceOf = (state: any, id: string) =>
  state.settings.providers.find((p: any) => p.id === id)?.balanceOption;

describe("钠API 坏余额模板收回(/credits 404,实测证伪)", () => {
  test("预置族旧出厂模板(本体行/多开副本)翻为 enabled:false,路径字段保留", () => {
    const state = normalizeState(stateWith([
      row(NA_API_PROVIDER_ID, { balanceOption: { ...LEGACY_TEMPLATE } }),
      row("na-copy", { presetId: NA_API_PROVIDER_ID, balanceOption: { ...LEGACY_TEMPLATE } }),
    ]));
    expect(balanceOf(state, NA_API_PROVIDER_ID)).toEqual({
      enabled: false, apiPath: "/credits", resultPath: "data.total_credits",
    });
    expect(balanceOf(state, "na-copy")).toEqual({
      enabled: false, apiPath: "/credits", resultPath: "data.total_credits",
    });
  });

  test("用户改过任一字段(换了 resultPath/路径/已手动关)一字节不动", () => {
    const editedPath = { ...LEGACY_TEMPLATE, apiPath: "/v1/dashboard/billing/subscription" };
    const editedResult = { ...LEGACY_TEMPLATE, resultPath: "hard_limit_usd" };
    const alreadyOff = { ...LEGACY_TEMPLATE, enabled: false };
    const state = normalizeState(stateWith([
      row(NA_API_PROVIDER_ID, { balanceOption: editedPath }),
      row("na-copy-1", { presetId: NA_API_PROVIDER_ID, balanceOption: editedResult }),
      row("na-copy-2", { presetId: NA_API_PROVIDER_ID, balanceOption: alreadyOff }),
    ]));
    expect(balanceOf(state, NA_API_PROVIDER_ID)).toEqual(editedPath);
    expect(balanceOf(state, "na-copy-1")).toEqual(editedResult);
    expect(balanceOf(state, "na-copy-2")).toEqual(alreadyOff);
  });

  test("OpenRouter 预置行(同 /credits、resultPath 是减法表达式)不受牵连", () => {
    const openrouterTemplate = {
      enabled: true, apiPath: "/credits", resultPath: "data.total_credits - data.total_usage",
    };
    const state = normalizeState(stateWith([
      row(OPENROUTER, { balanceOption: openrouterTemplate }),
    ]));
    expect(balanceOf(state, OPENROUTER)).toEqual(openrouterTemplate);
  });

  test("非钠API 行(他厂预置/自定义)即便模板字段恰好同值也不越权", () => {
    const state = normalizeState(stateWith([
      row(OPENAI_PROVIDER_ID, { balanceOption: { ...LEGACY_TEMPLATE } }),
      row("user-custom", { balanceOption: { ...LEGACY_TEMPLATE } }),
    ]));
    expect(balanceOf(state, OPENAI_PROVIDER_ID)).toEqual(LEGACY_TEMPLATE);
    expect(balanceOf(state, "user-custom")).toEqual(LEGACY_TEMPLATE);
  });

  test("幂等:翻禁用后再跑一遍 normalize 不再变化;新用户出厂不带模板", () => {
    const once = normalizeState(stateWith([
      row(NA_API_PROVIDER_ID, { balanceOption: { ...LEGACY_TEMPLATE } }),
    ]));
    const twice = normalizeState(structuredClone(once) as any);
    expect(balanceOf(twice, NA_API_PROVIDER_ID)).toEqual(balanceOf(once, NA_API_PROVIDER_ID));
    const fresh = normalizeState({ settings: { providers: [], assistants: [] } } as any);
    // 出厂无模板 → provider() 占位模板(禁用态),不再预填启用的坏路径。
    expect(balanceOf(fresh, NA_API_PROVIDER_ID)?.enabled).not.toBe(true);
  });
});
