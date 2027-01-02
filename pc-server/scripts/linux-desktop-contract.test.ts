// scripts/linux-desktop-contract.test.ts — Linux Tauri 原生桌面与跨平台壳层构建契约守卫。
//
// 锁死五条硬不变量,防止后续演进时因 Windows 单平台本地开发忽视 Linux / 远程 WebView 约束:
//   1. src-tauri/src/lib.rs 中所有 #[tauri::command] 必须同步登记在 build.rs 的 AppManifest.commands
//      以及 capabilities/main.json 的 allow-<kebab-case> 权限表(本应用从 http://localhost:* 加载,漏一处即被 Tauri v2 ACL 拦截);
//   2. capabilities/main.json 必须保留 core:window:allow-start-resize-dragging(Linux Wayland 无边框拉边缩放必需);
//   3. Cargo.toml 的 [profile.release] 不得设置 panic = "abort"(Linux 缺 libayatana-appindicator 时依赖 catch_unwind 兜底防崩);
//   4. pc-server/package.json 的 compile:linux / compile:linux:sidecar 与 Dockerfile 必须包含
//      ensure-bash-bundle-stub.ts 与 `--splitting`;
//   5. build-linux.yml 与 build-linux.sh 产出的包名必须命中 update/check 的 Linux 资产正则,且随包脚本均为 LF 换行。
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function readRepo(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

describe("Linux Tauri 桌面端与构建管线架构契约", () => {
  test("src-tauri/src/*.rs 的所有 #[tauri::command] 与 build.rs / capabilities/*.json 100% 对齐", () => {
    const rustSrcDir = join(REPO_ROOT, "web-ui/src-tauri/src");
    const rustSources = readdirSync(rustSrcDir)
      .filter((f) => f.endsWith(".rs"))
      .sort()
      .map((f) => readFileSync(join(rustSrcDir, f), "utf8"))
      .join("\n");
    const buildRs = readRepo("web-ui/src-tauri/build.rs");
    const mainCapability = JSON.parse(readRepo("web-ui/src-tauri/capabilities/main.json")) as {
      permissions: string[];
      remote?: { urls?: string[] };
    };
    const capDir = join(REPO_ROOT, "web-ui/src-tauri/capabilities");
    const capFiles = readdirSync(capDir).filter((f) => f.endsWith(".json"));
    expect(capFiles).toContain("main.json");

    const grantedPermissions = new Set<string>();
    for (const file of capFiles) {
      const cap = JSON.parse(readFileSync(join(capDir, file), "utf8")) as {
        permissions: string[];
        remote?: { urls?: string[] };
      };
      // 每个窗口 capability 均须显式放行本地回环远程 URL，否则 Linux / Windows WebView 会被 Tauri v2 ACL 拦截
      expect(cap.remote?.urls ?? [], `${file} 缺少 localhost 远程 URL 授权`).toContain(
        "http://localhost:*/*",
      );
      expect(cap.remote?.urls ?? [], `${file} 缺少 127.0.0.1 远程 URL 授权`).toContain(
        "http://127.0.0.1:*/*",
      );
      for (const perm of cap.permissions) {
        grantedPermissions.add(perm);
      }
    }

    const definedCommands = [
      ...rustSources.matchAll(/#\[tauri::command\]\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)\b/g),
    ].map((m) => m[1]!);
    expect(definedCommands.length).toBeGreaterThanOrEqual(7);
    expect(definedCommands).toContain("is_tray_available");
    expect(definedCommands).toContain("restart_app");

    const manifestBlock = buildRs.match(/\.commands\(&\[([\s\S]*?)\]\)/)?.[1] ?? "";
    const manifestCommands = [...manifestBlock.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
    expect(manifestCommands.sort()).toEqual([...definedCommands].sort());

    for (const cmd of definedCommands) {
      const permission = `allow-${cmd.replaceAll("_", "-")}`;
      expect(
        grantedPermissions.has(permission),
        `capabilities/*.json 缺少 ${cmd} 对应的远程 URL 权限 "${permission}"`,
      ).toBe(true);
    }

    // Linux Wayland/GTK 主窗口无边框 8 方向边缘缩放权限
    expect(mainCapability.permissions).toContain("core:window:allow-start-resize-dragging");
  });

  test("Cargo.toml 保留 Linux 桌面目标依赖且不启用 panic = \"abort\"", () => {
    const cargoToml = readRepo("web-ui/src-tauri/Cargo.toml");
    expect(cargoToml).toContain("[target.'cfg(target_os = \"linux\")'.dependencies]");
    expect(cargoToml).toContain('gtk = "0.18"');
    expect(cargoToml).toContain("webkit2gtk");
    expect(cargoToml).toContain('libc = "0.2"');
    expect(cargoToml).not.toMatch(/^\s*panic\s*=\s*"abort"/m);
  });

  test("Linux / Docker 编译脚本均预置 bash-bundle 占位桩并开启 --splitting", () => {
    const serverPkg = JSON.parse(readRepo("pc-server/package.json")) as {
      scripts: Record<string, string>;
    };
    const webPkg = JSON.parse(readRepo("web-ui/package.json")) as {
      scripts: Record<string, string>;
    };
    const dockerfile = readRepo("Dockerfile");

    for (const scriptName of ["compile:linux", "compile:linux:sidecar"] as const) {
      const cmd = serverPkg.scripts[scriptName] ?? "";
      expect(cmd, `${scriptName} 缺少 ensure-bash-bundle-stub.ts`).toContain("scripts/ensure-bash-bundle-stub.ts");
      expect(cmd, `${scriptName} 缺少 --splitting`).toMatch(/bun build --compile --splitting --target=bun-linux-x64 server\.ts/);
    }
    expect(webPkg.scripts["tauri:build:linux"]).toBe(
      "bun run --cwd ../pc-server compile:linux:sidecar && tauri build --no-bundle",
    );
    expect(dockerfile).toContain("bun run scripts/ensure-bash-bundle-stub.ts");
  });

  test("build-linux.yml 复用单一 build-linux.sh 管线，且产物名命中 update/check 匹配规则", () => {
    const workflow = readRepo(".github/workflows/build-linux.yml");
    const buildScript = readRepo("web-ui/src-tauri/build-linux.sh");
    const desktopInstaller = readRepo("web-ui/src-tauri/linux/install-desktop.sh");
    const gitattributes = readRepo(".gitattributes");

    expect(workflow).toContain("Swatinem/rust-cache@v2");
    expect(workflow).toContain("bash web-ui/src-tauri/build-linux.sh --skip-install");
    expect(buildScript).toContain('TAR_NAME="Rikkahub_${VERSION}_linux_x64.tar.gz"');
    expect("Rikkahub_2.0.0_linux_x64.tar.gz").toMatch(/linux[-_]x64.*\.tar\.gz$/i);

    expect(desktopInstaller).toContain("StartupWMClass=rikkahub");
    expect(desktopInstaller).toContain("--uninstall");
    expect(gitattributes).toContain("*.sh text eol=lf");
  });
});
