// dialog-long-filename.test.tsx — Issue #53 / #70 回归锁:
// 超长无空格备份文件名(如 Android WebDAV 的 backup_20260916_224956_1759552245123.zip)在弹窗与设置行中的
// CSS Grid / Flex 固有宽度(min-content)约束契约。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SettingsRow } from "~/components/settings/shared";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";

const LONG_WEBDAV_NAME = "backup_20260916_224956_1759552245123.zip";

describe("Issue #70: 弹窗与远端备份列表超长无空格文件名固有宽度约束", () => {
  test("DialogContent 声明 grid-cols-[minmax(0,1fr)] 且不带 sm:max-w-* 锁死宽弹窗,Header/Title/Description 声明 min-w-0 与 [overflow-wrap:anywhere]", () => {
    const dialogSource = readFileSync(join(import.meta.dir, "..", "components", "ui", "dialog.tsx"), "utf8");
    expect(dialogSource).toContain("grid-cols-[minmax(0,1fr)]");
    expect(dialogSource).not.toContain("sm:max-w-[420px]");
    expect(dialogSource).not.toContain("sm:max-w-lg");

    const html = renderToStaticMarkup(
      <Dialog open>
        <DialogHeader>
          <DialogTitle>{`从 WebDAV 恢复 ${LONG_WEBDAV_NAME}？当前配置将被覆盖。`}</DialogTitle>
          <DialogDescription>{LONG_WEBDAV_NAME}</DialogDescription>
        </DialogHeader>
      </Dialog>,
    );

    expect(html).toContain(LONG_WEBDAV_NAME);
    expect(html).toContain("min-w-0");
    expect(html.split("[overflow-wrap:anywhere]").length - 1).toBe(2);
  });

  test("远端备份列表行包含 max-w-full / min-w-0 约束并为截断文件名挂载原生悬停 title", () => {
    const remoteSource = readFileSync(join(import.meta.dir, "..", "components", "settings", "data", "remote.tsx"), "utf8");
    expect(remoteSource).toContain("title={item.displayName}");

    const rowHtml = renderToStaticMarkup(
      <SettingsRow
        label={
          <span className="block truncate" title={LONG_WEBDAV_NAME}>
            {LONG_WEBDAV_NAME}
          </span>
        }
        description="2026-09-16 · 1024 KB"
      />,
    );

    expect(rowHtml).toContain(`title="${LONG_WEBDAV_NAME}"`);
    expect(rowHtml).toContain("max-w-full");
    expect(rowHtml).toContain("[overflow-wrap:anywhere]");
  });
});
