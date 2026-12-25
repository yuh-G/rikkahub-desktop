// pi-engine/builtin-tools.ts — 工作区工具 = pi 内建工具定义 + 应用后端与执行前审批(方案 D12 / P4b)
//
// 名称、描述、参数、执行逻辑、提示词摘要都来自 pi 的工具工厂(升级 pi 即跟随上游);应用只换掉两样东西:
// - 后端(*Operations):文件读写过工作区边界与读写体积闸门(workspace/boundary),命令经应用的 shell 层
//   (用户指定路径 / 内嵌 bash 兜底、杀进程树、30 分钟超时上限、执行后清扫 Windows 保留设备名残留);
//   grep / find 不用 pi 默认的外部程序 rg / fd(pi 会联网下载),find 走 pi 的自定义 glob 口子,grep 覆盖执行体,
//   两者都用应用的纯 TS 实现。
// - execute 外包一层执行前审批(host.permission.check,来源 engine):类别与对象来自本文件的映射表(§5.6,
//   pi 这张表归 pi 驱动;路径给的是 pi 实际要操作的绝对路径)。放行结果决定这次调用的范围:默认写入走严界、
//   危险命令不执行;用户在审批卡上批准了或档位是完全访问,写入走宽界、危险命令放行。
// pi 先把 tool_call 发给插件钩子(可改参数 / 否决)再调 execute,所以审批看到的是插件改过之后的最终参数。
//
// 挂载:有可用 bash 时 read / bash / edit / write(pi 默认四件);没有时 read / edit / write / grep / find / ls。
// 全部顺序执行:审批卡逐个弹、命令输出不交错(批内任一 sequential 即整批顺序)。
// 结果的结构化细节打成 {workspace:{tool,details}} 标记,事件桥还原成工具卡(与应用工具时期的形状相同,
// 老会话照常渲染);bash 终局补 exitCode(工具卡据此判定完成与成败),write 补写入字节数(工具卡的字节徽标)。

import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import type { ToolDefinition } from "../../pi/packages/coding-agent/src/core/extensions/types.ts";
import {
  allToolNames,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type ToolDef,
} from "../../pi/packages/coding-agent/src/core/tools/index.ts";
import { resolveReadPathAsync, resolveToCwd } from "../../pi/packages/coding-agent/src/core/tools/path-utils.ts";
import type { PermissionCheck, PermissionGrant } from "../engines/contract";
import {
  MODEL_WIRE_MIN_DIMENSION,
  formatLongImageSliceNote,
  inspectImageHeaderFromFile,
  prepareImageForModelWire,
} from "../foundation/image-wire";
import { sliceCodePoints } from "../foundation/task-notification-format";
import type { JsonValue } from "../foundation/types";
import { jsonSafeDetails } from "../tools/format";
import type { PermissionTarget, ToolCategory } from "../tools/permission";
import { findDangerousCommandReason } from "../workspace/approval";
import {
  clampBashTimeoutSeconds,
  createBoundedEditOperations,
  createBoundedFindOperations,
  createBoundedGrepOperations,
  createBoundedLsOperations,
  createBoundedWriteOperations,
  createWideEditOperations,
  createWideReadOperations,
  createWideWriteOperations,
} from "../workspace/boundary";
import { sweepWorkspaceReservedNameArtifacts } from "../workspace/files";
import { createLocalBashOperations } from "../workspace/tools/bash";
import { collectFindMatches } from "../workspace/tools/find";
import { createGrepSearch, type GrepToolInput } from "../workspace/tools/grep";
import { markToolGated } from "./tool-gate";

type PiToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type ToolArgs = Record<string, JsonValue>;

export type PiBuiltinToolApproval = Pick<PermissionCheck, "toolCallId" | "toolName" | "summary" | "noPrompt"> & {
  category: ToolCategory;
  target: PermissionTarget;
};

/** 放行时返回放行结果;拒绝 / 中止时以错误拒绝,错误文本即给模型的工具结果。 */
export type PiBuiltinToolApprover = (req: PiBuiltinToolApproval) => Promise<PermissionGrant>;

export interface PiBuiltinToolsOptions {
  /** 会话工作目录(边界内绝对路径)。 */
  cwd: string;
  /** 工作区边界根。 */
  root: string;
  /** 可用 bash 的路径;缺省 = 没有 bash,挂 grep / find / ls 兜底。 */
  shell?: string;
  approve: PiBuiltinToolApprover;
}

interface ToolEntry {
  category: ToolCategory;
  target: (args: ToolArgs, cwd: string) => PermissionTarget;
}

const pathTarget = (args: ToolArgs, cwd: string): PermissionTarget =>
  typeof args.path === "string" && args.path.trim() ? { path: resolveToCwd(args.path, cwd) } : {};

/** pi 内建工具 → 类别 + 对象。 */
const TOOL_CATEGORIES: Readonly<Record<string, ToolEntry>> = {
  read: { category: "read", target: pathTarget },
  grep: { category: "read", target: pathTarget },
  find: { category: "read", target: pathTarget },
  ls: { category: "read", target: pathTarget },
  write: { category: "write", target: pathTarget },
  edit: { category: "write", target: pathTarget },
  bash: { category: "execute", target: (args) => ({ command: String(args.command ?? "") }) },
  // 应用不挂载,只用于插件另开的会话(child-sessions)。
  powershell: { category: "execute", target: (args) => ({ command: String(args.command ?? "") }) },
};

/** 审批卡上显示的对象:命令或模型给的路径。应用只显示前 120 字,多传无用。 */
function approvalSummary(args: ToolArgs): { summary?: string } {
  const value = args.command ?? args.path;
  return typeof value === "string" && value.trim() ? { summary: sliceCodePoints(value.trim(), 120) } : {};
}

/** pi 内建工具名 → 类别 + 对象;不是内建工具名时 undefined。 */
export function piBuiltinToolPermission(name: string, args: ToolArgs, cwd: string): { category: ToolCategory; target: PermissionTarget } | undefined {
  const entry = TOOL_CATEGORIES[name];
  return entry ? { category: entry.category, target: entry.target(args, cwd) } : undefined;
}

export function piBuiltinToolNames(shell: string | undefined): string[] {
  return shell ? ["read", "bash", "edit", "write"] : ["read", "edit", "write", "grep", "find", "ls"];
}

/** pi 内建工具里本轮不提供的那些:会话里连登记都不要有(否则插件可经 setActiveTools 激活 pi 默认后端的版本)。 */
export function excludedPiBuiltinToolNames(shell: string | undefined): string[] {
  const provided = new Set(piBuiltinToolNames(shell));
  return [...allToolNames].filter((name) => !provided.has(name));
}

/** pi 的截断细节带一份截断后的全文(与结果文本相同,最多 50 KB),工具卡不读它。去掉,免得执行中的每个输出快照、
 *  终局结果与原生条目都多带一份。 */
function withoutTruncatedCopy(details: Record<string, unknown>): Record<string, unknown> {
  const truncation = details.truncation;
  if (!truncation || typeof truncation !== "object" || !("content" in truncation)) return details;
  const { content: _content, ...rest } = truncation as Record<string, unknown>;
  return { ...details, truncation: rest };
}

function withDetailsMarker(name: string, result: PiToolResult, final: boolean, extra?: Record<string, JsonValue>): PiToolResult {
  const raw = withoutTruncatedCopy((result.details ?? {}) as Record<string, unknown>);
  const exitCode = name === "bash" && final ? (result.isError ? exitCodeOf(result) : 0) : undefined;
  const details = jsonSafeDetails({ ...raw, ...extra, ...(exitCode === undefined ? {} : { exitCode }) });
  return { ...result, details: details ? { workspace: { tool: name, details } } : {} } as PiToolResult;
}

/** 工具卡要的、pi 结果里没有的细节。write:写入字节数(pi 的结果文本不再带字节数,工具卡的字节徽标读这里)。 */
function cardExtras(name: string, args: ToolArgs): Record<string, JsonValue> | undefined {
  if (name === "write" && typeof args.content === "string") return { bytes: Buffer.byteLength(args.content, "utf-8") };
  return undefined;
}

function exitCodeOf(result: PiToolResult): number | null {
  const structured = result.structuredContent as { exit_code?: unknown } | undefined;
  return typeof structured?.exit_code === "number" ? structured.exit_code : null;
}

/** 有宽界变体的工具(write / edit)按放行范围选定义;其余只有一个。 */
interface Variants {
  default: ToolDef;
  unrestricted?: ToolDef;
}

function gate(variants: Variants, options: PiBuiltinToolsOptions): ToolDefinition {
  const base = variants.default;
  const name = base.name;
  const entry = TOOL_CATEGORIES[name];
  if (!entry) throw new Error(`pi 内建工具 ${name} 没有登记类别`);
  return markToolGated({
    ...base,
    executionMode: "sequential",
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const args = (params ?? {}) as ToolArgs;
      const grant = await options.approve({
        toolCallId,
        toolName: name,
        category: entry.category,
        target: entry.target(args, options.cwd),
        ...approvalSummary(args),
      });
      if (name === "bash") {
        const danger = findDangerousCommandReason(String(args.command ?? ""));
        // 执行层兜底:危险命令在审批里就会待审;没经用户批准(也不是完全访问)却走到这里,按档位拒绝。
        if (danger && grant.scope !== "unrestricted") {
          throw new Error(
            `Command blocked by safety policy: it matches a destructive pattern (${danger}) and was NOT executed. ` +
              `Ask the user to approve it explicitly, or ask them to run it manually.`,
          );
        }
      }
      const definition = grant.scope === "unrestricted" && variants.unrestricted ? variants.unrestricted : base;
      const update = onUpdate ? (partial: PiToolResult) => onUpdate(withDetailsMarker(name, partial, false)) : undefined;
      return withDetailsMarker(name, await definition.execute(toolCallId, params, signal, update, ctx), true, cardExtras(name, args));
    },
  } as ToolDefinition);
}

function bashOperations(shell: string): BashOperations {
  const local = createLocalBashOperations({ shellPath: shell });
  return {
    exec: async (command, cwd, execOptions) => {
      try {
        return await local.exec(command, cwd, { ...execOptions, timeout: clampBashTimeoutSeconds(execOptions.timeout) });
      } finally {
        // 命令或其派生的原生进程可能在 cwd 落下 Windows 保留设备名残留(nul 等),成功 / 失败 / 超时 / 中止都清扫。
        sweepWorkspaceReservedNameArtifacts(cwd);
      }
    },
  };
}

function grepDefinition(cwd: string, root: string): ToolDef {
  const search = createGrepSearch(cwd, { operations: createBoundedGrepOperations(root) });
  return {
    ...(createGrepToolDefinition(cwd) as ToolDef),
    execute: async (_toolCallId, params, signal) => (await search(params as GrepToolInput, signal)) as PiToolResult,
  };
}

function findDefinition(cwd: string, root: string): ToolDef {
  return createFindToolDefinition(cwd, {
    operations: {
      ...createBoundedFindOperations(root),
      glob: (pattern, searchPath, { limit }) => collectFindMatches(pattern, searchPath, limit).matches,
    },
  });
}

const MAX_WORKSPACE_IMAGE_READ_BYTES = 100 * 1024 * 1024;

/**
 * 工作区 read 工具的单源图像线规包装器：
 *   - 文本文件 100% 委托 pi 原生流式分页与 512KB 文本读闸门；
 *   - 本地图像文件（PNG/JPEG/WebP/GIF/BMP/TIFF，上限 100MB 覆盖 5K 裸 BMP）直接复用
 *     foundation/image-wire 的三阶无损保字算法（含超限极长图 120px 重叠切片与坐标映射倍率提示）；
 *   - 产物一次性落入 SQLite tool.output，后续轮次由 context-encoder 原样逐字节重放，100% 保住 Prompt Cache。
 */
function createWireSafeReadToolDefinition(cwd: string): ToolDef {
  const baseRead = createReadToolDefinition(cwd, {
    operations: createWideReadOperations(),
    autoResizeImages: false,
  }) as ToolDef;

  return {
    ...baseRead,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const rawArgs = (params ?? {}) as { path?: string; offset?: number; limit?: number };
      const requestedPath = typeof rawArgs.path === "string" ? rawArgs.path : "";
      if (requestedPath) {
        const effectiveCwd = (ctx as { cwd?: string } | undefined)?.cwd || cwd;
        const absolutePath = await resolveReadPathAsync(requestedPath, effectiveCwd);
        let fileSize = -1;
        let isRegularFile = false;
        try {
          await fsAccess(absolutePath, constants.R_OK);
          const st = await fsStat(absolutePath);
          isRegularFile = st.isFile();
          fileSize = st.size;
        } catch {
          /* 不存在或不可读：交回 baseRead 抛出标准错误 */
        }

        if (isRegularFile) {
          const inspected = inspectImageHeaderFromFile(absolutePath);
          if (inspected) {
            if (signal?.aborted) throw new Error("Operation aborted");
            if (fileSize > MAX_WORKSPACE_IMAGE_READ_BYTES) {
              const mb = (fileSize / (1024 * 1024)).toFixed(1);
              const note = `Read image file [${inspected.mime}]\n[Image omitted: file size ${mb}MB exceeds 100MB safety limit.]`;
              return {
                content: [{ type: "text", text: note }],
                details: undefined,
                structuredContent: note,
              } as unknown as PiToolResult;
            }

            const ctxModel = (
              ctx as
                | {
                    model?: {
                      id?: string;
                      provider?: string;
                      baseUrl?: string;
                      input?: readonly string[];
                    };
                  }
                | undefined
            )?.model;
            if (ctxModel && Array.isArray(ctxModel.input) && !ctxModel.input.includes("image")) {
              const note = `Read image file [${inspected.mime}] (${inspected.width}x${inspected.height})\n[Current model does not support images. The image will be omitted from this request.]`;
              return {
                content: [{ type: "text", text: note }],
                details: undefined,
                structuredContent: note,
              } as unknown as PiToolResult;
            }

            const fileBytes = await fsReadFile(absolutePath);
            if (signal?.aborted) throw new Error("Operation aborted");
            // 代码仓库中常含 1×1 / 8×8 透明精灵图或单测夹具：非火山方舟/豆包模型保持 minDimension=1 逐字节原样直通，
            // 仅在目标模型为火山方舟/豆包（硬拒 <=14px 极小图）时启用 15px 白底补齐。
            const needsMin15Padding = Boolean(
              ctxModel &&
                /(?:volces\.com|volcengine|doubao)/i.test(
                  `${ctxModel.id ?? ""} ${ctxModel.provider ?? ""} ${ctxModel.baseUrl ?? ""}`,
                ),
            );
            const prepared = await prepareImageForModelWire(fileBytes, inspected.mime, {
              minDimension: needsMin15Padding ? MODEL_WIRE_MIN_DIMENSION : 1,
            });
            const firstSlice = prepared.slices[0]!;
            let textNote = `Read image file [${firstSlice.mime}]`;
            if (prepared.slices.length > 1) {
              textNote += `\n${formatLongImageSliceNote(prepared.slices.length, {
                originalWidth: prepared.originalWidth,
                originalHeight: prepared.originalHeight,
                variant: "read",
              })}`;
            } else if (prepared.wasResized) {
              const scale = (
                (prepared.originalWidth / Math.max(1, firstSlice.width) +
                  prepared.originalHeight / Math.max(1, firstSlice.height)) /
                2
              ).toFixed(2);
              textNote += `\n[Image: original ${prepared.originalWidth}x${prepared.originalHeight}, displayed at ${firstSlice.width}x${firstSlice.height}. Multiply coordinates by ${scale} to map to original image.]`;
            }

            const imageBlocks = prepared.slices.map((s) => ({
              type: "image" as const,
              data: Buffer.from(s.bytes).toString("base64"),
              mimeType: s.mime,
            }));
            const content = [{ type: "text" as const, text: textNote }, ...imageBlocks];
            const firstImg = imageBlocks[0]!;
            return {
              content,
              details: undefined,
              structuredContent: {
                type: "image" as const,
                data: firstImg.data,
                mimeType: firstImg.mimeType,
                note: textNote,
              },
            } as unknown as PiToolResult;
          }
        }
      }
      return baseRead.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

function variantsFor(name: string, options: PiBuiltinToolsOptions): Variants {
  const { cwd, root, shell } = options;
  switch (name) {
    case "read":
      return { default: createWireSafeReadToolDefinition(cwd) };
    case "write":
      return {
        default: createWriteToolDefinition(cwd, { operations: createBoundedWriteOperations(root) }),
        unrestricted: createWriteToolDefinition(cwd, { operations: createWideWriteOperations(root) }),
      };
    case "edit":
      return {
        default: createEditToolDefinition(cwd, { operations: createBoundedEditOperations(root) }),
        unrestricted: createEditToolDefinition(cwd, { operations: createWideEditOperations(root) }),
      };
    case "bash":
      if (!shell) throw new Error("没有可用的 bash,不挂载 bash 工具");
      // 不暴露 pi 的会话环境变量(PI_SESSION_ID 等是 pi 自己的会话身份,与应用会话无关)。
      return { default: createBashToolDefinition(cwd, { operations: bashOperations(shell), shellPath: shell, exposeSessionEnvironment: false }) };
    case "grep":
      return { default: grepDefinition(cwd, root) };
    case "find":
      return { default: findDefinition(cwd, root) };
    case "ls":
      return { default: createLsToolDefinition(cwd, { operations: createBoundedLsOperations(root) }) };
    default:
      throw new Error(`未知的 pi 内建工具:${name}`);
  }
}

export function createPiBuiltinTools(options: PiBuiltinToolsOptions): ToolDefinition[] {
  return piBuiltinToolNames(options.shell).map((name) => gate(variantsFor(name, options), options));
}
