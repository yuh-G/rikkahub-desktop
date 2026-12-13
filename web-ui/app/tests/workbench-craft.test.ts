import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const APP_DIR = join(import.meta.dir, "..");

describe("专题 4 · 叠层右侧工作台、文件树与离线 Mermaid 守护锁", () => {
  test("CodeBlock 与 WorkbenchHost 均走本地离线 MermaidDiagram,零在线 esm.sh CDN 依赖", () => {
    const codeBlockSrc = readFileSync(join(APP_DIR, "components", "markdown", "code-block.tsx"), "utf8");
    const workbenchHostSrc = readFileSync(join(APP_DIR, "components", "workbench", "workbench-host.tsx"), "utf8");

    expect(codeBlockSrc).toContain("MermaidDiagram");
    expect(codeBlockSrc).not.toContain("esm.sh/mermaid");
    expect(workbenchHostSrc).toContain("MermaidDiagram");
    expect(workbenchHostSrc).not.toContain("esm.sh/mermaid");
  });

  test("WorkbenchHost 采用单行 40px 融合头栏,绝不向用户暴露 workbench.type_label 内部枚举", () => {
    const workbenchHostSrc = readFileSync(join(APP_DIR, "components", "workbench", "workbench-host.tsx"), "utf8");
    expect(workbenchHostSrc).toContain("WorkbenchHeaderBar");
    expect(workbenchHostSrc).not.toContain("workbench.type_label");
  });

  test("WorkspaceFilesPanel 采用静谧语义文件图标与 Shiki 高亮,杜绝橙色文件夹与 break-all 断词", () => {
    const filesPanelSrc = readFileSync(join(APP_DIR, "components", "workbench", "workspace-files-panel.tsx"), "utf8");
    expect(filesPanelSrc).toContain("HighlightedCode");
    expect(filesPanelSrc).not.toContain("text-amber-500");
    expect(filesPanelSrc).not.toContain("break-all");
  });

  test("桌面端右侧抽屉避让 32px 顶带(--app-band-h)且 DetailDrawer 自带显式关闭钮", () => {
    const drawerSrc = readFileSync(join(APP_DIR, "components", "ui", "drawer.tsx"), "utf8");
    const detailDrawerSrc = readFileSync(join(APP_DIR, "components", "detail-drawer.tsx"), "utf8");
    expect(drawerSrc).toContain("top-[var(--app-band-h,0px)]");
    expect(detailDrawerSrc).toContain("DrawerClose");
  });
});
