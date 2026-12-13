// 流式前缀冻结的纯函数契约:晋升/回看/清零/幂等。渲染级不变式(前缀+尾部与整文
// 渲染一致)见 markdown-streaming.test.tsx。
import { describe, expect, test } from "bun:test";

import {
  advanceFrozenPrefix,
  advanceLiveTailBlocks,
  createFenceScan,
  EMPTY_FROZEN_PREFIX,
  EMPTY_LIVE_TAIL_BLOCKS,
  isStreamingTableBlock,
  parseSingleFencedCodeBlock,
  scanUnclosedFence,
  splitLiveTailBlocks,
  STREAM_PROMOTE_RETRY_GROWTH,
  STREAM_TAIL_MIN_RETAIN_CHARS,
  STREAM_TAIL_PROMOTE_THRESHOLD,
  streamTailRenderIntervalMs,
} from "~/components/markdown/frozen-prefix";

const identity = (s: string) => s;
const paragraphs = (n: number, size = 400) =>
  Array.from({ length: n }, (_, i) => `第${i}段 ${"字".repeat(size)}`).join("\n\n");

describe("advanceFrozenPrefix", () => {
  test("尾部未超阈值不晋升", () => {
    const content = "短".repeat(STREAM_TAIL_PROMOTE_THRESHOLD - 10);
    expect(advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity)).toBe(EMPTY_FROZEN_PREFIX);
  });

  test("超阈值晋升完整块;生长中的末块(及其空行分隔)永不晋升", () => {
    const content = paragraphs(10);
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw.length).toBeGreaterThan(0);
    expect(content.startsWith(next.raw)).toBe(true);
    // marked 把空行当独立 space token:回看 HOLDBACK=2 块 =「空行 + 生长中的末段」。
    // 末段必须留在活动尾部,且尾部以空行分隔符开头(晋升的内容块已被空行封口)。
    const tail = content.slice(next.raw.length);
    expect(tail).toContain("第9段");
    expect(next.raw).not.toContain("第9段");
    expect(tail.startsWith("\n\n")).toBe(true);
  });

  test("幂等:同一 content 重复推进结果不变(StrictMode 双调安全)", () => {
    const content = paragraphs(10);
    const once = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    const twice = advanceFrozenPrefix(once, content, identity);
    expect(twice).toEqual(once);
  });

  test("追加式增长:前缀单调扩张且始终是 content 字面前缀", () => {
    let prefix = EMPTY_FROZEN_PREFIX;
    let previousRawLength = 0;
    for (let n = 4; n <= 24; n += 4) {
      const content = paragraphs(n);
      prefix = advanceFrozenPrefix(prefix, content, identity);
      expect(content.startsWith(prefix.raw)).toBe(true);
      expect(prefix.raw.length).toBeGreaterThanOrEqual(previousRawLength);
      previousRawLength = prefix.raw.length;
    }
    expect(previousRawLength).toBeGreaterThan(0);
  });

  test("content 不再以前缀开头(重新生成)→ 清零重来,不残留旧前缀", () => {
    const first = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, paragraphs(10), identity);
    const regenerated = Array.from({ length: 10 }, (_, i) => `新${i}段 ${"新".repeat(400)}`).join(
      "\n\n",
    );
    const next = advanceFrozenPrefix(first, regenerated, identity);
    expect(regenerated.startsWith(next.raw)).toBe(true);
    expect(next.raw).not.toContain("第0段");
  });

  test("未闭合代码围栏是单块,永不被切进前缀", () => {
    const content = `${paragraphs(5)}\n\n\`\`\`ts\n${"const x = 1;\n".repeat(400)}`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw).not.toContain("```");
    expect(content.slice(next.raw.length)).toContain("```ts");
  });

  test("流式表格是单块,整体留在活动尾部", () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| 行${i} | 值${i} |`).join("\n");
    const content = `${paragraphs(5)}\n\n| 列A | 列B |\n| --- | --- |\n${rows}`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw).not.toContain("| 列A |");
    expect(content.slice(next.raw.length)).toContain("| 行199 |");
  });

  test("含脚注时整文单块(Streamdown 语义),不晋升且记录失败水位", () => {
    const content = `${paragraphs(10)}\n\n引用脚注[^1]\n\n[^1]: 脚注内容`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw).toBe("");
    expect(next.attemptedTailLength).toBe(content.length);
  });

  test("失败水位闸门:巨型单块尾部不逐帧重试块切分,涨够 RETRY_GROWTH 才再试", () => {
    // 单个未闭合围栏 = 永远切不出可晋升块的巨型尾部(流式表格同类)
    const fence = (lines: number) => `\`\`\`ts\n${"const x = 1;\n".repeat(lines)}`;
    const first = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, fence(400), identity);
    expect(first.raw).toBe("");
    expect(first.attemptedTailLength).toBeGreaterThan(0);
    // 小步增长(不足 RETRY_GROWTH):原对象直接返回 = 未做任何块切分
    const slightly = fence(400) + "y";
    expect(advanceFrozenPrefix(first, slightly, identity)).toBe(first);
    // 涨够 RETRY_GROWTH:重试并刷新失败水位
    const grown = fence(400 + Math.ceil(STREAM_PROMOTE_RETRY_GROWTH / 13) + 1);
    const retried = advanceFrozenPrefix(first, grown, identity);
    expect(retried.attemptedTailLength).toBe(grown.length);
  });

  test("晋升成功后失败水位复位", () => {
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, paragraphs(10), identity);
    expect(next.raw.length).toBeGreaterThan(0);
    expect(next.attemptedTailLength).toBe(0);
  });

  test("chunks 记录各次增量晋升的预处理分片，拼接结果与整段预处理一致", () => {
    const upper = (s: string) => s.replaceAll("字", "X");
    let prefix = EMPTY_FROZEN_PREFIX;
    prefix = advanceFrozenPrefix(prefix, paragraphs(10), upper);
    expect(prefix.chunks.length).toBe(1);
    prefix = advanceFrozenPrefix(prefix, paragraphs(20), upper);
    expect(prefix.chunks.length).toBe(2);
    expect(prefix.chunks.join("")).toBe(upper(prefix.raw));
  });

  test("高速流淡入不断尾保护：新段刚起头不足 380 字时，上一自然段保留在 liveTail 完成淡入且接缝仍以空行对齐", () => {
    // 前 5 段约 2030 字（已超 1800 晋升阈值），第 6 段刚刚吐出 6 个字
    const content = `${paragraphs(5)}\n\n刚起头六个字`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    const tail = content.slice(next.raw.length);

    expect(next.raw.length).toBeGreaterThan(0);
    // 第 4 段仍在淡入窗口内，必须与刚起头的末段一起留在活动尾部，绝不被提前切进冻结块
    expect(tail).toContain("第4段");
    expect(tail).toContain("刚起头六个字");
    expect(tail.length).toBeGreaterThanOrEqual(STREAM_TAIL_MIN_RETAIN_CHARS);
    expect(tail.startsWith("\n\n")).toBe(true);

    // 即使被保留的倒数第二段本身超过 1800 字，StrictMode 同一 content 二次调用也严格幂等（引用相等，零重复 lex）
    const hugePenultimate = `${"首段".repeat(250)}\n\n${"大段".repeat(1000)}\n\n刚起头`;
    const once = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, hugePenultimate, identity);
    const twice = advanceFrozenPrefix(once, hugePenultimate, identity);
    expect(twice).toBe(once);
  });

  test("已闭合的代码块与表格不参与墨水淡入：新段刚起头即刻晋升，不再被 380 字回看拖回 liveTail", () => {
    const heavyCode = `\`\`\`tsx\n${"const value = 12345;\n".repeat(100)}\`\`\``;
    const contentAfterCode = `${heavyCode}\n\n简短总结`;
    const promotedCode = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, contentAfterCode, identity);
    expect(promotedCode.raw).toBe(heavyCode);
    expect(contentAfterCode.slice(promotedCode.raw.length)).toBe("\n\n简短总结");

    const heavyTable =
      "| 列A | 列B | 列C |\n| --- | --- | --- |\n" +
      Array.from({ length: 110 }, (_, i) => `| 行${i} | 数据${i} | 描述${i} |`).join("\n");
    const contentAfterTable = `${heavyTable}\n\n简短总结`;
    const promotedTable = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, contentAfterTable, identity);
    expect(promotedTable.raw.trimEnd()).toBe(heavyTable);
    expect(contentAfterTable.slice(promotedTable.raw.length).trimStart()).toBe("简短总结");
  });
});

describe("streamTailRenderIntervalMs & scanUnclosedFence(巨型尾部自适应节奏档位)", () => {
  test("普通散文 <4KB 保持 0ms 满帧，流式表格 >=1.2KB 与未闭合代码围栏 >=4KB 按档降频保 120Hz", () => {
    expect(streamTailRenderIntervalMs(0, false, false)).toBe(0);
    expect(streamTailRenderIntervalMs(4 * 1024 - 1, false, false)).toBe(0);
    expect(streamTailRenderIntervalMs(4 * 1024, false, false)).toBe(33);
    expect(streamTailRenderIntervalMs(16 * 1024, false, false)).toBe(66);
    expect(streamTailRenderIntervalMs(4 * 1024, false, true)).toBe(66);

    expect(streamTailRenderIntervalMs(4 * 1024 - 1, true, false)).toBe(0);
    expect(streamTailRenderIntervalMs(4 * 1024, true, false)).toBe(33);
    expect(streamTailRenderIntervalMs(16 * 1024, true, false)).toBe(66);
    expect(streamTailRenderIntervalMs(3 * 1024, true, true)).toBe(66);

    // 流式单块表格专属档位
    expect(streamTailRenderIntervalMs(1199, false, false, true)).toBe(0);
    expect(streamTailRenderIntervalMs(1200, false, false, true)).toBe(33);
    expect(streamTailRenderIntervalMs(4 * 1024, false, false, true)).toBe(50);
    expect(streamTailRenderIntervalMs(12 * 1024, false, false, true)).toBe(66);
    expect(streamTailRenderIntervalMs(1024, false, true, true)).toBe(66);
  });

  test("isStreamingTableBlock 精准识别 GFM 表格并排除 setext 标题与普通散文", () => {
    expect(isStreamingTableBlock("| 列A | 列B |\n| --- | --- |\n| 1 | 2 |")).toBe(true);
    expect(isStreamingTableBlock("| 单列 |\n| :---: |\n| 值 |")).toBe(true);
    expect(isStreamingTableBlock("A | B\n--- | ---\n1 | 2")).toBe(true);
    expect(isStreamingTableBlock("普通标题 | 副标题\n---")).toBe(false);
    expect(isStreamingTableBlock("普通散文无表格")).toBe(false);
  });

  test("advanceLiveTailBlocks 增量同步切块：已完成块引用稳定，行内/代码围栏/表格追加走 O(1) 快速路径", () => {
    const code = "```ts\nconst x = 1;\n```";
    const table = "| A | B |\n| --- | --- |\n| 1 | 2 |";
    const s1 = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, `${code}\n\n${table}\n\n总结起`);
    expect(s1.settledBlocks.map((b) => b.trimEnd())).toEqual([code, table]);
    expect(s1.activeBlock).toBe("总结起");

    // 行内继续吐字：settledBlocks 数组引用完全不变（零重解析、零 React.memo 穿透）
    const s2 = advanceLiveTailBlocks(s1, `${code}\n\n${table}\n\n总结起笔继续`);
    expect(s2.settledBlocks).toBe(s1.settledBlocks);
    expect(s2.activeBlock).toBe("总结起笔继续");

    // StrictMode 幂等：相同 rawTail 返回原状态引用
    expect(advanceLiveTailBlocks(s2, s2.rawTail)).toBe(s2);

    // 表格连续增行快速路径保持前序已完成代码块稳定
    const t1 = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, `${code}\n\n${table}\n`);
    expect(t1.settledBlocks).toEqual([code]);
    const t2 = advanceLiveTailBlocks(t1, `${code}\n\n${table}\n| 3 | 4 |\n| 5 |`);
    expect(t2.settledBlocks).toBe(t1.settledBlocks);
    expect(t2.activeBlock).toContain("| 5 |");

    // 围栏代码内字面量 `\[` 与行内代码 `` `\[` `` 均不会误合并后续段落
    const regexCode = "```js\nconst re = /\\[/;\n```";
    expect(splitLiveTailBlocks(`${regexCode}\n\n后续普通段落`)).toEqual([regexCode, "后续普通段落"]);
    expect(splitLiveTailBlocks("行内提及 `\\[` 符号。\n\n后续独立段落")).toEqual([
      "行内提及 `\\[` 符号。",
      "后续独立段落",
    ]);

    // 闭合围栏后突发紧跟散文与第二个未闭合围栏：绝不粘连成同一活动块
    const closedFirst = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, "```ts\nconst a = 1;\n```");
    const burstSecond = advanceLiveTailBlocks(
      closedFirst,
      "```ts\nconst a = 1;\n```\n\n中间说明\n\n```py\nprint(1)",
    );
    expect(burstSecond.settledBlocks).toEqual(["```ts\nconst a = 1;\n```", "中间说明"]);
    expect(burstSecond.activeBlock).toBe("```py\nprint(1)");

    // 表格结束后首行非表格文本/含 `|` 标题/含空格空行立刻脱出表格块；尾随空格空行后新段不粘连
    const tblEnd = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, `${table}\n`);
    const postHeading = advanceLiveTailBlocks(tblEnd, `${table}\n# 总结`);
    expect(postHeading.settledBlocks.length).toBe(1);
    expect(postHeading.activeBlock).toBe("# 总结");

    const postPipeHeading = advanceLiveTailBlocks(tblEnd, `${table}\n## 方案 A | B\n`);
    expect(postPipeHeading.settledBlocks.length).toBe(1);
    expect(postPipeHeading.activeBlock).toContain("## 方案 A | B");

    const spacedBlank = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, "第一段\n\n ");
    const afterSpacedBlank = advanceLiveTailBlocks(spacedBlank, "第一段\n\n 第二段");
    expect(afterSpacedBlank.settledBlocks).toEqual(["第一段"]);
    expect(afterSpacedBlank.activeBlock).toBe(" 第二段");

    // frozenPrefix 晋升前后，保留块的绝对文档偏移键（prefix.raw.length + blockStart）严格不变
    const prePromoteContent = `${paragraphs(4)}\n\n${code}`;
    const prePrefix = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, prePromoteContent, identity);
    const preTail = prePromoteContent.slice(prePrefix.raw.length);
    const preLive = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, preTail);
    const codeAbsOffsetBefore = prePrefix.raw.length + preLive.lastBlockStart;

    const postPromoteContent = `${prePromoteContent}\n\n${"补充说明".repeat(250)}`;
    const postPrefix = advanceFrozenPrefix(prePrefix, postPromoteContent, identity);
    const postTail = postPromoteContent.slice(postPrefix.raw.length);
    const postLive = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, postTail);
    expect(postPrefix.raw.length).toBeGreaterThan(prePrefix.raw.length);
    const codeIndexAfter = postLive.settledBlocks.findIndex((b) => b.trimEnd() === code);
    if (codeIndexAfter >= 0) {
      expect(postPrefix.raw.length + postLive.settledBlockStarts[codeIndexAfter]!).toBe(
        codeAbsOffsetBefore,
      );
    }
  });

  test("scanUnclosedFence 增量识别未闭合与已闭合代码围栏（支持 ``` 与 ~~~）", () => {
    const scan = createFenceScan();
    expect(scanUnclosedFence(scan, "普通散文\n第二行")).toBe(false);
    expect(scanUnclosedFence(scan, "普通散文\n第二行\n```ts\nconst a = 1;")).toBe(true);
    expect(scanUnclosedFence(scan, "普通散文\n第二行\n```ts\nconst a = 1;\n```\n结尾")).toBe(false);
    // 非前缀重置时同样正确识别波浪号围栏
    expect(scanUnclosedFence(scan, "~~~python\nprint(1)")).toBe(true);
    expect(scanUnclosedFence(scan, "~~~python\nprint(1)\n~~~")).toBe(false);
  });

  test("parseSingleFencedCodeBlock 精准提取未闭合与已闭合纯代码围栏，并对 math/单行无语言/多块保守回退", () => {
    expect(parseSingleFencedCodeBlock("```ts\n", true)).toEqual({ language: "ts", code: "" });
    expect(parseSingleFencedCodeBlock("```ts\nconst x = 1;", true)).toEqual({
      language: "ts",
      code: "const x = 1;",
    });
    expect(parseSingleFencedCodeBlock("```ts\nconst x = 1;\n", true)).toEqual({
      language: "ts",
      code: "const x = 1;",
    });
    expect(parseSingleFencedCodeBlock("```ts\nconst x = 1;\n\n", true)).toEqual({
      language: "ts",
      code: "const x = 1;\n",
    });
    expect(parseSingleFencedCodeBlock("~~~python\ndef f():\n  pass", true)).toEqual({
      language: "python",
      code: "def f():\n  pass",
    });
    expect(parseSingleFencedCodeBlock("```ts\nconst x = 1;\n```\n\n", false)).toEqual({
      language: "ts",
      code: "const x = 1;",
    });
    expect(parseSingleFencedCodeBlock("````markdown\n```js\na\n```\n````", false)).toEqual({
      language: "markdown",
      code: "```js\na\n```",
    });
    // 未闭合围栏在 isLast=false (allowUnclosed=false) 时不得命中
    expect(parseSingleFencedCodeBlock("```ts\nconst x = 1;", false)).toBeNull();
    // math 围栏必须回退交给 KaTeX 管线
    expect(parseSingleFencedCodeBlock("```math\nx^2 + y^2\n```", false)).toBeNull();
    // 无语言且单行无换行的围栏回退以保持既有 inline-code 行为
    expect(parseSingleFencedCodeBlock("```\nsingle\n```", false)).toBeNull();
    expect(parseSingleFencedCodeBlock("```\nline1\nline2\n```", false)).toEqual({
      language: "",
      code: "line1\nline2",
    });
    // 闭合围栏后紧跟另一段落时必须回退
    expect(parseSingleFencedCodeBlock("```ts\na\n```\n\n后续段落", true)).toBeNull();
  });
});
