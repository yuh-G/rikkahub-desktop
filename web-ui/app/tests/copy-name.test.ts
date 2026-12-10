// copy-name 行为锁：设置条目复制与多开的「-2 起跳序号后缀」命名纪律。
import { describe, expect, test } from "bun:test";

import { copyItemName, copySkillDirName } from "~/lib/copy-name";

describe("copyItemName(通用条目名)", () => {
  test("首次复制/多开 → 原名-2；再复制 → 原名-3", () => {
    const taken = new Set(["ChatGPT"]);
    expect(copyItemName("ChatGPT", taken)).toBe("ChatGPT-2");
    taken.add("ChatGPT-2");
    expect(copyItemName("ChatGPT", taken)).toBe("ChatGPT-3");
  });

  test("源名已带 -N 且基底在场：剥离后递增，不叠加成 OpenAI-2-2", () => {
    const taken = new Set(["OpenAI", "OpenAI-2", "OpenAI-3"]);
    expect(copyItemName("OpenAI-2", taken)).toBe("OpenAI-4");
    expect(copyItemName("OpenAI-3", taken)).toBe("OpenAI-4");
  });

  test("候选名被占用时递增到首个空闲位", () => {
    const taken = new Set(["OpenAI", "OpenAI-2", "OpenAI-4"]);
    expect(copyItemName("OpenAI", taken)).toBe("OpenAI-3");
    expect(copyItemName("OpenAI-2", taken)).toBe("OpenAI-3");
    expect(copyItemName("OpenAI-4", taken)).toBe("OpenAI-5");
  });

  test("防误剥本体数字（GPT-4 不变 GPT-5），但已有 GPT-4 时 GPT-4-2 正确递增到 GPT-4-3", () => {
    expect(copyItemName("GPT-4", new Set(["GPT-4"]))).toBe("GPT-4-2");
    expect(copyItemName("GPT-4-2", new Set(["GPT-4", "GPT-4-2"]))).toBe("GPT-4-3");
  });

  test("兼容老数据遗留的 (N) 尾缀并平滑衔接 -N；非数字括号与空名安全处理", () => {
    expect(copyItemName("Chat (1)", new Set(["Chat", "Chat (1)"]))).toBe("Chat-2");
    expect(copyItemName("Chat (2)", new Set(["Chat", "Chat (2)"]))).toBe("Chat-3");
    expect(copyItemName("Chat (abc)", new Set(["Chat (abc)"]))).toBe("Chat (abc)-2");
    expect(copyItemName("  ", new Set())).toBe("Copy-2");
  });
});

describe("copySkillDirName(技能目录名)", () => {
  test("首次复制 → 原名-2；源已带 -N 且基底在场剥离递增；跳过占用", () => {
    expect(copySkillDirName("demo-skill", new Set(["demo-skill"]))).toBe("demo-skill-2");
    expect(copySkillDirName("demo-skill-2", new Set(["demo-skill", "demo-skill-2"]))).toBe("demo-skill-3");
    const taken = new Set(["demo-skill", "demo-skill-2", "demo-skill-4"]);
    expect(copySkillDirName("demo-skill", taken)).toBe("demo-skill-3");
  });

  test("本体带数字不误剥", () => {
    expect(copySkillDirName("gen-2x", new Set(["gen-2x"]))).toBe("gen-2x-2");
    expect(copySkillDirName("gen-2", new Set(["gen-2"]))).toBe("gen-2-2");
  });
});
