// 备份 zip 结构与 Android 互导契约单元测试（5.5 测试补强 + 第六章正向白名单升级）。
import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import { defaultSettings } from "../app-config/defaults";
import { readZipEntries } from "../files/index";
import {
  ANDROID_AVATAR_TYPE_TO_PC,
  decodeAndMergeAndroidSettingsIntoPc,
  encodeSettingsForAndroid,
  PC_AVATAR_TYPE_TO_ANDROID,
  wrapToolOutputEntriesForAndroid,
} from "./index";

interface TestZipEntry {
  name: string;
  data: Buffer;
  deflate?: boolean;
  corruptLocalSignature?: boolean;
}

function buildTestZip(entries: TestZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const compression = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(entry.corruptLocalSignature ? 0xdeadbeef : 0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(compression, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(compression, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

describe("readZipEntries", () => {
  test("解析 stored 与 deflate 两种压缩方式的成员", () => {
    const zip = buildTestZip([
      { name: "settings.json", data: Buffer.from('{"a":1}') },
      { name: "upload/file.bin", data: Buffer.from("binary-content-here"), deflate: true },
    ]);
    const entries = readZipEntries(zip);
    expect(entries).toHaveLength(2);
    expect(entries[0].name).toBe("settings.json");
    expect(entries[0].data.toString()).toBe('{"a":1}');
    expect(entries[1].name).toBe("upload/file.bin");
    expect(entries[1].data.toString()).toBe("binary-content-here");
  });

  test("目录成员（以 / 结尾）被跳过", () => {
    const zip = buildTestZip([
      { name: "upload/", data: Buffer.alloc(0) },
      { name: "upload/a.txt", data: Buffer.from("x") },
    ]);
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["upload/a.txt"]);
  });

  test("缺 EOCD 的 buffer 返回空数组而不抛错", () => {
    expect(readZipEntries(Buffer.from("definitely not a zip"))).toEqual([]);
    expect(readZipEntries(Buffer.alloc(0))).toEqual([]);
  });

  test("local header 签名损坏的成员被跳过，其余正常解析", () => {
    const zip = buildTestZip([
      { name: "bad.txt", data: Buffer.from("bad"), corruptLocalSignature: true },
      { name: "good.txt", data: Buffer.from("good") },
    ]);
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["good.txt"]);
  });
});

describe("wrapToolOutputEntriesForAndroid(安卓对齐批6,审查A P0)", () => {
  test("{error}/{pending} 无判别符载荷包成 text part,标准 part 与原始值不动", () => {
    const out = wrapToolOutputEntriesForAndroid([
      { error: "boom" },
      { pending: true, questions: [] },
      { type: "text", text: "ok" },
      { type: "image", url: "/api/files/1/content" },
      "raw-string",
      null,
    ]) as any[];
    expect(out[0]).toEqual({ type: "text", text: JSON.stringify({ error: "boom" }) });
    expect(out[1]).toEqual({ type: "text", text: JSON.stringify({ pending: true, questions: [] }) });
    expect(out[2]).toEqual({ type: "text", text: "ok" });
    expect(out[3]).toEqual({ type: "image", url: "/api/files/1/content" });
    expect(out[4]).toBe("raw-string");
    expect(out[5]).toBeNull();
  });
});

describe("avatar 类型映射表", () => {
  test("PC→Android 与 Android→PC 互为反向（url 与 image 共享 Android Image）", () => {
    expect(PC_AVATAR_TYPE_TO_ANDROID.emoji).toBe("me.rerere.rikkahub.data.model.Avatar.Emoji");
    expect(ANDROID_AVATAR_TYPE_TO_PC["me.rerere.rikkahub.data.model.Avatar.Image"]).toBe("url");
  });
});

describe("encodeSettingsForAndroid（PC→APP 正向白名单导出方向）", () => {
  test("avatar FQN 映射 + 大小写转换 + strip 全部 PC-only 字段(含 allowConversationPromptInjection) + 空 UUID 填充", () => {
    const base = defaultSettings();
    const pcSettings = {
      ...base,
      chatModelId: "",
      proxyConfig: { ...base.proxyConfig, host: "127.0.0.1" },
      preferredPort: 8080,
      shellPath: "D:\\SoftWare\\Git\\bin\\bash.exe",
      devPiPluginPaths: ["D:\\plugins\\rpiv-todo"],
      enginePlugins: [{ id: "pi:rpiv-todo", engine: "pi", name: "rpiv-todo", source: { kind: "npm", spec: "rpiv-todo" } }],
      pluginMarketSources: [{ id: "market-1", engine: "pi", kind: "catalog", name: "团队", url: "https://example.com/p.json", addedAt: "" }],
      assistants: [
        {
          ...base.assistants[0]!,
          id: "0950e2dc-9bd5-4801-afa3-aa887aa36b4e",
          avatar: { type: "emoji", value: "🤖" },
          reasoningLevel: "AUTO",
          presetMessages: [{ role: "USER", content: "hi" }],
          mcpToolOverrides: { x: true },
          enginePluginIds: ["pi:rpiv-todo"],
          allowConversationSystemPrompt: true,
          allowConversationPromptInjection: true,
        },
      ],
      modeInjections: [{ id: "11111111-1111-4111-8111-000000000001", name: "M", role: "USER", content: "inject" }],
      displaySetting: {
        ...base.displaySetting,
        userAvatar: { type: "url", value: "http://x" },
        chatFontFamilyCss: "mono",
      },
    };

    const out = encodeSettingsForAndroid(pcSettings as any) as any;
    const assistant = out.assistants[0];
    expect(assistant.avatar).toEqual({
      type: "me.rerere.rikkahub.data.model.Avatar.Emoji",
      content: "🤖",
    });
    expect(assistant.reasoningLevel).toBe("auto");
    expect(assistant.presetMessages[0].role).toBe("user");
    expect(assistant.mcpToolOverrides).toBeUndefined();
    expect(assistant.enginePluginIds).toBeUndefined();
    // D-1 根除:严禁向 Android 输出 allowConversationPromptInjection(否则触发 V4 迁移清空绑定)
    expect("allowConversationPromptInjection" in assistant).toBe(false);
    expect(assistant.allowConversationSystemPrompt).toBe(true);

    expect(out.modeInjections[0].role).toBe("user");
    expect(out.displaySetting.userAvatar).toEqual({
      type: "me.rerere.rikkahub.data.model.Avatar.Image",
      url: "http://x",
    });
    expect(out.displaySetting.chatFontFamilyCss).toBeUndefined();
    expect(out.proxyConfig).toBeUndefined();
    expect(out.preferredPort).toBeUndefined();
    expect(out.shellPath).toBeUndefined();
    expect(out.devPiPluginPaths).toBeUndefined();
    expect(out.enginePlugins).toBeUndefined();
    expect(out.pluginMarketSources).toBeUndefined();
    expect(out.chatModelId).toMatch(/^[0-9a-f-]{36}$/);
    // 原对象不被就地修改
    expect(pcSettings.assistants[0].reasoningLevel).toBe("AUTO");
    expect(pcSettings.chatModelId).toBe("");
  });

  test("插件带来的 MCP 服务器不导出给 APP,助手对它的勾选一并去掉;用户自己的服务器照常导出", () => {
    const USER_MCP = "11111111-1111-4111-8111-000000000010";
    const PLUGIN_MCP = "11111111-1111-4111-8111-000000000011";
    const base = defaultSettings();
    const out = encodeSettingsForAndroid({
      ...base,
      mcpServers: [
        { id: USER_MCP, url: "https://u.example/mcp", commonOptions: { enable: true, name: "U", headers: [] } },
        {
          id: PLUGIN_MCP,
          url: "https://p.example/mcp",
          source: { kind: "plugin", pluginId: "pi:carrier", name: "p", active: true },
          commonOptions: { enable: true, name: "p", headers: [] },
        },
      ] as any,
      assistants: [
        {
          ...base.assistants[0]!,
          id: "0950e2dc-9bd5-4801-afa3-aa887aa36b4e",
          mcpServers: [USER_MCP, PLUGIN_MCP],
        },
      ],
    }) as any;
    expect(out.mcpServers.map((server: { id: string }) => server.id)).toEqual([USER_MCP]);
    expect(out.assistants[0].mcpServers).toEqual([USER_MCP]);
  });
});

describe("decodeAndMergeAndroidSettingsIntoPc（APP→PC 七层合并导入方向）", () => {
  test("解码 avatar FQN,不破坏桌面端既有 proxyConfig / enginePluginIds,且不写入非法悬空 chatModelId", () => {
    const base = defaultSettings();
    const pcWithCustom = {
      ...base,
      proxyConfig: { ...base.proxyConfig, mode: "manual" as const, url: "http://127.0.0.1:7890" },
      assistants: [
        {
          ...base.assistants[0]!,
          id: "0950e2dc-9bd5-4801-afa3-aa887aa36b4e",
          enginePluginIds: ["pi:rpiv-todo"],
        },
      ],
    };
    const { mergedSettings } = decodeAndMergeAndroidSettingsIntoPc(pcWithCustom, {
      chatModelId: "99999999-8888-4777-8666-555555555555",
      assistants: [
        {
          id: "0950e2dc-9bd5-4801-afa3-aa887aa36b4e",
          name: "手机助手",
          avatar: { type: "me.rerere.rikkahub.data.model.Avatar.Emoji", content: "🤖" },
          reasoningLevel: "auto",
          mcpToolOverrides: { x: true },
        },
      ],
    });
    expect(mergedSettings.assistants[0]!.avatar).toEqual({ type: "emoji", content: "🤖" });
    expect((mergedSettings.assistants[0] as any).mcpToolOverrides).toEqual({ x: true });
    expect(mergedSettings.assistants[0]!.enginePluginIds).toEqual(["pi:rpiv-todo"]);
    expect(mergedSettings.proxyConfig.url).toBe("http://127.0.0.1:7890");
    expect(mergedSettings.chatModelId).toBe(base.chatModelId);
  });
});
