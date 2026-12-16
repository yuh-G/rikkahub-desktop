import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { isBareUrlLinkText, parseEntityLink } from "~/components/markdown/entity-link";
import Markdown from "~/components/markdown/markdown";
import {
  extractPublicFaviconDomain,
  resetSiteFaviconMemoForTests,
} from "~/components/ui/site-favicon";
import { TooltipProvider } from "~/components/ui/tooltip";
import { useSettingsStore } from "~/stores";

function renderMarkdown(content: string, showMessageLinkIcons?: boolean): string {
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(Markdown, { content, showMessageLinkIcons }),
    ),
  );
}

describe("富链接解析与行内站点图标渲染 (EntityLink & SiteFavicon)", () => {
  const initialSettings = useSettingsStore.getState().settings;

  afterEach(() => {
    resetSiteFaviconMemoForTests();
    useSettingsStore.setState({ settings: initialSettings });
  });

  test("parseEntityLink 提炼 GitHub / GitLab / Linear / npm / Figma / 邮箱与通用裸链接短标签", () => {
    expect(parseEntityLink("https://github.com/yuh-G/rikkahub-desktop")).toEqual({
      kind: "github",
      domain: "github.com",
      canonicalLabel: "yuh-G/rikkahub-desktop",
      tooltipUrl: "https://github.com/yuh-G/rikkahub-desktop",
    });
    expect(parseEntityLink("https://github.com/lobehub/lobehub/pull/15557")?.canonicalLabel).toBe(
      "lobehub/lobehub#15557",
    );
    expect(parseEntityLink("https://github.com/lobehub/lobehub/issues/15554")?.canonicalLabel).toBe(
      "lobehub/lobehub#15554",
    );
    expect(
      parseEntityLink("https://github.com/lobehub/lobehub/commit/d36aa75701abcdef")?.canonicalLabel,
    ).toBe("lobehub/lobehub@d36aa75");
    expect(
      parseEntityLink("https://github.com/yuh-G/rikkahub-desktop/blob/main/README.md")
        ?.canonicalLabel,
    ).toBe("yuh-G/rikkahub-desktop/README.md");
    expect(parseEntityLink("https://github.com/features")?.canonicalLabel).toBe(
      "github.com/features",
    );
    expect(
      parseEntityLink("https://gitlab.com/gitlab-org/gitlab/-/merge_requests/99")?.canonicalLabel,
    ).toBe("gitlab-org/gitlab!99");
    expect(
      parseEntityLink("https://linear.app/lobehub/issue/TST-10001/codex-pptx-preview"),
    ).toMatchObject({
      kind: "linear",
      canonicalLabel: "TST-10001",
    });
    expect(parseEntityLink("https://www.npmjs.com/package/@lobehub/ui")).toMatchObject({
      kind: "npm",
      canonicalLabel: "@lobehub/ui",
    });
    expect(
      parseEntityLink("https://www.figma.com/design/abc123/RikkaHub-Design-System")?.canonicalLabel,
    ).toBe("RikkaHub Design System");
    expect(parseEntityLink("mailto:hi@rikkahub.com?subject=Hello")).toEqual({
      kind: "email",
      canonicalLabel: "hi@rikkahub.com",
      tooltipUrl: "hi@rikkahub.com",
    });

    // 通用裸根域名去掉协议头、www. 与尾斜杠
    expect(parseEntityLink("https://www.lobehub.com/")?.canonicalLabel).toBe("lobehub.com");

    // 百分号编码中文路径还原为可读中文
    expect(
      parseEntityLink("https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD")
        ?.canonicalLabel,
    ).toBe("zh.wikipedia.org/wiki/人工智能");

    // 超长深层路径智能保留域名与末尾语义节点
    expect(
      parseEntityLink(
        "https://docs.anthropic.com/en/docs/agents-and-tools/claude-code/tutorials-and-guides/overview",
      )?.canonicalLabel,
    ).toBe("docs.anthropic.com/…/overview");

    // 锚点、相对路径与流式残缺标记不劫持
    expect(parseEntityLink("#section-1")).toBeNull();
    expect(parseEntityLink("/settings")).toBeNull();
    expect(parseEntityLink("streamdown:incomplete-link")).toBeNull();
  });

  test("extractPublicFaviconDomain 过滤私网、回环、纯 IP 与流式单字母残缺后缀", () => {
    expect(extractPublicFaviconDomain("https://www.zhihu.com/question/1")).toBe("zhihu.com");
    expect(extractPublicFaviconDomain("localhost")).toBeNull();
    expect(extractPublicFaviconDomain("http://127.0.0.1:3000")).toBeNull();
    expect(extractPublicFaviconDomain("http://192.168.1.10/admin")).toBeNull();
    expect(extractPublicFaviconDomain("https://printer.local")).toBeNull();
    expect(extractPublicFaviconDomain("https://lobehub.c")).toBeNull();
  });

  test("isBareUrlLinkText 识别裸链接与自定义锚文本边界", () => {
    expect(isBareUrlLinkText("https://lobehub.com", "https://lobehub.com/")).toBe(true);
    expect(
      isBareUrlLinkText(
        "https://zh.wikipedia.org/wiki/人工智能",
        "https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD",
      ),
    ).toBe(true);
    expect(isBareUrlLinkText("官方文档", "https://lobehub.com/docs")).toBe(false);
  });

  test("Markdown 正文默认渲染前置图标与裸链接简写，保留作者自定义标题且不误伤引用角标与徽章图", () => {
    const html = renderMarkdown(
      "查看 https://www.lobehub.com/ 与 https://github.com/yuh-G/rikkahub-desktop/issues/74，或阅读 [**官方文档**](https://docs.anthropic.com/en/docs) [citation,anthropic.com](1)",
    );

    expect(html).toContain("rk-entity-link");
    expect(html).toContain("rk-entity-link-icon");
    expect(html).not.toContain('node="[object Object]"');
    expect(html).toContain("lobehub.com</a>");
    expect(html).toContain("yuh-G/rikkahub-desktop#74</a>");
    expect(html).toContain('data-streamdown="strong">官方文档</span>');
    expect(html).toContain("citation-badge");

    // 包裹图片的徽章链接不插入前置小图标
    const badgeHtml = renderMarkdown(
      "[![CI](https://img.shields.io/badge/build-passing-brightgreen)](https://github.com/yuh-G/rikkahub-desktop)",
    );
    expect(badgeHtml).not.toContain("rk-entity-link-icon");
  });

  test("关闭 showMessageLinkIcons 时隐藏行内链接前置图标，仍保持语义简写标签", () => {
    const html = renderMarkdown("访问 https://github.com/yuh-G/rikkahub-desktop 了解更多", false);
    expect(html).toContain("rk-entity-link");
    expect(html).not.toContain("rk-entity-link-icon");
    expect(html).toContain(">yuh-G/rikkahub-desktop</a>");
  });
});
