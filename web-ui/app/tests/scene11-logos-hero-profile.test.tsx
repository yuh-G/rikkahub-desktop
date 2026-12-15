import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import { isMonochromeBrandIcon, isSquareFullBleedBrandIcon, iconForName } from "@server/assets/icon-rules";
import { resolveSidebarProfileSubtitle } from "~/components/conversation-sidebar";
import {
  allocateGreetingSlot,
  normalizeCustomGreetingName,
  resolveEditorialGreeting,
  resolveGreetingPeriod,
} from "~/components/empty-greeting";
import { AIIcon } from "~/components/ui/ai-icon";
import { resolveWorkspaceFolderLabel, WorkspaceEmptyState } from "~/components/workspace/workspace-empty-state";
import i18n from "~/i18n";
import type { WorkspaceDto } from "~/types";

describe("Scene 11 · 无阴影品牌标 + 动态语境问候 + 单行用户名牌与壁纸表面槽位", () => {
  test("AIIcon: 命中品牌标时零圆底阴影(无 bg-ai-icon-bg),放大至 92% 光学等重,且纯黑单色标自动开启 dark:invert", () => {
    const colorBrand = renderToStaticMarkup(<AIIcon name="Tavily" role="search" size={24} />);
    expect(colorBrand).toContain("bg-transparent");
    expect(colorBrand).toContain("h-[92%] w-[92%]");
    expect(colorBrand).not.toContain("bg-ai-icon-bg");
    expect(colorBrand).not.toContain("data-monochrome-brand");

    const monoProvider = renderToStaticMarkup(<AIIcon name="OpenAI" role="provider" size={22} />);
    expect(monoProvider).toContain('data-monochrome-brand="true"');
    expect(monoProvider).toContain("dark:invert");
    expect(monoProvider).not.toContain("bg-ai-icon-bg");

    const monoSearch = renderToStaticMarkup(<AIIcon name="RikkaHub" role="search" size={24} />);
    expect(monoSearch).toContain('data-monochrome-brand="true"');
    expect(monoSearch).toContain("dark:invert");

    expect(isMonochromeBrandIcon(iconForName("Anthropic"))).toBe(true);
    expect(isMonochromeBrandIcon(iconForName("LinkUp"))).toBe(true);
    expect(isMonochromeBrandIcon(iconForName("Bing"))).toBe(false);
    expect(isSquareFullBleedBrandIcon(iconForName("Custom JS"))).toBe(true);
  });

  test("app.css 已彻底移除腐败项 --ai-icon-bg 并声明五大壁纸表面语义槽位", () => {
    const css = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    expect(css).not.toContain("--ai-icon-bg");
    expect(css).toContain("--ds-app-shell-surface:");
    expect(css).toContain("--ds-sidebar-surface:");
    expect(css).toContain("--ds-primary-pane-surface:");
    expect(css).toContain("--ds-active-tab-surface:");
    expect(css).toContain("--ds-chat-composer-surface:");
    expect(css).toContain("--ds-user-bubble-surface:");
  });

  test("动态首页问候引擎: 6 大自然时段精准划分、双容器语境独立、25% 昵称亲和签对默认『用户』自动抑制、同 seed 锁定与跨页避重", () => {
    expect(resolveGreetingPeriod(6, 30)).toBe("dawn");
    expect(resolveGreetingPeriod(10, 0)).toBe("morning");
    expect(resolveGreetingPeriod(12, 30)).toBe("noon");
    expect(resolveGreetingPeriod(15, 45)).toBe("afternoon");
    expect(resolveGreetingPeriod(20, 15)).toBe("evening");
    expect(resolveGreetingPeriod(22, 40)).toBe("lateNight");
    expect(resolveGreetingPeriod(2, 10)).toBe("lateNight");

    expect(normalizeCustomGreetingName("用户")).toBeNull();
    expect(normalizeCustomGreetingName("User")).toBeNull();
    expect(normalizeCustomGreetingName("  ")).toBeNull();
    expect(normalizeCustomGreetingName("Mirsky")).toBe("Mirsky");

    const tPage = i18n.getFixedT("zh-CN", "page");
    const wsNamed = resolveEditorialGreeting({
      scope: "workspace",
      period: "lateNight",
      slot: 3,
      customName: "Mirsky",
      t: tPage,
    });
    expect(wsNamed).toContain("Mirsky");

    const wsDefaultUser = resolveEditorialGreeting({
      scope: "workspace",
      period: "lateNight",
      slot: 3,
      customName: null,
      t: tPage,
    });
    expect(wsDefaultUser).not.toContain("{{name}}");
    expect(wsDefaultUser).not.toContain("用户");

    // 同一 seedKey 反复读取恒定不变;相邻不同 seedKey 严格避重
    const s1 = allocateGreetingSlot("tab-seed-alpha", "workspace", "afternoon", () => 0.1);
    const s1Repeat = allocateGreetingSlot("tab-seed-alpha", "workspace", "afternoon", () => 0.9);
    expect(s1Repeat).toBe(s1);

    const s2 = allocateGreetingSlot("tab-seed-beta", "workspace", "afternoon", () => 0.2);
    expect(s2).not.toBe(s1);
  });

  test("工作区空态(W-A): 彻底移除冗余长胶囊与三个示例按钮,仅呈现动态问候 + 『📁 文件夹名』锚点", () => {
    const ws: WorkspaceDto = {
      id: "ws-demo",
      name: "我的测试工作区",
      type: "folder",
      root: "D:\\Projects\\VScode\\3-AI探索\\0-测试地",
      permissionPreset: "balanced",
      trustedAt: Date.now(),
      createAt: Date.now(),
      updateAt: Date.now(),
      lastAccessAt: Date.now(),
      status: "ready",
    };
    expect(resolveWorkspaceFolderLabel(ws)).toBe("0-测试地");

    const html = renderToStaticMarkup(<WorkspaceEmptyState workspace={ws} seedKey="ws-test-seed" />);
    expect(html).toContain("📁");
    expect(html).toContain("0-测试地");
    expect(html).toContain('title="D:\\Projects\\VScode\\3-AI探索\\0-测试地"');
    expect(html).not.toContain("TODO.md");
    expect(html).not.toContain("AI 可以读写");
  });

  test("侧边栏用户名牌副标题插槽: 默认 mode:none 返回 null(U-A 单行极简); status / bio / calendar 均可零侵入激活", () => {
    expect(resolveSidebarProfileSubtitle(undefined)).toBeNull();
    expect(resolveSidebarProfileSubtitle({ mode: "none" })).toBeNull();
    expect(resolveSidebarProfileSubtitle({ mode: "bio", bio: "   " })).toBeNull();

    expect(resolveSidebarProfileSubtitle({ mode: "bio", bio: "Stay hungry, build clean." })).toEqual({
      text: "Stay hungry, build clean.",
    });
    expect(
      resolveSidebarProfileSubtitle({ mode: "status", text: "1 个任务运行中", tone: "running" }),
    ).toEqual({
      text: "1 个任务运行中",
      tone: "running",
    });

    const cal = resolveSidebarProfileSubtitle({
      mode: "calendar",
      date: new Date("2026-12-16T01:00:00+08:00"),
      locale: "zh-CN",
    });
    expect(cal?.tabular).toBe(true);
    expect(cal?.text).toContain("·");
  });
});
