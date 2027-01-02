// MCP 请求头形状单源的行为锁定。
// 背景:安卓 McpCommonOptions.headers 是 List<Pair<String,String>>,kotlinx 只认 {first,second};
// 旧版设置页示例是 [["k","v"]] 元组——落进备份后 APP 的 settings 解码整体失败。
import { describe, expect, test } from "bun:test";

import { defaultSettings } from "../app-config/defaults";
import { buildNativeExportSettings, encodeSettingsForAndroid } from "../backup";
import { normalizeMcpHeaders, readMcpHeaders, toMcpHeaderPairs } from "./mcp-headers";

describe("readMcpHeaders:三种历史形状都能读", () => {
  test("安卓 Pair / 元组 / 键值 混合,顺序保留", () => {
    expect(
      readMcpHeaders([
        { first: "Authorization", second: "Bearer a" },
        ["X-Tuple", "t"],
        { key: "X-Key", value: "k" },
        { name: "X-Name", value: "n" },
      ]),
    ).toEqual([
      { name: "Authorization", value: "Bearer a" },
      { name: "X-Tuple", value: "t" },
      { name: "X-Key", value: "k" },
      { name: "X-Name", value: "n" },
    ]);
  });

  test("非数组 / 非法项安全跳过,缺值补空串", () => {
    expect(readMcpHeaders(undefined)).toEqual([]);
    expect(readMcpHeaders("x")).toEqual([]);
    expect(readMcpHeaders([null, 3, ["only-name"]])).toEqual([{ name: "only-name", value: "" }]);
  });
});

describe("写入形状 = 安卓 Pair 序列化", () => {
  test("toMcpHeaderPairs / normalizeMcpHeaders 输出 {first,second}", () => {
    expect(toMcpHeaderPairs([{ name: "A", value: "1" }])).toEqual([{ first: "A", second: "1" }]);
    expect(normalizeMcpHeaders([["A", "1"]])).toEqual([{ first: "A", second: "1" }]);
  });

  test("导出给 APP 时旧元组被归一;桌面端原生快照保留原样", () => {
    const settings = {
      ...defaultSettings(),
      mcpServers: [
        {
          id: "11111111-2222-4333-8444-555555555555",
          type: "sse",
          url: "https://x",
          commonOptions: { name: "S", headers: [["Authorization", "Bearer t"]] },
        },
      ] as any,
    };
    const out = encodeSettingsForAndroid(settings) as any;
    expect(out.mcpServers[0].commonOptions.headers).toEqual([{ first: "Authorization", second: "Bearer t" }]);
    expect(out.mcpServers[0].commonOptions.name).toBe("S");
    const nativePc = buildNativeExportSettings(settings) as any;
    expect(nativePc.mcpServers[0].commonOptions.headers).toEqual([["Authorization", "Bearer t"]]);
  });
});
