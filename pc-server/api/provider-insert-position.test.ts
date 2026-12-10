// api/provider-insert-position.test.ts — 供应商统一四态插位机（新增 / 多开 / 复制 / 删除记忆原位恢复）端到端锁。
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-provider-insert-test-"));

import { defaultState } from "../app-config/defaults";
import { catalogEntryById, providerFromCatalogEntry } from "../model-providers";
import { setState, state } from "../persistence/json-store";
import { handleSettingsRoutes } from "./handlers/settings";

const OPENAI_ID = "1eeea727-9ee5-4cae-93e6-6fb01a4d051e";
const ANTHROPIC_ID = "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14";
const XAI_ID = "ff3cde7e-0f65-43d7-8fb2-6475c99f5990";
const DEEPSEEK_ID = "f099ad5b-ef03-446d-8e78-7e36787f780b";
const MOONSHOT_ID = "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3";
const MINIMAX_ID = "b4deabea-20fb-4101-a74c-65679c7e4754";
const OPENROUTER_ID = "d5734028-d39b-4d41-9841-fd648d65440e";
const CHATGPT_ID = "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8";
const CODEX_ID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";
const CLAUDE_OAUTH_ID = "d4f86913-80d5-45e4-84ea-3e652ac63cda";
const GROK_OAUTH_ID = "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1";
const COPILOT_ID = "55bff930-76fb-47e4-a19c-6b48e201bf48";
const KIMI_CODE_ID = "f9622c8b-5037-4540-b875-3d301521367b";

async function call(method: string, path: string, body?: unknown) {
  const url = new URL(`http://127.0.0.1/api/${path}`);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return handleSettingsRoutes(new Request(url, init), url, path);
}

beforeEach(() => {
  setState(defaultState());
});

describe("供应商统一四态插位机", () => {
  test("状态④ 全新新增：依次加入 P1/P2/P3，按最新在前插入在 MiniMax 之后", async () => {
    for (const [id, name] of [["p1", "供应商1"], ["p2", "供应商2"], ["p3", "供应商3"]] as const) {
      const res = await call("POST", "settings/provider", {
        id,
        type: "openai",
        name,
        baseUrl: "https://example.com/v1",
        apiKey: "",
        enabled: false,
        models: [],
      });
      expect(res?.status).toBe(200);
    }
    const ids = state.settings.providers.map((p) => p.id);
    const minimaxIdx = ids.indexOf(MINIMAX_ID);
    expect(ids.slice(minimaxIdx, minimaxIdx + 4)).toEqual([MINIMAX_ID, "p3", "p2", "p1"]);
  });

  test("状态② 同族多开：已有 OpenAI 时再加 OpenAI-2 / OpenAI-3 紧跟在 OpenAI 族尾，不落到 MiniMax 后", async () => {
    const r2 = await call("POST", "settings/provider", {
      id: "openai-clone-2",
      presetId: OPENAI_ID,
      type: "openai",
      name: "OpenAI-2",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      enabled: false,
      models: [],
    });
    expect(r2?.status).toBe(200);
    const r3 = await call("POST", "settings/provider", {
      id: "openai-clone-3",
      presetId: OPENAI_ID,
      type: "openai",
      name: "OpenAI-3",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      enabled: false,
      models: [],
    });
    expect(r3?.status).toBe(200);
    expect(state.settings.providers.slice(0, 4).map((p) => p.name)).toEqual([
      "OpenAI",
      "OpenAI-2",
      "OpenAI-3",
      "Anthropic",
    ]);
  });

  test("状态① 复制（insertAfterId）：紧跟被复制项下一行", async () => {
    const res = await call("POST", "settings/provider", {
      id: "deepseek-copy",
      presetId: DEEPSEEK_ID,
      type: "openai",
      name: "DeepSeek-2",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "",
      enabled: false,
      models: [],
      insertAfterId: DEEPSEEK_ID,
    });
    expect(res?.status).toBe(200);
    const ids = state.settings.providers.map((p) => p.id);
    expect(ids.indexOf("deepseek-copy")).toBe(ids.indexOf(DEEPSEEK_ID) + 1);
  });

  test("状态③ 删除核心项再从目录加回：恢复到删除前原位并消费快照", async () => {
    const beforeIdx = state.settings.providers.findIndex((p) => p.id === DEEPSEEK_ID);
    const delRes = await call("DELETE", `settings/provider/${DEEPSEEK_ID}`);
    expect(delRes?.status).toBe(200);
    expect(state.settings.providers.some((p) => p.id === DEEPSEEK_ID)).toBe(false);
    expect(state.settings.deletedProviderPositions?.[DEEPSEEK_ID]).toBeDefined();

    // 中间哪怕又新增了别的供应商，加回 DeepSeek 仍回到钠API之后、智谱之前。
    await call("POST", "settings/provider", {
      ...providerFromCatalogEntry(catalogEntryById(OPENROUTER_ID)!),
    });

    const addBack = await call("POST", "settings/provider", {
      ...providerFromCatalogEntry(catalogEntryById(DEEPSEEK_ID)!),
    });
    expect(addBack?.status).toBe(200);
    const restoredIdx = state.settings.providers.findIndex((p) => p.id === DEEPSEEK_ID);
    expect(restoredIdx).toBe(beforeIdx);
    expect(state.settings.deletedProviderPositions?.[DEEPSEEK_ID]).toBeUndefined();
  });

  test("状态④ 各家账号订阅紧跟对应官方供应商之后，独立订阅 Copilot 落在 MiniMax 之后", async () => {
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(CHATGPT_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(CODEX_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(CLAUDE_OAUTH_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(GROK_OAUTH_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(KIMI_CODE_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(COPILOT_ID)!));

    const ids = state.settings.providers.map((p) => p.id);
    expect(ids.indexOf(CHATGPT_ID)).toBe(ids.indexOf(OPENAI_ID) + 1);
    expect(ids.indexOf(CODEX_ID)).toBe(ids.indexOf(OPENAI_ID) + 2);
    expect(ids.indexOf(CLAUDE_OAUTH_ID)).toBe(ids.indexOf(ANTHROPIC_ID) + 1);
    expect(ids.indexOf(GROK_OAUTH_ID)).toBe(ids.indexOf(XAI_ID) + 1);
    expect(ids.indexOf(KIMI_CODE_ID)).toBe(ids.indexOf(MOONSHOT_ID) + 1);
    expect(ids.indexOf(COPILOT_ID)).toBe(ids.indexOf(MINIMAX_ID) + 1);
  });

  test("状态④ 伴随订阅多开 + 宿主被删回落 + 末尾核心项伴随订阅不被后续新增劈开", async () => {
    // OpenAI 下同时加 ChatGPT、ChatGPT-2、ChatGPT (Codex)
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(CHATGPT_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(CODEX_ID)!));
    await call("POST", "settings/provider", {
      ...providerFromCatalogEntry(catalogEntryById(CHATGPT_ID)!),
      id: "chatgpt-2",
      presetId: CHATGPT_ID,
      name: "ChatGPT-2",
    });
    expect(state.settings.providers.slice(0, 5).map((p) => p.id)).toEqual([
      OPENAI_ID,
      CHATGPT_ID,
      "chatgpt-2",
      CODEX_ID,
      ANTHROPIC_ID,
    ]);

    // 删掉 Anthropic 后再添加 Claude 订阅：宿主已不在场，回落到 MiniMax 之后
    await call("DELETE", `settings/provider/${ANTHROPIC_ID}`);
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(CLAUDE_OAUTH_ID)!));
    const afterFallback = state.settings.providers.map((p) => p.id);
    expect(afterFallback.indexOf(CLAUDE_OAUTH_ID)).toBe(afterFallback.indexOf(MINIMAX_ID) + 1);

    // 删掉 MiniMax 并添加 Kimi Code 后再加 OpenRouter：不能把 月之暗面 与 Kimi Code 劈开
    await call("DELETE", `settings/provider/${MINIMAX_ID}`);
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(KIMI_CODE_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(OPENROUTER_ID)!));
    const finalIds = state.settings.providers.map((p) => p.id);
    expect(finalIds.indexOf(KIMI_CODE_ID)).toBe(finalIds.indexOf(MOONSHOT_ID) + 1);
    expect(finalIds.indexOf(OPENROUTER_ID)).toBe(finalIds.indexOf(KIMI_CODE_ID) + 1);
  });

  test("状态③ 删除非核心项（如订阅）再加回：同样恢复到删除前位置", async () => {
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(OPENROUTER_ID)!));
    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(COPILOT_ID)!));
    // 当前顺序：... MiniMax, Copilot, OpenRouter
    const idxBefore = state.settings.providers.findIndex((p) => p.id === COPILOT_ID);
    expect(idxBefore).toBe(state.settings.providers.findIndex((p) => p.id === MINIMAX_ID) + 1);

    await call("DELETE", `settings/provider/${COPILOT_ID}`);
    expect(state.settings.deletedProviderPositions?.[COPILOT_ID]).toBeDefined();

    await call("POST", "settings/provider", providerFromCatalogEntry(catalogEntryById(COPILOT_ID)!));
    const idxAfter = state.settings.providers.findIndex((p) => p.id === COPILOT_ID);
    expect(idxAfter).toBe(idxBefore);
    expect(state.settings.deletedProviderPositions?.[COPILOT_ID]).toBeUndefined();
  });
});
