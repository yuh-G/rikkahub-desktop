import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import Markdown from "~/components/markdown/markdown";
import { matrixToCsv } from "~/components/markdown/table";
import { buildCitationInfoMap } from "~/components/message/chat-message";
import { TooltipProvider } from "~/components/ui/tooltip";

const APP_CSS = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
const MARKDOWN_CSS = readFileSync(
  join(import.meta.dir, "..", "components", "markdown", "markdown.css"),
  "utf8",
);

describe("专题五排版体系与出版级 Markdown 契约", () => {
  test("--rikkahub-code-font 等宽回退链优先于比例字体(--font-sans)", () => {
    const match = APP_CSS.match(/--rikkahub-code-font:\s*([^;]+);/s);
    expect(match).toBeTruthy();
    const chain = match![1]!;
    const monoIdx = chain.indexOf("ui-monospace");
    const consolasIdx = chain.indexOf("Consolas");
    const sansIdx = chain.indexOf("var(--rikkahub-chat-font");
    expect(monoIdx).toBeGreaterThan(-1);
    expect(consolasIdx).toBeGreaterThan(monoIdx);
    expect(sansIdx).toBeGreaterThan(consolasIdx);
  });

  test("全局等宽元素默认关闭编程连字且暗色 Markdown 启用抗眩光字距", () => {
    expect(APP_CSS).toContain('font-feature-settings: "calt" 0, "liga" 0, "clig" 0;');
    expect(APP_CSS).toContain(".ds-cjk-no-orphan");
    expect(APP_CSS).toContain(".dark .markdown");
  });

  test("Markdown 采用 1.72 出版级行高、去 h2 底边框、非斜体引用与无框水平线表格", () => {
    expect(MARKDOWN_CSS).toContain("leading-[1.72]");
    // h2 不再带整行粗底线
    const h2Block = MARKDOWN_CSS.match(/\.markdown h2\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(h2Block).not.toContain("border-b");
    // blockquote 禁用中文伪斜体(注意 JS 正则中 "-" 算词边界,\bitalic\b 会误命中 not-italic)
    const bqBlock = MARKDOWN_CSS.match(/\.markdown blockquote\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(bqBlock).toContain("not-italic");
    expect(bqBlock).not.toMatch(/(?<!not-)\bitalic\b/);
    // table 去除四面网格线与斑马纹
    expect(MARKDOWN_CSS).not.toContain("tr:nth-child(even)");
  });

  test("matrixToCsv 严格按 RFC-4180 转义逗号、双引号与换行", () => {
    const csv = matrixToCsv([
      ["模型", "特点"],
      ["Claude 4", '擅长"排版", 架构'],
      ["Gemini", "多模态\n长上下文"],
    ]);
    expect(csv).toBe('模型,特点\r\nClaude 4,"擅长""排版"", 架构"\r\nGemini,"多模态\n长上下文"');
  });

  test("buildCitationInfoMap 从 url_citation 与 search_web 工具输出提取域名与标题并接入 Markdown 角标", () => {
    const infoMap = buildCitationInfoMap(
      [
        {
          type: "tool",
          toolCallId: "tc-1",
          toolName: "search_web",
          input: "{}",
          output: [
            {
              type: "text",
              text: JSON.stringify({
                items: [
                  {
                    id: "a1b2c3",
                    url: "https://www.anthropic.com/research/design",
                    title: "Editorial UI Craft",
                  },
                ],
              }),
            },
          ],
        },
      ],
      [
        {
          type: "url_citation",
          url: "https://developer.apple.com/design/human-interface-guidelines",
          title: "Apple Human Interface Guidelines",
        },
      ],
    );

    expect(infoMap.get("1")).toBe("developer.apple.com\tApple Human Interface Guidelines");
    expect(infoMap.get("a1b2c3")).toBe("anthropic.com\tEditorial UI Craft");

    const ordinalMap = new Map<string, number>([["a1b2c3", 2]]);
    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(Markdown, {
          content: "参考设计规范 [citation,anthropic.com](a1b2c3)",
          citationOrdinalMap: ordinalMap,
          citationInfoMap: infoMap,
          onClickCitation: () => {},
        }),
      ),
    );
    expect(html).toContain("citation-badge");
    expect(html).toContain('aria-label="Editorial UI Craft"');
    expect(html).toContain(">2</button>");
  });
});
