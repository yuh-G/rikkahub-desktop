import { describe, expect, test } from "bun:test";
import { findIncompleteFormula, stabilizeStreamingLatexTail } from "../components/markdown/latex-guard";

describe("latex-guard (流式尾部 LaTeX 守卫)", () => {
  test("闭合公式与普通文本 100% 逐字节恒等透传", () => {
    const samples = [
      "普通中文与英文 mixed text.",
      "行内公式 $E = mc^2$ 和块级公式 $$\\int_0^1 x^2 dx$$ 都已闭合。",
      "括号语法 \\(a+b\\) 与 \\[x^2 + y^2 = r^2\\] 同样恒等。",
      "转义美元符号 \\$100 和价格 $29.99 不触发公式守卫。",
    ];
    for (const s of samples) {
      expect(findIncompleteFormula(s)).toBeNull();
      expect(stabilizeStreamingLatexTail(s)).toBe(s);
    }
  });

  test("代码块与行内反引号内的 $ / $$ / \\[ 严格跳过", () => {
    const fenced = "前文\n```bash\necho $HOME\necho $$\n```\n后文";
    expect(findIncompleteFormula(fenced)).toBeNull();
    expect(stabilizeStreamingLatexTail(fenced)).toBe(fenced);

    const inlineCode = "命令 `$PATH` 与 `$$` 都不算未闭合公式";
    expect(findIncompleteFormula(inlineCode)).toBeNull();
    expect(stabilizeStreamingLatexTail(inlineCode)).toBe(inlineCode);
  });

  test("跨空行的孤立单 $ 视为货币/散文不锁死后文", () => {
    const text = "价格大约是 $abc 美元\n\n下一段正常 $x+1$ 公式已闭合。";
    expect(findIncompleteFormula(text)).toBeNull();
    expect(stabilizeStreamingLatexTail(text)).toBe(text);
  });

  test("尾部刚起手的裸 $$ / \\[ / \\( 暂隐起手符防高度跳闪", () => {
    expect(stabilizeStreamingLatexTail("推导如下：\n$$")).toBe("推导如下：\n");
    expect(stabilizeStreamingLatexTail("推导如下：\n\\[  ")).toBe("推导如下：\n");
    expect(stabilizeStreamingLatexTail("其中 \\(")).toBe("其中 ");
  });

  test("生长中的未闭合公式安全包裹草稿，不丢字且绝不触发 Streamdown remend 注入 incomplete-link", async () => {
    const partialBlock = "结果是：\n$$\\frac{1}{2";
    const stabilizedBlock = stabilizeStreamingLatexTail(partialBlock);
    expect(stabilizedBlock).toBe("结果是：\n`$$\\frac{1}{2`");

    const partialBracket = "推导如下：\n\\[\\frac{1}{2";
    const stabilizedBracket = stabilizeStreamingLatexTail(partialBracket);
    expect(stabilizedBracket).toBe("推导如下：\n`\\[\\frac{1}{2`");

    const partialInline = "计算 $x + \\sqrt{y";
    const stabilizedInline = stabilizeStreamingLatexTail(partialInline);
    expect(stabilizedInline).toBe("计算 `$x + \\sqrt{y`");

    const partialLeftBracket = "矩阵：\n$$\\left[x + 1";
    const stabilizedLeftBracket = stabilizeStreamingLatexTail(partialLeftBracket);
    expect(stabilizedLeftBracket).toBe("矩阵：\n`$$\\left[x + 1`");

    // 真实校验 Streamdown 渲染结果不含 remend 伪链接污染
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { default: Markdown } = await import("../components/markdown/markdown");
    const { TooltipProvider } = await import("../components/ui/tooltip");
    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(Markdown, { content: partialBracket, isAnimating: true }),
      ),
    );
    expect(html).not.toContain("streamdown:incomplete-link");

    // 闭合后立刻恢复恒等透传
    const closed = "结果是：\n$$\\frac{1}{2}$$";
    expect(stabilizeStreamingLatexTail(closed)).toBe(closed);
  });
});
