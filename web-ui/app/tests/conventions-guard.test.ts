// conventions-guard.test.ts — 把前端散文约定固化为可执行门禁:
// 1. 前端源码与文案不得写死默认端口号(端口单源来自服务端 proxyStatusPayload.defaultPort);
// 2. 搜索服务标签表在设置页(SEARCH_SERVICE_TYPE_LABELS / CREATABLE_TYPES)与选择器(SEARCH_SERVICE_LABELS)三处键一致;
// 3. web-ui 经 @server/* 运行时引用的服务端模块(及其传递闭包)必须零 bun:* / node:* 引用且不触碰全局 Bun 对象。
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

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
});
