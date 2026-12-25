import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import Markdown from "~/components/markdown/markdown";
import { ImagePart } from "~/components/message/parts/image-part";
import { prefetchSettingsAsyncData } from "~/components/settings/settings-registry";
import {
  acquireFaviconLoadSlot,
  MAX_CONCURRENT_FAVICON_LOADS,
  resetSiteFaviconMemoForTests,
} from "~/components/ui/site-favicon";
import { Textarea } from "~/components/ui/textarea";
import { TooltipProvider } from "~/components/ui/tooltip";
import { evaluateScrollPinTransition } from "~/hooks/use-smooth-container-follow";
import {
  clearDecodedImageUrlCacheForTests,
  markImageUrlDecoded,
} from "~/lib/decoded-image-cache";
import { resolveFileUrl } from "~/lib/files";
import {
  clearMeasuredTimelineHeightsForTests,
  estimateTimelineMessageHeight,
  quantizeTimelineColumnWidth,
  readMeasuredTimelineHeight,
  recordMeasuredTimelineHeight,
} from "~/lib/timeline-height-estimates";
import api from "~/services/api";
import { StreamFadeController } from "~/lib/stream-logarithmic-fade";
import { useChatInputStore, useSettingsStore } from "~/stores";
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
    clearDecodedImageUrlCacheForTests();
    clearMeasuredTimelineHeightsForTests();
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

  test("Issue #82 定向回吸定律：上翻触发虚拟列表缩高夹紧（纵使主线程耗时 >200ms）或上方撑高 scrollBy 正向补偿均绝不误重钉，仅真实向下回滚才恢复图钉", () => {
    // 复刻 125% DPI 实测轨迹：用户从底端(st=2645.6, sh=3131, ch=485)向上滚一格，
    // 204.6ms 后 Virtuoso flushSync 挂载短用户消息致 sh 坍缩至 2675、浏览器将 st 夹紧到 2190.4(距底 -0.4 <= 40)
    const clampedOnUpwardMount = evaluateScrollPinTransition({
      now: 5863.8,
      currentTop: 2190.4,
      currentHeight: 2675,
      clientHeight: 485,
      prevTop: 2645.6,
      prevHeight: 3131,
      pinned: false,
      streaming: false,
      inSettleQuiet: false,
      repinTolerancePx: 40,
      lastGestureAt: 5659.2,
      lastUserEscapeAt: 5659.2,
      lastUserScrollDir: -1,
    });
    expect(clampedOnUpwardMount.nextPinned).toBe(false);
    expect(clampedOnUpwardMount.nextUserEscapeAt).toBe(5863.8);
    expect(clampedOnUpwardMount.nextUserScrollDir).toBe(-1);

    // 复刻微幅上滑(距底 25px <= 40)跨过 overscan 挂载长助手消息(+2131px)，Virtuoso upwardFixSystem 调用 scrollBy(+2131) 正向补偿：
    // 尽管 deltaTop = +2131 > 0.5 且距底仍在 25px 容差内，因最近用户手势方向为 -1（上翻），绝不误重钉
    const upwardFixScrollBy = evaluateScrollPinTransition({
      now: 6200,
      currentTop: 4296,
      currentHeight: 4806,
      clientHeight: 485,
      prevTop: 2165,
      prevHeight: 4806,
      pinned: false,
      streaming: false,
      inSettleQuiet: false,
      repinTolerancePx: 40,
      lastGestureAt: 5659.2,
      lastUserEscapeAt: 5863.8,
      lastUserScrollDir: -1,
    });
    expect(upwardFixScrollBy.nextPinned).toBe(false);

    // 用户随后主动向下滚回距底 40px 容差带内（lastUserScrollDir=1, deltaTop > 0, 距底缩短）：正常恢复图钉
    const intentionalDownwardRepin = evaluateScrollPinTransition({
      now: 6500,
      currentTop: 4305,
      currentHeight: 4806,
      clientHeight: 485,
      prevTop: 4220,
      prevHeight: 4806,
      pinned: false,
      streaming: false,
      inSettleQuiet: false,
      repinTolerancePx: 40,
      lastGestureAt: 6490,
      lastUserEscapeAt: -Infinity,
      lastUserScrollDir: 1,
    });
    expect(intentionalDownwardRepin.nextPinned).toBe(true);
  });

  test("Issue #82 虚拟列表挂载零跳变：markdown 预览代码块首帧同步直出（无 180px Suspense 占位），已解码图片重挂载首帧即显（无骨架屏坍缩）", () => {
    const mdPreviewHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(Markdown, {
          content: "```markdown\n### 内嵌预览标题\n正文段落\n```",
          isAnimating: false,
        }),
      ),
    );
    expect(mdPreviewHtml).toContain("内嵌预览标题");
    expect(mdPreviewHtml).not.toContain("h-[180px]");

    const rawUrl = "/files/demo-chart.png";
    const resolved = resolveFileUrl(rawUrl);
    const coldHtml = renderToStaticMarkup(
      React.createElement(TooltipProvider, null, React.createElement(ImagePart, { url: rawUrl })),
    );
    expect(coldHtml).toContain("h-48 w-64");

    markImageUrlDecoded(resolved);
    const remountHtml = renderToStaticMarkup(
      React.createElement(TooltipProvider, null, React.createElement(ImagePart, { url: rawUrl })),
    );
    expect(remountHtml).not.toContain("h-48 w-64");
    expect(remountHtml).toContain("opacity-100");
  });

  test("Issue #82 按消息高度估算与实测缓存：准确区分短用户气泡与长助手回复、遵守 420px 代码块封顶，且拒绝 0px 污染", () => {
    const { effectiveColWidth, widthBucket } = quantizeTimelineColumnWidth(1516);
    expect(effectiveColWidth).toBe(736);

    const shortUserEst = estimateTimelineMessageHeight(
      {
        id: "u1",
        role: "USER",
        parts: [{ type: "text", text: "继续完善一下上面的方案" }],
      } as Parameters<typeof estimateTimelineMessageHeight>[0],
      effectiveColWidth,
    );
    expect(shortUserEst).toBeGreaterThanOrEqual(72);
    expect(shortUserEst).toBeLessThan(160);

    const bigCodeFence = `\`\`\`ts\n${"const x = 1;\n".repeat(120)}\`\`\``;
    const longProse = Array.from({ length: 35 }, (_, i) => `第 ${i + 1} 段说明：${"深入解析虚拟列表高度收敛机制与锚定原理。".repeat(3)}`).join("\n\n");
    const longAsstEst = estimateTimelineMessageHeight(
      {
        id: "a1",
        role: "ASSISTANT",
        parts: [
          { type: "reasoning", reasoning: "思考过程……", finishedAt: "2026-12-20T00:00:02Z" },
          { type: "text", text: `${longProse}\n\n${bigCodeFence}` },
        ],
      } as Parameters<typeof estimateTimelineMessageHeight>[0],
      effectiveColWidth,
    );
    expect(longAsstEst).toBeGreaterThan(1800);
    // 120 行代码块因 max-h-[420px] 封顶不会被误估成 3000px+ 代码高
    expect(longAsstEst).toBeLessThan(4200);

    // 0px 测量值（隐藏态异常）绝不写入缓存；正实测高度按列宽桶精确命中
    recordMeasuredTimelineHeight(widthBucket, "a1", 0);
    expect(readMeasuredTimelineHeight(widthBucket, "a1")).toBeUndefined();
    recordMeasuredTimelineHeight(widthBucket, "a1", 2800.6);
    expect(readMeasuredTimelineHeight(widthBucket, "a1")).toBe(2801);
  });

  test("v9 根因修复:useChatInputStore 与 useSettingsStore 物理隔离,打字 setText 零唤醒全局设置订阅者", () => {
    let settingsNotifyCount = 0;
    const unsubscribe = useSettingsStore.subscribe(() => {
      settingsNotifyCount += 1;
    });
    try {
      useChatInputStore.getState().setText("conv-perf-isolation", "测试逐字输入");
      useChatInputStore.getState().setText("conv-perf-isolation", "测试逐字输入隔离");
      useChatInputStore.getState().clearDraft("conv-perf-isolation");
      expect(settingsNotifyCount).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  test("v9 根因修复:未点击激活的长源码代码块默认启用 36 行视口窗口,消除 420px 裁切区外不可见 DOM 膨胀", () => {
    const code120Lines = Array.from({ length: 120 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join("\n");
    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(Markdown, {
          content: `\`\`\`ts\n${code120Lines}\n\`\`\``,
          isAnimating: false,
        }),
      ),
    );
    const renderedLineCount = (html.match(/class="rk-code-line\b/g) ?? []).length;
    expect(renderedLineCount).toBe(36);
    expect(html).toContain("line_1");
    expect(html).toContain("line_36");
    expect(html).not.toContain("line_37");
  });

  test("v9 根因修复:estimateTimelineMessageHeight 精准识别展开态重度思维链,消除 44px 低估导致的 ↓ 回底半途卡死", () => {
    const { effectiveColWidth } = quantizeTimelineColumnWidth(1516);
    const longReasoning = Array.from(
      { length: 30 },
      (_, i) => `思考步骤 ${i + 1}：${"详细推导虚拟列表几何收敛与滚动补偿不变量。".repeat(3)}`,
    ).join("\n\n");
    const msg = {
      id: "msg-heavy-think",
      role: "ASSISTANT",
      parts: [
        {
          type: "reasoning",
          reasoning: longReasoning,
          createdAt: "2026-12-23T00:00:00.000Z",
          finishedAt: "2026-12-23T00:00:08.000Z",
        },
        { type: "text", text: "最终结论简要总结。" },
      ],
    } as Parameters<typeof estimateTimelineMessageHeight>[0];

    const collapsedEst = estimateTimelineMessageHeight(msg, effectiveColWidth, {
      autoCloseThinking: true,
    });
    const expandedBySettingEst = estimateTimelineMessageHeight(msg, effectiveColWidth, {
      autoCloseThinking: false,
    });
    const expandedByManualKeyEst = estimateTimelineMessageHeight(msg, effectiveColWidth, {
      autoCloseThinking: true,
      expandedByKey: {
        "msg-heavy-think:reasoning-2026-12-23T00:00:00.000Z:reasoning-0": true,
      },
    });

    expect(collapsedEst).toBeLessThan(260);
    expect(expandedBySettingEst).toBeGreaterThan(1200);
    expect(expandedByManualKeyEst).toBe(expandedBySettingEst);
  });

  test("v9 根因修复:StreamFadeController 在窗口隐藏态(托盘/后台)结束流式时立即彻底销毁并清空 32 组 CSS.highlights", () => {
    const registry = new Map<string, Set<unknown>>();
    class MockHighlight extends Set<unknown> {}
    class MockMutationObserver {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }

    let visibility: "visible" | "hidden" = "hidden";
    const fakeDoc: Record<string, unknown> = {
      get visibilityState() {
        return visibility;
      },
      documentElement: { classList: { contains: () => false }, dataset: {} },
      body: {},
      defaultView: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      createRange: () => ({
        startContainer: null,
        endContainer: null,
        startOffset: 0,
        endOffset: 0,
        setStart() {},
        setEnd() {},
      }),
    };
    const fakeWin = {
      document: fakeDoc,
      Highlight: MockHighlight,
      CSS: { highlights: registry, supports: () => true },
      MutationObserver: MockMutationObserver,
      performance: { now: () => 1000 },
      getComputedStyle: () => ({ color: "rgb(20, 20, 19)" }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    };
    fakeDoc.defaultView = fakeWin;
    const fakeRoot = {
      ownerDocument: fakeDoc,
      isConnected: true,
      firstChild: null,
      textContent: "后台生成文本",
      classList: { add() {}, remove() {} },
      style: { setProperty() {}, removeProperty() {} },
      contains: () => true,
    } as unknown as HTMLElement;

    let idleDisposed = false;
    const controller = StreamFadeController.create(fakeRoot, () => {
      idleDisposed = true;
    });
    expect(controller).not.toBeNull();
    expect(registry.size).toBe(32);

    // 窗口仍在托盘隐藏态(visibility="hidden")时流式结束(active -> false)：必须立即销毁并清空全局 CSS.highlights
    controller!.update(true, false, 100);
    expect(idleDisposed).toBe(true);
    expect(registry.size).toBe(0);
    visibility = "visible";
  });
});