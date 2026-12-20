import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { prefetchSettingsAsyncData } from "~/components/settings/settings-registry";
import {
  acquireFaviconLoadSlot,
  MAX_CONCURRENT_FAVICON_LOADS,
  resetSiteFaviconMemoForTests,
} from "~/components/ui/site-favicon";
import { Textarea } from "~/components/ui/textarea";
import { TooltipProvider } from "~/components/ui/tooltip";
import api from "~/services/api";
import { useSettingsStore } from "~/stores";
import { useChainExpandStore } from "~/stores/chain-expand-store";

// bun test 没有 vite-plugin-svgr:`*.svg?react` 在测试里替换为普通组件,再动态引入依赖它的模块。
mock.module("~/assets/think.svg?react", () => ({
  default: (props: React.SVGProps<SVGSVGElement>) => React.createElement("svg", props),
}));
const { ReasoningCardState, ReasoningStepPart, resolveInitialReasoningExpandState } = await import(
  "~/components/message/parts/reasoning-step-part"
);

// Issue #81/#82 行为回归。源码层的 GPU 合成纪律(corner-shape / 全屏模糊 / 进场填充模式等)
// 以通用规则形式固化在 conventions-guard.test.ts。
describe("Issue #81 & #82 行为回归", () => {
  const initialSettings = useSettingsStore.getState().settings;
  const initialServerSettings = useSettingsStore.getInitialState().settings;

  afterEach(() => {
    resetSiteFaviconMemoForTests();
    useSettingsStore.setState({ settings: initialSettings });
    useSettingsStore.getInitialState().settings = initialServerSettings;
    useChainExpandStore.setState({ expandedByKey: {} });
    useChainExpandStore.getInitialState().expandedByKey = {};
  });

  test("ReasoningStepPart 在 autoCloseThinking=false 下虚拟化重挂载首帧即 1fr 展开，且跨卸载保留手动开关态", () => {
    expect(
      resolveInitialReasoningExpandState({
        loading: false,
        messageLoading: false,
        hasSuccessor: true,
        isTransitional: false,
        autoPreview: true,
        autoCloseThinking: false,
        persistedExpanded: undefined,
      }),
    ).toBe(ReasoningCardState.Expanded);

    // 用户手动折叠后重挂载：即使 autoCloseThinking=false 也严格尊重用户表态保持折叠
    expect(
      resolveInitialReasoningExpandState({
        loading: false,
        messageLoading: false,
        hasSuccessor: true,
        isTransitional: false,
        autoPreview: true,
        autoCloseThinking: false,
        persistedExpanded: false,
      }),
    ).toBe(ReasoningCardState.Collapsed);

    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
    };
    try {
      const nextSettingsNoAutoClose = {
        ...(initialSettings ?? ({} as NonNullable<typeof initialSettings>)),
        displaySetting: {
          ...(initialSettings?.displaySetting ?? ({} as NonNullable<typeof initialSettings>["displaySetting"])),
          autoCloseThinking: false,
        },
      };
      useSettingsStore.setState({ settings: nextSettingsNoAutoClose });
      // React 19 renderToStaticMarkup 走 useSyncExternalStore 的 getServerSnapshot(= Zustand getInitialState)
      useSettingsStore.getInitialState().settings = nextSettingsNoAutoClose;

      const expandedMountHtml = renderToStaticMarkup(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(ReasoningStepPart, {
            expandKey: "msg-1:blk-0:reasoning-0",
            reasoning: {
              type: "reasoning",
              reasoning: "深度推理完整正文内容",
              createdAt: "2026-12-19T00:00:00.000Z",
              finishedAt: "2026-12-19T00:00:04.000Z",
            },
            messageLoading: false,
            hasSuccessor: true,
            autoPreview: true,
          }),
        ),
      );
      expect(expandedMountHtml).toContain("grid-template-rows:1fr");
      expect(expandedMountHtml).not.toContain("grid-template-rows:0fr");

      // 模拟用户在自动折叠模式下手动点开某条历史思维链，滚出视口再滚回重挂载时首帧保持 1fr
      const nextSettingsAutoClose = {
        ...(initialSettings ?? ({} as NonNullable<typeof initialSettings>)),
        displaySetting: {
          ...(initialSettings?.displaySetting ?? ({} as NonNullable<typeof initialSettings>["displaySetting"])),
          autoCloseThinking: true,
        },
      };
      useSettingsStore.setState({ settings: nextSettingsAutoClose });
      useSettingsStore.getInitialState().settings = nextSettingsAutoClose;
      useChainExpandStore.getState().setExpanded("msg-2:blk-0:reasoning-0", true);
      useChainExpandStore.getInitialState().expandedByKey =
        useChainExpandStore.getState().expandedByKey;
      const userOpenedRemountHtml = renderToStaticMarkup(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(ReasoningStepPart, {
            expandKey: "msg-2:blk-0:reasoning-0",
            reasoning: {
              type: "reasoning",
              reasoning: "用户手动展开的历史思考",
              createdAt: "2026-12-19T00:00:00.000Z",
              finishedAt: "2026-12-19T00:00:04.000Z",
            },
            messageLoading: false,
            hasSuccessor: true,
            autoPreview: true,
          }),
        ),
      );
      expect(userOpenedRemountHtml).toContain("grid-template-rows:1fr");
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  test("基础 Textarea 默认保持定高 LayoutTextControl 布局边界，仅 autoSize 显式启用 field-sizing-content", () => {
    const skillEditorHtml = renderToStaticMarkup(
      React.createElement(Textarea, { className: "h-96 max-h-[32rem] font-mono text-xs" }),
    );
    expect(skillEditorHtml).not.toContain("field-sizing-content");

    const composerHtml = renderToStaticMarkup(
      React.createElement(Textarea, { autoSize: true, rows: 2 }),
    );
    expect(composerHtml).toContain("field-sizing-content");
  });


  test("acquireFaviconLoadSlot 严格封顶同源并发图标请求 <= 2，预留 WebView2 HTTP/1.1 连接池", () => {
    expect(MAX_CONCURRENT_FAVICON_LOADS).toBe(2);
    const grantedOrder: number[] = [];
    const releases: Array<() => void> = [];

    for (let i = 0; i < 5; i += 1) {
      releases.push(
        acquireFaviconLoadSlot(() => {
          grantedOrder.push(i);
        }),
      );
    }

    // 首轮仅放行前 2 个槽位，其余 3 个排队等待
    expect(grantedOrder).toEqual([0, 1]);

    // 取消尚未获批的排队项 #3：不会占位，放行 #0 时应直接唤醒 #2
    releases[3]!();
    releases[0]!();
    expect(grantedOrder).toEqual([0, 1, 2]);

    releases[1]!();
    expect(grantedOrder).toEqual([0, 1, 2, 4]);

    releases[2]!();
    releases[4]!();
  });


  test("打开设置不预取全库统计 /api/stats,统计按需在进入「统计日志」页时拉取", () => {
    const requested: string[] = [];
    const getSpy = spyOn(api, "get").mockImplementation(((path: string) => {
      requested.push(path);
      return new Promise(() => {});
    }) as typeof api.get);
    try {
      prefetchSettingsAsyncData();
      expect(requested.length).toBeGreaterThan(0);
      expect(requested).not.toContain("stats");
    } finally {
      getSpy.mockRestore();
    }
  });
});