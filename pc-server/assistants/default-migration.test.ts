// assistants/default-migration.test.ts — 默认助手合一四象限迁移与 APP 空壳防污染回归测试。

import { describe, expect, test } from "bun:test";
import { DEFAULT_ASSISTANT_ID } from "../conversations";
import {
  DEFAULT_ASSISTANT_SYSTEM_PROMPT,
  SINGLE_DEFAULT_ASSISTANT_MIGRATION,
} from "../app-config/defaults";
import { normalizeState } from "../persistence/state-load";
import { defaultAssistant, SECOND_DEFAULT_ASSISTANT_ID } from "./index";
import {
  type AssistantUsageContext,
  isDefaultAssistantCustomized,
  isDefaultAssistantInUse,
  reconcileSingleDefaultAssistant,
} from "./default-migration";

function emptyUsage(): AssistantUsageContext {
  return {
    conversationCountsByAssistant: new Map(),
    memoryAssistantIds: new Set(),
  };
}

function legacyTwoAssistantsState(overrides?: {
  primary?: Partial<ReturnType<typeof defaultAssistant>>;
  second?: Partial<ReturnType<typeof defaultAssistant>>;
  assistantId?: string;
  appliedMigrations?: string[];
}) {
  const primary = {
    ...defaultAssistant(),
    id: DEFAULT_ASSISTANT_ID,
    name: "",
    systemPrompt: "",
    ...overrides?.primary,
  };
  const second = {
    ...defaultAssistant(),
    id: SECOND_DEFAULT_ASSISTANT_ID,
    name: "",
    systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT,
    ...overrides?.second,
  };
  return normalizeState({
    appliedMigrations: overrides?.appliedMigrations ?? [],
    settings: {
      assistantId: overrides?.assistantId ?? DEFAULT_ASSISTANT_ID,
      assistants: [primary, second],
    } as never,
  });
}

describe("isDefaultAssistantCustomized & isDefaultAssistantInUse", () => {
  test("历史出厂形态（空名/Rikka/示例助手 + 空提示词或各代默认提示词）判定为未定制", () => {
    const p = { ...defaultAssistant(), id: DEFAULT_ASSISTANT_ID, name: "Rikka", systemPrompt: "" };
    expect(isDefaultAssistantCustomized(p, "primary")).toBe(false);

    const appPromptNoSearch = DEFAULT_ASSISTANT_SYSTEM_PROMPT.replace(/\n\n## Search[\s\S]*$/, "");
    const s1 = { ...defaultAssistant(), id: SECOND_DEFAULT_ASSISTANT_ID, name: "示例助手", systemPrompt: appPromptNoSearch };
    expect(isDefaultAssistantCustomized(s1, "legacy_second")).toBe(false);
    expect(isDefaultAssistantInUse(s1, "legacy_second", emptyUsage())).toBe(false);
  });

  test("改名、改提示词、绑模型、开记忆、绑 MCP/插件、有关联会话或记忆任一命中均判定为【在用】", () => {
    const base = { ...defaultAssistant(), id: DEFAULT_ASSISTANT_ID };
    expect(isDefaultAssistantCustomized({ ...base, name: "翻译官" }, "primary")).toBe(true);
    expect(isDefaultAssistantCustomized({ ...base, systemPrompt: "You are a pirate." }, "primary")).toBe(true);
    expect(isDefaultAssistantCustomized({ ...base, chatModelId: "m-1" }, "primary")).toBe(true);
    expect(isDefaultAssistantCustomized({ ...base, enableMemory: true }, "primary")).toBe(true);
    expect(isDefaultAssistantCustomized({ ...base, mcpServers: ["srv-1"] }, "primary")).toBe(true);

    expect(
      isDefaultAssistantInUse(base, "primary", {
        conversationCountsByAssistant: new Map([[DEFAULT_ASSISTANT_ID, 3]]),
        memoryAssistantIds: new Set(),
      }),
    ).toBe(true);

    expect(
      isDefaultAssistantInUse(base, "primary", {
        conversationCountsByAssistant: new Map(),
        memoryAssistantIds: new Set([DEFAULT_ASSISTANT_ID]),
      }),
    ).toBe(true);
  });
});

describe("reconcileSingleDefaultAssistant 四象限迁移", () => {
  test("象限 ①（1 号在用 + 2 号闲置，做法 A）：删 2 号，1 号空提示词自动补齐通用系统提示词", () => {
    const state = legacyTwoAssistantsState();
    reconcileSingleDefaultAssistant(state, {
      conversationCountsByAssistant: new Map([[DEFAULT_ASSISTANT_ID, 12]]),
      memoryAssistantIds: new Set(),
    });

    expect(state.settings.assistants.map((a) => a.id)).toEqual([DEFAULT_ASSISTANT_ID]);
    expect(state.settings.assistants[0]!.name).toBe("Rikka");
    expect(state.settings.assistants[0]!.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
    expect(state.settings.assistantId).toBe(DEFAULT_ASSISTANT_ID);
    expect(state.appliedMigrations).toContain(SINGLE_DEFAULT_ASSISTANT_MIGRATION);
  });

  test("象限 ①（用户已自定义 1 号提示词）：删闲置 2 号，保留用户自定义提示词不覆盖", () => {
    const state = legacyTwoAssistantsState({
      primary: { systemPrompt: "Always answer in concise bullet points." },
    });
    reconcileSingleDefaultAssistant(state, emptyUsage());

    expect(state.settings.assistants.map((a) => a.id)).toEqual([DEFAULT_ASSISTANT_ID]);
    expect(state.settings.assistants[0]!.systemPrompt).toBe("Always answer in concise bullet points.");
  });

  test("象限 ②（1 号与 2 号均闲置）：删 2 号，保留 1 号并赋通用系统提示词，选中指针回落 1 号", () => {
    const state = legacyTwoAssistantsState({ assistantId: SECOND_DEFAULT_ASSISTANT_ID });
    reconcileSingleDefaultAssistant(state, emptyUsage());

    expect(state.settings.assistants.map((a) => a.id)).toEqual([DEFAULT_ASSISTANT_ID]);
    expect(state.settings.assistants[0]!.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
    expect(state.settings.assistantId).toBe(DEFAULT_ASSISTANT_ID);
  });

  test("象限 ③（1 号闲置 + 2 号在用）：删 1 号并记入删除墓碑（重启不复活），完整保留 2 号", () => {
    const state = legacyTwoAssistantsState({ assistantId: DEFAULT_ASSISTANT_ID });
    reconcileSingleDefaultAssistant(state, {
      conversationCountsByAssistant: new Map([[SECOND_DEFAULT_ASSISTANT_ID, 5]]),
      memoryAssistantIds: new Set(),
    });

    expect(state.settings.assistants.map((a) => a.id)).toEqual([SECOND_DEFAULT_ASSISTANT_ID]);
    expect(state.settings.assistantId).toBe(SECOND_DEFAULT_ASSISTANT_ID);
    expect(state.settings.dismissedAssistantIds).toContain(DEFAULT_ASSISTANT_ID);

    // 模拟下次重启再过 normalizeState：被移除的 1 号有墓碑保护，绝不复活
    const afterRestart = normalizeState(structuredClone(state));
    expect(afterRestart.settings.assistants.map((a) => a.id)).toEqual([SECOND_DEFAULT_ASSISTANT_ID]);
  });

  test("象限 ④（1 号与 2 号均在用）：两个都原封不动保留", () => {
    const state = legacyTwoAssistantsState();
    reconcileSingleDefaultAssistant(state, {
      conversationCountsByAssistant: new Map([
        [DEFAULT_ASSISTANT_ID, 4],
        [SECOND_DEFAULT_ASSISTANT_ID, 2],
      ]),
      memoryAssistantIds: new Set(),
    });

    expect(state.settings.assistants.map((a) => a.id)).toEqual([
      DEFAULT_ASSISTANT_ID,
      SECOND_DEFAULT_ASSISTANT_ID,
    ]);
    // 双开用户 1 号原有的空提示词不被强改
    expect(state.settings.assistants[0]!.systemPrompt).toBe("");
    expect(state.settings.assistants[1]!.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
  });

  test("幂等与一次性语义：迁移完成后用户手动清空 1 号提示词，下次启动不再重新塞回", () => {
    const state = legacyTwoAssistantsState();
    reconcileSingleDefaultAssistant(state, emptyUsage());
    expect(state.settings.assistants[0]!.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);

    // 用户事后主动清空提示词
    state.settings.assistants[0]!.systemPrompt = "";
    reconcileSingleDefaultAssistant(state, emptyUsage());
    expect(state.settings.assistants[0]!.systemPrompt).toBe("");
  });

  test("APP→PC 导入防空壳守卫：剔除 APP 带入的闲置 2 号，保留 APP 中真正在用的 2 号", () => {
    const appPromptNoSearch = DEFAULT_ASSISTANT_SYSTEM_PROMPT.replace(/\n\n## Search[\s\S]*$/, "");
    const stateIdle = legacyTwoAssistantsState({
      appliedMigrations: [SINGLE_DEFAULT_ASSISTANT_MIGRATION],
      primary: { systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT },
      second: { systemPrompt: appPromptNoSearch },
    });
    const removed = reconcileSingleDefaultAssistant(stateIdle, emptyUsage(), {
      androidImportGuardOnly: true,
    });
    expect(removed).toBe(true);
    expect(stateIdle.settings.assistants.map((a) => a.id)).toEqual([DEFAULT_ASSISTANT_ID]);

    const stateUsed = legacyTwoAssistantsState({
      appliedMigrations: [SINGLE_DEFAULT_ASSISTANT_MIGRATION],
      primary: { systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT },
      second: { systemPrompt: appPromptNoSearch },
    });
    const removedWhenUsed = reconcileSingleDefaultAssistant(
      stateUsed,
      {
        conversationCountsByAssistant: new Map([[SECOND_DEFAULT_ASSISTANT_ID, 1]]),
        memoryAssistantIds: new Set(),
      },
      { androidImportGuardOnly: true },
    );
    expect(removedWhenUsed).toBe(false);
    expect(stateUsed.settings.assistants.map((a) => a.id)).toEqual([
      DEFAULT_ASSISTANT_ID,
      SECOND_DEFAULT_ASSISTANT_ID,
    ]);
  });
});
