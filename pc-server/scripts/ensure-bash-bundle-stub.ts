// scripts/ensure-bash-bundle-stub.ts — 非 Windows 编译前的内嵌 bash 资源占位器。
//
// 背景:workspace/tools/embedded-bash.ts 顶层含静态资源导入:
//   import bashBundlePath from "../../assets/bash-bundle.tar.gz" with { type: "file" };
// 该 tar.gz 属于 gitignored 的 Windows MSYS2 运行时包(由 build-bash-bundle.ts 在 Windows 生成)。
// Linux / macOS / Docker 干净环境下虽然运行时第一行即按 process.platform !== "win32" 短路绝不读取,
// 但 `bun build --compile` 解析顶层 import 时要求磁盘上必须存在该文件,否则编译立即失败。
//
// 行为:若真实包已存在且非空则静默保留(绝不覆盖 Windows 已打好的真实包);
//       若缺失或为空则写入最小占位字节(build-bash-bundle.ts 校验 sha256,在 Windows 后续编译时会自动覆盖重打)。
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const assetsDir = resolve(import.meta.dir, "..", "assets");
const bundlePath = join(assetsDir, "bash-bundle.tar.gz");

if (existsSync(bundlePath) && statSync(bundlePath).size > 0) {
  process.exit(0);
}

mkdirSync(assetsDir, { recursive: true });
writeFileSync(bundlePath, "stub");
console.log(`[bash-bundle-stub] Created placeholder at ${bundlePath}`);
