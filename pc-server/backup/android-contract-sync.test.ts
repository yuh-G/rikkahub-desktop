// backup/android-contract-sync.test.ts — 第九章 §9.2 四维自动化跨端契约哨兵
//
// 职责：
//   1) PC 判别符二选一强制分类（无论参考仓是否在场均运行）：每个 PC 消息 part、注解、可创建搜索服务、
//      TTS、ASR 必须显式归入「Android 已知」或「PC-only 黑名单」，且两者交集严格为空；
//   2) 当本机存在 `Reference-project/Rikkahub-Android` 参考仓时，直接解析 Kotlin 源码与 Room JSON Schema，
//      机械化核对四大维度（任何一处随 APP 升级过期立即变红）：
//      - 维度 ①：Room 最新 Schema 版本号 (`36`)、identityHash 与表集合 vs `android-schema-v36.json`；
//      - 维度 ②：`Settings.kt` 顶层 `Settings` (55 项) 与 `DisplaySetting` (44 项) 全属性名与可空性 `?`
//                vs `ANDROID_SETTINGS_PROPERTY_REGISTRY` / `ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY`；
//      - 维度 ③：`DefaultProviders.kt` + `RecommendedProviders.kt` 全部预置 UUID、`DEFAULT_AUTO_MODEL_ID`、
//                `SEAN_AI_PROVIDER_ID`、`SEAN_AI_TRIAL_API_KEY` 与 `SEAN_AI_MODELS` 4 个模型 UUID 全覆盖；
//      - 维度 ④：14 类密封类 / 枚举 `@SerialName` 全集 + `BackupManager` 附件目录拓扑契约。

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PC_KNOWN_ASR_TYPES } from "../foundation/types";
import {
  ANDROID_ANNOTATION_TYPES,
  ANDROID_ASR_PROVIDER_TYPES,
  ANDROID_BACKGROUND_EFFECT_TYPES,
  ANDROID_CHAIN_OF_THOUGHT_STYLES,
  ANDROID_CHAT_FONT_FAMILIES,
  ANDROID_CHAT_SCROLL_MODES,
  ANDROID_CLAUDE_PROMPT_CACHE_TTLS,
  ANDROID_CONVERSATION_SORT_ORDERS,
  ANDROID_DOUBAO_SEARCH_MODES,
  ANDROID_INJECTION_POSITIONS,
  ANDROID_INPUT_SCHEMA_TYPES,
  ANDROID_LOCAL_TOOL_OPTIONS,
  ANDROID_MCP_SERVER_TYPES,
  ANDROID_MEDIA_GEN_PROVIDER_TYPES,
  ANDROID_MESSAGE_PART_TYPES,
  ANDROID_MESSAGE_ROLES,
  ANDROID_PROVIDER_TYPES,
  ANDROID_REASONING_LEVELS,
  ANDROID_REASONING_TYPES,
  ANDROID_ROOM_IDENTITY_HASH,
  ANDROID_ROOM_SCHEMA_VERSION,
  ANDROID_SEARCH_SERVICE_TYPES,
  ANDROID_SERVER_TOOL_STATUSES,
  ANDROID_TOOL_APPROVAL_STATES,
  ANDROID_TTS_PROVIDER_TYPES,
  PC_ONLY_ANNOTATION_TYPES,
  PC_ONLY_MESSAGE_PART_TYPES,
  PC_ONLY_SEARCH_SERVICE_TYPES,
} from "../foundation/types/android-contract";
import { PC_MESSAGE_ANNOTATION_TYPES } from "../foundation/types/dto";
import { PC_MESSAGE_PART_TYPES } from "../foundation/types/parts";
import { TTS_PROVIDER_TYPES } from "../media/tts-providers/registry";
import { DEFAULT_AUTO_MODEL_ID } from "../model-providers";
import {
  ANDROID_EXTRA_PRESET_PROVIDER_IDS,
  catalogEntryById,
  SEAN_AI_PRESET_MODEL_IDS,
  SEAN_AI_PROVIDER_ID,
  SEAN_AI_TRIAL_API_KEY_B64,
} from "../model-providers/catalog";
import androidSchemaV36 from "./android-codec/android-schema-v36.json";
import {
  ANDROID_ATTACHMENT_FOLDERS,
  ANDROID_NESTED_ATTACHMENT_FOLDERS,
  ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY,
  ANDROID_SETTINGS_PROPERTY_REGISTRY,
} from "./index";

const repoRoot = join(import.meta.dir, "..", "..");

function classify(
  label: string,
  pcTypes: readonly string[],
  androidKnown: ReadonlySet<string>,
  pcOnly: ReadonlySet<string>,
) {
  for (const type of pcTypes) {
    expect(
      androidKnown.has(type) || pcOnly.has(type),
      `${label} "${type}" 未分类:要么它是安卓已知类型(更新 foundation/types/android-contract.ts 的 vendored 全集),要么是 PC-only(登记进导出过滤黑名单)。二选一,不许不选。`,
    ).toBe(true);
  }
  for (const type of pcOnly) {
    expect(
      androidKnown.has(type),
      `${label} 黑名单里的 "${type}" 其实是安卓已知类型——过滤它 = 静默丢用户数据(custom_js 事故重演)。`,
    ).toBe(false);
  }
}

describe("第一层:PC 判别符 → 安卓兼容性分类(强制二选一)", () => {
  test("消息注解:注册表全员已分类,黑名单与安卓全集不相交", () => {
    classify("注解", PC_MESSAGE_ANNOTATION_TYPES, ANDROID_ANNOTATION_TYPES, PC_ONLY_ANNOTATION_TYPES);
  });

  test("消息 part:注册表全员已分类,黑名单与安卓全集不相交", () => {
    classify("part", PC_MESSAGE_PART_TYPES, ANDROID_MESSAGE_PART_TYPES, PC_ONLY_MESSAGE_PART_TYPES);
  });

  test("搜索服务:web-ui 可创建类型全员已分类,黑名单与安卓全集不相交", () => {
    const source = readFileSync(join(repoRoot, "web-ui", "app", "components", "settings", "search.tsx"), "utf8");
    const arrayMatch = source.match(/\[\s*((?:"[a-z0-9_]+"\s*,\s*)+"[a-z0-9_]+"\s*,?\s*)\]\s*as const/);
    expect(arrayMatch, "web-ui search.tsx 里的服务类型 as const 数组未找到(重构了?同步更新本测试的提取逻辑)").toBeTruthy();
    const creatable = [...arrayMatch![1]!.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
    expect(creatable.length).toBeGreaterThanOrEqual(10);
    classify("搜索服务", creatable, ANDROID_SEARCH_SERVICE_TYPES, PC_ONLY_SEARCH_SERVICE_TYPES);
  });

  test("TTS provider:注册表全员为安卓已知", () => {
    classify("TTS provider", TTS_PROVIDER_TYPES, ANDROID_TTS_PROVIDER_TYPES, new Set());
  });

  test("ASR provider:本端类型全员为安卓已知(PC 是 APP 子集)", () => {
    classify("ASR provider", PC_KNOWN_ASR_TYPES, ANDROID_ASR_PROVIDER_TYPES, new Set());
  });
});

// ── 第二层：Kotlin 源码与 Room Schema 四维实时契约哨兵 ────────────────────────

const androidRoot = join(repoRoot, "Reference-project", "Rikkahub-Android");
const androidPaths = {
  roomSchemasDir: join(androidRoot, "app", "schemas", "me.rerere.rikkahub.data.db.AppDatabase"),
  settings: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "datastore", "Settings.kt"),
  defaultProviders: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "datastore", "DefaultProviders.kt"),
  recommendedProviders: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "datastore", "RecommendedProviders.kt"),
  backupManager: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "sync", "BackupManager.kt"),
  filesManager: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "files", "FilesManager.kt"),
  assistant: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "model", "Assistant.kt"),
  mcpConfig: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "ai", "mcp", "McpConfig.kt"),
  localToolOption: join(androidRoot, "app", "src", "main", "java", "me", "rerere", "rikkahub", "data", "ai", "tools", "local", "LocalToolOption.kt"),
  providerSetting: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "provider", "ProviderSetting.kt"),
  reasoning: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "core", "Reasoning.kt"),
  messageRole: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "core", "MessageRole.kt"),
  toolKt: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "core", "Tool.kt"),
  messagePart: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "ui", "UIMessagePart.kt"),
  messageAnnotation: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "ui", "UIMessageAnnotation.kt"),
  mediaGenProvider: join(androidRoot, "mediagen", "src", "main", "java", "me", "rerere", "mediagen", "provider", "MediaGenerationProviderSetting.kt"),
  search: join(androidRoot, "search", "src", "main", "java", "me", "rerere", "search", "SearchService.kt"),
  tts: join(androidRoot, "speech", "src", "main", "java", "me", "rerere", "tts", "provider", "TTSProviderSetting.kt"),
  asr: join(androidRoot, "speech", "src", "main", "java", "me", "rerere", "asr", "ASRProviderSetting.kt"),
} as const;

const androidRepoPresent = Object.values(androidPaths).every((p) => existsSync(p));

if (!androidRepoPresent) {
  console.warn(
    "\n[android-contract-sync] ⚠️ 安卓参考仓缺席,跳过 vendored↔Kotlin 四维腐化核对" +
      `(期望路径:${androidRoot})。本机开发请保留 Reference-project/Rikkahub-Android。\n`,
  );
}

/** 跳过字符串字面量与单行/多行注释，提取目标声明之后首对平衡括号 `{...}` 或 `(...)` 的完整内部文本。 */
function extractBalancedKotlinSection(
  source: string,
  declHeader: string,
  openChar: "{" | "(",
  closeChar: "}" | ")",
): string {
  const declIdx = source.indexOf(declHeader);
  if (declIdx < 0) {
    throw new Error(`Kotlin 源码结构变化:找不到声明「${declHeader}」`);
  }
  let i = declIdx + declHeader.length;
  let openIdx = -1;
  let depth = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    // 行注释
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    // 块注释
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    // 三引号原始字符串
    if (ch === '"' && next === '"' && source[i + 2] === '"') {
      i += 3;
      while (i < source.length && !(source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"')) {
        i += 1;
      }
      i += 3;
      continue;
    }
    // 普通字符串
    if (ch === '"') {
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\") i += 2;
        else i += 1;
      }
      i += 1;
      continue;
    }
    // 字符字面量
    if (ch === "'") {
      i += 1;
      while (i < source.length && source[i] !== "'") {
        if (source[i] === "\\") i += 2;
        else i += 1;
      }
      i += 1;
      continue;
    }

    if (ch === openChar) {
      if (depth === 0) openIdx = i + 1;
      depth += 1;
    } else if (ch === closeChar) {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && openIdx >= 0) {
          return source.slice(openIdx, i);
        }
      }
    }
    i += 1;
  }
  throw new Error(`Kotlin 源码结构损坏:声明「${declHeader}」括号未闭合`);
}

function serialNamesIn(text: string): string[] {
  return [...text.matchAll(/@SerialName\("([^"]+)"\)/g)].map((m) => m[1]!);
}

function stripKotlinComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

/** 解析 Kotlin `data class Foo(...)` 构造器顶层 `val/var name: Type[?]` 属性及可空性。 */
function parseKotlinDataClassConstructorProps(
  source: string,
  dataClassDecl: string,
): Map<string, { nullable: boolean; transient: boolean }> {
  const rawParams = extractBalancedKotlinSection(source, dataClassDecl, "(", ")");
  const cleaned = stripKotlinComments(rawParams);

  // 按顶层逗号切分参数（跳过泛型 <...> 与默认值的 (...)）
  const segments: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let angleDepth = 0;
  let inStr = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inStr) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "<") angleDepth += 1;
    else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === "," && parenDepth === 0 && angleDepth === 0) {
      segments.push(cleaned.slice(start, i));
      start = i + 1;
    }
  }
  if (start < cleaned.length) segments.push(cleaned.slice(start));

  const props = new Map<string, { nullable: boolean; transient: boolean }>();
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const transient = /@Transient\b/.test(trimmed);
    const m = /\b(?:val|var)\s+([A-Za-z0-9_]+)\s*:\s*([^=]+?)(?:\s*=|$)/.exec(trimmed);
    if (!m) {
      throw new Error(`${dataClassDecl} 参数解析失败: ${trimmed}`);
    }
    const name = m[1]!.trim();
    const typeExpr = m[2]!.trim();
    const nullable = typeExpr.endsWith("?");
    props.set(name, { nullable, transient });
  }
  return props;
}

describe.skipIf(!androidRepoPresent)("第二层:安卓参考仓四维实时契约哨兵(仓库在场时自动核对)", () => {
  test("维度 ①:Room 最新 Schema 版本号、identityHash 与 14 张表全集对齐 android-schema-v36.json", () => {
    const schemaFiles = readdirSync(androidPaths.roomSchemasDir)
      .map((name) => /^(\d+)\.json$/.exec(name))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);

    expect(schemaFiles.length).toBeGreaterThan(0);
    const latestVersion = schemaFiles[schemaFiles.length - 1]!;
    expect(latestVersion).toBe(ANDROID_ROOM_SCHEMA_VERSION);

    const latestSchema = JSON.parse(
      readFileSync(join(androidPaths.roomSchemasDir, `${latestVersion}.json`), "utf8"),
    ) as {
      database: {
        version: number;
        identityHash: string;
        entities: Array<{ tableName: string }>;
      };
    };

    expect(latestSchema.database.version).toBe(ANDROID_ROOM_SCHEMA_VERSION);
    expect(latestSchema.database.identityHash).toBe(ANDROID_ROOM_IDENTITY_HASH);
    expect((androidSchemaV36 as any).database.version).toBe(latestSchema.database.version);
    expect((androidSchemaV36 as any).database.identityHash).toBe(latestSchema.database.identityHash);

    const upstreamTables = latestSchema.database.entities.map((e) => e.tableName).sort();
    const vendoredTables = ((androidSchemaV36 as any).database.entities as Array<{ tableName: string }>)
      .map((e) => e.tableName)
      .sort();
    expect(vendoredTables).toEqual(upstreamTables);
  });

  test("维度 ②:Settings.kt 顶层 Settings 与 DisplaySetting 全字段名、@Transient 与可空性(?) 100% 登记", () => {
    const settingsKt = readFileSync(androidPaths.settings, "utf8");

    const ktSettingsProps = parseKotlinDataClassConstructorProps(settingsKt, "data class Settings");
    expect([...ktSettingsProps.keys()].sort()).toEqual(
      Object.keys(ANDROID_SETTINGS_PROPERTY_REGISTRY).sort(),
    );
    for (const [propName, ktMeta] of ktSettingsProps) {
      const reg = ANDROID_SETTINGS_PROPERTY_REGISTRY[propName]!;
      expect(
        reg.nullable,
        `Settings.${propName} 可空性失配:Kotlin nullable=${ktMeta.nullable}, PC registry nullable=${reg.nullable}`,
      ).toBe(ktMeta.nullable);
      if (ktMeta.transient) {
        expect(reg.kind, `Settings.${propName} 在 Kotlin 标记了 @Transient,必须登记为 transient`).toBe(
          "transient",
        );
      }
    }

    const ktDisplayProps = parseKotlinDataClassConstructorProps(settingsKt, "data class DisplaySetting");
    expect([...ktDisplayProps.keys()].sort()).toEqual(
      Object.keys(ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY).sort(),
    );
    for (const [propName, ktMeta] of ktDisplayProps) {
      const reg = ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY[propName]!;
      expect(
        reg.nullable,
        `DisplaySetting.${propName} 可空性失配:Kotlin nullable=${ktMeta.nullable}, PC registry nullable=${reg.nullable}`,
      ).toBe(ktMeta.nullable);
    }
  });

  test("维度 ③:DefaultProviders.kt + RecommendedProviders.kt 全量预置 UUID 与 Sean AI 公开体验指纹 100% 覆盖", () => {
    const defaultKt = readFileSync(androidPaths.defaultProviders, "utf8");
    const recommendedKt = readFileSync(androidPaths.recommendedProviders, "utf8");

    const autoMatch = /val\s+DEFAULT_AUTO_MODEL_ID\s*=\s*Uuid\.parse\("([^"]+)"\)/.exec(defaultKt);
    expect(autoMatch?.[1]?.toLowerCase()).toBe(DEFAULT_AUTO_MODEL_ID);

    const seanProviderMatch = /val\s+SEAN_AI_PROVIDER_ID\s*=\s*Uuid\.parse\("([^"]+)"\)/.exec(defaultKt);
    expect(seanProviderMatch?.[1]?.toLowerCase()).toBe(SEAN_AI_PROVIDER_ID);

    const seanKeyB64Match = /val\s+SEAN_AI_TRIAL_API_KEY\s*=\s*"([^"]+)"\.base64Decode\(\)/.exec(defaultKt);
    expect(seanKeyB64Match?.[1]).toBe(SEAN_AI_TRIAL_API_KEY_B64);

    const seanModelsBlock = extractBalancedKotlinSection(
      defaultKt,
      "internal val SEAN_AI_MODELS = listOf",
      "(",
      ")",
    );
    const seanModelIds = [...seanModelsBlock.matchAll(/Uuid\.parse\("([^"]+)"\)/g)].map((m) =>
      m[1]!.toLowerCase(),
    );
    expect(new Set(seanModelIds)).toEqual(new Set(SEAN_AI_PRESET_MODEL_IDS));

    // 提取 DEFAULT_PROVIDERS 与 RECOMMENDED_PROVIDERS 全部提供商 UUID（排除顶层常量与 SEAN_AI_MODELS 模型 UUID）
    const defaultProvidersBlock = extractBalancedKotlinSection(
      defaultKt,
      "val DEFAULT_PROVIDERS = listOf",
      "(",
      ")",
    );
    const recommendedProvidersBlock = extractBalancedKotlinSection(
      recommendedKt,
      "val RECOMMENDED_PROVIDERS: List<ProviderSetting> = listOf",
      "(",
      ")",
    );

    const deepseekConstMatch = /val\s+DEEPSEEK_PROVIDER_ID\s*=\s*Uuid\.parse\("([^"]+)"\)/.exec(defaultKt);
    expect(deepseekConstMatch).toBeTruthy();

    const allProviderUuids = new Set<string>([
      deepseekConstMatch![1]!.toLowerCase(),
      SEAN_AI_PROVIDER_ID,
      ...[...defaultProvidersBlock.matchAll(/Uuid\.parse\("([^"]+)"\)/g)].map((m) => m[1]!.toLowerCase()),
      ...[...recommendedProvidersBlock.matchAll(/Uuid\.parse\("([^"]+)"\)/g)].map((m) => m[1]!.toLowerCase()),
    ]);

    expect(allProviderUuids.size).toBeGreaterThanOrEqual(20);
    for (const uuid of allProviderUuids) {
      const covered = Boolean(catalogEntryById(uuid)) || ANDROID_EXTRA_PRESET_PROVIDER_IDS.has(uuid);
      expect(
        covered,
        `Android 预置提供商 UUID "${uuid}" 未被 PC PROVIDER_CATALOG 或 ANDROID_EXTRA_PRESET_PROVIDER_IDS 覆盖(会导致未配置空壳污染桌面端供应商列表!)`,
      ).toBe(true);
    }
  });

  test("维度 ④-1:SearchServiceOptions / UIMessagePart / UIMessageAnnotation / TTS / ASR @SerialName 全集", () => {
    const searchNames = serialNamesIn(
      extractBalancedKotlinSection(readFileSync(androidPaths.search, "utf8"), "sealed class SearchServiceOptions", "{", "}"),
    );
    expect(new Set(searchNames)).toEqual(new Set(ANDROID_SEARCH_SERVICE_TYPES));

    const partNames = serialNamesIn(
      extractBalancedKotlinSection(readFileSync(androidPaths.messagePart, "utf8"), "sealed class UIMessagePart", "{", "}"),
    );
    expect(new Set(partNames)).toEqual(new Set(ANDROID_MESSAGE_PART_TYPES));

    const annotationNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.messageAnnotation, "utf8"),
        "sealed class UIMessageAnnotation",
        "{",
        "}",
      ),
    );
    expect(new Set(annotationNames)).toEqual(new Set(ANDROID_ANNOTATION_TYPES));

    const ttsNames = serialNamesIn(
      extractBalancedKotlinSection(readFileSync(androidPaths.tts, "utf8"), "sealed class TTSProviderSetting", "{", "}"),
    );
    expect(new Set(ttsNames)).toEqual(new Set(ANDROID_TTS_PROVIDER_TYPES));

    const asrNames = serialNamesIn(
      extractBalancedKotlinSection(readFileSync(androidPaths.asr, "utf8"), "sealed class ASRProviderSetting", "{", "}"),
    );
    expect(new Set(asrNames)).toEqual(new Set(ANDROID_ASR_PROVIDER_TYPES));
  });

  test("维度 ④-2:ProviderSetting / MediaGenerationProviderSetting / McpServerConfig @SerialName 全集", () => {
    const providerNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.providerSetting, "utf8"),
        "sealed class ProviderSetting",
        "{",
        "}",
      ),
    );
    expect(new Set(providerNames)).toEqual(new Set(ANDROID_PROVIDER_TYPES));

    const mediaGenNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.mediaGenProvider, "utf8"),
        "sealed class MediaGenerationProviderSetting",
        "{",
        "}",
      ),
    );
    expect(new Set(mediaGenNames)).toEqual(new Set(ANDROID_MEDIA_GEN_PROVIDER_TYPES));

    const mcpNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.mcpConfig, "utf8"),
        "sealed class McpServerConfig",
        "{",
        "}",
      ),
    );
    expect(new Set(mcpNames)).toEqual(new Set(ANDROID_MCP_SERVER_TYPES));
  });

  test("维度 ④-3:ReasoningLevel / InjectionPosition / MessageRole / ToolApprovalState / ChatFontFamily / LocalToolOption @SerialName 全集", () => {
    const reasoningNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.reasoning, "utf8"),
        "enum class ReasoningLevel",
        "{",
        "}",
      ),
    );
    expect(new Set(reasoningNames)).toEqual(new Set(ANDROID_REASONING_LEVELS));

    const injectionPosNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.assistant, "utf8"),
        "enum class InjectionPosition",
        "{",
        "}",
      ),
    );
    expect(new Set(injectionPosNames)).toEqual(new Set(ANDROID_INJECTION_POSITIONS));

    const roleNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.messageRole, "utf8"),
        "enum class MessageRole",
        "{",
        "}",
      ),
    );
    expect(new Set(roleNames)).toEqual(new Set(ANDROID_MESSAGE_ROLES));

    const approvalNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.messagePart, "utf8"),
        "sealed class ToolApprovalState",
        "{",
        "}",
      ),
    );
    expect(new Set(approvalNames)).toEqual(new Set(ANDROID_TOOL_APPROVAL_STATES));

    const fontNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.settings, "utf8"),
        "enum class ChatFontFamily",
        "{",
        "}",
      ),
    );
    expect(new Set(fontNames)).toEqual(new Set(ANDROID_CHAT_FONT_FAMILIES));

    const localTools = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.localToolOption, "utf8"),
        "sealed class LocalToolOption",
        "{",
        "}",
      ),
    );
    expect(new Set(localTools)).toEqual(new Set(ANDROID_LOCAL_TOOL_OPTIONS));

    // 二级嵌套密封类与枚举哨兵（InputSchema / DoubaoSearchMode / ClaudePromptCacheTtl / ServerToolStatus / ReasoningType / DisplaySetting 4 枚举）
    const inputSchemaNames = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.toolKt, "utf8"),
        "sealed class InputSchema",
        "{",
        "}",
      ),
    );
    expect(new Set(inputSchemaNames)).toEqual(new Set(ANDROID_INPUT_SCHEMA_TYPES));

    const doubaoModes = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.search, "utf8"),
        "enum class DoubaoSearchMode",
        "{",
        "}",
      ),
    );
    expect(new Set(doubaoModes)).toEqual(new Set(ANDROID_DOUBAO_SEARCH_MODES));

    const claudeCacheTtls = serialNamesIn(
      extractBalancedKotlinSection(
        readFileSync(androidPaths.providerSetting, "utf8"),
        "enum class ClaudePromptCacheTtl",
        "{",
        "}",
      ),
    );
    expect(new Set(claudeCacheTtls)).toEqual(new Set(ANDROID_CLAUDE_PROMPT_CACHE_TTLS));

    const messagePartKt = readFileSync(androidPaths.messagePart, "utf8");
    expect(
      new Set(
        serialNamesIn(
          extractBalancedKotlinSection(messagePartKt, "enum class ServerToolStatus", "{", "}"),
        ),
      ),
    ).toEqual(new Set(ANDROID_SERVER_TOOL_STATUSES));
    expect(
      new Set(
        serialNamesIn(
          extractBalancedKotlinSection(messagePartKt, "enum class ReasoningType", "{", "}"),
        ),
      ),
    ).toEqual(new Set(ANDROID_REASONING_TYPES));

    const settingsKt = readFileSync(androidPaths.settings, "utf8");
    expect(
      new Set(
        serialNamesIn(
          extractBalancedKotlinSection(settingsKt, "enum class ChainOfThoughtStyle", "{", "}"),
        ),
      ),
    ).toEqual(new Set(ANDROID_CHAIN_OF_THOUGHT_STYLES));
    expect(
      new Set(
        serialNamesIn(
          extractBalancedKotlinSection(settingsKt, "enum class ChatScrollMode", "{", "}"),
        ),
      ),
    ).toEqual(new Set(ANDROID_CHAT_SCROLL_MODES));
    expect(
      new Set(
        serialNamesIn(
          extractBalancedKotlinSection(settingsKt, "enum class BackgroundEffectType", "{", "}"),
        ),
      ),
    ).toEqual(new Set(ANDROID_BACKGROUND_EFFECT_TYPES));
    expect(
      new Set(
        serialNamesIn(
          extractBalancedKotlinSection(settingsKt, "enum class ConversationSortOrder", "{", "}"),
        ),
      ),
    ).toEqual(new Set(ANDROID_CONVERSATION_SORT_ORDERS));
  });

  test("维度 ④-4:BackupManager.ATTACHMENT_FOLDERS 与 NESTED_ATTACHMENT_FOLDERS 拓扑对齐", () => {
    const filesManagerKt = readFileSync(androidPaths.filesManager, "utf8");
    const fileFoldersBlock = extractBalancedKotlinSection(filesManagerKt, "object FileFolders", "{", "}");
    const constMap = new Map<string, string>();
    for (const m of fileFoldersBlock.matchAll(/const\s+val\s+([A-Z0-9_]+)\s*=\s*"([^"]+)"/g)) {
      constMap.set(`FileFolders.${m[1]!}`, m[2]!);
    }

    const backupKt = readFileSync(androidPaths.backupManager, "utf8");
    const attachmentFoldersBlock = extractBalancedKotlinSection(
      backupKt,
      "private val ATTACHMENT_FOLDERS =",
      "(",
      ")",
    );
    const resolvedFolders = [...attachmentFoldersBlock.matchAll(/FileFolders\.[A-Z0-9_]+/g)].map((m) => {
      const v = constMap.get(m[0]!);
      expect(v, `未知 FileFolders 常量: ${m[0]}`).toBeDefined();
      return v!;
    });
    expect(new Set(resolvedFolders)).toEqual(new Set(ANDROID_ATTACHMENT_FOLDERS));

    const nestedFoldersBlock = extractBalancedKotlinSection(
      backupKt,
      "private val NESTED_ATTACHMENT_FOLDERS = setOf",
      "(",
      ")",
    );
    const resolvedNested = [...nestedFoldersBlock.matchAll(/FileFolders\.[A-Z0-9_]+/g)].map(
      (m) => constMap.get(m[0]!)!,
    );
    expect(new Set(resolvedNested)).toEqual(new Set(ANDROID_NESTED_ATTACHMENT_FOLDERS));
  });
});
