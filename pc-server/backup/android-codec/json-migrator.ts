// backup/android-codec/json-migrator.ts — Android SettingsJsonMigrator (V1~V5) 等价纯函数与 UTF-16 代理对自愈
//
// 严格对齐 Reference-project/Rikkahub-Android:
//   - SettingsJsonMigrator.kt + PreferenceStoreV1Migration..V5Migration.kt
//   - utils/SurrogateUtils.kt (replaceLoneSurrogates / splitSqliteMergedSurrogates)
// 确保用户从未升级到最新版 APP 的旧手机导出的备份包也能直导桌面端，零反序列化断层。

import { isRecord } from "../../foundation/utils";

/**
 * 把未配对的 UTF-16 代理字符替换成 U+FFFD（对齐 SurrogateUtils.kt `replaceLoneSurrogates`）。
 * SQLite 写入前调用，防止孤立代理字符吞掉紧随其后的 JSON 引号 `"` 或反斜杠 `\`。
 */
export function replaceLoneSurrogates(input: string): string {
  if (typeof input.toWellFormed === "function") {
    return input.toWellFormed();
  }
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!;
        i += 1;
        continue;
      }
      out += "\uFFFD";
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += input[i]!;
    }
  }
  return out;
}

/**
 * 还原旧版 Android SQLite 吞掉的 JSON 结构字符（对齐 SurrogateUtils.kt `splitSqliteMergedSurrogates`）。
 * 仅在 `JSON.parse` 初次失败后作为自愈回退调用，避免误拆正常补充平面 Emoji（如 🐢 / 👜）。
 */
export function splitSqliteMergedSurrogates(input: string): string {
  let builder: string[] | null = null;
  let i = 0;
  while (i < input.length) {
    const hi = input.charCodeAt(i);
    if (hi >= 0xd800 && hi <= 0xdbff && i + 1 < input.length) {
      const lo = input.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        const swallowed = String.fromCharCode(lo & 0x3ff);
        if (swallowed === "\"" || swallowed === "\\") {
          if (!builder) {
            builder = [input.slice(0, i)];
          }
          builder.push("\uFFFD", swallowed);
          i += 2;
          continue;
        }
        if (builder) {
          builder.push(input[i]!, input[i + 1]!);
        }
        i += 2;
        continue;
      }
    }
    if (builder) {
      builder.push(input[i]!);
    }
    i += 1;
  }
  return builder ? builder.join("") : input;
}

// ── V2: 旧 UIMessagePart 30 种全限定/简写类名映射表 ──────────────────────────

export const LEGACY_ANDROID_PART_TYPE_MAPPING: Readonly<Record<string, string>> = {
  Text: "text",
  "UIMessagePart.Text": "text",
  "me.rerere.ai.ui.UIMessagePart.Text": "text",
  Image: "image",
  "UIMessagePart.Image": "image",
  "me.rerere.ai.ui.UIMessagePart.Image": "image",
  Video: "video",
  "UIMessagePart.Video": "video",
  "me.rerere.ai.ui.UIMessagePart.Video": "video",
  Audio: "audio",
  "UIMessagePart.Audio": "audio",
  "me.rerere.ai.ui.UIMessagePart.Audio": "audio",
  Document: "document",
  "UIMessagePart.Document": "document",
  "me.rerere.ai.ui.UIMessagePart.Document": "document",
  Reasoning: "reasoning",
  "UIMessagePart.Reasoning": "reasoning",
  "me.rerere.ai.ui.UIMessagePart.Reasoning": "reasoning",
  Search: "search",
  "UIMessagePart.Search": "search",
  "me.rerere.ai.ui.UIMessagePart.Search": "search",
  ToolCall: "tool_call",
  "UIMessagePart.ToolCall": "tool_call",
  "me.rerere.ai.ui.UIMessagePart.ToolCall": "tool_call",
  ToolResult: "tool_result",
  "UIMessagePart.ToolResult": "tool_result",
  "me.rerere.ai.ui.UIMessagePart.ToolResult": "tool_result",
  Tool: "tool",
  "UIMessagePart.Tool": "tool",
  "me.rerere.ai.ui.UIMessagePart.Tool": "tool",
};

export function migrateLegacyAndroidPartsArray(parts: unknown[]): unknown[] {
  let anyChanged = false;
  const next = parts.map((part) => {
    if (!isRecord(part)) return part;
    const rawType = typeof part.type === "string" ? part.type : undefined;
    const mappedType = rawType ? (LEGACY_ANDROID_PART_TYPE_MAPPING[rawType] ?? rawType) : rawType;
    let updated: Record<string, unknown> = part;
    if (mappedType !== undefined && mappedType !== rawType) {
      updated = { ...updated, type: mappedType };
      anyChanged = true;
    }
    if (Array.isArray(updated.output)) {
      const migratedOutput = migrateLegacyAndroidPartsArray(updated.output);
      if (migratedOutput !== updated.output) {
        updated = updated === part ? { ...part, output: migratedOutput } : { ...updated, output: migratedOutput };
        anyChanged = true;
      }
    }
    return updated;
  });
  return anyChanged ? next : parts;
}

// ── V1: MCP 全限定类名修复 ────────────────────────────────────────────────────

function migrateV1McpServers(mcpServers: unknown[]): unknown[] {
  return mcpServers.map((item) => {
    if (!isRecord(item)) return item;
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "me.rerere.rikkahub.data.mcp.McpServerConfig.SseTransportServer") {
      return { ...item, type: "sse" };
    }
    if (type === "me.rerere.rikkahub.data.mcp.McpServerConfig.StreamableHTTPServer") {
      return { ...item, type: "streamable_http" };
    }
    return item;
  });
}

// ── V2: Assistants presetMessages parts 修复 ─────────────────────────────────

function migrateV2Assistants(assistants: unknown[]): unknown[] {
  return assistants.map((assistant) => {
    if (!isRecord(assistant) || !Array.isArray(assistant.presetMessages)) return assistant;
    let changed = false;
    const nextPresets = assistant.presetMessages.map((msg) => {
      if (!isRecord(msg) || !Array.isArray(msg.parts)) return msg;
      const nextParts = migrateLegacyAndroidPartsArray(msg.parts);
      if (nextParts !== msg.parts) {
        changed = true;
        return { ...msg, parts: nextParts };
      }
      return msg;
    });
    return changed ? { ...assistant, presetMessages: nextPresets } : assistant;
  });
}

// ── V3: Assistants 内嵌 quickMessages 提取为全局 quickMessages ────────────────

function migrateV3AssistantsQuickMessages(
  assistants: unknown[],
  existingQuickMessages: unknown[],
): { assistants: unknown[]; quickMessages: unknown[]; changed: boolean } {
  const extracted: Record<string, unknown>[] = [];
  let changed = false;

  const nextAssistants = assistants.map((assistant) => {
    if (!isRecord(assistant) || !Array.isArray(assistant.quickMessages)) return assistant;
    changed = true;
    const ids: string[] = [];
    for (const rawQm of assistant.quickMessages) {
      if (!isRecord(rawQm)) continue;
      const qmId =
        typeof rawQm.id === "string" && rawQm.id.trim()
          ? rawQm.id.trim()
          : crypto.randomUUID();
      extracted.push({
        id: qmId,
        title: typeof rawQm.title === "string" ? rawQm.title : "",
        content: typeof rawQm.content === "string" ? rawQm.content : "",
      });
      ids.push(qmId);
    }
    const { quickMessages: _drop, ...rest } = assistant;
    const prevIds = Array.isArray(rest.quickMessageIds)
      ? rest.quickMessageIds.filter((x): x is string => typeof x === "string")
      : [];
    return {
      ...rest,
      quickMessageIds: Array.from(new Set([...prevIds, ...ids])),
    };
  });

  if (!changed) {
    return { assistants, quickMessages: existingQuickMessages, changed: false };
  }

  const seenIds = new Set<string>();
  const mergedQuickMessages: unknown[] = [];
  for (const item of existingQuickMessages) {
    if (isRecord(item) && typeof item.id === "string" && item.id) {
      seenIds.add(item.id);
    }
    mergedQuickMessages.push(item);
  }
  for (const item of extracted) {
    const id = String(item.id);
    if (!seenIds.has(id)) {
      seenIds.add(id);
      mergedQuickMessages.push(item);
    }
  }

  return {
    assistants: nextAssistants,
    quickMessages: mergedQuickMessages,
    changed: true,
  };
}

// ── V4: 移除旧 Android assistants 的 allowConversationPromptInjection 开关 ────

function migrateV4AssistantsConversationInjections(assistants: unknown[]): unknown[] {
  return assistants.map((assistant) => {
    if (!isRecord(assistant) || !("allowConversationPromptInjection" in assistant)) {
      return assistant;
    }
    const allowed = assistant.allowConversationPromptInjection === true;
    const { allowConversationPromptInjection: _drop, ...rest } = assistant;
    if (allowed) {
      return {
        ...rest,
        modeInjectionIds: [],
        lorebookIds: [],
      };
    }
    return rest;
  });
}

// ── V5: Provider balanceOption → quotaQuery ─────────────────────────────────

export function balanceOptionToAndroidQuotaQuery(balanceOption: Record<string, unknown>): Record<string, unknown> {
  const apiPath =
    typeof balanceOption.apiPath === "string" && balanceOption.apiPath.trim()
      ? balanceOption.apiPath.trim()
      : "/credits";
  const url = /^https?:\/\//i.test(apiPath)
    ? apiPath
    : `{{baseUrl}}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
  return {
    enabled: balanceOption.enabled === true,
    method: "GET",
    url,
    headers: [{ name: "Authorization", value: "Bearer {{apiKey}}" }],
    body: "",
    resultPath:
      typeof balanceOption.resultPath === "string" && balanceOption.resultPath.trim()
        ? balanceOption.resultPath.trim()
        : "data.total_usage",
  };
}

function migrateV5ProviderQuotaQuery(provider: unknown): unknown {
  if (!isRecord(provider)) return provider;
  const copy: Record<string, unknown> = { ...provider };
  const rawBalance = isRecord(copy.balanceOption) ? copy.balanceOption : null;
  delete copy.balanceOption;
  if (rawBalance && String(copy.type ?? "").toLowerCase() === "openai" && !isRecord(copy.quotaQuery)) {
    copy.quotaQuery = balanceOptionToAndroidQuotaQuery(rawBalance);
  }
  if (Array.isArray(copy.models)) {
    copy.models = copy.models.map((m) => {
      if (!isRecord(m) || !isRecord(m.providerOverwrite)) return m;
      return {
        ...m,
        providerOverwrite: migrateV5ProviderQuotaQuery(m.providerOverwrite),
      };
    });
  }
  return copy;
}

/**
 * 对来自任何版本 APP 备份包的 `settings.json` 对象依次应用 V1~V5 规范化迁移（纯函数，不改入参）。
 */
export function migrateAndroidSettingsJsonObject(
  rawSettings: Record<string, unknown>,
): Record<string, unknown> {
  const root: Record<string, unknown> = structuredClone(rawSettings);

  if (Array.isArray(root.mcpServers)) {
    root.mcpServers = migrateV1McpServers(root.mcpServers);
  }
  if (Array.isArray(root.assistants)) {
    const v2Assistants = migrateV2Assistants(root.assistants);
    const v3 = migrateV3AssistantsQuickMessages(
      v2Assistants,
      Array.isArray(root.quickMessages) ? root.quickMessages : [],
    );
    if (v3.changed) {
      root.quickMessages = v3.quickMessages;
    }
    root.assistants = migrateV4AssistantsConversationInjections(v3.assistants);
  }
  if (Array.isArray(root.providers)) {
    root.providers = root.providers.map(migrateV5ProviderQuotaQuery);
  }

  return root;
}
