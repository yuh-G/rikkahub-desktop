import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Button } from "~/components/ui/button";

const APP_DIR = join(import.meta.dir, "..");

describe("专题 2 · 浮层与触发器工艺守护锁", () => {
  test("Button 被 Radix Trigger asChild 注入 aria-haspopup 时不套 Tooltip,杜绝吞点击与覆盖 data-state", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        Button,
        {
          title: "添加文件",
          "aria-haspopup": "menu",
          "data-state": "open",
        },
        "触发器",
      ),
    );

    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('data-state="open"');
    expect(html).not.toContain('data-slot="tooltip-trigger"');
  });

  test("SearchPicker 保持紧凑无框 DsMenu 规格且不向用户暴露底层引擎枚举键", () => {
    const source = readFileSync(join(APP_DIR, "components", "input", "search-picker.tsx"), "utf8");
    expect(source).toContain('side="top"');
    expect(source).toContain("ds-menu-item");
    expect(source).not.toContain("w-[min(92vw,28rem)]");
    expect(source).not.toContain('{type ?? t("search.unknown")}');
  });

  test("左下角助手切换器采用就近锚定的无框 Popover 而非跨屏大尺寸 Dialog", () => {
    const source = readFileSync(join(APP_DIR, "components", "conversation-sidebar.tsx"), "utf8");
    expect(source).toContain("DropdownMenuConfirmItem");
    expect(source).toContain('search="?section=assistants"');
    expect(source).not.toContain("DialogContent className=\"max-h-[80svh] max-w-xl");
  });
});
