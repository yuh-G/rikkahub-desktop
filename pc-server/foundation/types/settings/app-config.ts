import type { JsonValue } from "..";

export interface AppConfig {
  dynamicColor: boolean;
  themeId: string;
  developerMode: boolean;
  displaySetting: Record<string, JsonValue>;
  preferredPort: number | null;
  /** PC-only:用户上一次选择的工作区权限档位(新建工作区的默认档位记忆);
   *  null = 从未选择过,新建取 balanced(默认权限)。 */
  workspaceLastPermissionPreset: string | null;
  keybindings: Record<string, JsonValue>;
  webServerJwtEnabled: boolean;
  /** PC-only:设置页内置访问密码的 HMAC 派生哈希(P1)。undefined/空 = 未设。
   *  永不存明文、不下发前端(仅经 webPasswordConfigured 布尔暴露);备份导出 to-android 剥离
   *  (对齐 shellPath 同款,敏感+PC-only),pc-backup 保留以便 PC→PC 跨机恢复带上。 */
  webPasswordHash?: string;
  /** PC-only:自定义 bash 可执行文件路径(如 C:\cygwin64\bin\bash.exe)。
   *  空串 = 未指定,getShellConfig 走自动探测(系统 Git Bash → 内嵌兜底)。
   *  机器级绝对路径,导出备份时剥离(PC→APP/跨机无意义,见 backup/pc-snapshot 与 backup/android-codec)。 */
  shellPath?: string;
  /** PC-only 开发者字段:工作区引擎(pi)额外加载的插件位置(入口文件或包目录的绝对路径),不经插件记录与
   *  助手绑定,对所有工作区会话生效(插件开发与验收用,无界面;正式入口是 enginePlugins)。空数组 = 不加载。
   *  机器级路径,导出给 APP 时剥离,APP→桌面端导入保留桌面端的值。 */
  devPiPluginPaths?: string[];
  /** PC-only:最近一次备份恢复的结构化降级与安全报告(B2)。把跳过/降级计数与 customJsWarning
   *  持久化于此,经设置 SSE 推到前端数据页展示。仅记录、不参与导出。 */
  lastRestoreReport?: {
    finishedAt: string;
    source: string;
    format?: "pc-zip" | "android-zip";
    appliedItems?: Array<"DATABASE" | "FILES">;
    filesDeduped: number;
    placeholdersCreated?: number;
    placeholdersHealed?: number;
    dbReadError: string | null;
    messageNodesUnreadable: number;
    warnings?: string[];
    customJsWarning?: string | null;
  } | null;
}
