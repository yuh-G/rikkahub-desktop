// 单树增量流式文档切分与流式表格行级稳态的纯函数契约。
// 渲染级不变式见 markdown-streaming.test.tsx。
import { describe, expect, test } from "bun:test";

import {
  advanceLiveTailBlocks,
  advanceStreamingDocument,
  createFenceScan,
  EMPTY_LIVE_TAIL_BLOCKS,
  EMPTY_STREAMING_DOCUMENT,
  isSelfSealingClosedFenceSpan,
  isStreamingTableBlock,
  parseSingleFencedCodeBlock,
  scanUnclosedFence,
  splitLiveTailBlocks,
  stabilizeStreamingTableBlock,
  STREAM_PROMOTE_RETRY_GROWTH,
  STREAM_TAIL_MIN_RETAIN_CHARS,
  STREAM_TAIL_PROMOTE_THRESHOLD,
  streamTailRenderIntervalMs,
  stripLeadingIndentCols,
} from "~/components/markdown/frozen-prefix";
import { findIncompleteFormula } from "~/components/markdown/latex-guard";

const paragraphs = (n: number, size = 400) =>
  Array.from({ length: n }, (_, i) => `第${i}段 ${"字".repeat(size)}`).join("\n\n");

describe("advanceStreamingDocument", () => {
  test("尾部未超阈值时不推进冻结水位", () => {
    const content = "短".repeat(STREAM_TAIL_PROMOTE_THRESHOLD - 10);
    const next = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, content);
    expect(next.frozenRaw).toBe("");
    expect(next.frozenBlocks).toEqual([]);
    expect(next.liveTail.active.raw).toBe(content);
  });

  test("超阈值推进冻结水位：生长中的末块永不冻结，且跨水位晋升前后绝对 key 与原文严格恒等", () => {
    const preContent = paragraphs(4);
    const preDoc = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, preContent);
    expect(preDoc.frozenBlocks.length).toBe(0);
    const preKeys = preDoc.liveTail.settled.map(
      (blk) => `${preDoc.frozenRaw.length + blk.start}:${blk.raw.slice(0, 8)}`,
    );

    const content = paragraphs(10);
    const next = advanceStreamingDocument(preDoc, content);
    expect(next.frozenRaw.length).toBeGreaterThan(0);
    expect(content.startsWith(next.frozenRaw)).toBe(true);
    expect(next.frozenBlocks.length).toBeGreaterThan(0);

    // 之前在 liveTail 中的前序块晋升进 frozenBlocks 后，绝对偏移 start 与块内容零漂移
    for (let i = 0; i < preKeys.length; i += 1) {
      const fb = next.frozenBlocks[i]!;
      expect(`${fb.start}:${fb.raw.slice(0, 8)}`).toBe(preKeys[i]!);
    }

    const tail = content.slice(next.frozenRaw.length);
    expect(tail).toContain("第9段");
    expect(next.frozenRaw).not.toContain("第9段");
  });

  test("幂等：同一 content 重复推进返回同一对象引用（StrictMode 双调安全）", () => {
    const content = paragraphs(10);
    const once = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, content);
    const twice = advanceStreamingDocument(once, content);
    expect(twice).toBe(once);
  });

  test("追加式增长：冻结前缀单调扩张，所有块的 start 严格对应 content 中的字面偏移", () => {
    let state = EMPTY_STREAMING_DOCUMENT;
    let previousFrozenLen = 0;
    for (let n = 4; n <= 24; n += 4) {
      const content = paragraphs(n);
      state = advanceStreamingDocument(state, content);
      expect(content.startsWith(state.frozenRaw)).toBe(true);
      expect(state.frozenRaw.length).toBeGreaterThanOrEqual(previousFrozenLen);
      previousFrozenLen = state.frozenRaw.length;

      for (const blk of state.frozenBlocks) {
        expect(content.slice(blk.start, blk.start + blk.raw.length)).toBe(blk.raw);
      }
      for (const blk of state.liveTail.settled) {
        const absStart = state.frozenRaw.length + blk.start;
        expect(content.slice(absStart, absStart + blk.raw.length)).toBe(blk.raw);
      }
      const activeAbsStart = state.frozenRaw.length + state.liveTail.active.start;
      expect(
        content.slice(activeAbsStart, activeAbsStart + state.liveTail.active.raw.length),
      ).toBe(state.liveTail.active.raw);
    }
    expect(previousFrozenLen).toBeGreaterThan(0);
  });

  test("content 不再以已冻结前缀开头（重新生成/编辑）→ 自动清零重来，不残留旧块", () => {
    const first = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, paragraphs(10));
    const regenerated = Array.from({ length: 10 }, (_, i) => `新${i}段 ${"新".repeat(400)}`).join(
      "\n\n",
    );
    const next = advanceStreamingDocument(first, regenerated);
    expect(regenerated.startsWith(next.frozenRaw)).toBe(true);
    expect(next.frozenRaw).not.toContain("第0段");
  });

  test("未闭合代码围栏与流式生长中表格均作为活动末块整体留在 liveTail，永不被切碎", () => {
    const codeContent = `${paragraphs(5)}\n\n\`\`\`ts\n${"const x = 1;\n".repeat(400)}`;
    const nextCode = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, codeContent);
    expect(nextCode.frozenRaw).not.toContain("```");
    expect(nextCode.liveTail.active.raw).toContain("```ts");

    const rows = Array.from({ length: 200 }, (_, i) => `| 行${i} | 值${i} |`).join("\n");
    const tableContent = `${paragraphs(5)}\n\n| 列A | 列B |\n| --- | --- |\n${rows}`;
    const nextTable = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, tableContent);
    expect(nextTable.frozenRaw).not.toContain("| 列A |");
    expect(nextTable.liveTail.active.raw).toContain("| 行199 |");
  });

  test("含脚注时保持整文单块不冻结且记录水位闸门", () => {
    const content = `${paragraphs(10)}\n\n引用脚注[^1]\n\n[^1]: 脚注内容`;
    const next = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, content);
    expect(next.frozenRaw).toBe("");
    expect(next.frozenBlocks).toEqual([]);
    expect(next.attemptedTailLength).toBe(content.length);
  });

  test("失败水位闸门：巨型单块尾部不逐帧重试晋升，涨够 RETRY_GROWTH 才刷新水位", () => {
    const fence = (lines: number) => `\`\`\`ts\n${"const x = 1;\n".repeat(lines)}`;
    const first = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, fence(400));
    expect(first.frozenRaw).toBe("");
    expect(first.attemptedTailLength).toBeGreaterThan(0);

    const slightly = `${fence(400)}y`;
    const second = advanceStreamingDocument(first, slightly);
    expect(second.attemptedTailLength).toBe(first.attemptedTailLength);

    const grown = fence(400 + Math.ceil(STREAM_PROMOTE_RETRY_GROWTH / 13) + 1);
    const retried = advanceStreamingDocument(first, grown);
    expect(retried.attemptedTailLength).toBe(grown.length);
  });

  test("高速流淡入不断尾保护：新段刚起头不足 380 字时，上一散文段留在 liveTail 完成淡入", () => {
    const content = `${paragraphs(5)}\n\n刚起头六个字`;
    const next = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, content);
    const tail = content.slice(next.frozenRaw.length);

    expect(next.frozenRaw.length).toBeGreaterThan(0);
    expect(tail).toContain("第4段");
    expect(tail).toContain("刚起头六个字");
    expect(tail.length).toBeGreaterThanOrEqual(STREAM_TAIL_MIN_RETAIN_CHARS);
  });

  test("已闭合代码块与表格（含 <512 字中小型块）封口后即刻晋升进 frozenBlocks，不被 380 字散文淡入窗口拖留，且 key 零漂移", () => {
    const heavyCode = `\`\`\`tsx\n${"const value = 12345;\n".repeat(100)}\`\`\``;
    const preCode = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, heavyCode);
    const codeKeyBefore = preCode.frozenRaw.length + preCode.liveTail.active.start;

    const contentAfterCode = `${heavyCode}\n\n简短总结`;
    const promotedCode = advanceStreamingDocument(preCode, contentAfterCode);
    expect(promotedCode.frozenBlocks.length).toBe(1);
    expect(promotedCode.frozenBlocks[0]!.start).toBe(codeKeyBefore);
    expect(promotedCode.liveTail.active.raw).toBe("简短总结");

    const shortCode = "```js\nconst a = 1;\nconst b = 2;\n```";
    const promotedShortCode = advanceStreamingDocument(
      EMPTY_STREAMING_DOCUMENT,
      `${shortCode}\n后文继续`,
    );
    expect(promotedShortCode.frozenBlocks.length).toBe(1);
    expect(promotedShortCode.frozenBlocks[0]!.raw.trimEnd()).toBe(shortCode);
    expect(promotedShortCode.liveTail.active.raw).toBe("后文继续");

    const heavyTable =
      "| 列A | 列B | 列C |\n| --- | --- | --- |\n" +
      Array.from({ length: 110 }, (_, i) => `| 行${i} | 数据${i} | 描述${i} |`).join("\n");
    const contentAfterTable = `${heavyTable}\n\n简短总结`;
    const promotedTable = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, contentAfterTable);
    expect(promotedTable.frozenBlocks.length).toBe(1);
    expect(promotedTable.frozenBlocks[0]!.raw.trimEnd()).toBe(heavyTable);
    expect(promotedTable.liveTail.active.raw).toBe("简短总结");
  });
  test("超长单换行连续思维链与一镜到底长列表：块内无损子切分持续推进冻结水位，key 前缀不变且不劈裂行内语法", () => {
    // 1. 模拟无空行（仅单 \n 软换行）的 80 行推理意识流（CommonMark 原生仅 1 个 <p>）
    const lines = Array.from(
      { length: 80 },
      (_, i) => `第${i + 1}步推理：检查状态机 user_id_${i} 在高频帧下的 **收敛性质** 与 \`O(1)\` 复杂度约束。`,
    );
    let doc = EMPTY_STREAMING_DOCUMENT;
    const seenBlockRawByStart = new Map<number, string>();

    for (let count = 5; count <= lines.length; count += 5) {
      const partial = lines.slice(0, count).join("\n");
      doc = advanceStreamingDocument(doc, partial);
      for (const fb of doc.frozenBlocks) {
        expect(partial.slice(fb.start, fb.start + fb.raw.length)).toBe(fb.raw);
        const prevRaw = seenBlockRawByStart.get(fb.start);
        if (prevRaw !== undefined) expect(fb.raw).toBe(prevRaw);
        seenBlockRawByStart.set(fb.start, fb.raw);
      }
      for (const blk of doc.liveTail.settled) {
        const absStart = doc.frozenRaw.length + blk.start;
        expect(partial.slice(absStart, absStart + blk.raw.length)).toBe(blk.raw);
        const prevRaw = seenBlockRawByStart.get(absStart);
        if (prevRaw !== undefined) expect(blk.raw).toBe(prevRaw);
        seenBlockRawByStart.set(absStart, blk.raw);
      }
    }

    expect(doc.frozenBlocks.length).toBeGreaterThanOrEqual(3);
    expect(doc.liveTail.active.raw.length).toBeLessThan(1200);
    expect(doc.frozenBlocks[0]!.seamToNext).toBe("soft-paragraph");
    expect(doc.frozenBlocks[1]!.seamFromPrev).toBe("soft-paragraph");

    // 2. 模拟 50 项含空行的松散有序列表（CommonMark 原生仅 1 个 <ol>）
    const listItems = Array.from(
      { length: 50 },
      (_, i) => `${i + 1}. **核查项 ${i + 1}**：验证列表子块切分后 \`start=${i + 1}\` 序号与间距零跳变。`,
    ).join("\n\n");
    const listDoc = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, listItems);
    expect(listDoc.frozenBlocks.length).toBeGreaterThanOrEqual(2);
    expect(listDoc.liveTail.active.raw.length).toBeLessThan(1200);
    expect(listDoc.frozenBlocks[0]!.seamToNext).toBe("list");
    expect(listDoc.frozenBlocks[1]!.seamFromPrev).toBe("list");
    expect(listDoc.frozenBlocks[1]!.raw).toMatch(/^\d+\. \*\*核查项/);
  });
});

describe("stabilizeStreamingTableBlock(流式 GFM 表格行级稳态)", () => {
  const baseTable = "| 模块 | 耗时 | 说明 |\n| --- | --- | --- |\n| 解析 | 12ms | 稳定 |";

  test("换行后刚吐出空白或孤立 `|` 时回退至上一完整行，杜绝空白鬼影行闪烁", () => {
    expect(stabilizeStreamingTableBlock(`${baseTable}\n`)).toBe(baseTable);
    expect(stabilizeStreamingTableBlock(`${baseTable}\n|`)).toBe(baseTable);
    expect(stabilizeStreamingTableBlock(`${baseTable}\n|   `)).toBe(baseTable);
  });

  test("未补齐列数或未闭合尾管道符的半截残行暂缓上屏，防止首列吞并文本造成列宽横跳", () => {
    expect(stabilizeStreamingTableBlock(`${baseTable}\n| 渲染`)).toBe(baseTable);
    expect(stabilizeStreamingTableBlock(`${baseTable}\n| 渲染 | 8ms`)).toBe(baseTable);
    expect(stabilizeStreamingTableBlock(`${baseTable}\n| 渲染 | 8ms | 丝滑`)).toBe(baseTable);
  });

  test("新行补齐列数并以管道符闭合后立即放行，超长单行单元格（>=160 字）亦渐进放行", () => {
    const completeNextRow = `${baseTable}\n| 渲染 | 8ms | 丝滑 |`;
    expect(stabilizeStreamingTableBlock(completeNextRow)).toBe(completeNextRow);

    const longRow = `${baseTable}\n| 渲染 | ${"长文本描述".repeat(35)}`;
    expect(stabilizeStreamingTableBlock(longRow)).toBe(longRow);
  });
});

describe("streamTailRenderIntervalMs & scanUnclosedFence(巨型尾部自适应节奏档位)", () => {
  test("普通散文 <8KB 保持 0ms 满帧，流式表格 >=1.2KB 与未闭合代码围栏 >=6KB 按档降频保帧率", () => {
    expect(streamTailRenderIntervalMs(0, false, false)).toBe(0);
    expect(streamTailRenderIntervalMs(4 * 1024, false, false)).toBe(0);
    expect(streamTailRenderIntervalMs(8 * 1024 - 1, false, false)).toBe(0);
    expect(streamTailRenderIntervalMs(8 * 1024, false, false)).toBe(33);
    expect(streamTailRenderIntervalMs(16 * 1024, false, false)).toBe(66);
    expect(streamTailRenderIntervalMs(8 * 1024, false, true)).toBe(50);

    expect(streamTailRenderIntervalMs(6 * 1024 - 1, true, false)).toBe(0);
    expect(streamTailRenderIntervalMs(6 * 1024, true, false)).toBe(33);
    expect(streamTailRenderIntervalMs(16 * 1024, true, false)).toBe(66);
    expect(streamTailRenderIntervalMs(3 * 1024, true, true)).toBe(66);

    expect(streamTailRenderIntervalMs(1199, false, false, true)).toBe(0);
    expect(streamTailRenderIntervalMs(1200, false, false, true)).toBe(50);
    expect(streamTailRenderIntervalMs(3 * 1024, false, false, true)).toBe(66);
    expect(streamTailRenderIntervalMs(8 * 1024, false, false, true)).toBe(80);
    expect(streamTailRenderIntervalMs(1024, false, true, true)).toBe(80);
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
    expect(s1.settled.map((b) => b.raw.trimEnd())).toEqual([code, table]);
    expect(s1.active.raw).toBe("总结起");

    const s2 = advanceLiveTailBlocks(s1, `${code}\n\n${table}\n\n总结起笔继续`);
    expect(s2.settled).toBe(s1.settled);
    expect(s2.active.raw).toBe("总结起笔继续");
    expect(advanceLiveTailBlocks(s2, s2.rawTail)).toBe(s2);

    const t1 = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, `${code}\n\n${table}\n`);
    expect(t1.settled.map((b) => b.raw)).toEqual([code]);
    const t2 = advanceLiveTailBlocks(t1, `${code}\n\n${table}\n| 3 | 4 |\n| 5 |`);
    expect(t2.settled).toBe(t1.settled);
    expect(t2.active.raw).toContain("| 5 |");

    const regexCode = "```js\nconst re = /\\[/;\n```";
    expect(splitLiveTailBlocks(`${regexCode}\n\n后续普通段落`)).toEqual([regexCode, "后续普通段落"]);
    expect(splitLiveTailBlocks("行内提及 `\\[` 符号。\n\n后续独立段落")).toEqual([
      "行内提及 `\\[` 符号。",
      "后续独立段落",
    ]);

    const closedFirst = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, "```ts\nconst a = 1;\n```");
    const burstSecond = advanceLiveTailBlocks(
      closedFirst,
      "```ts\nconst a = 1;\n```\n\n中间说明\n\n```py\nprint(1)",
    );
    expect(burstSecond.settled.map((b) => b.raw)).toEqual(["```ts\nconst a = 1;\n```", "中间说明"]);
    expect(burstSecond.active.raw).toBe("```py\nprint(1)");

    const tblEnd = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, `${table}\n`);
    const postHeading = advanceLiveTailBlocks(tblEnd, `${table}\n# 总结`);
    expect(postHeading.settled.length).toBe(1);
    expect(postHeading.active.raw).toBe("# 总结");

    const postPipeHeading = advanceLiveTailBlocks(tblEnd, `${table}\n## 方案 A | B\n`);
    expect(postPipeHeading.settled.length).toBe(1);
    expect(postPipeHeading.active.raw).toContain("## 方案 A | B");

    const spacedBlank = advanceLiveTailBlocks(EMPTY_LIVE_TAIL_BLOCKS, "第一段\n\n ");
    const afterSpacedBlank = advanceLiveTailBlocks(spacedBlank, "第一段\n\n 第二段");
    expect(afterSpacedBlank.settled.map((b) => b.raw)).toEqual(["第一段"]);
    expect(afterSpacedBlank.active.raw).toBe(" 第二段");
  });

  test("scanUnclosedFence 增量识别未闭合与已闭合代码围栏（支持 ``` 与 ~~~）", () => {
    const scan = createFenceScan();
    expect(scanUnclosedFence(scan, "普通散文\n第二行")).toBe(false);
    expect(scanUnclosedFence(scan, "普通散文\n第二行\n```ts\nconst a = 1;")).toBe(true);
    expect(scanUnclosedFence(scan, "普通散文\n第二行\n```ts\nconst a = 1;\n```\n结尾")).toBe(false);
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
    expect(parseSingleFencedCodeBlock("```ts\nconst x = 1;", false)).toBeNull();
    expect(parseSingleFencedCodeBlock("```math\nx^2 + y^2\n```", false)).toBeNull();
    expect(parseSingleFencedCodeBlock("```\nsingle\n```", false)).toBeNull();
    expect(parseSingleFencedCodeBlock("```\nline1\nline2\n```", false)).toEqual({
      language: "",
      code: "line1\nline2",
    });
    expect(parseSingleFencedCodeBlock("```ts\na\n```\n\n后续段落", true)).toBeNull();
    expect(parseSingleFencedCodeBlock("   ```ts\nconst indented = 1;\n   ```", false)).toEqual({
      language: "ts",
      code: "const indented = 1;",
    });
  });

  test("单换行紧接闭合代码围栏（无空行分隔）即刻自封口晋升 frozenBlocks，无需等待双换行", () => {
    const bigFence = `\`\`\`html\n${"<div>node</div>\n".repeat(60)}\`\`\`\n`;
    expect(isSelfSealingClosedFenceSpan(bigFence)).toBe(true);
    expect(isSelfSealingClosedFenceSpan("```html\n<div>node</div>\n```")).toBe(false);

    const streamingAfterSingleNl = `前导说明：\n${bigFence}紧接单换行后的正常推理文字`;
    const state = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, streamingAfterSingleNl);
    expect(state.frozenBlocks.some((b) => b.raw.includes("<div>node</div>"))).toBe(true);
    expect(state.liveTail.active.raw).toBe("紧接单换行后的正常推理文字");
  });

  test("列表项内嵌缩进代码围栏无损子切分：代码块直通冻结且跨水位保持 dedentCols，退出到 2. 自动归零", () => {
    const indentedCode = Array.from(
      { length: 45 },
      (_, i) => `   const step_${i} = ${i} * 2;`,
    ).join("\n");
    const step1WithFenceAndProse = [
      "1. 先构建列表项内的核心实现：",
      "   ```ts",
      indentedCode,
      "   ```",
      "   在此基础上继续推导列表项内部的相位耦合细节与边界收敛条件。",
    ].join("\n");

    const s1 = advanceStreamingDocument(EMPTY_STREAMING_DOCUMENT, step1WithFenceAndProse);
    expect(step1WithFenceAndProse.startsWith(s1.frozenRaw)).toBe(true);
    const frozenFence = s1.frozenBlocks.find((b) => b.raw.includes("```ts"));
    expect(frozenFence).toBeDefined();
    expect(frozenFence!.dedentCols).toBe(3);
    expect(
      parseSingleFencedCodeBlock(
        stripLeadingIndentCols(frozenFence!.raw, frozenFence!.dedentCols ?? 0),
        false,
      )?.language,
    ).toBe("ts");
    expect(s1.tailLeadingDedentCols).toBe(3);
    expect(s1.liveTail.active.dedentCols).toBe(3);
    expect(s1.liveTail.active.raw).toContain("在此基础上继续推导");

    // 继续追加列表项 2. 退出前一项缩进：后续顶层项 dedentCols 自动恢复 0，且历史冻结 key 恒定不变
    const withStep2 = `${step1WithFenceAndProse}\n2. 进入第二阶段校验并汇总结论`;
    const s2 = advanceStreamingDocument(s1, withStep2);
    expect(s2.frozenBlocks[0]?.start).toBe(s1.frozenBlocks[0]?.start);
    expect(s2.frozenBlocks[1]?.start).toBe(s1.frozenBlocks[1]?.start);
    expect(s2.liveTail.active.dedentCols).toBe(0);
    expect(s2.liveTail.active.raw).toContain("2. 进入第二阶段校验");
  });

  test("findIncompleteFormula 跳过列表缩进的 ~~~ 与 ``` 代码围栏，不把围栏内 $PATH 误判为未闭合公式", () => {
    const indentedTilde = "1. 示例脚本：\n   ~~~bash\n   echo $PATH && echo $HOME\n   ~~~\n   正常文字";
    expect(findIncompleteFormula(indentedTilde)).toBeNull();

    const indentedBacktick = "1. 示例脚本：\n   ```sh\n   echo $USER\n   ```\n   结尾公式 $x + y";
    expect(findIncompleteFormula(indentedBacktick)?.opener).toBe("$");
  });
});
