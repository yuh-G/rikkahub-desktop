// persistence/preset-balance-seeding.test.ts — 预置余额模板通用播种的行为锁。
// 播种规则(state-load):预置行 balanceOption 仍是 provider() 出厂默认形态
// (enabled:false + /credits + data.total_usage = 从未配置的指纹)且 catalog 现有模板
// → 写入模板。锁:①阶跃/智谱等新模板老用户自动播种(本体行/多开副本);②用户改过
// 任一字段、手动清空、手动关闭过的形态一字节不动;③catalog 无模板的预置(OpenAI)
// 与自定义行不越权;④钠API 收回形态不被复活;⑤幂等;⑥已是模板形态(目录重新添加)
// 不变。

import { describe, expect, test } from "bun:test";
import { NA_API_PROVIDER_ID, OPENAI_PROVIDER_ID, catalogEntryById } from "../model-providers";
import { normalizeState } from "./state-load";

const STEPFUN_PROVIDER_ID = "f4f8870e-82d3-495b-9b64-d58e508b3b2c";
const ZHIPU_PROVIDER_ID = "3bc40dc1-b11a-46fa-863b-6306971223be";

const FACTORY_DEFAULT = { enabled: false, apiPath: "/credits", resultPath: "data.total_usage" };

const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: "预置", apiKey: "sk-x", ...extra }) as any;

function stateWith(providers: any[]) {
  return { appliedMigrations: [], settings: { providers, assistants: [] } } as any;
}

const balanceOf = (state: any, id: string) =>
  state.settings.providers.find((p: any) => p.id === id)?.balanceOption;

describe("预置余额模板通用播种", () => {
  test("出厂默认形态 + catalog 有模板(阶跃/智谱)→ 播种逐字模板并默认启用;多开副本同样", () => {
    const state = normalizeState(stateWith([
      row(STEPFUN_PROVIDER_ID, { balanceOption: { ...FACTORY_DEFAULT } }),
      row(ZHIPU_PROVIDER_ID, { balanceOption: { ...FACTORY_DEFAULT } }),
      row("stepfun-copy", { presetId: STEPFUN_PROVIDER_ID, balanceOption: { ...FACTORY_DEFAULT } }),
    ]));
    expect(balanceOf(state, STEPFUN_PROVIDER_ID)).toEqual(catalogEntryById(STEPFUN_PROVIDER_ID)?.balanceOption);
    expect(balanceOf(state, ZHIPU_PROVIDER_ID)).toEqual(catalogEntryById(ZHIPU_PROVIDER_ID)?.balanceOption);
    expect(balanceOf(state, "stepfun-copy")).toEqual(catalogEntryById(STEPFUN_PROVIDER_ID)?.balanceOption);
    expect((balanceOf(state, STEPFUN_PROVIDER_ID) as any).enabled).toBe(true);
  });

  test("用户改过任一字段/手动清空/手动关闭 → 一字节不动", () => {
    const edited = { ...FACTORY_DEFAULT, apiPath: "/user/balance" };
    const cleared = { enabled: false, apiPath: "", resultPath: "" };
    const offWithPaths = { ...FACTORY_DEFAULT, enabled: false, apiPath: "/accounts", resultPath: "balance" };
    const state = normalizeState(stateWith([
      row(STEPFUN_PROVIDER_ID, { balanceOption: edited }),
      row(ZHIPU_PROVIDER_ID, { balanceOption: cleared }),
      row("zhipu-copy", { presetId: ZHIPU_PROVIDER_ID, balanceOption: offWithPaths }),
    ]));
    expect(balanceOf(state, STEPFUN_PROVIDER_ID)).toEqual(edited);
    expect(balanceOf(state, ZHIPU_PROVIDER_ID)).toEqual(cleared);
    expect(balanceOf(state, "zhipu-copy")).toEqual(offWithPaths);
  });

  test("catalog 无模板的预置与自定义行不越权", () => {
    const state = normalizeState(stateWith([
      row(OPENAI_PROVIDER_ID, { balanceOption: { ...FACTORY_DEFAULT } }),
      row("user-custom", { balanceOption: { ...FACTORY_DEFAULT } }),
    ]));
    expect(balanceOf(state, OPENAI_PROVIDER_ID)).toEqual(FACTORY_DEFAULT);
    expect(balanceOf(state, "user-custom")).toEqual(FACTORY_DEFAULT);
  });

  test("钠API 收回形态(data.total_credits 禁用态)不被复活", () => {
    const retired = { enabled: false, apiPath: "/credits", resultPath: "data.total_credits" };
    const state = normalizeState(stateWith([
      row(NA_API_PROVIDER_ID, { balanceOption: retired }),
    ]));
    expect(balanceOf(state, NA_API_PROVIDER_ID)).toEqual(retired);
  });

  test("幂等:播种结果再 normalize 不再变化", () => {
    const once = normalizeState(stateWith([row(STEPFUN_PROVIDER_ID, { balanceOption: { ...FACTORY_DEFAULT } })]));
    const twice = normalizeState(once);
    expect(balanceOf(twice, STEPFUN_PROVIDER_ID)).toEqual(balanceOf(once, STEPFUN_PROVIDER_ID));
  });

  test("已是模板形态(目录重新添加/新出厂)不变", () => {
    const template = { ...catalogEntryById(STEPFUN_PROVIDER_ID)!.balanceOption! };
    const state = normalizeState(stateWith([row(STEPFUN_PROVIDER_ID, { balanceOption: template })]));
    expect(balanceOf(state, STEPFUN_PROVIDER_ID)).toEqual(template);
  });
});
