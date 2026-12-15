import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import Markdown from "~/components/markdown/markdown";

describe("Issue #48 Markdown 单换行与缩进空白无损渲染契约", () => {
  test("段落内单换行 \\n 渲染为 <br/>，与输入框多行格式一致", () => {
    const html = renderToStaticMarkup(
      React.createElement(Markdown, {
        content: "一一一一\n二二二二二\n三三三三三三",
      }),
    );
    expect(html).toContain("一一一一<br/>");
    expect(html).toContain("二二二二二<br/>");
    expect(html).toContain("三三三三三三");
  });

  test("多级前导缩进、首行缩进与行内连续对齐空格均还原为真实 ASCII 空格（零 NBSP 污染）", () => {
    const treeText = "  首行缩进两格\n根节点\n  子节点 A\n    孙节点 B\n姓名：张三    年龄：25";
    const html = renderToStaticMarkup(
      React.createElement(Markdown, {
        content: treeText,
      }),
    );

    expect(html).toContain('<span class="whitespace-pre-wrap">  </span>首行缩进两格<br/>');
    expect(html).toContain('<span class="whitespace-pre-wrap">  </span>子节点 A<br/>');
    expect(html).toContain('<span class="whitespace-pre-wrap">    </span>孙节点 B<br/>');
    expect(html).toContain('姓名：张三<span class="whitespace-pre-wrap">    </span>年龄：25');
    expect(html).not.toContain("\u00A0");
    expect(html).not.toContain("&nbsp;");
  });

  test("列表项与引用块自动扣除语法基准列宽，仅还原用户额外书写的缩进且不破坏嵌套列表", () => {
    const sample = [
      "- **第一点**：说明 A",
      "  同级续行 B",
      "    额外缩进两格 C",
      "  - 嵌套子项 D",
      "",
      "> 引用第一行",
      ">   引用内缩进两格",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(Markdown, {
        content: sample,
      }),
    );

    // 同级续行（2 空格对齐 `- ` 后第 3 列）不应多出额外缩进 span
    expect(html).not.toContain('<span class="whitespace-pre-wrap">  </span>同级续行 B');
    // 4 空格续行扣除 2 列基准后精确保留 2 格真实缩进
    expect(html).toContain('<span class="whitespace-pre-wrap">  </span>额外缩进两格 C');
    // 嵌套子列表与引用块缩进均完整保留
    expect(html).toContain(">嵌套子项 D<");
    expect(html).toContain('<span class="whitespace-pre-wrap">  </span>引用内缩进两格');
  });

  test("流式动画态与静态完成态输出一致，且不触碰 KaTeX 数学公式与表格", () => {
    const sample = "公式 $a   +   b$ 与正文\n  缩进第二行\n\n$$\nx   +   y = z\n$$";
    const streamingHtml = renderToStaticMarkup(
      React.createElement(Markdown, {
        content: sample,
        isAnimating: true,
      }),
    );
    const staticHtml = renderToStaticMarkup(
      React.createElement(Markdown, {
        content: sample,
        isAnimating: false,
      }),
    );

    for (const html of [streamingHtml, staticHtml]) {
      expect(html).toContain("katex");
      expect(html).toContain("a   +   b");
      expect(html).toContain("x   +   y = z");
      expect(html).toContain('<span class="whitespace-pre-wrap">  </span>缩进第二行');
    }
  });
});
