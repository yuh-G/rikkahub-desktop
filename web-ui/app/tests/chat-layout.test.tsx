import * as React from "react";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import "~/i18n";
import {
  resolveChatColumnBoxWidthPx,
  resolveChatColumnCssMaxWidth,
  resolveChatColumnOuterGutterPx,
} from "@server/foundation/chat-layout";
import { ConversationQuickJump } from "~/components/conversation-quick-jump";
import { AppSection } from "~/components/settings/general";
import { searchSettings } from "~/components/settings/settings-search-index";
import i18n from "~/i18n";
import {
  clearMeasuredTimelineHeightsForTests,
  quantizeTimelineColumnWidth,
  readMeasuredTimelineHeight,
  recordMeasuredTimelineHeight,
} from "~/lib/timeline-height-estimates";
import type { Settings } from "~/types";

function makeMinimalSettings(overrides?: Partial<Settings["displaySetting"]>): Settings {
  return {
    displaySetting: {
      userNickname: "",
      showUserAvatar: true,
      showAssistantBubble: false,
      showModelIcon: true,
      showModelName: true,
      showTokenUsage: true,
      showMessageLinkIcons: true,
      showThinkingContent: true,
      autoCloseThinking: true,
      codeBlockAutoWrap: false,
      codeBlockAutoCollapse: false,
      showLineNumbers: false,
      sendOnEnter: true,
      enableAutoScroll: true,
      fontSizeRatio: 1,
      pasteLongTextAsFile: false,
      pasteLongTextThreshold: 1000,
      wideLayout: false,
      wideLayoutMargin: "8%",
      ...overrides,
    },
  } as unknown as Settings;
}

describe("宽布局模式前端样式对齐、高度缓存分桶与设置项位置", () => {
  test("通用 › 应用 › 对话显示将「宽布局模式」置于「显示用户头像」之前的第一项，且默认关闭", () => {
    const prevLng = i18n.language;
    void i18n.changeLanguage("zh-CN");
    try {
      const htmlOff = renderToStaticMarkup(
        React.createElement(AppSection, {
          settings: makeMinimalSettings({ wideLayout: false }),
          onSettings: () => {},
        }),
      );
      const wideIdx = htmlOff.indexOf("宽布局模式");
      const avatarIdx = htmlOff.indexOf("显示用户头像");
      expect(wideIdx).toBeGreaterThan(0);
      expect(avatarIdx).toBeGreaterThan(wideIdx);

      // 搜索「宽屏」或「左右边距」均可命中「宽布局模式」设置行
      const t = (key: string) => i18n.t(key);
      const hitsWide = searchSettings("宽屏", t);
      expect(hitsWide.some((hit) => hit.title === "宽布局模式")).toBe(true);
      const hitsMargin = searchSettings("左右边距", t);
      expect(hitsMargin.some((hit) => hit.title === "宽布局模式")).toBe(true);
    } finally {
      void i18n.changeLanguage(prevLng);
    }
  });

  test("虚拟时间线列宽量化与实测高度缓存在默认模式与宽布局模式间严格隔离分桶", () => {
    clearMeasuredTimelineHeightsForTests();
    const narrow = quantizeTimelineColumnWidth(2000, {
      wideLayout: false,
      wideLayoutMargin: "8%",
    });
    const wide = quantizeTimelineColumnWidth(2000, {
      wideLayout: true,
      wideLayoutMargin: "8%",
    });

    expect(narrow.effectiveColWidth).toBe(736);
    expect(narrow.widthBucket).toBe(23);
    expect(wide.effectiveColWidth).toBe(1648);
    expect(wide.widthBucket).toBe(52);

    recordMeasuredTimelineHeight(narrow.widthBucket, "msg-1", 420);
    recordMeasuredTimelineHeight(wide.widthBucket, "msg-1", 210);
    expect(readMeasuredTimelineHeight(narrow.widthBucket, "msg-1")).toBe(420);
    expect(readMeasuredTimelineHeight(wide.widthBucket, "msg-1")).toBe(210);
  });

  test("右侧快速跳转轨跟随 --rk-chat-max-width 对齐外沿，且在开发调参设极窄边距(<28px)时安全隐藏", () => {
    const items = [
      { id: "m1", role: "USER", preview: "你好" },
      { id: "m2", role: "ASSISTANT", preview: "世界" },
    ];

    const normalHtml = renderToStaticMarkup(
      React.createElement(ConversationQuickJump, {
        items,
        activeIndex: 0,
        onItemClick: () => {},
        wideLayout: true,
        wideLayoutMargin: "8%",
      }),
    );
    expect(normalHtml).toContain("max-w-[var(--rk-chat-max-width,48rem)]");
    expect(resolveChatColumnOuterGutterPx(2000, { wideLayout: true, wideLayoutMargin: "8%" })).toBe(160);
    expect(resolveChatColumnCssMaxWidth(true, "8%")).toBe("max(48rem, calc(100% - 16%))");
    expect(resolveChatColumnBoxWidthPx(2000, { wideLayout: true, wideLayoutMargin: "8%" })).toBe(1680);

    // 开发接口设为 12px (< 28px) 时隐藏右侧跳转轨，杜绝压正文或溢出滚动条
    const tightHtml = renderToStaticMarkup(
      React.createElement(ConversationQuickJump, {
        items,
        activeIndex: 0,
        onItemClick: () => {},
        wideLayout: true,
        wideLayoutMargin: "12px",
      }),
    );
    expect(tightHtml).toBe("");
  });
});
