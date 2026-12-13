import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  BUILTIN_COLOR_THEME_CATALOG,
  LEGACY_BUILTIN_THEME_MAP,
  resolveColorTheme,
  type UserTheme,
} from "~/components/theme-provider";
import enCommon from "~/locales/en-US/common.json";
import zhCommon from "~/locales/zh-CN/common.json";

const APP_DIR = join(import.meta.dir, "..");
const APP_CSS = readFileSync(join(APP_DIR, "app.css"), "utf8");
const COLOR_THEMES_CSS = readFileSync(join(APP_DIR, "styles", "color-themes.css"), "utf8");

describe("BUILTIN_COLOR_THEME_CATALOG 双模主题完整性与 CSS 质量锁", () => {
  test("9 套精调双模内置主题目录齐全且无重复 ID", () => {
    const ids = BUILTIN_COLOR_THEME_CATALOG.map((item) => item.id);
    expect(ids).toEqual([
      "default",
      "claude",
      "azure",
      "ocean",
      "nature",
      "dusk",
      "elegant",
      "luxury",
      "retro",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("每套内置主题在 zh-CN / en-US common.json 中都有成对的名称与描述文案", () => {
    const zhSidebar = zhCommon.conversation_sidebar as Record<string, string>;
    const enSidebar = enCommon.conversation_sidebar as Record<string, string>;

    for (const item of BUILTIN_COLOR_THEME_CATALOG) {
      expect(typeof zhSidebar[item.labelKey]).toBe("string");
      expect(zhSidebar[item.labelKey].trim().length).toBeGreaterThan(0);
      expect(typeof zhSidebar[item.descKey]).toBe("string");
      expect(zhSidebar[item.descKey].trim().length).toBeGreaterThan(0);

      expect(typeof enSidebar[item.labelKey]).toBe("string");
      expect(enSidebar[item.labelKey].trim().length).toBeGreaterThan(0);
      expect(typeof enSidebar[item.descKey]).toBe("string");
      expect(enSidebar[item.descKey].trim().length).toBeGreaterThan(0);
    }
  });

  test("每套非 default 内置主题在 color-themes.css 中都有独立的亮色与暗色作用域块", () => {
    expect(APP_CSS).toContain(":root {");
    expect(APP_CSS).toContain(".dark {");

    for (const item of BUILTIN_COLOR_THEME_CATALOG) {
      if (item.id === "default") continue;
      expect(COLOR_THEMES_CSS).toContain(`:root[data-theme="${item.id}"]`);
      expect(COLOR_THEMES_CSS).toContain(`:root.dark[data-theme="${item.id}"]`);
    }
  });

  test("color-themes.css 严禁残留损坏的 hsl 语法、零圆角粗野主义或破坏 0.5px 微环的硬阴影", () => {
    expect(COLOR_THEMES_CSS).not.toMatch(/hsl\(\s*0\s*,\s*0\s*,/);
    expect(COLOR_THEMES_CSS).not.toMatch(/--radius\s*:\s*0(?:px|rem)?\s*;/);
    expect(COLOR_THEMES_CSS).not.toMatch(/--shadow-(?:2xs|xs|sm|md|lg|xl|2xl)\s*:/);
  });

  test("resolveColorTheme 平滑迁移已汰换的旧版主题 ID 并保留有效自定义主题", () => {
    const userThemes: UserTheme[] = [
      { id: "user-abc", name: "My Custom", css: { light: ":root { --primary: #000; }", dark: "" } },
    ];

    for (const [legacyId, targetId] of Object.entries(LEGACY_BUILTIN_THEME_MAP)) {
      expect(resolveColorTheme(legacyId, userThemes, "default")).toBe(targetId);
    }

    expect(resolveColorTheme("claude", userThemes, "default")).toBe("claude");
    expect(resolveColorTheme("user-abc", userThemes, "default")).toBe("user-abc");
    expect(resolveColorTheme("user-missing", userThemes, "default")).toBe("default");
    expect(resolveColorTheme("custom", userThemes, "default")).toBe("user-abc");
    expect(resolveColorTheme("unknown-theme", userThemes, "default")).toBe("default");
  });
});
