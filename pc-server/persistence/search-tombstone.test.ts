// persistence/search-tombstone.test.ts — 搜索服务默认精简、删除墓碑与老用户一次性收纳迁移。
// 锁住的语义：①出厂默认只保留内置 Bing + RikkaHub，不再往已有列表塞回未配置第三方；
// ②空列表回填内置默认时仍尊重删除墓碑；③墓碑规范化（小写去重）；
// ④老用户升级一次性收纳未配置非内置项、原位保留已配置项并重定位 searchServiceSelected。

import { describe, expect, test } from "bun:test";
import { SEARCH_CATALOG_SLIM_MIGRATION } from "../app-config/defaults";
import { normalizeState } from "./state-load";
import type { JsonValue } from "../foundation/types";

function searchTypes(state: ReturnType<typeof normalizeState>): string[] {
  return (state.settings.searchServices as Array<Record<string, JsonValue>>)
    .map((s) => String(s.type ?? "").toLowerCase());
}

describe("搜索服务默认精简与删除墓碑", () => {
  test("已有列表不再自动回填第三方未配置预置", () => {
    const state = normalizeState({
      settings: { searchServices: [{ type: "bing_local", id: "b1", name: "Bing" }] } as any,
    });
    expect(searchTypes(state)).toEqual(["bing_local"]);
  });

  test("老用户升级收纳未配置非内置项，原位保留已配置项并重定位当前选中下标", () => {
    const state = normalizeState({
      appliedMigrations: [],
      settings: {
        searchServices: [
          { type: "bing_local", id: "b1", name: "Bing" },
          { type: "rikkahub", id: "r1", name: "RikkaHub" },
          { type: "tavily", id: "t1", name: "Tavily", apiKey: "" },
          { type: "exa", id: "e1", name: "Exa", apiKey: "sk-exa" },
          { type: "deepseek", id: "d1", name: "DeepSeek", apiKey: "" },
          { type: "searxng", id: "s1", name: "SearXNG", url: "https://search.example.com" },
        ],
        searchServiceSelected: 3, // 指向 Exa
      } as any,
    });
    expect(searchTypes(state)).toEqual(["bing_local", "rikkahub", "exa", "searxng"]);
    expect((state.settings.searchServices[state.settings.searchServiceSelected] as Record<string, JsonValue>).id).toBe("e1");
    expect(state.appliedMigrations).toContain(SEARCH_CATALOG_SLIM_MIGRATION);
  });

  test("空列表回填内置默认时同样豁免墓碑", () => {
    const state = normalizeState({
      settings: { searchServices: [], dismissedSearchServiceTypes: ["rikkahub"] } as any,
    });
    expect(searchTypes(state)).toEqual(["bing_local"]);
  });

  test("墓碑规范化:大小写混杂与重复收敛为小写去重", () => {
    const state = normalizeState({
      settings: {
        searchServices: [{ type: "bing_local", id: "b1", name: "Bing" }],
        dismissedSearchServiceTypes: ["TinyFish", "tinyfish", " GROK ", 42 as unknown as string],
      } as any,
    });
    expect(state.settings.dismissedSearchServiceTypes).toEqual(["tinyfish", "grok"]);
    expect(searchTypes(state)).not.toContain("tinyfish");
  });
});
