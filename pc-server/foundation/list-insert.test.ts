import { describe, expect, test } from "bun:test";
import {
  captureDeletedPosition,
  insertListItem,
  normalizeDeletedPositions,
  upsertOrderedById,
} from "./list-insert";

interface Item {
  id: string;
  family?: string;
  companionOf?: string;
}

const getId = (item: Item) => item.id;
const getFamilyKey = (item: Item) => item.family ?? null;
const getCompanionParentKey = (item: Item) => item.companionOf ?? null;

describe("list-insert 四态插入状态机", () => {
  test("态 ①：右键复制紧贴被复制项下一行（高于同族/锚点优先级）", () => {
    const items: Item[] = [
      { id: "openai", family: "openai" },
      { id: "openai-2", family: "openai" },
      { id: "minimax", family: "minimax" },
    ];
    const copied: Item = { id: "openai-copy", family: "openai" };
    const result = insertListItem(items, copied, {
      getId,
      getFamilyKey,
      duplicateAfterId: "openai",
      anchorIds: ["openai", "minimax"],
    });
    expect(result.map(getId)).toEqual(["openai", "openai-copy", "openai-2", "minimax"]);
  });

  test("态 ②：新建多开副本紧跟同族最后一个实例之后", () => {
    const items: Item[] = [
      { id: "openai", family: "openai" },
      { id: "openai-2", family: "openai" },
      { id: "anthropic", family: "anthropic" },
      { id: "minimax", family: "minimax" },
    ];
    const third: Item = { id: "openai-3", family: "openai" };
    const result = insertListItem(items, third, {
      getId,
      getFamilyKey,
      anchorIds: ["openai", "anthropic", "minimax"],
    });
    expect(result.map(getId)).toEqual(["openai", "openai-2", "openai-3", "anthropic", "minimax"]);
  });

  test("态 ③：删后重加按邻居快照归位（首项 / 前驱在场 / 前驱缺失走后继 / 邻居全无按 index）", () => {
    const initial: Item[] = [
      { id: "openai", family: "openai" },
      { id: "anthropic", family: "anthropic" },
      { id: "deepseek", family: "deepseek" },
      { id: "minimax", family: "minimax" },
    ];

    // 删首项 OpenAI，再归位回到下标 0
    const posFirst = captureDeletedPosition(initial, "openai", getId)!;
    const withoutFirst = initial.filter((x) => x.id !== "openai");
    expect(
      insertListItem(withoutFirst, { id: "openai", family: "openai" }, {
        getId,
        getFamilyKey,
        restoredPosition: posFirst,
        anchorIds: ["minimax"],
      }).map(getId),
    ).toEqual(["openai", "anthropic", "deepseek", "minimax"]);

    // 删 DeepSeek（前驱 Anthropic），且之后 Anthropic 多开了 Anthropic-2：归位不劈开同族块
    const posDeepSeek = captureDeletedPosition(initial, "deepseek", getId)!;
    const withClone: Item[] = [
      { id: "openai", family: "openai" },
      { id: "anthropic", family: "anthropic" },
      { id: "anthropic-2", family: "anthropic" },
      { id: "minimax", family: "minimax" },
    ];
    expect(
      insertListItem(withClone, { id: "deepseek", family: "deepseek" }, {
        getId,
        getFamilyKey,
        restoredPosition: posDeepSeek,
        anchorIds: ["minimax"],
      }).map(getId),
    ).toEqual(["openai", "anthropic", "anthropic-2", "deepseek", "minimax"]);

    // 前驱 Anthropic 也被删了，后继 MiniMax 仍在 → 回到 MiniMax 之前
    const withoutBoth: Item[] = [
      { id: "openai", family: "openai" },
      { id: "minimax", family: "minimax" },
    ];
    expect(
      insertListItem(withoutBoth, { id: "deepseek", family: "deepseek" }, {
        getId,
        getFamilyKey,
        restoredPosition: posDeepSeek,
      }).map(getId),
    ).toEqual(["openai", "deepseek", "minimax"]);
  });

  test("态 ④：伴随归属项紧跟对应宿主（及其多开/已有伴随项）之后；宿主缺失回落常驻区后；锚点块不被劈开", () => {
    const anchors = ["openai", "moonshot"];
    let list: Item[] = [
      { id: "openai", family: "openai" },
      { id: "openai-2", family: "openai" },
      { id: "moonshot", family: "moonshot" },
    ];
    // ChatGPT 与 ChatGPT(Codex) 均归属 OpenAI，依次紧跟在 OpenAI 块之后
    list = insertListItem(list, { id: "chatgpt", family: "chatgpt", companionOf: "openai" }, {
      getId, getFamilyKey, getCompanionParentKey, anchorIds: anchors,
    });
    list = insertListItem(list, { id: "codex", family: "codex", companionOf: "openai" }, {
      getId, getFamilyKey, getCompanionParentKey, anchorIds: anchors,
    });
    // ChatGPT 多开优先命中态 ②，紧跟在 ChatGPT 后、Codex 前
    list = insertListItem(list, { id: "chatgpt-2", family: "chatgpt", companionOf: "openai" }, {
      getId, getFamilyKey, getCompanionParentKey, anchorIds: anchors,
    });
    // Kimi Code 归属月之暗面，紧跟在月之暗面后
    list = insertListItem(list, { id: "kimi-code", family: "kimi-code", companionOf: "moonshot" }, {
      getId, getFamilyKey, getCompanionParentKey, anchorIds: anchors,
    });
    // 再加普通第三方供应商：不能把最后一个常驻锚点 moonshot 和它的伴随项 kimi-code 劈开
    list = insertListItem(list, { id: "openrouter", family: "openrouter" }, {
      getId, getFamilyKey, getCompanionParentKey, anchorIds: anchors,
    });
    expect(list.map(getId)).toEqual([
      "openai", "openai-2", "chatgpt", "chatgpt-2", "codex",
      "moonshot", "kimi-code",
      "openrouter",
    ]);

    // 宿主已被删除时，伴随项优雅回落到常驻区后（LIFO）
    const withoutHost = insertListItem(
      list,
      { id: "claude-sub", family: "claude-sub", companionOf: "anthropic" },
      { getId, getFamilyKey, getCompanionParentKey, anchorIds: anchors },
    );
    expect(withoutHost.map(getId)).toEqual([
      "openai", "openai-2", "chatgpt", "chatgpt-2", "codex",
      "moonshot", "kimi-code",
      "claude-sub", "openrouter",
    ]);
  });

  test("态 ⑤：常驻锚点后 LIFO（MiniMax 后依次插入 1、2、3 得 3、2、1）；锚点有同族块时不劈开", () => {
    const anchors = ["openai", "minimax"];
    let list: Item[] = [
      { id: "openai", family: "openai" },
      { id: "minimax", family: "minimax" },
      { id: "minimax-2", family: "minimax" },
    ];
    list = insertListItem(list, { id: "p1", family: "openrouter" }, { getId, getFamilyKey, anchorIds: anchors });
    list = insertListItem(list, { id: "p2", family: "vercel" }, { getId, getFamilyKey, anchorIds: anchors });
    list = insertListItem(list, { id: "p3" }, { getId, getFamilyKey, anchorIds: anchors });
    expect(list.map(getId)).toEqual(["openai", "minimax", "minimax-2", "p3", "p2", "p1"]);
  });

  test("态 ④：无常驻锚点（或锚点全删）时插到下标 0（最新在前）", () => {
    let list: Item[] = [];
    list = insertListItem(list, { id: "m1" }, { getId });
    list = insertListItem(list, { id: "m2" }, { getId });
    list = insertListItem(list, { id: "m3" }, { getId });
    expect(list.map(getId)).toEqual(["m3", "m2", "m1"]);

    // 锚点全删时也退化到首位
    const res = insertListItem(list, { id: "m4" }, { getId, anchorIds: ["deleted-anchor"] });
    expect(res.map(getId)).toEqual(["m4", "m3", "m2", "m1"]);
  });

  test("upsertOrderedById：已存在原地更新不动顺序，不存在按状态机插入", () => {
    const items: Item[] = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const updated = upsertOrderedById(items, { id: "b", family: "edited" }, { getId });
    expect(updated.inserted).toBe(false);
    expect(updated.items).toEqual([{ id: "a" }, { id: "b", family: "edited" }, { id: "c" }]);

    const added = upsertOrderedById(items, { id: "d" }, { getId, anchorIds: ["a"] });
    expect(added.inserted).toBe(true);
    expect(added.items.map(getId)).toEqual(["a", "d", "b", "c"]);
  });

  test("normalizeDeletedPositions：过滤无效项并保留合法快照", () => {
    expect(
      normalizeDeletedPositions({
        valid: { afterId: "a", beforeId: "b", index: 2 },
        first: { afterId: null, beforeId: "b", index: 0 },
        bad: "oops",
        "": { afterId: null, beforeId: null, index: 0 },
      }),
    ).toEqual({
      valid: { afterId: "a", beforeId: "b", index: 2 },
      first: { afterId: null, beforeId: "b", index: 0 },
    });
  });
});
