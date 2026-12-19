import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  clearPendingDisplayPatches,
  DISPLAY_ECHO_CATCHUP_WINDOW_MS,
  markDisplayBatchConfirmed,
  markDisplayBatchInFlight,
  reconcileIncomingSettings,
  recordOptimisticDisplayPatch,
} from "~/lib/display-patch-guard";
import { persistDisplayPatchSilent } from "~/lib/settings-patch";
import api from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import type { DisplaySetting, Settings } from "~/types";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");

function makeSettings(displayPatch: Partial<DisplaySetting> = {}): Settings {
  return {
    providers: [],
    assistants: [],
    assistantId: "default",
    displaySetting: {
      colorTheme: "default",
      themeMode: "light",
      ...displayPatch,
    } as DisplaySetting,
  } as unknown as Settings;
}

describe("桌面端主题色高频切换防闪屏与乱序快照守卫", () => {
  const originalPost = api.post;

  beforeEach(() => {
    clearPendingDisplayPatches();
    useSettingsStore.setState({ settings: makeSettings({ colorTheme: "default" }) });
  });

  afterEach(() => {
    api.post = originalPost;
    clearPendingDisplayPatches();
  });

  test("连续快速切换主题色时:串行合并在途 POST，且迟到的旧 SSE 快照绝不把主题拽回旧色", async () => {
    const postedPayloads: Array<Record<string, unknown>> = [];
    const postGateResolvers: Array<() => void> = [];

    api.post = (async (url: string, data?: unknown) => {
      expect(url).toBe("settings/display");
      postedPayloads.push((data ?? {}) as Record<string, unknown>);
      await new Promise<void>((resolveGate) => {
        postGateResolvers.push(resolveGate);
      });
      return { status: "ok" } as never;
    }) as typeof api.post;

    // 1. 用户先点 claude → 首笔 POST 立即在途发出，store 同步变更为 claude
    const p1 = persistDisplayPatchSilent({ colorTheme: "claude" });
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("claude");
    expect(postedPayloads).toEqual([{ colorTheme: "claude" }]);

    // 2. 首笔 POST 尚未返回前，用户连续点击 ocean → nature → retro
    const p2 = persistDisplayPatchSilent({ colorTheme: "ocean" });
    const p3 = persistDisplayPatchSilent({ colorTheme: "nature" });
    const p4 = persistDisplayPatchSilent({ colorTheme: "retro" });

    // 本地状态立即落定在最后一次点击 retro，且在首笔请求完成前绝不并发轰炸多条 TCP 请求
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("retro");
    expect(postedPayloads).toHaveLength(1);

    // 3. 此时启动期或上一轮操作遗留的旧 SSE 快照(default / claude)抵达 store.setSettings:
    //    必须被代际守卫拦截，保持 retro 不闪回！
    useSettingsStore.getState().setSettings(makeSettings({ colorTheme: "default" }));
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("retro");

    useSettingsStore.getState().setSettings(makeSettings({ colorTheme: "claude" }));
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("retro");

    // 4. 放行第一笔 POST(claude):队列应将积压的 ocean/nature/retro 合并为唯一一笔尾随 POST({ colorTheme: "retro" })
    postGateResolvers.shift()?.();
    await p1;
    await Promise.resolve();
    expect(postedPayloads).toEqual([{ colorTheme: "claude" }, { colorTheme: "retro" }]);

    // 第一笔 POST 触发的 SSE 回声(claude)此刻才跨进程抵达 → 依然不得把界面闪回 claude
    useSettingsStore.getState().setSettings(makeSettings({ colorTheme: "claude" }));
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("retro");

    // 5. 放行合并后的第二笔 POST(retro)
    postGateResolvers.shift()?.();
    const results = await Promise.all([p2, p3, p4]);
    expect(results).toEqual([true, true, true]);

    // 即使 POST 刚返回 200、但在途管道里还有一帧更早序列化的 claude 快照，追平窗口内依然稳守 retro
    useSettingsStore.getState().setSettings(makeSettings({ colorTheme: "claude" }));
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("retro");

    // 6. 服务端广播的 retro 快照追平到达 → 守卫干净解除，后续其他窗口外部修改(如 dusk)正常生效
    useSettingsStore.getState().setSettings(makeSettings({ colorTheme: "retro" }));
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("retro");

    useSettingsStore.getState().setSettings(makeSettings({ colorTheme: "dusk" }));
    expect(useSettingsStore.getState().settings?.displaySetting.colorTheme).toBe("dusk");
  });

  test("追平保护窗口超时后自动归还服务端权威，不永久锁死字段", () => {
    const epochs = recordOptimisticDisplayPatch({ colorTheme: "azure" });
    markDisplayBatchInFlight(epochs);
    markDisplayBatchConfirmed(epochs, 1_000);

    // 窗口期内屏蔽旧帧
    const withinWindow = reconcileIncomingSettings(makeSettings({ colorTheme: "default" }), 1_500);
    expect(withinWindow.displaySetting.colorTheme).toBe("azure");

    // 超出 DISPLAY_ECHO_CATCHUP_WINDOW_MS 后放行服务端外部快照
    const afterWindow = reconcileIncomingSettings(
      makeSettings({ colorTheme: "elegant" }),
      1_000 + DISPLAY_ECHO_CATCHUP_WINDOW_MS + 10,
    );
    expect(afterWindow.displaySetting.colorTheme).toBe("elegant");
  });

  test("桌面端渲染与交互契约:绘制前同步切换、双 rAF 可取消、Tauri 直连 SSE 且侧栏菜单不锁死 body 点击", () => {
    const themeProviderSrc = readFileSync(
      resolve(repoRoot, "web-ui/app/components/theme-provider.tsx"),
      "utf8",
    );
    const sidebarSrc = readFileSync(
      resolve(repoRoot, "web-ui/app/components/conversation-sidebar.tsx"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const appEventsSrc = readFileSync(
      resolve(repoRoot, "web-ui/app/services/app-events.ts"),
      "utf8",
    );

    expect(themeProviderSrc).toContain("useIsomorphicLayoutEffect");
    expect(themeProviderSrc).toContain("cancelAnimationFrame(themeSwitchOuterRaf)");
    expect(themeProviderSrc).toContain("cancelAnimationFrame(themeSwitchInnerRaf)");
    expect(sidebarSrc).toContain("<DropdownMenu modal={false} open={themeMenuOpen}");
    expect(sidebarSrc).toContain("onSelect={() => {\n                  setColorTheme(option.id);");
    expect(appEventsSrc).toContain('"__TAURI_INTERNALS__" in window');
  });
});
