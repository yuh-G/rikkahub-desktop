import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  CapsuleMicIcon,
  ChecklistSelectIcon,
  ChromaticLensIcon,
  ComposeNewIcon,
  ExtensionBentoIcon,
  GlobeMeridianIcon,
  HairlinePlusIcon,
  ImageCanvasIcon,
  MoonCrescentIcon,
  OpticalSearchIcon,
  PermissionShieldIcon,
  PromptSparkleIcon,
  QuickBoltIcon,
  SelectionBoxIcon,
  SendArrowUpIcon,
  SettingsHexNutIcon,
  SidebarToggleIcon,
  SignOutPortalIcon,
  SunMicroRayIcon,
  VoiceWaveformIcon,
  WorkspaceDrawerFolderIcon,
} from "~/components/ui/app-icons";

const APP_DIR = join(import.meta.dir, "..");

describe("全域按钮与 1.5px 极细建筑线图标体系契约", () => {
  test("全套 1.5px 建筑细线图标与 S1 六角螺母芯设置图标均正常渲染 24x24 矢量骨架", () => {
    const icons = [
      <SidebarToggleIcon key="sb-open" collapsed={false} />,
      <SidebarToggleIcon key="sb-closed" collapsed />,
      <ComposeNewIcon key="compose" />,
      <OpticalSearchIcon key="search" />,
      <ChecklistSelectIcon key="checklist" />,
      <SelectionBoxIcon key="sel-off" checked={false} />,
      <SelectionBoxIcon key="sel-on" checked />,
      <SettingsHexNutIcon key="settings-s1" />,
      <ImageCanvasIcon key="images" />,
      <ChromaticLensIcon key="palette" />,
      <SunMicroRayIcon key="sun" />,
      <MoonCrescentIcon key="moon" />,
      <SignOutPortalIcon key="signout" />,
      <HairlinePlusIcon key="plus" />,
      <GlobeMeridianIcon key="globe" />,
      <ExtensionBentoIcon key="ext" />,
      <WorkspaceDrawerFolderIcon key="files" />,
      <PermissionShieldIcon key="perm-confirm" preset="confirm_each" />,
      <PermissionShieldIcon key="perm-balanced" preset="balanced" />,
      <PermissionShieldIcon key="perm-full" preset="full_access" />,
      <VoiceWaveformIcon key="voice" />,
      <QuickBoltIcon key="bolt" />,
      <PromptSparkleIcon key="sparkle" />,
      <CapsuleMicIcon key="mic" />,
      <SendArrowUpIcon key="send" />,
    ];

    for (const el of icons) {
      const html = renderToStaticMarkup(el);
      expect(html).toContain('viewBox="0 0 24 24"');
      expect(html).toContain("<svg");
    }

    const s1Html = renderToStaticMarkup(<SettingsHexNutIcon />);
    expect(s1Html).toContain("Q12 3.2 13.56 4.1");
    expect(s1Html).toContain('r="2.9"');

    const toggleExpanded = renderToStaticMarkup(<SidebarToggleIcon collapsed={false} />);
    const toggleCollapsed = renderToStaticMarkup(<SidebarToggleIcon collapsed />);
    expect(toggleExpanded).not.toEqual(toggleCollapsed);
  });

  test("左侧边栏移除顶部灰底卡片(--sidebar-module-card-bg 零残留)并接入 S1 设置与极细建筑图标", () => {
    const appCss = readFileSync(join(APP_DIR, "app.css"), "utf8");
    const sidebarSrc = readFileSync(join(APP_DIR, "components", "conversation-sidebar.tsx"), "utf8");
    const uiSidebarSrc = readFileSync(join(APP_DIR, "components", "ui", "sidebar.tsx"), "utf8");

    expect(appCss).not.toContain("sidebar-module-card-bg");
    expect(sidebarSrc).not.toContain("sidebar-module-card-bg");
    expect(sidebarSrc).toContain("ComposeNewIcon");
    expect(sidebarSrc).toContain("ChecklistSelectIcon");
    expect(sidebarSrc).toContain("SettingsHexNutIcon");
    expect(sidebarSrc).toContain("ImageCanvasIcon");
    expect(sidebarSrc).toContain("ChromaticLensIcon");
    expect(uiSidebarSrc).toContain("SidebarToggleIcon");
  });

  test("输入框拓展与抽屉触发钮保持恒定图标尺寸,无外露数字与静息灰底阴影,杜绝横跳", () => {
    const extSrc = readFileSync(join(APP_DIR, "components", "input", "extension-picker.tsx"), "utf8");
    const filesSrc = readFileSync(join(APP_DIR, "components", "input", "workspace-files-button.tsx"), "utf8");
    const permSrc = readFileSync(
      join(APP_DIR, "components", "input", "workspace-permission-picker.tsx"),
      "utf8",
    );

    expect(extSrc).toContain("ExtensionBentoIcon");
    expect(extSrc).toContain("toolbar-btn size-8 rounded-full");
    expect(extSrc).not.toContain("PackageIcon");
    expect(extSrc).not.toContain("selectedCount");

    expect(filesSrc).toContain("WorkspaceDrawerFolderIcon");
    expect(filesSrc).toContain('iconOnly ? "size-7" : "size-8"');
    expect(filesSrc).not.toContain("FolderTree");
    expect(filesSrc).not.toContain("var(--ds-brand-primary)_10%");

    expect(permSrc).toContain("PermissionShieldIcon");
    expect(permSrc).toContain("toolbar-btn");
    expect(permSrc).not.toContain("var(--ds-action-subtle-surface)");
    expect(permSrc).toContain("var(--ds-danger-bg)");
  });
});
