// tests/model-edit-custom-body.test.tsx — 回归锁：模型编辑对话框「自定义请求体 Value」
// 单向受控编辑语义（防止删除/半截 JSON 触发二次 JSON.stringify 反斜杠雪崩）。

import { describe, expect, test } from "bun:test";
import {
  contextLengthModeFor,
  formatContextTokensShort,
  parseCustomBodyRawValue,
  parseCustomContextLength,
  serializeCustomBodyDraftRows,
  stringifyBodyValue,
  toCustomBodyDraftRows,
} from "~/components/model-edit-dialog";

describe("model-edit customBodies 草稿与序列化", () => {
  test("各 JSON 类型回显准确（空串留空、null 保真、对象/数组美化缩进）", () => {
    expect(stringifyBodyValue("")).toBe("");
    expect(stringifyBodyValue(undefined)).toBe("");
    expect(stringifyBodyValue(null)).toBe("null");
    expect(stringifyBodyValue("high")).toBe('"high"');
    expect(stringifyBodyValue(0)).toBe("0");
    expect(stringifyBodyValue(0.7)).toBe("0.7");
    expect(stringifyBodyValue(false)).toBe("false");
    expect(stringifyBodyValue(true)).toBe("true");
    expect(stringifyBodyValue({ budget: 1024 })).toBe('{\n  "budget": 1024\n}');
    expect(parseCustomBodyRawValue("null")).toEqual({ value: null, invalidJson: false });
  });

  test("逐字符删除带引号字符串与半截 JSON 时绝不二次转义或冒出多余字符", () => {
    let seq = 0;
    const rows = toCustomBodyDraftRows([{ key: "effort", value: "high" }], () => `k-${++seq}`);
    expect(rows[0]!.rawValue).toBe('"high"');

    // 模拟用户按 Backspace/Delete 逐字删到空：每一步只改变 rawValue，且半截 JSON 明确报 invalidJson
    const steps = ['"high', '"hig', '"hi', '"h', '"', ""];
    for (const step of steps) {
      rows[0] = { ...rows[0]!, rawValue: step };
      expect(rows[0]!.rawValue).toBe(step);
      const parsed = parseCustomBodyRawValue(rows[0]!.rawValue);
      expect(parsed.invalidJson).toBe(step !== "");
    }
    // 彻底删空后保存落为 ""，合法无报错
    expect(parseCustomBodyRawValue("").invalidJson).toBe(false);
    expect(serializeCustomBodyDraftRows(rows)).toEqual([{ key: "effort", value: "" }]);
  });

  test("合法 JSON 值（字符串/数字/布尔/对象/数组）往返幂等且允许编辑态保留换行缩进", () => {
    let seq = 0;
    const rows = toCustomBodyDraftRows(
      [
        { key: "mode", value: "fast" },
        { key: "temperature", value: 0.5 },
        { key: "thinking", value: { type: "enabled", budget_tokens: 2048 } },
      ],
      () => `k-${++seq}`,
    );

    // 模拟用户在对象里输入了换行和缩进：编辑态原样保留，保存时解析为真实对象
    rows[2] = { ...rows[2]!, rawValue: '{\n  "type": "enabled",\n  "budget_tokens": 4096\n}' };
    expect(parseCustomBodyRawValue(rows[2]!.rawValue).invalidJson).toBe(false);

    expect(serializeCustomBodyDraftRows(rows)).toEqual([
      { key: "mode", value: "fast" },
      { key: "temperature", value: 0.5 },
      { key: "thinking", value: { type: "enabled", budget_tokens: 4096 } },
    ]);
  });
});

describe("model-edit 上下文窗口模式与解析（Issue #79）", () => {
  test("预设档位 / 自动 / 自定义模式判定准确", () => {
    expect(contextLengthModeFor(undefined)).toBe("auto");
    expect(contextLengthModeFor(null)).toBe("auto");
    expect(contextLengthModeFor(0)).toBe("auto");
    expect(contextLengthModeFor(-100)).toBe("auto");
    expect(contextLengthModeFor(128_000)).toBe("128000");
    expect(contextLengthModeFor(200_000)).toBe("200000");
    expect(contextLengthModeFor(256_000)).toBe("256000");
    expect(contextLengthModeFor(1_000_000)).toBe("1000000");
    expect(contextLengthModeFor(512_000)).toBe("custom");
    expect(contextLengthModeFor(1_050_000)).toBe("custom");
  });

  test("自定义正整数校验与可读缩写格式", () => {
    expect(parseCustomContextLength("512000")).toBe(512_000);
    expect(parseCustomContextLength(" 1050000 ")).toBe(1_050_000);
    expect(parseCustomContextLength("0")).toBeNull();
    expect(parseCustomContextLength("")).toBeNull();
    expect(parseCustomContextLength("128k")).toBeNull();
    expect(parseCustomContextLength("-100")).toBeNull();

    expect(formatContextTokensShort(1_000_000)).toBe("1M");
    expect(formatContextTokensShort(1_050_000)).toBe("1.05M");
    expect(formatContextTokensShort(256_000)).toBe("256K");
    expect(formatContextTokensShort(131_072)).toBe("131.1K");
    expect(formatContextTokensShort(512)).toBe("512");
  });
});
