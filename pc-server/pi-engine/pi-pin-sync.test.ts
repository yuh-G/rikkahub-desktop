// pi-engine/pi-pin-sync.test.ts — 构建锚点与 vendored pi 快照一致性守卫。
// 锁死三件事:
// 1. ci.yml(两处 job)、build-linux.yml、Dockerfile、README*.md 里的 pi 上游提交哈希完全一致;
// 2. ci.yml、build-linux.yml、Dockerfile、pc-server/package.json 里的 Bun 版本钉完全一致;
// 3. pi-model-data/.manifest.json 与目录内 *.json 分片一一对应,且 pi-patches/*.patch 均带 RIKKAHUB PATCH 标记。
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

function extractPiCheckoutHashes(text: string): string[] {
  return [...text.matchAll(/git checkout ([0-9a-f]{40})\b/g)].map((m) => m[1]!);
}

describe("pi 构建锚点与模型快照一致性", () => {
  test("CI / Linux 构建 / Dockerfile / README* 的 pi 基线 commit 哈希完全一致", () => {
    const ci = extractPiCheckoutHashes(readRepoFile(".github/workflows/ci.yml"));
    const linux = extractPiCheckoutHashes(readRepoFile(".github/workflows/build-linux.yml"));
    const docker = extractPiCheckoutHashes(readRepoFile("Dockerfile"));
    const readmeEn = extractPiCheckoutHashes(readRepoFile("README.md"));
    const readmeCn = extractPiCheckoutHashes(readRepoFile("README_ZH_CN.md"));
    const readmeTw = extractPiCheckoutHashes(readRepoFile("README_ZH_TW.md"));

    expect(ci.length).toBeGreaterThanOrEqual(2);
    expect(linux.length).toBeGreaterThanOrEqual(1);
    expect(docker.length).toBeGreaterThanOrEqual(1);
    expect(readmeEn.length).toBeGreaterThanOrEqual(1);
    expect(readmeCn.length).toBeGreaterThanOrEqual(1);
    expect(readmeTw.length).toBeGreaterThanOrEqual(1);

    const all = [...ci, ...linux, ...docker, ...readmeEn, ...readmeCn, ...readmeTw];
    expect(new Set(all).size, `pi checkout 哈希不一致: ${JSON.stringify({ ci, linux, docker, readmeEn, readmeCn, readmeTw })}`).toBe(1);
  });

  test("CI / Linux 构建 / Dockerfile / @types/bun 的 Bun 版本钉完全一致", () => {
    const ciVersions = [...readRepoFile(".github/workflows/ci.yml").matchAll(/bun-version:\s*['"](\d+\.\d+\.\d+)['"]/g)].map((m) => m[1]!);
    const linuxVersions = [...readRepoFile(".github/workflows/build-linux.yml").matchAll(/bun-version:\s*['"](\d+\.\d+\.\d+)['"]/g)].map((m) => m[1]!);
    const dockerVersions = [...readRepoFile("Dockerfile").matchAll(/FROM\s+(?:--platform=\S+\s+)?(?:docker\.io\/)?oven\/bun:(\d+\.\d+\.\d+)/g)].map((m) => m[1]!);
    const pkg = JSON.parse(readRepoFile("pc-server/package.json")) as { devDependencies?: Record<string, string> };
    const typesBun = (pkg.devDependencies?.["@types/bun"] ?? "").replace(/^[^0-9]*/, "");

    expect(ciVersions.length).toBeGreaterThanOrEqual(2);
    expect(linuxVersions.length).toBeGreaterThanOrEqual(1);
    expect(dockerVersions.length).toBeGreaterThanOrEqual(1);
    expect(typesBun).toMatch(/^\d+\.\d+\.\d+$/);

    const all = [...ciVersions, ...linuxVersions, ...dockerVersions, typesBun];
    expect(new Set(all).size, `Bun 版本钉不一致: ${JSON.stringify({ ciVersions, linuxVersions, dockerVersions, typesBun })}`).toBe(1);
  });

  test("pi-model-data/.manifest.json 与目录内模型分片一一对应", () => {
    const dir = join(REPO_ROOT, "pi-model-data");
    const manifest = JSON.parse(readFileSync(join(dir, ".manifest.json"), "utf8")) as {
      schemaVersion: number;
      files: Record<string, string>;
    };
    expect(manifest.schemaVersion).toBeGreaterThanOrEqual(1);
    const actualShards = readdirSync(dir)
      .filter((f) => f.endsWith(".json") && f !== ".manifest.json")
      .sort();
    const manifestShards = Object.keys(manifest.files).sort();
    expect(actualShards).toEqual(manifestShards);
    expect(actualShards.length).toBeGreaterThanOrEqual(10);
  });

  test("pi-patches/*.patch 均携带 [RIKKAHUB PATCH: ...] 标记", () => {
    const patchDir = join(REPO_ROOT, "pi-patches");
    const patches = readdirSync(patchDir).filter((f) => f.endsWith(".patch"));
    for (const patch of patches) {
      const content = readFileSync(join(patchDir, patch), "utf8");
      expect(content, `${patch} 缺少 [RIKKAHUB PATCH: <name>] 标记`).toMatch(/\[RIKKAHUB PATCH:\s*[^\]]+\]/);
    }
  });
});
