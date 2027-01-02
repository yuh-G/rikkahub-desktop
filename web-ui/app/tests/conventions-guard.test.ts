// conventions-guard.test.ts — 把前端散文约定固化为可执行门禁:
// 1. 前端源码与文案不得写死默认端口号(端口单源来自服务端 proxyStatusPayload.defaultPort);
// 2. 搜索服务标签表在设置页(SEARCH_SERVICE_TYPE_LABELS / CREATABLE_TYPES)与选择器(SEARCH_SERVICE_LABELS)三处键一致;
// 3. web-ui 经 @server/* 运行时引用的服务端模块(及其传递闭包)必须零 bun:* / node:* 引用且不触碰全局 Bun 对象。
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { resolveStatsModelLabel } from "~/components/settings/stats";

const APP_ROOT = join(import.meta.dir, "..");
const SERVER_ROOT = resolve(APP_ROOT, "..", "..", "pc-server");

function walkFiles(dir: string, predicate: (rel: string) => boolean): string[] {
  const out: string[] = [];
  function walk(curr: string): void {
    for (const entry of readdirSync(curr)) {
      if (entry === "node_modules" || entry === "tests") continue;
      const full = join(curr, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        const rel = relative(dir, full).replaceAll("\\", "/");
        if (predicate(rel)) out.push(full);
      }
    }
  }
  walk(dir);
  return out;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
}

function resolveTsFile(basePath: string): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    join(basePath, "index.ts"),
    join(basePath, "index.tsx"),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** 提取源码里的非纯类型 import/export 路径(跳过 `import type` / `export type`)。 */
function runtimeImportSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const specs: string[] = [];
  const rx = /(?:^|[;\n])\s*(?:import|export)\s+(?!type\b)(?:[^;\n'"]*?\sfrom\s+)?["']([^"']+)["']/g;
  for (const m of code.matchAll(rx)) {
    const spec = m[1]!;
    // 若仅 import { type Foo, type Bar } from "..." 则不产生运行时依赖
    const full = m[0]!;
    const braceMatch = full.match(/\{([^}]*)\}/);
    if (braceMatch && !full.includes("* as") && !/import\s+[A-Za-z_$]/.test(full)) {
      const items = braceMatch[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > 0 && items.every((item) => item.startsWith("type "))) continue;
    }
    specs.push(spec);
  }
  return specs;
}

describe("前端约定门禁", () => {
  test("前端非测试源码与文案不写死默认端口号(17455 / localhost:8080)", () => {
    const HARDCODED_PORT = /\b17455\b|localhost:8080\b|127\.0\.0\.1:8080\b/;
    const files = walkFiles(APP_ROOT, (rel) => /\.(tsx?|json)$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx"));
    const violations: string[] = [];
    for (const file of files) {
      const raw = readFileSync(file, "utf8");
      const content = file.endsWith(".json") ? raw : stripComments(raw);
      if (HARDCODED_PORT.test(content)) {
        violations.push(relative(APP_ROOT, file).replaceAll("\\", "/"));
      }
    }
    expect(
      violations,
      "前端不得写死端口号(17455/8080),请使用服务端 proxyStatusPayload 下发的 defaultPort。",
    ).toEqual([]);
  });

  test("搜索服务标签表三处键集合一致(settings 列表 / 可创建列表 / picker)", () => {
    const settingsSrc = readFileSync(join(APP_ROOT, "components", "settings", "search.tsx"), "utf8");
    const pickerSrc = readFileSync(join(APP_ROOT, "components", "input", "search-picker.tsx"), "utf8");

    const settingsLabelsBlock = settingsSrc.match(/SEARCH_SERVICE_TYPE_LABELS[^{]*\{([^}]+)\}/)?.[1];
    const creatableBlock = settingsSrc.match(/SEARCH_SERVICE_CREATABLE_TYPES\s*=\s*\[([^\]]+)\]\s*as const/)?.[1];
    const pickerLabelsBlock = pickerSrc.match(/SEARCH_SERVICE_LABELS[^{]*\{([^}]+)\}/)?.[1];

    expect(settingsLabelsBlock).toBeTruthy();
    expect(creatableBlock).toBeTruthy();
    expect(pickerLabelsBlock).toBeTruthy();

    const settingsKeys = [...settingsLabelsBlock!.matchAll(/^\s*([a-z0-9_]+)\s*:/gm)].map((m) => m[1]!);
    const creatableKeys = [...creatableBlock!.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
    const pickerKeys = [...pickerLabelsBlock!.matchAll(/^\s*([a-z0-9_]+)\s*:/gm)].map((m) => m[1]!);

    expect(settingsKeys).toEqual(creatableKeys);
    expect(pickerKeys).toEqual(creatableKeys);
  });

  test("web-ui 经 @server/* 运行时引用的模块传递闭包零 bun:/node: 依赖", () => {
    const appFiles = walkFiles(APP_ROOT, (rel) => /\.tsx?$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx"));
    const roots = new Set<string>();
    for (const file of appFiles) {
      const specs = runtimeImportSpecifiers(readFileSync(file, "utf8"));
      for (const spec of specs) {
        if (spec.startsWith("@server/")) {
          const resolved = resolveTsFile(join(SERVER_ROOT, spec.slice("@server/".length)));
          expect(resolved, `无法解析 ${spec}(引自 ${relative(APP_ROOT, file)})`).toBeTruthy();
          roots.add(resolved!);
        }
      }
    }
    expect(roots.size).toBeGreaterThan(0);

    const visited = new Set<string>();
    const queue = [...roots];
    const violations: string[] = [];

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const raw = readFileSync(file, "utf8");
      const code = stripComments(raw);
      const rel = relative(SERVER_ROOT, file).replaceAll("\\", "/");
      if (/\bBun\./.test(code)) {
        violations.push(`${rel}: 引用了 Bun.* 运行时对象`);
      }
      for (const spec of runtimeImportSpecifiers(raw)) {
        if (spec.startsWith("bun:") || spec.startsWith("node:")) {
          violations.push(`${rel}: 运行时 import "${spec}"`);
        } else if (spec.startsWith(".")) {
          const next = resolveTsFile(resolve(dirname(file), spec));
          if (next) queue.push(next);
        }
      }
    }

    expect(
      violations,
      "被 web-ui 经 @server/* 运行时引用的服务端模块必须可在浏览器打包运行(零 bun:/node: 引用)。",
    ).toEqual([]);
  });

  test("所有引用的 --ds-* 设计令牌均已在 app.css 或 styles/color-themes.css 中声明(防拼写腐败)", () => {
    const declared = new Set<string>();
    for (const relCss of ["app.css", "styles/color-themes.css"]) {
      const css = readFileSync(join(APP_ROOT, relCss), "utf8");
      for (const m of css.matchAll(/(--ds-[a-z0-9-]+)\s*:/g)) {
        declared.add(m[1]!);
      }
    }
    expect(declared.size).toBeGreaterThanOrEqual(80);

    const files = walkFiles(
      APP_ROOT,
      (rel) => /\.(tsx?|css)$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx"),
    );
    const undeclared: string[] = [];
    for (const file of files) {
      const content = stripComments(readFileSync(file, "utf8"));
      for (const m of content.matchAll(/\((--ds-[a-z0-9-]+)/g)) {
        const token = m[1]!;
        if (!declared.has(token)) {
          undeclared.push(`${relative(APP_ROOT, file).replaceAll("\\", "/")}: ${token}`);
        }
      }
    }
    expect(
      [...new Set(undeclared)],
      "禁止引用未在 app.css / color-themes.css 声明的 --ds-* 设计令牌。",
    ).toEqual([]);
  });

  test("UI 字号禁用 text-[Npx] 硬编码像素刻度(仅豁免确定性导出图 exported-image.tsx)", () => {
    const files = walkFiles(
      APP_ROOT,
      (rel) =>
        /\.tsx?$/.test(rel) &&
        !rel.endsWith(".test.ts") &&
        !rel.endsWith(".test.tsx") &&
        rel !== "components/exported-image.tsx",
    );
    const violations: string[] = [];
    const PX_TEXT_RE = /\btext-\[[0-9.]+px\]/;
    for (const file of files) {
      const code = stripComments(readFileSync(file, "utf8"));
      if (PX_TEXT_RE.test(code)) {
        violations.push(relative(APP_ROOT, file).replaceAll("\\", "/"));
      }
    }
    expect(
      violations,
      "UI 文本必须使用 rem 刻度(text-micro / text-mini / text-xs / text-compact / text-sm...)以跟随界面字号缩放。",
    ).toEqual([]);
  });

  test("UI 控件层字重封顶 font-medium(500),禁用 font-bold / font-semibold(仅豁免 Markdown 正文与暂缓工具卡)", () => {
    const EXEMPT = new Set([
      "components/message/parts/tool-part.tsx",
      "components/message/parts/workspace-tool-part.tsx",
    ]);
    const files = walkFiles(
      APP_ROOT,
      (rel) =>
        /\.tsx?$/.test(rel) &&
        !rel.endsWith(".test.ts") &&
        !rel.endsWith(".test.tsx") &&
        !rel.startsWith("components/markdown/") &&
        !EXEMPT.has(rel),
    );
    const violations: string[] = [];
    const HEAVY_WEIGHT_RE = /\bfont-(bold|semibold|extrabold|black)\b/;
    for (const file of files) {
      const code = stripComments(readFileSync(file, "utf8"));
      if (HEAVY_WEIGHT_RE.test(code)) {
        violations.push(relative(APP_ROOT, file).replaceAll("\\", "/"));
      }
    }
    expect(
      violations,
      "UI 控件层最高使用 font-medium (500)，避免 Windows 中文渲染粗黑廉价感。",
    ).toEqual([]);
  });

  test("离线桌面纯净度:前端组件严禁加载 esm.sh / unpkg / jsdelivr / cdnjs 在线运行时脚本", () => {
    const files = walkFiles(
      APP_ROOT,
      (rel) => /\.tsx?$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx"),
    );
    const CDN_RE = /https?:\/\/(?:esm\.sh|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)\b/i;
    const violations: string[] = [];
    for (const file of files) {
      const code = stripComments(readFileSync(file, "utf8"));
      if (CDN_RE.test(code)) {
        violations.push(relative(APP_ROOT, file).replaceAll("\\", "/"));
      }
    }
    expect(
      violations,
      "桌面应用必须 100% 本地离线可渲染，禁止在运行时加载外部 CDN 脚本。",
    ).toEqual([]);
  });

  // ---- GPU 合成纪律(#81:v7 在 Intel/AMD 核显 + 分数缩放下全局卡顿的教训) ----
  const CSS_SOURCES = [join(APP_ROOT, "app.css"), ...walkFiles(join(APP_ROOT, "styles"), (rel) => rel.endsWith(".css"))];
  const stripCssComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

  test("corner-shape 只允许用在输入卡 .chat-input-box,禁止全局或大范围启用超椭圆圆角", () => {
    const violations: string[] = [];
    for (const file of CSS_SOURCES) {
      const css = stripCssComments(readFileSync(file, "utf8"));
      for (const match of css.matchAll(/([^{}]+)\{[^{}]*\bcorner-shape\s*:/g)) {
        const selectors = match[1]!.split(",").map((s) => s.trim());
        if (selectors.some((s) => !/^\.chat-input-box(::before)?$/.test(s))) {
          violations.push(`${relative(APP_ROOT, file)}: ${match[1]!.trim()}`);
        }
      }
    }
    expect(
      violations,
      "corner-shape 会让 Chromium 放弃圆角矩形 GPU 快路径与阴影缓存;只给少量静态大面板逐个启用。",
    ).toEqual([]);
  });

  test("一次性进场动画用 backwards 填充,播完即释放合成层(both/forwards 仅限退场动画,含独立桌面提醒小窗)", () => {
    const violations: string[] = [];
    for (const file of CSS_SOURCES) {
      const css = stripCssComments(readFileSync(file, "utf8"));
      for (const match of css.matchAll(/animation\s*:\s*([^;]+);/g)) {
        const value = match[1]!;
        if (/\binfinite\b/.test(value) || !/\b(both|forwards)\b/.test(value)) continue;
        if (!/^\s*[\w-]*exit[\w-]*\s/.test(value)) {
          violations.push(`${relative(APP_ROOT, file)}: animation: ${value.trim()}`);
        }
      }
    }
    const notifHtmlPath = join(APP_ROOT, "..", "public", "desktop-notification.html");
    const notifHtml = stripCssComments(readFileSync(notifHtmlPath, "utf8"));
    for (const match of notifHtml.matchAll(/animation\s*:\s*([^;]+);/g)) {
      const value = match[1]!;
      if (/\binfinite\b/.test(value) || !/\b(both|forwards)\b/.test(value)) continue;
      if (!/^\s*[\w-]*exit[\w-]*\s/.test(value)) {
        violations.push(`public/desktop-notification.html: animation: ${value.trim()}`);
      }
    }
    expect(
      violations,
      "both/forwards 会让 transform/filter 终态长期占用 GPU 合成层;进场动画终态即元素自然样式,用 backwards。",
    ).toEqual([]);
  });

  test("减少动态效果与全局样式严禁对通配选择器 * 设置非零 transition-duration(#103 虚拟列表 paddingTop 滞后坍缩回弹门禁)", () => {
    const violations: string[] = [];
    const checkCss = (label: string, rawCss: string) => {
      const css = stripCssComments(rawCss);
      for (const match of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
        const selector = match[1]!.trim();
        const body = match[2]!;
        if (!/(?:^|[\s,])\*(?:$|[\s,:])/.test(selector)) continue;
        for (const td of body.matchAll(/transition-duration\s*:\s*([^;!]+)[;!]/g)) {
          const val = td[1]!.trim();
          if (!/^0(?:s|ms)?$/i.test(val)) {
            violations.push(`${label} (${selector}): transition-duration: ${val}`);
          }
        }
      }
    };
    for (const file of CSS_SOURCES) {
      checkCss(relative(APP_ROOT, file).replaceAll("\\", "/"), readFileSync(file, "utf8"));
    }
    checkCss(
      "public/desktop-notification.html",
      readFileSync(join(APP_ROOT, "..", "public", "desktop-notification.html"), "utf8"),
    );
    expect(
      violations,
      "W3C 规范下所有元素默认 transition-property 为 all;给通配 * 设 0.01ms 等非零 transition-duration 会让虚拟列表 paddingTop 慢 1 帧生效引发闪回,必须用 transition: none。",
    ).toEqual([]);
  });

  test("独立桌面提醒小窗的动效令牌与全局 lib/motion.ts 单源严格对齐(禁止散落硬编码时长与贝塞尔曲线)", async () => {
    const { MOTION_DURATION_MS, MOTION_EASE } = await import("~/lib/motion");
    const notifHtml = stripCssComments(
      readFileSync(join(APP_ROOT, "..", "public", "desktop-notification.html"), "utf8"),
    );
    expect(notifHtml).toContain(`--notif-duration-micro: ${MOTION_DURATION_MS.micro}ms;`);
    expect(notifHtml).toContain(`--notif-duration-fast: ${MOTION_DURATION_MS.fast}ms;`);
    expect(notifHtml).toContain(`--notif-ease-swift: cubic-bezier(${MOTION_EASE.swift.join(", ")});`);
    expect(notifHtml).toContain(`--notif-ease-soft: cubic-bezier(${MOTION_EASE.soft.join(", ")});`);
    expect(notifHtml).toContain(`--notif-ease-exit: cubic-bezier(${MOTION_EASE.exit.join(", ")});`);
  });

  test("跨端任务提醒卡片文案单源与 zh-CN / en-US locales 完全对齐", async () => {
    const { TASK_NOTIFICATION_EN_STRINGS, TASK_NOTIFICATION_ZH_STRINGS } = await import(
      "@server/foundation/task-notification-format"
    );
    const zhCommon = JSON.parse(
      readFileSync(join(APP_ROOT, "locales", "zh-CN", "common.json"), "utf8"),
    ) as { task_notification: Record<string, string> };
    const enCommon = JSON.parse(
      readFileSync(join(APP_ROOT, "locales", "en-US", "common.json"), "utf8"),
    ) as { task_notification: Record<string, string> };
    expect(TASK_NOTIFICATION_ZH_STRINGS).toEqual(
      zhCommon.task_notification as unknown as typeof TASK_NOTIFICATION_ZH_STRINGS,
    );
    expect(TASK_NOTIFICATION_EN_STRINGS).toEqual(
      enCommon.task_notification as unknown as typeof TASK_NOTIFICATION_EN_STRINGS,
    );
  });

  test("弹窗遮罩走 --ds-overlay 令牌(禁止写死遮罩色,backdrop-blur 仅限设置模态顶带替身方案);UI 原语不常驻 will-change", () => {
    const files = walkFiles(
      APP_ROOT,
      (rel) => /\.tsx?$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx"),
    );
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(APP_ROOT, file).replaceAll("\\", "/");
      const code = stripComments(readFileSync(file, "utf8"));
      for (const match of code.matchAll(/overlayClassName=["{`]([^"}`]*)/g)) {
        const value = match[1]!;
        if (/\b(bg-black|bg-white)/.test(value)) {
          violations.push(`${rel}: ${match[0]}`);
        }
        if (/\bbackdrop-blur/.test(value) && !(rel === "components/settings/settings-dialog.tsx" && value === "backdrop-blur-sm")) {
          violations.push(`${rel}: ${match[0]}`);
        }
      }
      if (rel.startsWith("components/ui/") && /\bwill-change-/.test(code)) {
        violations.push(`${rel}: will-change-*`);
      }
    }
    expect(
      violations,
      "遮罩色统一由 --ds-overlay 管理;全屏遮罩模糊仅限与 TitleBarOverlay 配套的设置模态 backdrop-blur-sm。",
    ).toEqual([]);
  });

  test("禁止使用编译为通配末端 :has(...) * 或污染全局 data-slot 的 Tailwind :has 变体(#82 样式重算风暴门禁)", () => {
    const files = walkFiles(
      APP_ROOT,
      (rel) => /\.(?:tsx?|css)$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx"),
    );
    const FORBIDDEN_HAS_RE = /\b(?:group-has-|peer-has-|has-data-\[slot=|has-data-\[variant=)/;
    const violations: string[] = [];
    for (const file of files) {
      const raw = readFileSync(file, "utf8");
      const stripped = file.endsWith(".css") ? stripCssComments(raw) : stripComments(raw);
      const hit = stripped.match(FORBIDDEN_HAS_RE);
      if (hit) {
        violations.push(`${relative(APP_ROOT, file).replaceAll("\\", "/")}: ${hit[0]}`);
      }
    }
    expect(
      violations,
      "group-has-* / peer-has-* 在 Tailwind v4 中编译为 :is(:where(.group):has(...) *) 通配末端选择器，会把单次按键或属性变更放大为全文档 O(N_DOM) RecalcStyle；请改为父节点直接持有的 data-has-* / group-data-*。",
    ).toEqual([]);
  });

  test("虚拟列表几何安全门禁:MessageRow 严禁同步读取 offsetHeight/getBoundingClientRect,且后台保活槽位必须维持 content-visibility:hidden", () => {
    const convSrc = stripComments(readFileSync(join(APP_ROOT, "routes", "conversations.tsx"), "utf8"));
    const msgRowStart = convSrc.indexOf("function MessageRow(");
    const msgRowEnd = convSrc.indexOf("const ConversationTimeline =", msgRowStart);
    expect(msgRowStart).toBeGreaterThan(0);
    expect(msgRowEnd).toBeGreaterThan(msgRowStart);
    const msgRowBody = convSrc.slice(msgRowStart, msgRowEnd);
    expect(msgRowBody).not.toContain("offsetHeight");
    expect(msgRowBody).not.toContain("getBoundingClientRect");
    expect(convSrc).toContain("[content-visibility:hidden]");

    // 会话切换严禁新旧文字交叉渐隐渐显(outgoingId / transition-opacity / rk-content-enter--conversation)
    const retainedStart = convSrc.indexOf("function RetainedTimelines(");
    const retainedEnd = convSrc.indexOf("export function meta()", retainedStart);
    expect(retainedStart).toBeGreaterThan(0);
    expect(retainedEnd).toBeGreaterThan(retainedStart);
    const retainedBody = convSrc.slice(retainedStart, retainedEnd);
    expect(retainedBody).not.toContain("outgoingId");
    expect(retainedBody).not.toContain("transition-opacity");
    expect(convSrc).not.toContain("rk-content-enter--conversation");
    // 时间线纵向滚动由单一状态机统管，禁止跨 Hook BridgeRef 补丁与固定毫秒落点超时启发式回潮
    expect(convSrc).not.toContain("BridgeRef");
    const navSrc = stripComments(
      readFileSync(join(APP_ROOT, "hooks", "use-timeline-anchor-navigator.ts"), "utf8"),
    );
    expect(navSrc).not.toContain("POST_LANDING_HOLD_MS");
  });

  test("合成器滚动通道与托盘生命周期门禁:禁止常驻非被动全局滚轮监听,且 Tauri 托盘显隐必须同步内层 Webview", () => {
    const files = walkFiles(
      APP_ROOT,
      (rel) => /\.tsx?$/.test(rel) && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx") && rel !== "hooks/use-hotkeys.ts",
    );
    const BLOCKING_GLOBAL_WHEEL_RE =
      /\b(?:window|document|documentElement|rootEl)\.addEventListener\(\s*["'](?:wheel|touchmove)["'][\s\S]{0,120}?passive\s*:\s*false/;
    const violations = files
      .filter((file) => BLOCKING_GLOBAL_WHEEL_RE.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(APP_ROOT, file).replaceAll("\\", "/"));
    expect(violations, "禁止在 window/document 新增常驻 { passive: false } 的 wheel/touchmove 监听阻塞全视口 100Hz/120Hz 合成器滚动。").toEqual([]);

    const rustLibPath = resolve(APP_ROOT, "..", "src-tauri", "src", "lib.rs");
    if (existsSync(rustLibPath)) {
      const rustSrc = readFileSync(rustLibPath, "utf8");
      expect(rustSrc).toContain("webview.hide()");
      expect(rustSrc).toContain("webview.show()");
      expect(rustSrc).toContain("webview.set_focus()");
    }
  });

  test("field-sizing-* 只由 Textarea 的 autoSize 开关输出,大型编辑框保持定高布局边界", () => {
    const files = walkFiles(
      APP_ROOT,
      (rel) =>
        /\.tsx?$/.test(rel) &&
        !rel.endsWith(".test.ts") &&
        !rel.endsWith(".test.tsx") &&
        rel !== "components/ui/textarea.tsx",
    );
    const violations = files
      .filter((file) => /\bfield-sizing-/.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(APP_ROOT, file).replaceAll("\\", "/"));
    expect(violations, "需要随内容长高的输入框请传 <Textarea autoSize />。").toEqual([]);
  });

  test("Button 组件保持 aria-haspopup 门控，防止 <*Trigger asChild><Button title> 吞点击回归", () => {
    const buttonSrc = stripComments(readFileSync(join(APP_ROOT, "components", "ui", "button.tsx"), "utf8"));
    expect(buttonSrc).toContain('props["aria-haspopup"]');
  });

  test("统计页模型名称解析:优先匹配配置供应商模型显示名,孤儿 UUID 友好缩写不裸露 36 位串", () => {
    const providers = [
      {
        id: "prov-1",
        name: "Anthropic",
        type: "claude",
        enabled: true,
        models: [
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            modelId: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            type: "CHAT",
          },
        ],
      },
    ] as unknown as Parameters<typeof resolveStatsModelLabel>[1];

    expect(
      resolveStatsModelLabel(
        { id: "550e8400-e29b-41d4-a716-446655440000" },
        providers,
        (s) => `Deleted (…${s})`,
      ),
    ).toBe("Anthropic / Claude Sonnet 4.5");

    expect(
      resolveStatsModelLabel(
        { id: "123e4567-e89b-12d3-a456-426614174999", providerName: "OpenAI" },
        providers,
        (s) => `Deleted (…${s})`,
      ),
    ).toBe("OpenAI / Deleted (…174999)");

    expect(
      resolveStatsModelLabel(
        {
          id: "deepseek-ai/DeepSeek-V4-0324",
          name: "deepseek-ai/DeepSeek-V4-0324",
          providerName: "SiliconFlow",
        },
        providers,
        (s) => `Deleted (…${s})`,
      ),
    ).toBe("SiliconFlow / DeepSeek V4 0324");
  });
});
