// app-config/defaults.test.ts — 默认助手系统提示词的模板变量契约锁。
// 必须保留输入变换器解析的模板变量,且禁止退回秒级 {{cur_datetime}}(每轮变动会击穿提示缓存)。
import { describe, expect, test } from "bun:test";

import { DEFAULT_ASSISTANT_ID } from "../conversations";
import { DEFAULT_ASSISTANT_SYSTEM_PROMPT, defaultSettings } from "./defaults";

describe("默认助手系统提示词契约", () => {
  const REQUIRED_VARS = [
    "{{char}}",
    "{{model_name}}",
    "{{cur_date}}",
    "{{locale}}",
    "{{timezone}}",
    "{{user}}",
  ] as const;

  test("包含全部预期模板变量,且不含秒级 {{cur_datetime}}", () => {
    for (const v of REQUIRED_VARS) {
      expect(DEFAULT_ASSISTANT_SYSTEM_PROMPT).toContain(v);
    }
    expect(DEFAULT_ASSISTANT_SYSTEM_PROMPT).not.toContain("{{cur_datetime}}");
  });

  test("默认设置中的默认助手使用该提示词", () => {
    const hasDefaultPrompt = defaultSettings().assistants.some((a) => a.systemPrompt === DEFAULT_ASSISTANT_SYSTEM_PROMPT);
    expect(hasDefaultPrompt).toBe(true);
  });

  test("默认设置仅保留唯一出厂默认助手 Rikka（主 ID + 通用系统提示词）", () => {
    const settings = defaultSettings();
    expect(settings.assistants).toHaveLength(1);
    expect(settings.assistants[0]!.id).toBe(DEFAULT_ASSISTANT_ID);
    expect(settings.assistants[0]!.name).toBe("Rikka");
    expect(settings.assistants[0]!.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
    expect(settings.assistantId).toBe(DEFAULT_ASSISTANT_ID);
  });
});
