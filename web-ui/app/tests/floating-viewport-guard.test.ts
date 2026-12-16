import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const ROOT = join(import.meta.dir, "..");
const APP_CSS = readFileSync(join(ROOT, "app.css"), "utf8");
const SONNER_SRC = readFileSync(join(ROOT, "components", "ui", "sonner.tsx"), "utf8");
const DROPDOWN_SRC = readFileSync(join(ROOT, "components", "ui", "dropdown-menu.tsx"), "utf8");
const POPOVER_SRC = readFileSync(join(ROOT, "components", "ui", "popover.tsx"), "utf8");
const SELECT_SRC = readFileSync(join(ROOT, "components", "ui", "select.tsx"), "utf8");
const MODEL_LIST_SRC = readFileSync(join(ROOT, "components", "input", "model-list.tsx"), "utf8");
const SIDEBAR_SRC = readFileSync(join(ROOT, "components", "conversation-sidebar.tsx"), "utf8");
const CONVERSATIONS_SRC = readFileSync(join(ROOT, "routes", "conversations.tsx"), "utf8");
const IMAGES_SRC = readFileSync(join(ROOT, "routes", "images.tsx"), "utf8");
const SETTINGS_ROUTE_SRC = readFileSync(join(ROOT, "routes", "settings.tsx"), "utf8");
const EXPOSED_BANNER_SRC = readFileSync(join(ROOT, "components", "exposed-banner.tsx"), "utf8");
const MERMAID_SRC = readFileSync(join(ROOT, "components", "markdown", "mermaid-diagram.tsx"), "utf8");

describe("Issue #67 全局浮层视口边界保护、窄屏原位钻取与 Toast 界面字体一致性契约", () => {
  test("根文档 html/body 与全站顶层路由壳锁死视口滚动，防止滚轮或 body 挂载物带动顶带与画布整体上移", () => {
    expect(APP_CSS).toMatch(/html,\s*body\s*\{[\s\S]*?height:\s*100%;[\s\S]*?overflow:\s*hidden;[\s\S]*?overscroll-behavior:\s*none;/);
    expect(CONVERSATIONS_SRC).toContain('className="relative flex h-full flex-col overflow-clip bg-[var(--ds-app-shell-surface)]"');
    expect(IMAGES_SRC).toContain('className="relative flex h-full flex-col overflow-clip bg-[var(--ds-app-shell-surface)] text-foreground"');
    expect(SETTINGS_ROUTE_SRC).toContain('className="relative flex h-full overflow-clip bg-background"');
    expect(EXPOSED_BANNER_SRC).toContain('className="fixed inset-x-0 top-0 z-40 shadow-sm"');
    expect(MERMAID_SRC).toContain("mermaid.render(renderId, source.trim(), host)");
    expect(MERMAID_SRC).toContain(".mermaidTooltip");
  });

  test("Sonner Toast 容器统一继承 --rikkahub-ui-font，不被第三方默认 system-ui/Segoe UI 覆盖", () => {
    expect(APP_CSS).toContain("[data-sonner-toaster]");
    expect(APP_CSS).toContain("var(--rikkahub-ui-font, var(--font-sans))");
    expect(SONNER_SRC).toContain("var(--rikkahub-ui-font, var(--font-sans))");
  });

  test("四大浮层基础原语（DropdownMenu / Sub / Popover / Select）均声明 collisionPadding 与视口宽度上限", () => {
    expect(DROPDOWN_SRC).toContain("collisionPadding = 8");
    expect(DROPDOWN_SRC).toContain("max-w-[calc(100vw-1rem)]");
    expect(DROPDOWN_SRC).toContain("--radix-dropdown-menu-content-available-width");

    expect(POPOVER_SRC).toContain("collisionPadding = 8");
    expect(POPOVER_SRC).toContain("max-w-[calc(100vw-1rem)]");
    expect(POPOVER_SRC).toContain("max-h-(--radix-popover-content-available-height)");

    expect(SELECT_SRC).toContain("collisionPadding = 8");
    expect(SELECT_SRC).toContain("max-w-[calc(100vw-1rem)]");
  });

  test("级联二级菜单（模型选择器与侧边栏移动到助手）在窄视口下均具备单面板原位钻取分支", () => {
    expect(MODEL_LIST_SRC).toContain("useIsDesktop");
    expect(MODEL_LIST_SRC).toContain("drilledSectionKey");
    expect(SIDEBAR_SRC).toContain("useIsDesktop");
    expect(SIDEBAR_SRC).toContain("moveDrilled");
  });
});
