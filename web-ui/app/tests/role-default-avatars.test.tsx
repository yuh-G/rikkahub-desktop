import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import { AIIcon } from "~/components/ui/ai-icon";
import { RoleDefaultAvatar } from "~/components/ui/role-default-avatar";
import { UIAvatar } from "~/components/ui/ui-avatar";

describe("包豪斯全出血角色默认头像体系", () => {
  test("五类角色(user / assistant / model / provider / search)全部为正圆 viewBox 48x48 且造型各自独立", () => {
    const userHtml = renderToStaticMarkup(<RoleDefaultAvatar role="user" />);
    const assistantHtml = renderToStaticMarkup(<RoleDefaultAvatar role="assistant" assistantPreset={0} />);
    const modelHtml = renderToStaticMarkup(<RoleDefaultAvatar role="model" />);
    const providerHtml = renderToStaticMarkup(<RoleDefaultAvatar role="provider" />);
    const searchHtml = renderToStaticMarkup(<RoleDefaultAvatar role="search" />);

    const all = [userHtml, assistantHtml, modelHtml, providerHtml, searchHtml];
    for (const html of all) {
      expect(html).toContain('viewBox="0 0 48 48"');
      expect(html).toContain("rounded-full");
    }
    expect(new Set(all).size).toBe(5);
  });

  test("助手 6 款包豪斯灵眸预设(0..5)造型与三色令牌完全互异", () => {
    const presets = [0, 1, 2, 3, 4, 5].map((index) =>
      renderToStaticMarkup(<RoleDefaultAvatar role="assistant" assistantPreset={index} />),
    );
    expect(new Set(presets).size).toBe(6);
    presets.forEach((html, index) => {
      expect(html).toContain(`var(--ds-persona-${index}-bg)`);
      expect(html).toContain(`var(--ds-persona-${index}-main)`);
      expect(html).toContain(`var(--ds-persona-${index}-sub)`);
    });
  });

  test("UIAvatar: 未设置头像或 dummy 时渲染对应角色包豪斯图形而非生硬单字符; emoji 原样保留", () => {
    const userDummy = renderToStaticMarkup(
      <UIAvatar role="user" name="Mirsky" avatar={{ type: "dummy" }} />,
    );
    expect(userDummy).toContain('data-role-avatar="user"');
    expect(userDummy).not.toContain(">M<");

    const assistantDummy = renderToStaticMarkup(
      <UIAvatar role="assistant" assistantId="ast-123" name="Rikka" avatar={{ type: "dummy" }} />,
    );
    expect(assistantDummy).toContain('data-role-avatar="assistant"');
    expect(assistantDummy).not.toContain(">R<");

    const emojiAvatar = renderToStaticMarkup(
      <UIAvatar role="assistant" name="Emoji Bot" avatar={{ type: "emoji", content: "🦊" }} />,
    );
    expect(emojiAvatar).toContain("🦊");
  });

  test("AIIcon: 未命中预置品牌标时同步直出角色包豪斯 SVG(零双层 bg-ai-icon-bg 同心圆); 命中品牌标时正常走 img", () => {
    const unknownModel = renderToStaticMarkup(<AIIcon name="my-private-finetune-70b" role="model" size={36} />);
    expect(unknownModel).toContain('data-role-avatar="model"');
    expect(unknownModel).not.toContain("<img");
    expect(unknownModel).not.toContain("bg-ai-icon-bg");

    const unknownProvider = renderToStaticMarkup(<AIIcon name="企业内网总网关" role="provider" size={24} />);
    expect(unknownProvider).toContain('data-role-avatar="provider"');
    expect(unknownProvider).not.toContain("<img");

    const unknownSearch = renderToStaticMarkup(<AIIcon name="自建内网检索源" role="search" size={16} />);
    expect(unknownSearch).toContain('data-role-avatar="search"');
    expect(unknownSearch).not.toContain("<img");

    const knownBrand = renderToStaticMarkup(<AIIcon name="claude-sonnet-4-5" role="model" size={24} />);
    expect(knownBrand).toContain("<img");
    expect(knownBrand).toContain("/api/ai-icon?");
  });

  test("微尺寸(<=24px)自动启用星轨 C 光学饱满度补偿,大尺寸(>=28px)维持画廊留白比例", () => {
    const compactSearch = renderToStaticMarkup(<AIIcon name="自建内网检索源" role="search" size={20} />);
    const standardSearch = renderToStaticMarkup(<AIIcon name="自建内网检索源" role="search" size={30} />);

    expect(compactSearch).toContain('r="18.2"');
    expect(compactSearch).toContain('stroke-width="1.6"');
    expect(standardSearch).toContain('r="16.5"');
    expect(standardSearch).toContain('stroke-width="0.75"');
  });

  test("SearchPicker 触发钮: 开启态采用无底色无阴影纯净触发器(20px 徽章 + 常驻箭头),零外圈灰底干扰", () => {
    const pickerSource = readFileSync(
      join(import.meta.dir, "..", "components", "input", "search-picker.tsx"),
      "utf8",
    );
    expect(pickerSource).toContain("toolbar-btn");
    expect(pickerSource).toContain("checked ? \"h-8 gap-1 px-1.5\" : \"size-8 gap-0 px-0\"");
    expect(pickerSource).toContain("size={20}");
    expect(pickerSource).not.toContain("@max-2xl/composer:hidden");
    expect(pickerSource).not.toContain("shadow-[inset");
  });
});
