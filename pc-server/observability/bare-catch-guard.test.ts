// observability/bare-catch-guard.test.ts — P2-1 纪律的静态门禁:禁止无意图的空 catch {}。
// 每个 catch 块要么包含可执行语句(例如 reportError / 兜底返回),要么在花括号内带注释说明为何可安全吞掉。
// 用 TypeScript AST 解析源码,不会误报字符串模板(如 origin-relay 的内联浏览器脚本)或注释中的示例。
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const SERVER_ROOT = join(import.meta.dir, "..");
const SKIP_DIRS = new Set(["node_modules", "dist", "scripts", "test-utils"]);

function productionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...productionTsFiles(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function findBareCatches(fileName: string, source: string): number[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines: number[] = [];

  function visit(node: ts.Node): void {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const inner = source.slice(node.block.getStart(sf) + 1, node.block.getEnd() - 1);
      // 空块内有注释(// 或 /* */)视作显式说明意图,放行;纯空白视作无意图裸吞。
      if (inner.trim().length === 0) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        lines.push(line + 1);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return lines;
}

describe("P2-1 空 catch 守卫", () => {
  test("pc-server 生产代码不存在无注释的空 catch {}", () => {
    const violations: string[] = [];
    for (const file of productionTsFiles(SERVER_ROOT)) {
      const source = readFileSync(file, "utf8");
      for (const line of findBareCatches(file, source)) {
        violations.push(`${relative(SERVER_ROOT, file).replaceAll("\\", "/")}:${line}`);
      }
    }
    expect(
      violations,
      "空 catch {} 必须调用 reportError(...) 或在块内写注释说明为何可安全吞掉(如解析兜底/尽力清理)。",
    ).toEqual([]);
  });

  test("扫描器自检:识别裸空 catch,放行带注释/带语句/字符串内的 catch", () => {
    expect(findBareCatches("a.ts", "try { x(); } catch {}")).toEqual([1]);
    expect(findBareCatches("a.ts", "try { x(); } catch (e) {   \n }")).toEqual([1]);
    expect(findBareCatches("a.ts", "try { x(); } catch { /* best-effort cleanup */ }")).toEqual([]);
    expect(findBareCatches("a.ts", "try { x(); } catch { // ignore\n}")).toEqual([]);
    expect(findBareCatches("a.ts", "try { x(); } catch (e) { reportError('d', 'info', 'm', e); }")).toEqual([]);
    expect(findBareCatches("a.ts", "const js = 'try{a()}catch(x){}';")).toEqual([]);
  });
});
