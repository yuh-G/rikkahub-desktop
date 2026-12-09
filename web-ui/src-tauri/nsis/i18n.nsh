; Rikkahub NSIS installer & uninstaller localization (Simplified Chinese + English).
;
; Included after MUI_LANGUAGE macros in installer.template.nsi so ${LANG_SIMPCHINESE}
; and ${LANG_ENGLISH} are defined. Every user-facing string across Welcome, Upgrade/Reinstall,
; Install Directory, Data Directory, Installing, Finish, and Uninstaller is defined here in
; both languages so zero hardcoded Chinese/English copy remains in NSIS scripts.

; --- Brand & Chrome -----------------------------------------------------------------
LangString RK_TAGLINE ${LANG_SIMPCHINESE} "原生桌面 AI 对话与工作台"
LangString RK_TAGLINE ${LANG_ENGLISH} "Native Desktop AI Workspace"

LangString RK_LANG_BTN ${LANG_SIMPCHINESE} "EN"
LangString RK_LANG_BTN ${LANG_ENGLISH} "中文"

LangString RK_STEP_WELCOME ${LANG_SIMPCHINESE} "欢迎"
LangString RK_STEP_WELCOME ${LANG_ENGLISH} "Welcome"

LangString RK_STEP_MODE ${LANG_SIMPCHINESE} "方式"
LangString RK_STEP_MODE ${LANG_ENGLISH} "Mode"

LangString RK_STEP_DIR ${LANG_SIMPCHINESE} "安装位置"
LangString RK_STEP_DIR ${LANG_ENGLISH} "Location"

LangString RK_STEP_DATA ${LANG_SIMPCHINESE} "数据目录"
LangString RK_STEP_DATA ${LANG_ENGLISH} "Data"

LangString RK_STEP_INSTALL ${LANG_SIMPCHINESE} "安装"
LangString RK_STEP_INSTALL ${LANG_ENGLISH} "Install"

LangString RK_STEP_FINISH ${LANG_SIMPCHINESE} "完成"
LangString RK_STEP_FINISH ${LANG_ENGLISH} "Done"

LangString RK_RECOMMENDED_BADGE ${LANG_SIMPCHINESE} "推荐"
LangString RK_RECOMMENDED_BADGE ${LANG_ENGLISH} "Recommended"

LangString RK_FOOTER_HINT ${LANG_SIMPCHINESE} "RikkaHub 桌面端安装向导"
LangString RK_FOOTER_HINT ${LANG_ENGLISH} "RikkaHub Desktop Setup"

LangString RK_UNFOOTER_HINT ${LANG_SIMPCHINESE} "RikkaHub 桌面端卸载向导"
LangString RK_UNFOOTER_HINT ${LANG_ENGLISH} "RikkaHub Desktop Uninstall"

; --- 1. Welcome Page ----------------------------------------------------------------
LangString RK_WELCOME_TITLE ${LANG_SIMPCHINESE} "欢迎使用 RikkaHub"
LangString RK_WELCOME_TITLE ${LANG_ENGLISH} "Welcome to RikkaHub"

LangString RK_WELCOME_TEXT ${LANG_SIMPCHINESE} "即将安装 RikkaHub ${VERSION} 到你的电脑。点击「下一步」开始快速配置。"
LangString RK_WELCOME_TEXT ${LANG_ENGLISH} "Ready to install RikkaHub ${VERSION} on your computer. Click Next to get started."

LangString RK_FEAT_1_TITLE ${LANG_SIMPCHINESE} "多模型自由切换"
LangString RK_FEAT_1_TITLE ${LANG_ENGLISH} "Multi-Model Freedom"
LangString RK_FEAT_1_DESC ${LANG_SIMPCHINESE} "原生接入 OpenAI、Claude、Gemini 与本地模型"
LangString RK_FEAT_1_DESC ${LANG_ENGLISH} "Connect OpenAI, Claude, Gemini, and local models"

LangString RK_FEAT_2_TITLE ${LANG_SIMPCHINESE} "工作区与 MCP 工具"
LangString RK_FEAT_2_TITLE ${LANG_ENGLISH} "Workspace & MCP Tools"
LangString RK_FEAT_2_DESC ${LANG_SIMPCHINESE} "内置编程智能体、联网搜索与插件生态"
LangString RK_FEAT_2_DESC ${LANG_ENGLISH} "Built-in coding agent, web search, and plugins"

LangString RK_FEAT_3_TITLE ${LANG_SIMPCHINESE} "数据本地掌控"
LangString RK_FEAT_3_TITLE ${LANG_ENGLISH} "Local-First Privacy"
LangString RK_FEAT_3_DESC ${LANG_SIMPCHINESE} "对话记录与配置完全保存在你指定的本地目录"
LangString RK_FEAT_3_DESC ${LANG_ENGLISH} "Conversations and settings stay in your chosen folder"

; --- 2. Reinstall / Upgrade / Downgrade Page ----------------------------------------
LangString RK_UPGRADE_HEADER_TITLE ${LANG_SIMPCHINESE} "检测到已安装的旧版本"
LangString RK_UPGRADE_HEADER_TITLE ${LANG_ENGLISH} "Previous Version Detected"

LangString RK_UPGRADE_HEADER_SUB ${LANG_SIMPCHINESE} "选择升级方式，你的对话与配置将完整保留。"
LangString RK_UPGRADE_HEADER_SUB ${LANG_ENGLISH} "Choose how to upgrade. Your conversations and settings stay intact."

LangString RK_UPGRADE_DESC ${LANG_SIMPCHINESE} "系统中已安装旧版本的 ${PRODUCTNAME}。两种方式均不会影响你的对话记录、模型配置和上传文件，推荐直接覆盖升级。"
LangString RK_UPGRADE_DESC ${LANG_ENGLISH} "An older version of ${PRODUCTNAME} is installed. Neither option touches your conversations, model configs, or uploads."

LangString RK_UPGRADE_OPT1_TITLE ${LANG_SIMPCHINESE} "覆盖安装"
LangString RK_UPGRADE_OPT1_TITLE ${LANG_ENGLISH} "In-Place Upgrade"
LangString RK_UPGRADE_OPT1_DESC ${LANG_SIMPCHINESE} "直接更新程序文件，完整保留全部数据、配置与快捷方式"
LangString RK_UPGRADE_OPT1_DESC ${LANG_ENGLISH} "Update app files directly while keeping all data and settings"

LangString RK_UPGRADE_OPT2_TITLE ${LANG_SIMPCHINESE} "先卸载再安装"
LangString RK_UPGRADE_OPT2_TITLE ${LANG_ENGLISH} "Clean Reinstall"
LangString RK_UPGRADE_OPT2_DESC ${LANG_SIMPCHINESE} "先清理旧程序文件再安装，数据与配置仍会保留"
LangString RK_UPGRADE_OPT2_DESC ${LANG_ENGLISH} "Remove old app files before installing; user data is preserved"

LangString RK_SAMEVER_HEADER_TITLE ${LANG_SIMPCHINESE} "已安装相同版本"
LangString RK_SAMEVER_HEADER_TITLE ${LANG_ENGLISH} "Same Version Installed"

LangString RK_SAMEVER_HEADER_SUB ${LANG_SIMPCHINESE} "选择重新安装修复或卸载现有版本。"
LangString RK_SAMEVER_HEADER_SUB ${LANG_ENGLISH} "Choose to repair/reinstall or remove the existing installation."

LangString RK_SAMEVER_DESC ${LANG_SIMPCHINESE} "当前已安装 ${PRODUCTNAME} ${VERSION}。请选择你希望执行的操作。"
LangString RK_SAMEVER_DESC ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION} is already installed. Choose how you would like to proceed."

LangString RK_SAMEVER_OPT1_TITLE ${LANG_SIMPCHINESE} "重新安装 / 修复"
LangString RK_SAMEVER_OPT1_TITLE ${LANG_ENGLISH} "Reinstall / Repair"
LangString RK_SAMEVER_OPT1_DESC ${LANG_SIMPCHINESE} "重新写入程序文件，保留所有本地对话与设置"
LangString RK_SAMEVER_OPT1_DESC ${LANG_ENGLISH} "Refresh application files while preserving all data and settings"

LangString RK_SAMEVER_OPT2_TITLE ${LANG_SIMPCHINESE} "卸载 ${PRODUCTNAME}"
LangString RK_SAMEVER_OPT2_TITLE ${LANG_ENGLISH} "Uninstall ${PRODUCTNAME}"
LangString RK_SAMEVER_OPT2_DESC ${LANG_SIMPCHINESE} "启动卸载程序移除当前已安装的应用"
LangString RK_SAMEVER_OPT2_DESC ${LANG_ENGLISH} "Launch the uninstaller to remove the current installation"

LangString RK_DOWNGRADE_HEADER_TITLE ${LANG_SIMPCHINESE} "检测到更新的版本"
LangString RK_DOWNGRADE_HEADER_TITLE ${LANG_ENGLISH} "Newer Version Installed"

LangString RK_DOWNGRADE_HEADER_SUB ${LANG_SIMPCHINESE} "当前安装包版本低于已安装版本。"
LangString RK_DOWNGRADE_HEADER_SUB ${LANG_ENGLISH} "This installer is older than the currently installed version."

LangString RK_DOWNGRADE_DESC ${LANG_SIMPCHINESE} "系统中已安装更新版本的 ${PRODUCTNAME}。通常不建议降级，如需继续请先卸载当前版本。"
LangString RK_DOWNGRADE_DESC ${LANG_ENGLISH} "A newer version of ${PRODUCTNAME} is already installed. Downgrading is not recommended unless necessary."

LangString RK_DOWNGRADE_OPT1_TITLE ${LANG_SIMPCHINESE} "先卸载再安装旧版"
LangString RK_DOWNGRADE_OPT1_TITLE ${LANG_ENGLISH} "Uninstall First"
LangString RK_DOWNGRADE_OPT1_DESC ${LANG_SIMPCHINESE} "移除当前新版本后再安装此旧版本"
LangString RK_DOWNGRADE_OPT1_DESC ${LANG_ENGLISH} "Remove the newer version before installing this older build"

LangString RK_DOWNGRADE_OPT2_TITLE ${LANG_SIMPCHINESE} "直接覆盖安装"
LangString RK_DOWNGRADE_OPT2_TITLE ${LANG_ENGLISH} "Install Without Uninstalling"
LangString RK_DOWNGRADE_OPT2_DESC ${LANG_SIMPCHINESE} "保留当前安装直接覆盖程序文件"
LangString RK_DOWNGRADE_OPT2_DESC ${LANG_ENGLISH} "Overwrite application files directly without uninstalling"

LangString RK_DOWNGRADE_OPT2_DISABLED ${LANG_SIMPCHINESE} "此安装包禁止未卸载直接降级"
LangString RK_DOWNGRADE_OPT2_DISABLED ${LANG_ENGLISH} "Direct downgrade without uninstalling is disabled"

; --- 3. Install Directory Page ------------------------------------------------------
LangString RK_DIR_HEADER_TITLE ${LANG_SIMPCHINESE} "选择安装位置"
LangString RK_DIR_HEADER_TITLE ${LANG_ENGLISH} "Install Location"

LangString RK_DIR_HEADER_SUB ${LANG_SIMPCHINESE} "选择 ${PRODUCTNAME} 程序文件的安装目录。"
LangString RK_DIR_HEADER_SUB ${LANG_ENGLISH} "Choose where ${PRODUCTNAME} application files will be installed."

LangString RK_DIR_TOP_TEXT ${LANG_SIMPCHINESE} "安装程序将把 ${PRODUCTNAME} 安装到以下文件夹。如需更改位置，请点击「浏览」。"
LangString RK_DIR_TOP_TEXT ${LANG_ENGLISH} "Setup will install ${PRODUCTNAME} into the folder below. Click Browse to choose another location."

LangString RK_DIR_LABEL ${LANG_SIMPCHINESE} "目标文件夹"
LangString RK_DIR_LABEL ${LANG_ENGLISH} "Destination Folder"

; --- 4. Data Directory Page ---------------------------------------------------------
LangString RK_DATA_HEADER_TITLE ${LANG_SIMPCHINESE} "选择数据保存位置"
LangString RK_DATA_HEADER_TITLE ${LANG_ENGLISH} "Data Directory"

LangString RK_DATA_HEADER_SUB ${LANG_SIMPCHINESE} "对话记录、应用设置与上传文件都会保存在这里。"
LangString RK_DATA_HEADER_SUB ${LANG_ENGLISH} "Your conversations, settings, and uploads will be stored here."

LangString RK_DATA_DESC ${LANG_SIMPCHINESE} "${PRODUCTNAME} 会把所有的对话历史、应用设置、上传文件和导出备份保存到下面的目录。请谨慎选择：安装后暂不支持在应用内更换位置。"
LangString RK_DATA_DESC ${LANG_ENGLISH} "${PRODUCTNAME} stores all conversation history, app settings, uploads, and backups in this folder. Please choose carefully: changing it inside the app is not yet supported."

LangString RK_DATA_LABEL ${LANG_SIMPCHINESE} "数据保存目录"
LangString RK_DATA_LABEL ${LANG_ENGLISH} "Data Folder"

LangString RK_DATA_BROWSE ${LANG_SIMPCHINESE} "浏览..."
LangString RK_DATA_BROWSE ${LANG_ENGLISH} "Browse..."

LangString RK_DATA_BROWSE_TITLE ${LANG_SIMPCHINESE} "选择数据保存位置"
LangString RK_DATA_BROWSE_TITLE ${LANG_ENGLISH} "Select Data Folder"

LangString RK_DATA_TIP ${LANG_SIMPCHINESE} "建议选择 D 盘等大容量分区，避免占用系统盘空间；路径中尽量避免包含中文或特殊字符。"
LangString RK_DATA_TIP ${LANG_ENGLISH} "Tip: Pick a spacious drive (e.g. D:) to save system drive space, and prefer an ASCII path without special characters."

; --- 5. Installing Page -------------------------------------------------------------
LangString RK_INST_HEADER_TITLE ${LANG_SIMPCHINESE} "正在安装 ${PRODUCTNAME}"
LangString RK_INST_HEADER_TITLE ${LANG_ENGLISH} "Installing ${PRODUCTNAME}"

LangString RK_INST_HEADER_SUB ${LANG_SIMPCHINESE} "正在写入程序文件并配置运行环境，请稍候..."
LangString RK_INST_HEADER_SUB ${LANG_ENGLISH} "Copying application files and configuring runtime..."

LangString RK_INST_DONE_TITLE ${LANG_SIMPCHINESE} "安装已完成"
LangString RK_INST_DONE_TITLE ${LANG_ENGLISH} "Installation Complete"

LangString RK_INST_DONE_SUB ${LANG_SIMPCHINESE} "文件已准备就绪，点击「下一步」进入完成页。"
LangString RK_INST_DONE_SUB ${LANG_ENGLISH} "All files are in place. Click Next to finish setup."

LangString RK_INST_ABORT_TITLE ${LANG_SIMPCHINESE} "安装未能完成"
LangString RK_INST_ABORT_TITLE ${LANG_ENGLISH} "Installation Incomplete"

LangString RK_INST_ABORT_SUB ${LANG_SIMPCHINESE} "安装过程中发生错误或被中止，请展开详情查看日志。"
LangString RK_INST_ABORT_SUB ${LANG_ENGLISH} "Setup was interrupted or encountered an error. Check details below."

LangString RK_SHOW_DETAILS ${LANG_SIMPCHINESE} "查看安装详情"
LangString RK_SHOW_DETAILS ${LANG_ENGLISH} "Show details"

LangString RK_HIDE_DETAILS ${LANG_SIMPCHINESE} "收起安装详情"
LangString RK_HIDE_DETAILS ${LANG_ENGLISH} "Hide details"

; --- 6. Finish Page -----------------------------------------------------------------
LangString RK_FINISH_TITLE ${LANG_SIMPCHINESE} "安装完成"
LangString RK_FINISH_TITLE ${LANG_ENGLISH} "You're All Set"

LangString RK_FINISH_TEXT ${LANG_SIMPCHINESE} "${PRODUCTNAME} ${VERSION} 已成功安装到你的电脑。选择下方选项后点击「完成」即可开始使用。"
LangString RK_FINISH_TEXT ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION} has been installed on your computer. Review the options below and click Finish."

LangString RK_FINISH_RUN ${LANG_SIMPCHINESE} "立即启动 ${PRODUCTNAME}"
LangString RK_FINISH_RUN ${LANG_ENGLISH} "Launch ${PRODUCTNAME} now"

LangString RK_FINISH_DESKTOP ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString RK_FINISH_DESKTOP ${LANG_ENGLISH} "Create desktop shortcut"

LangString RK_FINISH_BTN ${LANG_SIMPCHINESE} "完成"
LangString RK_FINISH_BTN ${LANG_ENGLISH} "Finish"

; --- 7. Uninstaller Pages -----------------------------------------------------------
LangString RK_UNCONFIRM_TITLE ${LANG_SIMPCHINESE} "卸载 ${PRODUCTNAME}"
LangString RK_UNCONFIRM_TITLE ${LANG_ENGLISH} "Uninstall ${PRODUCTNAME}"

LangString RK_UNCONFIRM_SUB ${LANG_SIMPCHINESE} "将从你的电脑中移除 ${PRODUCTNAME} 程序文件。"
LangString RK_UNCONFIRM_SUB ${LANG_ENGLISH} "Remove ${PRODUCTNAME} application files from this computer."

LangString RK_UNCONFIRM_TEXT ${LANG_SIMPCHINESE} "以下目录中的 ${PRODUCTNAME} 将被移除。默认仅卸载程序本体，不会删除你的对话记录与数据目录。"
LangString RK_UNCONFIRM_TEXT ${LANG_ENGLISH} "${PRODUCTNAME} will be removed from the folder below. By default, your conversations and data directory are preserved."

LangString RK_UNCONFIRM_LOC ${LANG_SIMPCHINESE} "卸载目录"
LangString RK_UNCONFIRM_LOC ${LANG_ENGLISH} "Uninstall From"

LangString RK_UNCONFIRM_DEL_DATA ${LANG_SIMPCHINESE} "同时删除应用配置与本地缓存数据"
LangString RK_UNCONFIRM_DEL_DATA ${LANG_ENGLISH} "Also delete application config and local cache"

LangString RK_UNCONFIRM_DEL_HINT ${LANG_SIMPCHINESE} "勾选后将清除 %APPDATA% 中的应用配置与 WebView 缓存"
LangString RK_UNCONFIRM_DEL_HINT ${LANG_ENGLISH} "Removes app config and WebView cache under %APPDATA%"

LangString RK_UNINST_TITLE ${LANG_SIMPCHINESE} "正在卸载 ${PRODUCTNAME}"
LangString RK_UNINST_TITLE ${LANG_ENGLISH} "Uninstalling ${PRODUCTNAME}"

LangString RK_UNINST_SUB ${LANG_SIMPCHINESE} "正在移除程序文件与快捷方式..."
LangString RK_UNINST_SUB ${LANG_ENGLISH} "Removing application files and shortcuts..."

LangString RK_UNINST_DONE_TITLE ${LANG_SIMPCHINESE} "卸载已完成"
LangString RK_UNINST_DONE_TITLE ${LANG_ENGLISH} "Uninstall Complete"

LangString RK_UNINST_DONE_SUB ${LANG_SIMPCHINESE} "${PRODUCTNAME} 已从你的电脑中移除。"
LangString RK_UNINST_DONE_SUB ${LANG_ENGLISH} "${PRODUCTNAME} has been removed from your computer."
