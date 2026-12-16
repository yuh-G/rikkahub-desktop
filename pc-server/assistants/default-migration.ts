// assistants/default-migration.ts — 默认助手合一迁移（2.0.0-preview-v8）
//
// 背景：历史版本自 APP 端移植时带了两个预置默认助手：
//   - 1 号（DEFAULT_ASSISTANT_ID = 0950e2dc-...）：出厂默认选中，但 systemPrompt 为空；
//   - 2 号（SECOND_DEFAULT_ASSISTANT_ID = 3d47790c-...）：带通用系统提示词（原「示例助手」），默认未选中。
// 新装机现只保留 1 号（名称 "Rikka"，直接携带 DEFAULT_ASSISTANT_SYSTEM_PROMPT），退掉 2 号。
//
// 老用户一次性升级四象限策略（见 SINGLE_DEFAULT_ASSISTANT_MIGRATION）：
//   - 【在用】界定：名下有会话 || 名下有独立记忆/待确认记忆 || 任一配置字段偏离历史出厂默认值。
//   - ① 1 号在用 + 2 号闲置：删除闲置 2 号；若 1 号 systemPrompt 仍为空串，顺手补齐通用系统提示词（做法 A）。
//   - ② 1 号闲置 + 2 号闲置：删除 2 号，保留 1 号并确保携带通用系统提示词，assistantId 指向 1 号。
//   - ③ 1 号闲置 + 2 号在用：删除闲置 1 号（并记入 dismissedAssistantIds 墓碑防下次启动复活），原位保留 2 号。
//   - ④ 1 号在用 + 2 号在用：两个均保留，绝不删改用户的独立会话流与人设。

import type { Assistant, State } from "../foundation/types";
import { isRecord, uniqueStrings } from "../foundation/utils";
import { DEFAULT_ASSISTANT_ID } from "../conversations";
import {
  DEFAULT_ASSISTANT_SYSTEM_PROMPT,
  SINGLE_DEFAULT_ASSISTANT_MIGRATION,
} from "../app-config/defaults";
import { DEFAULT_ASSISTANT_NAME, SECOND_DEFAULT_ASSISTANT_ID } from "./index";

export interface AssistantUsageContext {
  readonly conversationCountsByAssistant: ReadonlyMap<string, number>;
  readonly memoryAssistantIds: ReadonlySet<string>;
}

const APP_BASE_PROMPT = DEFAULT_ASSISTANT_SYSTEM_PROMPT.replace(/\n\n## Search[\s\S]*$/, "");
const APP_EARLY_PROMPT = APP_BASE_PROMPT.replace(
  "\n- Remember to use Markdown syntax for formatting, and use latex for mathematical expressions.",
  "",
);

/** 历史上 PC 与 APP 出厂曾给默认助手写过的全部默认提示词字面量（精确匹配集合）。 */
const KNOWN_FACTORY_PROMPTS: ReadonlySet<string> = new Set([
  "",
  DEFAULT_ASSISTANT_SYSTEM_PROMPT,
  DEFAULT_ASSISTANT_SYSTEM_PROMPT.replace("- Date: {{cur_date}}", "- Time: {{cur_datetime}}"),
  APP_BASE_PROMPT,
  APP_BASE_PROMPT.replace("- Date: {{cur_date}}", "- Time: {{cur_datetime}}"),
  APP_EARLY_PROMPT,
  APP_EARLY_PROMPT.replace("- Date: {{cur_date}}", "- Time: {{cur_datetime}}"),
  "你是{model_name}, 一个人工智能助手，乐意为用户提供准确，有益的帮助。现在时间是{cur_datetime}，用户设备语言为\"{locale}\"，时区为{timezone}，用户正在使用{device_info}，版本{system_version}。如果用户没有明确说明，请使用用户设备语言和用户对话。",
]);

function isNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** 判定预置默认助手的配置是否被用户手动修改过（任一字段偏离历史出厂态即视为已定制）。 */
export function isDefaultAssistantCustomized(
  assistant: Assistant,
  role: "primary" | "legacy_second",
): boolean {
  const trimmedName = String(assistant.name ?? "").trim();
  const isFactoryName =
    trimmedName === "" ||
    trimmedName === DEFAULT_ASSISTANT_NAME ||
    (role === "legacy_second" && trimmedName === "示例助手");
  if (!isFactoryName) return true;

  const prompt = String(assistant.systemPrompt ?? "").replace(/\r\n/g, "\n").trim();
  if (!KNOWN_FACTORY_PROMPTS.has(prompt)) return true;
  // 1 号历史出厂提示词恒为空（直到本迁移后才赋 DEFAULT_ASSISTANT_SYSTEM_PROMPT）；
  // 若迁移前用户手动给 1 号填过别的内容已在上面命中，填的恰好是默认串也无妨。

  if (String(assistant.chatModelId ?? "").trim() !== "") return true;

  if (assistant.avatar && isRecord(assistant.avatar)) {
    const avatarType = String(assistant.avatar.type ?? "").trim();
    if (avatarType && avatarType.toLowerCase() !== "dummy" && !/\.Dummy$/i.test(avatarType)) {
      return true;
    }
  }
  if (String(assistant.background ?? "").trim() !== "") return true;

  if (
    isNonEmptyArray(assistant.tags) ||
    isNonEmptyArray(assistant.presetMessages) ||
    isNonEmptyArray(assistant.quickMessageIds) ||
    isNonEmptyArray(assistant.regexes) ||
    isNonEmptyArray(assistant.customHeaders) ||
    isNonEmptyArray(assistant.customBodies) ||
    isNonEmptyArray(assistant.mcpServers) ||
    isNonEmptyArray(assistant.modeInjectionIds) ||
    isNonEmptyArray(assistant.lorebookIds) ||
    isNonEmptyArray(assistant.enabledSkills) ||
    isNonEmptyArray(assistant.enginePluginIds)
  ) {
    return true;
  }

  if (isRecord(assistant.mcpToolOverrides) && Object.keys(assistant.mcpToolOverrides).length > 0) {
    return true;
  }

  if (Array.isArray(assistant.localTools)) {
    const hasCustomLocalTool = assistant.localTools.some((tool) => {
      if (typeof tool === "string") return tool.trim().toLowerCase() !== "time_info";
      if (isRecord(tool)) return String(tool.type ?? "").trim().toLowerCase() !== "time_info";
      return false;
    });
    if (hasCustomLocalTool) return true;
  }

  if (assistant.temperature !== null && assistant.temperature !== undefined) return true;
  if (assistant.topP !== null && assistant.topP !== undefined) return true;
  if (assistant.maxTokens !== null && assistant.maxTokens !== undefined) return true;
  if (typeof assistant.contextMessageLimit === "number" && assistant.contextMessageLimit > 0) return true;
  if (assistant.streamOutput === false) return true;
  if (assistant.enableMemory === true) return true;
  if (assistant.useGlobalMemory === true) return true;
  if (assistant.enableRecentChatsReference === true) return true;
  if (assistant.enableTimeReminder === true) return true;
  if (assistant.allowConversationSystemPrompt === true) return true;
  if (assistant.allowConversationPromptInjection === true) return true;

  const tpl = String(assistant.messageTemplate ?? "").trim();
  if (tpl !== "" && tpl !== "{{ message }}") return true;

  const reasoning = String(assistant.reasoningLevel ?? "").trim().toUpperCase();
  if (reasoning !== "" && reasoning !== "AUTO") return true;

  return false;
}

/** 判定预置默认助手是否【在用】（有会话资产 || 有记忆资产 || 被用户定制过配置）。 */
export function isDefaultAssistantInUse(
  assistant: Assistant,
  role: "primary" | "legacy_second",
  ctx: AssistantUsageContext,
): boolean {
  if ((ctx.conversationCountsByAssistant.get(assistant.id) ?? 0) > 0) return true;
  if (ctx.memoryAssistantIds.has(assistant.id)) return true;
  return isDefaultAssistantCustomized(assistant, role);
}

/**
 * 执行默认助手合一整理（纯函数，直接就地更新 stateObj 并返回助手列表是否发生变化）。
 * - 默认模式：一次性升级迁移（写 SINGLE_DEFAULT_ASSISTANT_MIGRATION 标记）。
 * - `androidImportGuardOnly: true`：APP→PC 合并导入后的空壳防污染清理（APP 侧仍带闲置 2 号时剔除）。
 */
export function reconcileSingleDefaultAssistant(
  stateObj: State,
  ctx: AssistantUsageContext,
  options?: { androidImportGuardOnly?: boolean },
): boolean {
  const assistants = stateObj.settings.assistants;
  if (!Array.isArray(assistants) || assistants.length === 0) return false;

  if (options?.androidImportGuardOnly) {
    const second = assistants.find((a) => a.id === SECOND_DEFAULT_ASSISTANT_ID);
    if (!second) return false;
    if (isDefaultAssistantInUse(second, "legacy_second", ctx)) return false;
    if (assistants.length <= 1) return false;
    stateObj.settings.assistants = assistants.filter((a) => a.id !== SECOND_DEFAULT_ASSISTANT_ID);
    if (stateObj.settings.assistantId === SECOND_DEFAULT_ASSISTANT_ID) {
      stateObj.settings.assistantId = stateObj.settings.assistants[0]!.id;
    }
    return true;
  }

  const applied = Array.isArray(stateObj.appliedMigrations) ? stateObj.appliedMigrations : [];
  if (applied.includes(SINGLE_DEFAULT_ASSISTANT_MIGRATION)) return false;

  const primary = assistants.find((a) => a.id === DEFAULT_ASSISTANT_ID);
  const second = assistants.find((a) => a.id === SECOND_DEFAULT_ASSISTANT_ID);
  const primaryInUse = primary ? isDefaultAssistantInUse(primary, "primary", ctx) : false;
  const secondInUse = second ? isDefaultAssistantInUse(second, "legacy_second", ctx) : false;

  let nextAssistants = [...assistants];
  const removedIds = new Set<string>();
  let changed = false;

  if (primaryInUse && !secondInUse) {
    // 象限 ①：1 号在用 + 2 号闲置 → 删 2 号；若 1 号仍为空提示词则顺手补齐通用系统提示词（做法 A）
    if (second && nextAssistants.length > 1) {
      nextAssistants = nextAssistants.filter((a) => a.id !== SECOND_DEFAULT_ASSISTANT_ID);
      removedIds.add(SECOND_DEFAULT_ASSISTANT_ID);
      changed = true;
    }
    nextAssistants = nextAssistants.map((a) => {
      if (a.id === DEFAULT_ASSISTANT_ID && String(a.systemPrompt ?? "").trim() === "") {
        changed = true;
        return { ...a, systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT };
      }
      return a;
    });
  } else if (!primaryInUse && !secondInUse) {
    // 象限 ②：1 号与 2 号均闲置 → 删 2 号，保留 1 号（或仅存项）并确保携带通用系统提示词
    if (second && nextAssistants.length > 1) {
      nextAssistants = nextAssistants.filter((a) => a.id !== SECOND_DEFAULT_ASSISTANT_ID);
      removedIds.add(SECOND_DEFAULT_ASSISTANT_ID);
      changed = true;
    }
    nextAssistants = nextAssistants.map((a) => {
      if (
        (a.id === DEFAULT_ASSISTANT_ID || a.id === SECOND_DEFAULT_ASSISTANT_ID) &&
        String(a.systemPrompt ?? "").trim() === ""
      ) {
        changed = true;
        return { ...a, systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT };
      }
      return a;
    });
  } else if (!primaryInUse && secondInUse) {
    // 象限 ③：1 号闲置 + 2 号在用 → 删 1 号（记墓碑防下次启动 mergeById 复活），完整保留 2 号
    if (primary && nextAssistants.length > 1) {
      nextAssistants = nextAssistants.filter((a) => a.id !== DEFAULT_ASSISTANT_ID);
      removedIds.add(DEFAULT_ASSISTANT_ID);
      stateObj.settings.dismissedAssistantIds = uniqueStrings([
        ...(stateObj.settings.dismissedAssistantIds ?? []),
        DEFAULT_ASSISTANT_ID,
      ]);
      changed = true;
    }
  }
  // 象限 ④：1 号在用 + 2 号在用 → 两个均原样保留

  if (nextAssistants.length > 0 && removedIds.has(stateObj.settings.assistantId)) {
    stateObj.settings.assistantId = nextAssistants[0]!.id;
    changed = true;
  }

  stateObj.settings.assistants = nextAssistants;
  stateObj.appliedMigrations = uniqueStrings([...applied, SINGLE_DEFAULT_ASSISTANT_MIGRATION]);
  return changed;
}
