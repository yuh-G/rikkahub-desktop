// 发版前轻量前端性能与滚动几何冒烟测试 (bun run smoke:ui-perf, 在 pc-server/ 下执行; 需先完成 web-ui build)。
// 在真实 Chromium/Edge (125% DPI + 4x/6x CPU 降频 + Win11 AXMode 开启 + 3 重度会话保活) 下校验 4 条物理红线:
// 1. 活体布局规模预算: LayoutObjects < 30,000, 前台活跃元素 < 8,000;
// 2. 输入响应预算: 4x CPU + AXMode 下单键 RecalcStyle < 20ms;
// 3. 回底与快速下滑零跳动: 6x CPU + 125% DPI 下 ↓ 按钮一次落底(距底 <= 2px)、高速下滑零反向回跳;
// 4. 右侧轮次条平滑跳转与三槽位切换阅读位置 0px 漂移。
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SERVER_DIR = resolve(import.meta.dir, "..");
const REPO_DIR = resolve(SERVER_DIR, "..");
const CLIENT_INDEX = join(REPO_DIR, "web-ui", "build", "client", "index.html");
if (!existsSync(CLIENT_INDEX)) {
  console.error("[smoke:ui-perf] 未找到 web-ui/build/client/index.html，请先执行 (cd web-ui && bun run build)。");
  process.exit(1);
}

const BROWSER_CANDIDATES = [
  process.env.RIKKAHUB_SMOKE_BROWSER,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
].filter((p): p is string => Boolean(p && existsSync(p)));

const browserBin = BROWSER_CANDIDATES[0];
if (!browserBin) {
  console.error("[smoke:ui-perf] 未找到本机 Edge / Chrome / Chromium 可执行文件（可通过 RIKKAHUB_SMOKE_BROWSER 指定）。");
  process.exit(1);
}

const workRoot = mkdtempSync(join(tmpdir(), "rikkahub-ui-perf-"));
const dataDir = join(workRoot, "data");
const browserProfile = join(workRoot, "profile");
mkdirSync(dataDir, { recursive: true });
mkdirSync(browserProfile, { recursive: true });

process.env.RIKKAHUB_PC_DATA_DIR = dataDir;
process.env.RIKKAHUB_ANALYTICS = "0";
const sleep = (ms: number) => Bun.sleep(ms);

const { openConversationsDb, persistConversationInto, DEFAULT_ASSISTANT_ID } = await import(
  "../conversations/index.ts"
);
const { defaultState } = await import("../app-config/defaults.ts");

const state = defaultState();
state.settings.displaySetting = {
  ...state.settings.displaySetting,
  autoCloseThinking: false,
  enableAutoScroll: true,
};
const modelId = "smoke-model";
state.settings.providers.unshift({
  id: "smoke-prov",
  type: "openai",
  name: "Smoke",
  enabled: true,
  apiKey: "sk-smoke",
  baseUrl: "http://127.0.0.1:19999/v1",
  models: [{ id: modelId, modelId: "gpt-5.4", displayName: "GPT-5.4", type: "CHAT", inputModalities: ["TEXT"], outputModalities: ["TEXT"], abilities: ["REASONING"] }],
} as any);
state.settings.chatModelId = modelId;
if (state.settings.assistants[0]) state.settings.assistants[0].chatModelId = modelId;
writeFileSync(join(dataDir, "state.json"), JSON.stringify(state), "utf8");

const bigCode = Array.from({ length: 180 }, (_, i) => `export const stage_${i} = (x: number) => x * ${i + 1};`).join("\n");
const heavyReasoning = Array.from({ length: 28 }, (_, i) => `推理步骤 ${i + 1}：${"校验虚拟列表尺寸树与渲染隔离边界。".repeat(3)}`).join("\n\n");
const db = openConversationsDb();
const t0 = Date.now() - 3600_000;
const iso = (d: number) => new Date(t0 + d).toISOString();

for (let r = 1; r <= 3; r++) {
  const cid = `rich-${r}`;
  const nodes: any[] = [];
  for (let turn = 0; turn < 13; turn++) {
    const dt = r * 100_000 + turn * 2_000;
    nodes.push({
      id: `${cid}-u-${turn}`,
      messages: [{ id: `${cid}-mu-${turn}`, role: "user", parts: [{ type: "text", text: `第 ${turn + 1} 轮提问` }], annotations: [], createdAt: iso(dt) }],
      selectIndex: 0,
    });
    nodes.push({
      id: `${cid}-a-${turn}`,
      messages: [{
        id: `${cid}-ma-${turn}`,
        role: "assistant",
        modelId,
        parts: [
          { type: "reasoning", reasoning: heavyReasoning, createdAt: iso(dt + 100), finishedAt: iso(dt + 600) },
          { type: "text", text: `### 第 ${turn + 1} 轮实现\n\n\`\`\`ts\n${bigCode}\n\`\`\`` },
        ],
        annotations: [],
        createdAt: iso(dt + 100),
        finishedAt: iso(dt + 900),
      }],
      selectIndex: 0,
    });
  }
  persistConversationInto(db, {
    id: cid,
    assistantId: DEFAULT_ASSISTANT_ID,
    title: `重度压测会话 #${r}`,
    messages: nodes,
    createAt: t0 + r * 100_000,
    updateAt: t0 + r * 100_000 + 50_000,
  } as any);
}
db.close();

const serverPort = 18500 + Math.floor(Math.random() * 400);
const dbgPort = 9400 + Math.floor(Math.random() * 400);
const serverProc = Bun.spawn(["bun", "server.ts", `--port=${serverPort}`, "--no-open"], {
  cwd: SERVER_DIR,
  env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
  stdout: "ignore",
  stderr: "ignore",
});
let browserProc: ReturnType<typeof Bun.spawn> | null = null;
let failures = 0;
const assertBudget = (label: string, ok: boolean, detail: unknown) => {
  if (ok) console.log(`  ok  ${label} (${JSON.stringify(detail)})`);
  else {
    failures += 1;
    console.error(`FAIL  ${label} → ${JSON.stringify(detail)}`);
  }
};

try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${serverPort}/`)).ok) break; } catch {}
    await sleep(150);
  }
  browserProc = Bun.spawn(
    [
      browserBin,
      "--headless=new",
      "--force-device-scale-factor=1.25",
      "--window-size=1440,860",
      `--user-data-dir=${browserProfile}`,
      `--remote-debugging-port=${dbgPort}`,
      "--no-first-run",
      "--disable-extensions",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      `http://127.0.0.1:${serverPort}/`,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );

  let wsUrl = "";
  for (let i = 0; i < 80; i++) {
    try {
      const list = (await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json()) as any[];
      const page = list.find((x) => x.type === "page");
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await sleep(150);
  }
  if (!wsUrl) throw new Error("CDP 连接超时");

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map<number, (m: any) => void>();
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
  };
  const send = (method: string, params: any = {}) =>
    new Promise<any>((res, rej) => {
      const id = ++seq;
      pending.set(id, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression: string) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Performance.enable");
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  for (let i = 0; i < 60; i++) {
    if (await evalJs(`Boolean(document.querySelector('textarea'))`).catch(() => false)) break;
    await sleep(150);
  }
  await sleep(300);

  for (const idx of [1, 2, 3]) {
    await evalJs(`(() => {
      const b = [...document.querySelectorAll('[data-sidebar="menu-button"]')].find(el => el.textContent?.includes('重度压测会话 #${idx}'));
      if (b instanceof HTMLElement) b.click();
    })()`);
    await sleep(1100);
  }

  await send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await send("Accessibility.enable");
  await send("Accessibility.getRootAXNode", {});

  const getPerf = async () => {
    const p = await send("Performance.getMetrics");
    const m: Record<string, number> = {};
    for (const item of p.metrics) m[item.name] = item.value;
    const activeElements = await evalJs(`document.querySelector('[data-timeline-shown]')?.querySelectorAll('*').length ?? 0`);
    return { LayoutObjects: m.LayoutObjects ?? 0, RecalcMs: (m.RecalcStyleDuration ?? 0) * 1000, activeElements };
  };

  await evalJs(`document.querySelector('textarea')?.focus()`);
  const p0 = await getPerf();
  for (const ch of "abcdef") {
    await send("Input.dispatchKeyEvent", { type: "keyDown", windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), key: ch, text: ch, unmodifiedText: ch });
    await send("Input.dispatchKeyEvent", { type: "keyUp", windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), key: ch });
    await evalJs(`new Promise(r => requestAnimationFrame(() => r(true)))`);
  }
  const p1 = await getPerf();
  const recalcPerKey = Math.round(((p1.RecalcMs - p0.RecalcMs) / 6) * 100) / 100;

  assertBudget("前台活跃 DOM < 8000 & LayoutObjects < 30000", p1.activeElements < 8000 && p1.LayoutObjects < 30000, {
    activeElements: p1.activeElements,
    LayoutObjects: p1.LayoutObjects,
  });
  assertBudget("4x CPU + AXMode 单键 RecalcStyle < 20ms", recalcPerKey < 20, { recalcPerKeyMs: recalcPerKey });

  // 6x CPU 滚动与跳转几何验证
  await send("Emulation.setCPUThrottlingRate", { rate: 6 });
  await evalJs(`(() => {
    const sc = document.querySelector('[data-timeline-shown] [data-virtuoso-scroller="true"]');
    sc.scrollTo({ top: 1800, behavior: 'auto' });
  })()`);
  await sleep(500);
  await evalJs(`document.querySelector('[data-timeline-shown] button[aria-label*="底"]')?.click()`);
  await sleep(1000);
  const distAfterBottomBtn = await evalJs(`(() => {
    const sc = document.querySelector('[data-timeline-shown] [data-virtuoso-scroller="true"]');
    return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight);
  })()`);
  assertBudget("6x CPU + 125% DPI 点击 ↓ 回到底部一次收敛(距底 <= 2px)", distAfterBottomBtn <= 2, { distFromBottomPx: distAfterBottomBtn });

  // 右侧轮次条全向（上跳 26->8 / 近邻 8->7 / 置顶 7->1 / 下跳 1->8 + 上方异步撑高 +420px）精准锚定与丝滑滑入验证
  const quickJumpSamples = await evalJs(`(async () => {
    const root = document.querySelector('[data-timeline-shown]');
    const sc = root.querySelector('[data-virtuoso-scroller="true"]');
    const waitGlideSettle = async (anchorId, maxMs = 2600) => {
      const ys = [];
      let quiet = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < maxMs && quiet < 5) {
        await new Promise(r => requestAnimationFrame(() => r(true)));
        const anchor = sc.querySelector('[id="' + anchorId + '"]');
        const listEl = sc.querySelector('[data-testid="virtuoso-item-list"]');
        if (anchor) {
          const y = Math.round(anchor.getBoundingClientRect().top - sc.getBoundingClientRect().top);
          if (ys.length === 0 || ys[ys.length - 1] !== y) {
            ys.push(y);
            quiet = 0;
          } else if (ys.length >= 2 && (!listEl || !listEl.style.transform)) {
            quiet += 1;
          }
        }
      }
      const anchor = sc.querySelector('[id="' + anchorId + '"]');
      const relTop = anchor ? Math.round(anchor.getBoundingClientRect().top - sc.getBoundingClientRect().top) : -999;
      const counter = root.querySelector('.tabular-nums.text-micro')?.textContent?.trim() ?? '';
      return { ys, relTop, counter };
    };

    // 1. 远距上跳: 26/26 -> 第8条(index=7, 目标光学顶距 +12px)
    root.querySelector('[data-jump-index="7"]').click();
    const up8 = await waitGlideSettle('message-anchor-rich-3-ma-3');

    // 2. 近邻连续滚入: 第8条 -> 第7条(index=6, 目标光学顶距 +12px)
    root.querySelector('[data-jump-index="6"]').click();
    const near7 = await waitGlideSettle('message-anchor-rich-3-mu-3', 1800);

    // 3. 首条置顶: 第7条 -> 第1条(index=0, scrollTop=0)
    root.querySelector('[data-jump-index="0"]').click();
    const top1 = await waitGlideSettle('message-anchor-rich-3-mu-0');
    const top1ScrollTop = Math.round(sc.scrollTop);

    // 4. 远距下跳(Virtuoso upwardFixSystem 盲区方向): 第1条 -> 第8条，模拟用户点击第8条内部阅读并等待 1350ms(跨越旧版 1200ms 超时悬崖)后，向第6条注入 +420px 迟到异步图片/图表撑高
    root.querySelector('[data-jump-index="7"]').click();
    const down8 = await waitGlideSettle('message-anchor-rich-3-ma-3');
    const targetAnchor8 = sc.querySelector('[id="message-anchor-rich-3-ma-3"]');
    if (targetAnchor8 instanceof HTMLElement) {
      targetAnchor8.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    }
    await new Promise(r => setTimeout(r, 1350));
    const aboveAnchor = sc.querySelector('[id="message-anchor-rich-3-ma-2"]');
    let afterAsyncExpandRelTop = down8.relTop;
    if (aboveAnchor instanceof HTMLElement) {
      const spacer = document.createElement('div');
      spacer.style.height = '420px';
      aboveAnchor.appendChild(spacer);
      await new Promise(r => setTimeout(r, 120));
      const anchor8 = sc.querySelector('[id="message-anchor-rich-3-ma-3"]');
      afterAsyncExpandRelTop = anchor8
        ? Math.round(anchor8.getBoundingClientRect().top - sc.getBoundingClientRect().top)
        : -999;
      spacer.remove();
    }
    const down8Counter = root.querySelector('.tabular-nums.text-micro')?.textContent?.trim() ?? '';

    // 5. 保活三槽位切换阅读位置 0px 漂移校验: 停在第 8 条切到重度压测会话 #1 再切回 #3，第 8 条锚点与 scrollTop 保持 0px 漂移
    const beforeTabSwitchTop = sc.scrollTop;
    const clickConv = (num) => {
      const btn = [...document.querySelectorAll('[data-sidebar="menu-button"]')].find(el => el.textContent?.includes('重度压测会话 #' + num));
      if (btn instanceof HTMLElement) btn.click();
    };
    clickConv(1);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
    clickConv(3);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
    const afterTabSwitchDriftPx = Math.round(Math.abs(sc.scrollTop - beforeTabSwitchTop));

    return {
      upStepCount: up8.ys.length,
      upSampleYs: up8.ys.slice(0, 10),
      up8ErrorPx: Math.abs(up8.relTop - 12),
      up8Counter: up8.counter,
      nearStepCount: near7.ys.length,
      near7ErrorPx: Math.abs(near7.relTop - 12),
      near7Counter: near7.counter,
      top1ScrollTop,
      top1Counter: top1.counter,
      downStepCount: down8.ys.length,
      down8ErrorAfterAsyncExpandPx: Math.abs(afterAsyncExpandRelTop - 12),
      down8Counter,
      afterTabSwitchDriftPx,
    };
  })()`);
  assertBudget(
    "右侧轮次条全向(上跳/近邻/置顶/下跳+异步撑高420px/切页保活)平滑滑入且 100% 精准(误差 <= 2px)",
    quickJumpSamples.upStepCount >= 4 &&
      quickJumpSamples.upSampleYs[0] <= -60 &&
      quickJumpSamples.up8ErrorPx <= 2 &&
      quickJumpSamples.up8Counter === "8/26" &&
      quickJumpSamples.nearStepCount >= 3 &&
      quickJumpSamples.near7ErrorPx <= 2 &&
      quickJumpSamples.near7Counter === "7/26" &&
      quickJumpSamples.top1ScrollTop <= 1 &&
      quickJumpSamples.top1Counter === "1/26" &&
      quickJumpSamples.downStepCount >= 4 &&
      quickJumpSamples.down8ErrorAfterAsyncExpandPx <= 2 &&
      quickJumpSamples.down8Counter === "8/26" &&
      quickJumpSamples.afterTabSwitchDriftPx <= 1,
    quickJumpSamples,
  );

  // 快速向下滚轮零反向回跳
  await sleep(300);
  await evalJs(`(() => {
    const sc = document.querySelector('[data-timeline-shown] [data-virtuoso-scroller="true"]');
    window.__jumps = [];
    let prev = sc.scrollTop;
    sc.addEventListener('scroll', () => {
      const cur = sc.scrollTop;
      if (cur < prev - 1) window.__jumps.push([Math.round(prev), Math.round(cur)]);
      prev = cur;
    }, { passive: true });
  })()`);
  for (let i = 0; i < 10; i++) {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 700, y: 420, deltaX: 0, deltaY: 640 });
    await sleep(20);
  }
  await sleep(700);
  const backwardJumps = await evalJs(`window.__jumps`);
  assertBudget("6x CPU 快速向下滚轮零反向回跳", Array.isArray(backwardJumps) && backwardJumps.length === 0, { backwardJumps });

  // Issue #103: Windows 11 关闭系统动画效果(prefers-reduced-motion: reduce)下从历史中后段滚轮滑到底部 0 回弹且完整触底
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await evalJs(`(async () => {
    const root = document.querySelector('[data-timeline-shown]');
    const sc = root.querySelector('[data-virtuoso-scroller="true"]');
    root.querySelector('[data-jump-index="18"]')?.click();
    let prevTop = -1;
    let stable = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 2400 && stable < 5) {
      await new Promise(r => requestAnimationFrame(() => r(true)));
      const cur = Math.round(sc.scrollTop);
      if (cur === prevTop) stable += 1;
      else { prevTop = cur; stable = 0; }
    }
    window.__reducedStartTop = Math.round(sc.scrollTop);
    window.__reducedJumps = [];
    let prev = sc.scrollTop;
    sc.addEventListener('scroll', () => {
      const cur = sc.scrollTop;
      if (cur < prev - 1) window.__reducedJumps.push([Math.round(prev), Math.round(cur)]);
      prev = cur;
    }, { passive: true });
  })()`);
  for (let i = 0; i < 28; i++) {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 700, y: 420, deltaX: 0, deltaY: 680 });
    await sleep(25);
  }
  await sleep(500);
  const reducedMotionScroll = await evalJs(`(() => {
    const sc = document.querySelector('[data-timeline-shown] [data-virtuoso-scroller="true"]');
    return {
      distFromBottomPx: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
      jumps: window.__reducedJumps,
    };
  })()`);
  assertBudget(
    "prefers-reduced-motion: reduce 关闭系统动画下滚轮滑到底部零回弹且完整触底 (#103)",
    Array.isArray(reducedMotionScroll.jumps) &&
      reducedMotionScroll.jumps.length === 0 &&
      reducedMotionScroll.distFromBottomPx <= 2,
    reducedMotionScroll,
  );

  ws.close();
} finally {
  try { browserProc?.kill(); } catch {}
  try { serverProc.kill(); } catch {}
  await Promise.allSettled([browserProc?.exited, serverProc.exited]);
  await sleep(250);
  try { rmSync(workRoot, { recursive: true, force: true }); } catch {}
}

if (failures > 0) process.exit(1);
console.log("[smoke:ui-perf] 全部前端性能与滚动几何红线通过。");
