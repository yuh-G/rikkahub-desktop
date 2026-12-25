import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-chat-layout-test-"));

import { defaultSettings } from "../app-config/defaults";
import { PC_AVATAR_TYPE_TO_ANDROID, rewriteAvatarsInSettings } from "../backup/export";
import {
  DEFAULT_WIDE_LAYOUT_MARGIN,
  parseWideLayoutMargin,
  resolveChatColumnBoxWidthPx,
  resolveChatColumnCssMaxWidth,
} from "../foundation/chat-layout";
import type { State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { handleSettingsRoutes } from "./handlers/settings";

beforeEach(() => {
  const defaults = defaultSettings();
  setState({
    settings: structuredClone(defaults),
  } as unknown as State);
});

describe("chat-layout 纯计算与后端开发边距调节接口", () => {
  test("默认配置关闭宽布局模式，单侧边距默认为 8%，跨端导出至 APP 端自动剥离、桌面端备份保留", () => {
    const defaults = defaultSettings();
    expect(defaults.displaySetting.wideLayout).toBe(false);
    expect(defaults.displaySetting.wideLayoutMargin).toBe(DEFAULT_WIDE_LAYOUT_MARGIN);

    const custom = {
      assistants: [],
      modeInjections: [],
      displaySetting: {
        ...defaults.displaySetting,
        wideLayout: true,
        wideLayoutMargin: "120px",
      },
    };
    const androidOut = rewriteAvatarsInSettings(custom, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect((androidOut.displaySetting as Record<string, unknown>).wideLayout).toBeUndefined();
    expect((androidOut.displaySetting as Record<string, unknown>).wideLayoutMargin).toBeUndefined();

    const pcOut = rewriteAvatarsInSettings(custom, PC_AVATAR_TYPE_TO_ANDROID, "to-pc");
    expect((pcOut.displaySetting as Record<string, unknown>).wideLayout).toBe(true);
    expect((pcOut.displaySetting as Record<string, unknown>).wideLayoutMargin).toBe("120px");
  });

  test("GET/POST/PATCH /api/settings/chat-layout 支持像素、百分比、快捷字段与重置，并拒绝越界/注入输入", async () => {
    const url = new URL("http://127.0.0.1/api/settings/chat-layout");

    const getRes = await handleSettingsRoutes(new Request(url, { method: "GET" }), url, "settings/chat-layout");
    expect(getRes?.status).toBe(200);
    expect(await getRes?.json()).toEqual({
      wideLayout: false,
      wideLayoutMargin: "8%",
      defaultWideLayoutMargin: "8%",
      defaultMaxWidthRem: 48,
      cssMaxWidth: "48rem",
    });

    // POST 像素数值 + 开启宽布局
    const postPxRes = await handleSettingsRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wideLayout: true, margin: 120 }),
      }),
      url,
      "settings/chat-layout",
    );
    expect(postPxRes?.status).toBe(200);
    const postPxBody = await postPxRes?.json();
    expect(postPxBody).toMatchObject({
      status: "ok",
      wideLayout: true,
      wideLayoutMargin: "120px",
      cssMaxWidth: "max(48rem, calc(100% - 240px))",
    });
    expect(state.settings.displaySetting.wideLayout).toBe(true);
    expect(state.settings.displaySetting.wideLayoutMargin).toBe("120px");

    // PATCH 百分比字段(保持当前 wideLayout=true)
    const patchPctRes = await handleSettingsRoutes(
      new Request(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marginPercent: 10.5 }),
      }),
      url,
      "settings/chat-layout",
    );
    expect(patchPctRes?.status).toBe(200);
    expect(await patchPctRes?.json()).toMatchObject({
      status: "ok",
      wideLayout: true,
      wideLayoutMargin: "10.5%",
      cssMaxWidth: "max(48rem, calc(100% - 21%))",
    });

    // 非法输入(负数、越界百分比、CSS 表达式注入)均返回 400 且不污染现有状态
    for (const badPayload of [
      { margin: -10 },
      { margin: 800 },
      { margin: "60%" },
      { margin: "calc(100px - 10%)" },
      { wideLayout: "yes" },
    ]) {
      const badRes = await handleSettingsRoutes(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(badPayload),
        }),
        url,
        "settings/chat-layout",
      );
      expect(badRes?.status).toBe(400);
    }
    expect(state.settings.displaySetting.wideLayout).toBe(true);
    expect(state.settings.displaySetting.wideLayoutMargin).toBe("10.5%");

    // reset 一键恢复出厂默认
    const resetRes = await handleSettingsRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reset: true }),
      }),
      url,
      "settings/chat-layout",
    );
    expect(resetRes?.status).toBe(200);
    expect(await resetRes?.json()).toMatchObject({
      status: "ok",
      wideLayout: false,
      wideLayoutMargin: "8%",
      cssMaxWidth: "48rem",
    });
  });

  test("POST /api/settings/display 对 wideLayout 与 wideLayoutMargin 同步执行归一化校验", async () => {
    const url = new URL("http://127.0.0.1/api/settings/display");
    const okRes = await handleSettingsRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wideLayout: true, wideLayoutMargin: 96 }),
      }),
      url,
      "settings/display",
    );
    expect(okRes?.status).toBe(200);
    expect(state.settings.displaySetting.wideLayout).toBe(true);
    expect(state.settings.displaySetting.wideLayoutMargin).toBe("96px");

    const badRes = await handleSettingsRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wideLayoutMargin: "99%" }),
      }),
      url,
      "settings/display",
    );
    expect(badRes?.status).toBe(400);
    expect(state.settings.displaySetting.wideLayoutMargin).toBe("96px");
  });

  test("盒宽与 CSS 表达式在窄窗/分屏下以 48rem 托底，大屏下精确扣除双侧边距", () => {
    expect(parseWideLayoutMargin("0px")).toEqual({ unit: "px", value: 0, css: "0px" });
    expect(resolveChatColumnCssMaxWidth(true, "0px")).toBe("100%");

    // 2000px 大屏 + 默认 8% 单侧边距 -> 两侧各留 160px，主列盒宽 1680px
    expect(resolveChatColumnBoxWidthPx(2000, { wideLayout: false })).toBe(768);
    expect(resolveChatColumnBoxWidthPx(2000, { wideLayout: true, wideLayoutMargin: "8%" })).toBe(1680);
    expect(resolveChatColumnBoxWidthPx(2000, { wideLayout: true, wideLayoutMargin: "120px" })).toBe(1760);

    // 640px 分屏窄窗开启宽布局 -> 绝不缩得比默认模式(640px)更窄
    expect(resolveChatColumnBoxWidthPx(640, { wideLayout: true, wideLayoutMargin: "120px" })).toBe(640);
    expect(resolveChatColumnBoxWidthPx(850, { wideLayout: true, wideLayoutMargin: "120px" })).toBe(768);
  });
});
