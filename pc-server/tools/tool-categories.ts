// tools/tool-categories.ts — 应用工具的「工具名 → 类别 + 对象提取」映射表(方案 §5.6)
//
// 应用工具(本地工具 + ask_user + 联网 + MCP)由应用执行、应用审批,两个引擎都经它判定。引擎自带的工具各由
// 自己的驱动带一张表(pi 内建的 read / bash 等在 pi-engine/builtin-tools.ts),经 host.permission.check 把类别与
// 对象交给应用。审批判定(tools/permission.ts)只认这里给出的类别与对象,工具名的知识只在本表。
//
// 联网搜索 / 抓取与本地工具免审,ask_user 恒待答,MCP 在工作区会话看档位、在对话模式读逐工具设置;不认识的名字
// 不挂审批(执行层报 Unknown tool 回灌模型)。

import type { JsonValue } from "../foundation/types";
import { ASK_USER_TOOL_NAME } from "./ask-user";
import { GENERATE_IMAGE_TOOL_NAME } from "./generate-image-contract";
import type { PermissionTarget, ToolCategory } from "./permission";

type ToolArgs = Record<string, JsonValue>;

interface ToolCategoryEntry {
  /** 静态类别;或按参数升级(args 缺省 = 参数未到,取无参数下界)。单调性:参数只能把类别从免审下界
   *  升级为受控类别(如 generate_image 带 save_to → write),不得反向。 */
  category: ToolCategory | ((args: ToolArgs | undefined) => ToolCategory);
  target: (args: ToolArgs) => PermissionTarget;
}

const NO_TARGET = (): PermissionTarget => ({});
const urlTarget = (args: ToolArgs): PermissionTarget => (typeof args.url === "string" ? { url: args.url } : {});

/** generate_image:纯出图为本地免审;带 save_to(工作区落盘)时与 write 工具同口径走工作区三档审批。 */
function generateImageSaveTo(args: ToolArgs | undefined): string {
  const raw = args?.save_to ?? args?.saveTo;
  return typeof raw === "string" ? raw.trim() : "";
}
const generateImageEntry: ToolCategoryEntry = {
  category: (args) => (generateImageSaveTo(args) ? "write" : "local"),
  target: (args) => {
    const path = generateImageSaveTo(args);
    return path ? { path } : {};
  },
};

/** 应用自己的通用工具(tools/definitions.ts 声明)。 */
const GENERAL_TOOL_CATEGORIES: Readonly<Record<string, ToolCategoryEntry>> = {
  search_web: { category: "network", target: NO_TARGET },
  scrape_web: { category: "network", target: urlTarget },
  use_skill: { category: "local", target: NO_TARGET },
  save_memory: { category: "local", target: NO_TARGET },
  get_time_info: { category: "local", target: NO_TARGET },
  clipboard_tool: { category: "local", target: NO_TARGET },
  text_to_speech: { category: "local", target: NO_TARGET },
  [GENERATE_IMAGE_TOOL_NAME]: generateImageEntry,
  [ASK_USER_TOOL_NAME]: { category: "ask", target: NO_TARGET },
};

const MCP_TOOL_ENTRY: ToolCategoryEntry = { category: "mcp", target: NO_TARGET };

/** 查表;null = 不是应用工具。 */
export function classifyAppTool(toolName: string): ToolCategoryEntry | null {
  if (Object.hasOwn(GENERAL_TOOL_CATEGORIES, toolName)) return GENERAL_TOOL_CATEGORIES[toolName]!;
  if (toolName.startsWith("mcp__")) return MCP_TOOL_ENTRY;
  return null;
}

/** 按本次参数得出类别(args 缺省取下界)。 */
export function resolveToolCategory(entry: ToolCategoryEntry, args?: ToolArgs): ToolCategory {
  return typeof entry.category === "function" ? entry.category(args) : entry.category;
}
