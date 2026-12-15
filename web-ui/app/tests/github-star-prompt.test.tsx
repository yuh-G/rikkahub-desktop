import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  createGitHubStarPromptController,
  GITHUB_STAR_DISMISSED_KEY,
  GITHUB_STAR_SENT_KEY,
  GitHubStarToastCard,
  RIKKAHUB_GITHUB_URL,
  STAR_IDLE_WAIT_MS,
  type StarToastHandleOptions,
} from "~/components/github-star-prompt";

interface FakeTimer {
  id: number;
  fireAt: number;
  fn: () => void;
}

function createHarness(options?: {
  sent?: number;
  storageWritable?: boolean;
  localDismissed?: boolean;
  serverDismissed?: boolean;
  serverReady?: boolean;
  starred?: boolean | undefined;
  starWorks?: boolean;
  isDesktop?: boolean;
  userActivationActive?: boolean;
  focused?: boolean;
  embeddedFrameFocused?: boolean;
}) {
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map<number, FakeTimer>();

  const store = new Map<string, string>();
  if (options?.sent !== undefined) {
    store.set(GITHUB_STAR_SENT_KEY, String(options.sent));
  }
  if (options?.localDismissed) {
    store.set(GITHUB_STAR_DISMISSED_KEY, "true");
  }

  let storageWritable = options?.storageWritable ?? true;
  let serverDismissed = options?.serverDismissed ?? false;
  let serverReady = options?.serverReady ?? true;
  let starredResult: boolean | undefined =
    options && "starred" in options ? options.starred : false;
  let starWorks = options?.starWorks ?? true;
  let isDesktop = options?.isDesktop ?? true;
  let userActivationActive = options?.userActivationActive ?? true;
  let focused = options?.focused ?? true;
  let embeddedFrameFocused = options?.embeddedFrameFocused ?? false;

  const changeListeners = new Set<() => void>();
  const serverReadyWaiters = new Set<(ready: boolean) => void>();
  const activityListeners = new Map<string, Set<() => void>>();

  const renderedToasts: StarToastHandleOptions[] = [];
  let closeToastCalls = 0;
  let serverPersistCalls = 0;
  let celebrateCalls = 0;
  const openedUrls: string[] = [];

  let deferStarResolve: ((ok: boolean) => void) | null = null;
  let holdStar = false;

  const notifyChanges = () => {
    for (const fn of [...changeListeners]) fn();
  };

  const makeSession = () =>
    createGitHubStarPromptController({
      storage: {
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, value) => {
          if (!storageWritable) throw new Error("QuotaExceededError");
          store.set(key, value);
        },
      },
      getServerDismissed: () => serverDismissed,
      isServerSettingsReady: () => serverReady,
      waitForServerSettings: () =>
        serverReady
          ? Promise.resolve(true)
          : new Promise<boolean>((resolve) => {
              serverReadyWaiters.add(resolve);
            }),
      persistServerDismissed: async () => {
        serverPersistCalls += 1;
        serverDismissed = true;
        // 模拟服务端 SSE settings 快照回推
        notifyChanges();
      },
      subscribeChanges: (listener) => {
        changeListeners.add(listener);
        return () => changeListeners.delete(listener);
      },
      checkStarred: async () => starredResult,
      starRepository: () =>
        holdStar
          ? new Promise<boolean>((resolve) => {
              deferStarResolve = resolve;
            })
          : Promise.resolve(starWorks),
      isWindowFocused: () => focused,
      isEmbeddedFrameFocused: () => embeddedFrameFocused,
      addActivityListener: (type, handler) => {
        const set = activityListeners.get(type) ?? new Set();
        set.add(handler);
        activityListeners.set(type, set);
      },
      removeActivityListener: (type, handler) => {
        activityListeners.get(type)?.delete(handler);
      },
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { id, fireAt: now + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (rawId) => {
        if (rawId !== undefined) timers.delete(rawId as unknown as number);
      },
      isDesktop: () => isDesktop,
      isUserActivationActive: () => userActivationActive,
      openGitHubPage: (url) => {
        openedUrls.push(url);
      },
      renderToast: (toastOptions) => {
        renderedToasts.push(toastOptions);
      },
      closeToast: () => {
        closeToastCalls += 1;
      },
      celebrate: () => {
        celebrateCalls += 1;
      },
    });

  async function flushMicrotasks(rounds = 6) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function advanceTime(ms: number) {
    await flushMicrotasks();
    const target = now + ms;
    while (true) {
      let earliest: FakeTimer | null = null;
      for (const timer of timers.values()) {
        if (timer.fireAt <= target && (!earliest || timer.fireAt < earliest.fireAt)) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.fireAt;
      earliest.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  function dispatchActivity(type: "pointerdown" | "keydown" | "wheel" | "focus") {
    for (const handler of [...(activityListeners.get(type) ?? [])]) {
      handler();
    }
  }

  return {
    store,
    renderedToasts,
    openedUrls,
    get closeToastCalls() {
      return closeToastCalls;
    },
    get serverPersistCalls() {
      return serverPersistCalls;
    },
    get celebrateCalls() {
      return celebrateCalls;
    },
    setStarredResult: (val: boolean | undefined) => {
      starredResult = val;
    },
    setStarWorks: (val: boolean) => {
      starWorks = val;
    },
    setHoldStar: (val: boolean) => {
      holdStar = val;
    },
    resolveHeldStar: (val: boolean) => {
      deferStarResolve?.(val);
    },
    setDesktop: (val: boolean) => {
      isDesktop = val;
    },
    setUserActivationActive: (val: boolean) => {
      userActivationActive = val;
    },
    setFocused: (val: boolean) => {
      focused = val;
    },
    setEmbeddedFrameFocused: (val: boolean) => {
      embeddedFrameFocused = val;
    },
    setServerDismissedExternal: (val: boolean) => {
      serverDismissed = val;
      notifyChanges();
    },
    markServerReady: (ready = true) => {
      serverReady = ready;
      for (const resolve of [...serverReadyWaiters]) resolve(ready);
      serverReadyWaiters.clear();
      notifyChanges();
    },
    makeSession,
    advanceTime,
    flushMicrotasks,
    dispatchActivity,
  };
}

describe("GitHubStarPrompt 低打扰与一键原地 Star 状态机", () => {
  test("满 5 次对话后（第 6 次）才询问，每会话最多一次，关闭后三端持久化且重装清缓存也不复弹", async () => {
    const h = createHarness();
    let session = h.makeSession();
    session.startSync();

    for (let i = 0; i < 5; i++) {
      const p = session.recordPromptSent();
      await h.advanceTime(STAR_IDLE_WAIT_MS);
      await p;
    }
    expect(h.renderedToasts).toHaveLength(0);

    // 第 6 次与第 7 次发送：当前会话只弹 1 次
    const p6 = session.recordPromptSent();
    await h.advanceTime(STAR_IDLE_WAIT_MS);
    await p6;
    const p7 = session.recordPromptSent();
    await h.advanceTime(STAR_IDLE_WAIT_MS);
    await p7;
    expect(h.renderedToasts).toHaveLength(1);
    expect(h.renderedToasts[0]?.phase).toBe("ask");

    // 用户未关闭直接重启应用：尚未写入永久关闭，下一会话可再次礼貌询问
    expect(h.store.get(GITHUB_STAR_DISMISSED_KEY)).toBeUndefined();
    session = h.makeSession();
    session.startSync();
    const pNext = session.recordPromptSent();
    await h.advanceTime(STAR_IDLE_WAIT_MS);
    await pNext;
    expect(h.renderedToasts).toHaveLength(2);

    // 用户点击关闭 / Dismiss：同时写入 localStorage 与服务端 displaySetting
    h.renderedToasts[1]?.onClose();
    await h.flushMicrotasks();
    expect(h.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");
    expect(h.serverPersistCalls).toBe(1);

    // 模拟重装客户端或切换端口清空了 localStorage：服务端依然持有关闭标记并自动回填本地
    h.store.delete(GITHUB_STAR_DISMISSED_KEY);
    session = h.makeSession();
    session.startSync();
    expect(h.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");
    for (let i = 0; i < 10; i++) {
      const p = session.recordPromptSent();
      await h.advanceTime(STAR_IDLE_WAIT_MS);
      await p;
    }
    expect(h.renderedToasts).toHaveLength(2);
  });

  test("心流保护：键鼠输入重置 30s 空闲计时，失焦或焦点在 iframe/webview 内时不弹窗", async () => {
    const h = createHarness({ sent: 5 });
    const session = h.makeSession();
    session.startSync();

    const pending = session.recordPromptSent();
    await h.advanceTime(20_000);
    expect(h.renderedToasts).toHaveLength(0);

    // 20s 时敲击键盘 → 计时重置，再过 20s（总第 40s）仍不弹，满 30s（总第 50s）才弹
    h.dispatchActivity("keydown");
    await h.advanceTime(20_000);
    expect(h.renderedToasts).toHaveLength(0);

    // 若到期时窗口未聚焦，不后台偷弹；待重新 focus 后再静置 30s 才弹
    h.setFocused(false);
    await h.advanceTime(15_000);
    expect(h.renderedToasts).toHaveLength(0);

    h.setFocused(true);
    h.setEmbeddedFrameFocused(true);
    h.dispatchActivity("focus");
    await h.advanceTime(STAR_IDLE_WAIT_MS);
    expect(h.renderedToasts).toHaveLength(0);

    h.setEmbeddedFrameFocused(false);
    h.dispatchActivity("focus");
    await h.advanceTime(STAR_IDLE_WAIT_MS);
    await pending;
    expect(h.renderedToasts).toHaveLength(1);
  });

  test("预检已点亮 Star 时静默落盘永不弹窗；预检接口不可用或存储不可写时跳过且不乱记关闭", async () => {
    // 1. localStorage 不可写 → 永不询问
    const unwritable = createHarness({ sent: 5, storageWritable: false });
    const s1 = unwritable.makeSession();
    await s1.recordPromptSent();
    await unwritable.advanceTime(STAR_IDLE_WAIT_MS);
    expect(unwritable.renderedToasts).toHaveLength(0);

    // 2. 预检接口异常 (undefined) → 本轮跳过且不写死 dismissed，后续恢复后仍可正常询问
    const transient = createHarness({ sent: 5, starred: undefined });
    const s2 = transient.makeSession();
    s2.startSync();
    await s2.recordPromptSent();
    await transient.advanceTime(STAR_IDLE_WAIT_MS);
    expect(transient.renderedToasts).toHaveLength(0);
    expect(transient.store.get(GITHUB_STAR_DISMISSED_KEY)).toBeUndefined();

    transient.setStarredResult(false);
    const s2Recovered = transient.makeSession();
    s2Recovered.startSync();
    const pRecovered = s2Recovered.recordPromptSent();
    await transient.advanceTime(STAR_IDLE_WAIT_MS);
    await pRecovered;
    expect(transient.renderedToasts).toHaveLength(1);

    // 3. 预检确认用户早已点过 Star (true) → 静默永久标记 dismissed，绝不弹窗打扰老用户
    const alreadyStarred = createHarness({ sent: 5, starred: true });
    const s3 = alreadyStarred.makeSession();
    s3.startSync();
    await s3.recordPromptSent();
    await alreadyStarred.advanceTime(STAR_IDLE_WAIT_MS);
    expect(alreadyStarred.renderedToasts).toHaveLength(0);
    expect(alreadyStarred.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");
    expect(alreadyStarred.serverPersistCalls).toBe(1);
  });

  test("一键原地 Star 成功：Toast 原地切换为 5s 致谢态、不被 SSE 回显误关，并触发礼花庆祝", async () => {
    const h = createHarness({ sent: 5, starWorks: true });
    const session = h.makeSession();
    session.startSync();

    const p = session.recordPromptSent();
    await h.advanceTime(STAR_IDLE_WAIT_MS);
    await p;
    expect(h.renderedToasts).toHaveLength(1);
    expect(h.renderedToasts[0]?.phase).toBe("ask");

    // 点击「在 GitHub 点亮 Star」
    h.renderedToasts[0]?.onPrimaryAction();
    await h.flushMicrotasks();

    expect(h.renderedToasts.map((t) => t.phase)).toEqual(["ask", "starring", "thanks"]);
    expect(h.renderedToasts[2]?.duration).toBe(5_000);
    expect(h.celebrateCalls).toBe(1);
    expect(h.openedUrls).toHaveLength(0);
    // 关键回归断言：persistServerDismissed 回推的 settings 变更不会把刚变身的致谢 Toast 提前关掉
    expect(h.closeToastCalls).toBe(0);
    expect(h.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");
  });

  test("无凭据降级路径：桌面壳直接拉起系统浏览器；纯浏览器手势过期时按钮切换为「前往 GitHub」", async () => {
    // A. 桌面壳一键 API 返回 false → 零报错立即打开仓库网页并关闭 Toast
    const desktop = createHarness({ sent: 5, starWorks: false, isDesktop: true });
    const sDesktop = desktop.makeSession();
    sDesktop.startSync();
    const p1 = sDesktop.recordPromptSent();
    await desktop.advanceTime(STAR_IDLE_WAIT_MS);
    await p1;

    desktop.renderedToasts[0]?.onPrimaryAction();
    await desktop.flushMicrotasks();
    expect(desktop.openedUrls).toEqual([RIKKAHUB_GITHUB_URL]);
    expect(desktop.closeToastCalls).toBe(1);
    expect(desktop.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");

    // B. 纯 Web 端请求慢导致 userActivation 过期 → 按钮原地变为 open_github，再点即跳 GitHub
    const web = createHarness({
      sent: 5,
      starWorks: false,
      isDesktop: false,
      userActivationActive: false,
    });
    const sWeb = web.makeSession();
    sWeb.startSync();
    const p2 = sWeb.recordPromptSent();
    await web.advanceTime(STAR_IDLE_WAIT_MS);
    await p2;

    web.renderedToasts[0]?.onPrimaryAction();
    await web.flushMicrotasks();
    expect(web.openedUrls).toHaveLength(0);
    expect(web.renderedToasts.at(-1)?.phase).toBe("open_github");

    web.renderedToasts.at(-1)?.onPrimaryAction();
    expect(web.openedUrls).toEqual([RIKKAHUB_GITHUB_URL]);
    expect(web.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");
  });

  test("关于页直达触发 triggerDirectStar 与 5 连击预览 previewPrompt 均正确闭环", async () => {
    const h = createHarness({ starWorks: true });
    const session = h.makeSession();
    session.startSync();

    // 1. 关于页点 [☆ Star]：零中间询问卡，直接一步点亮 + 弹致谢卡 + 礼花 + 写永久关闭
    expect(await session.triggerDirectStar()).toBe("starred");
    expect(h.renderedToasts).toHaveLength(1);
    expect(h.renderedToasts[0]?.phase).toBe("thanks");
    expect(h.celebrateCalls).toBe(1);
    expect(h.store.get(GITHUB_STAR_DISMISSED_KEY)).toBe("true");

    // 2. 即使已标记 dismissed，关于页 5 连击 Logo 仍可随时呼出完整 ask 询问卡供预览自测
    session.previewPrompt();
    expect(h.renderedToasts).toHaveLength(2);
    expect(h.renderedToasts[1]?.phase).toBe("ask");

    // 3. 无凭据环境下关于页点 [☆ Star]：直接打开浏览器仓库页
    h.setStarWorks(false);
    expect(await session.triggerDirectStar()).toBe("opened_browser");
    expect(h.openedUrls).toEqual([RIKKAHUB_GITHUB_URL]);
  });

  test("GitHubStarToastCard 四态静态渲染符合无框浮层与字重规范", () => {
    for (const phase of ["ask", "starring", "open_github", "thanks"] as const) {
      const html = renderToStaticMarkup(
        React.createElement(GitHubStarToastCard, {
          phase,
          onPrimaryAction: () => {},
          onDismiss: () => {},
        }),
      );
      expect(html).toContain(`data-phase="${phase}"`);
      expect(html).toContain("ds-inset-overlay");
    }
  });
});
