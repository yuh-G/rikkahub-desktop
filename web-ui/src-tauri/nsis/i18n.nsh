; Rikkahub NSIS installer & uninstaller localization (Simplified Chinese + English).
;
; Single source of truth: each string is defined once via RK_DEF_STR, emitting both
; NSIS LangString (auto-picked from Windows UI language at startup) and _ZH/_EN defines
; (used by the live EN/中文 switcher so toggling language updates every page immediately
; after .onInit without restarting or losing user input).

!macro RK_DEF_STR KEY ZH EN
  !define ${KEY}_ZH "${ZH}"
  !define ${KEY}_EN "${EN}"
  LangString ${KEY} ${LANG_SIMPCHINESE} "${ZH}"
  LangString ${KEY} ${LANG_ENGLISH} "${EN}"
!macroend

!macro RK_PICK OUT KEY
  ${If} $RikkahubLang == "en"
    StrCpy ${OUT} "${${KEY}_EN}"
  ${Else}
    StrCpy ${OUT} "${${KEY}_ZH}"
  ${EndIf}
!macroend

; --- Brand & Chrome -----------------------------------------------------------------
!insertmacro RK_DEF_STR RK_TAGLINE "原生桌面 AI 对话与工作台" "Native Desktop AI Workspace"
!insertmacro RK_DEF_STR RK_LANG_BTN "EN" "中文"
!insertmacro RK_DEF_STR RK_RECOMMENDED_BADGE "推荐" "Recommended"
!insertmacro RK_DEF_STR RK_FOOTER_HINT "RikkaHub 桌面端安装向导" "RikkaHub Desktop Setup"
!insertmacro RK_DEF_STR RK_UNFOOTER_HINT "RikkaHub 桌面端卸载向导" "RikkaHub Desktop Uninstall"

; --- Standard Navigation Buttons ----------------------------------------------------
!insertmacro RK_DEF_STR RK_BTN_NEXT "下一步" "Next"
!insertmacro RK_DEF_STR RK_BTN_BACK "上一步" "Back"
!insertmacro RK_DEF_STR RK_BTN_CANCEL "取消" "Cancel"
!insertmacro RK_DEF_STR RK_BTN_INSTALL "安装" "Install"
!insertmacro RK_DEF_STR RK_BTN_UNINSTALL "卸载" "Uninstall"
!insertmacro RK_DEF_STR RK_BTN_CLOSE "关闭" "Close"
!insertmacro RK_DEF_STR RK_BTN_BROWSE "浏览..." "Browse..."

; --- 1. Welcome Page ----------------------------------------------------------------
!insertmacro RK_DEF_STR RK_WELCOME_TITLE "欢迎使用 RikkaHub" "Welcome to RikkaHub"
!insertmacro RK_DEF_STR RK_WELCOME_TEXT "即将安装 RikkaHub ${VERSION} 到你的电脑。点击「下一步」开始快速配置。" "Ready to install RikkaHub ${VERSION} on your computer. Click Next to get started."

!insertmacro RK_DEF_STR RK_FEAT_1_TITLE "多模型自由切换" "Multi-Model Freedom"
!insertmacro RK_DEF_STR RK_FEAT_1_DESC "原生接入 OpenAI、Claude、Gemini 与本地模型" "Connect OpenAI, Claude, Gemini, and local models"

!insertmacro RK_DEF_STR RK_FEAT_2_TITLE "工作区与 MCP 工具" "Workspace & MCP Tools"
!insertmacro RK_DEF_STR RK_FEAT_2_DESC "内置编程智能体、联网搜索与插件生态" "Built-in coding agent, web search, and plugins"

!insertmacro RK_DEF_STR RK_FEAT_3_TITLE "数据本地掌控" "Local-First Privacy"
!insertmacro RK_DEF_STR RK_FEAT_3_DESC "对话记录与配置完全保存在你指定的本地目录" "Conversations and settings stay in your chosen folder"

; --- 2. Reinstall / Upgrade / Downgrade Page ----------------------------------------
!insertmacro RK_DEF_STR RK_UPGRADE_HEADER_TITLE "检测到已安装的旧版本" "Previous Version Detected"
!insertmacro RK_DEF_STR RK_UPGRADE_HEADER_SUB "选择升级方式，你的对话与配置将完整保留。" "Choose how to upgrade. Your conversations and settings stay intact."
!insertmacro RK_DEF_STR RK_UPGRADE_DESC "系统中已安装旧版本的 RikkaHub。两种方式均不会影响你的对话记录、模型配置和上传文件，推荐直接覆盖升级。" "An older version of RikkaHub is installed. Neither option touches your conversations, model configs, or uploads."
!insertmacro RK_DEF_STR RK_UPGRADE_OPT1_TITLE "覆盖安装" "In-Place Upgrade"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT1_DESC "直接更新程序文件，完整保留全部数据、配置与快捷方式" "Update app files directly while keeping all data and settings"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT2_TITLE "先卸载再安装" "Clean Reinstall"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT2_DESC "先清理旧程序文件再安装，数据与配置仍会保留" "Remove old app files before installing; user data is preserved"

!insertmacro RK_DEF_STR RK_SAMEVER_HEADER_TITLE "已安装相同版本" "Same Version Installed"
!insertmacro RK_DEF_STR RK_SAMEVER_HEADER_SUB "选择重新安装修复或卸载现有版本。" "Choose to repair/reinstall or remove the existing installation."
!insertmacro RK_DEF_STR RK_SAMEVER_DESC "当前已安装 RikkaHub ${VERSION}。请选择你希望执行的操作。" "RikkaHub ${VERSION} is already installed. Choose how you would like to proceed."
!insertmacro RK_DEF_STR RK_SAMEVER_OPT1_TITLE "重新安装 / 修复" "Reinstall / Repair"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT1_DESC "重新写入程序文件，保留所有本地对话与设置" "Refresh application files while preserving all data and settings"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT2_TITLE "卸载 RikkaHub" "Uninstall RikkaHub"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT2_DESC "启动卸载程序移除当前已安装的应用" "Launch the uninstaller to remove the current installation"

!insertmacro RK_DEF_STR RK_DOWNGRADE_HEADER_TITLE "检测到更新的版本" "Newer Version Installed"
!insertmacro RK_DEF_STR RK_DOWNGRADE_HEADER_SUB "当前安装包版本低于已安装版本。" "This installer is older than the currently installed version."
!insertmacro RK_DEF_STR RK_DOWNGRADE_DESC "系统中已安装更新版本的 RikkaHub。通常不建议降级，如需继续请先卸载当前版本。" "A newer version of RikkaHub is already installed. Downgrading is not recommended unless necessary."
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT1_TITLE "先卸载再安装旧版" "Uninstall First"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT1_DESC "移除当前新版本后再安装此旧版本" "Remove the newer version before installing this older build"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_TITLE "直接覆盖安装" "Install Without Uninstalling"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_DESC "保留当前安装直接覆盖程序文件" "Overwrite application files directly without uninstalling"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_DISABLED "此安装包禁止未卸载直接降级" "Direct downgrade without uninstalling is disabled"

; --- 3. Install Directory Page ------------------------------------------------------
!insertmacro RK_DEF_STR RK_DIR_HEADER_TITLE "选择安装位置" "Install Location"
!insertmacro RK_DEF_STR RK_DIR_HEADER_SUB "选择 RikkaHub 程序文件的安装目录。" "Choose where RikkaHub application files will be installed."
!insertmacro RK_DEF_STR RK_DIR_TOP_TEXT "安装程序将把 RikkaHub 安装到以下文件夹。如需更改位置，请点击「浏览」。" "Setup will install RikkaHub into the folder below. Click Browse to choose another location."
!insertmacro RK_DEF_STR RK_DIR_LABEL "目标文件夹" "Destination Folder"

; --- 4. Data Directory Page ---------------------------------------------------------
!insertmacro RK_DEF_STR RK_DATA_HEADER_TITLE "选择数据保存位置" "Data Directory"
!insertmacro RK_DEF_STR RK_DATA_HEADER_SUB "对话记录、应用设置与上传文件都会保存在这里。" "Your conversations, settings, and uploads will be stored here."
!insertmacro RK_DEF_STR RK_DATA_DESC "RikkaHub 会把所有的对话历史、应用设置、上传文件和导出备份保存到下面的目录。请谨慎选择：安装后暂不支持在应用内更换位置。" "RikkaHub stores all conversation history, app settings, uploads, and backups in this folder. Please choose carefully: changing it inside the app is not yet supported."
!insertmacro RK_DEF_STR RK_DATA_LABEL "数据保存目录" "Data Folder"
!insertmacro RK_DEF_STR RK_DATA_BROWSE "浏览..." "Browse..."
!insertmacro RK_DEF_STR RK_DATA_BROWSE_TITLE "选择数据保存位置" "Select Data Folder"
!insertmacro RK_DEF_STR RK_DATA_TIP "建议选择 D 盘等大容量分区，避免占用系统盘空间；路径中尽量避免包含中文或特殊字符。" "Tip: Pick a spacious drive (e.g. D:) to save system drive space, and prefer an ASCII path without special characters."

; --- 5. Installing Page -------------------------------------------------------------
!insertmacro RK_DEF_STR RK_INST_HEADER_TITLE "正在安装 RikkaHub" "Installing RikkaHub"
!insertmacro RK_DEF_STR RK_INST_HEADER_SUB "正在写入程序文件并配置运行环境，请稍候..." "Copying application files and configuring runtime..."
!insertmacro RK_DEF_STR RK_INST_DONE_TITLE "安装已完成" "Installation Complete"
!insertmacro RK_DEF_STR RK_INST_DONE_SUB "文件已准备就绪，点击「下一步」进入完成页。" "All files are in place. Click Next to finish setup."
!insertmacro RK_DEF_STR RK_INST_ABORT_TITLE "安装未能完成" "Installation Incomplete"
!insertmacro RK_DEF_STR RK_INST_ABORT_SUB "安装过程中发生错误或被中止，请展开详情查看日志。" "Setup was interrupted or encountered an error. Check details below."
!insertmacro RK_DEF_STR RK_SHOW_DETAILS "查看安装详情" "Show details"
!insertmacro RK_DEF_STR RK_HIDE_DETAILS "收起安装详情" "Hide details"

; --- 6. Finish Page -----------------------------------------------------------------
!insertmacro RK_DEF_STR RK_FINISH_TITLE "安装完成" "You're All Set"
!insertmacro RK_DEF_STR RK_FINISH_TEXT "RikkaHub ${VERSION} 已成功安装到你的电脑。选择下方选项后点击「完成」即可开始使用。" "RikkaHub ${VERSION} has been installed on your computer. Review the options below and click Finish."
!insertmacro RK_DEF_STR RK_FINISH_RUN "立即启动 RikkaHub" "Launch RikkaHub now"
!insertmacro RK_DEF_STR RK_FINISH_DESKTOP "创建桌面快捷方式" "Create desktop shortcut"
!insertmacro RK_DEF_STR RK_FINISH_BTN "完成" "Finish"

; --- 7. Uninstaller Pages -----------------------------------------------------------
!insertmacro RK_DEF_STR RK_UNCONFIRM_TITLE "卸载 RikkaHub" "Uninstall RikkaHub"
!insertmacro RK_DEF_STR RK_UNCONFIRM_SUB "将从你的电脑中移除 RikkaHub 程序文件。" "Remove RikkaHub application files from this computer."
!insertmacro RK_DEF_STR RK_UNCONFIRM_TEXT "以下目录中的 RikkaHub 将被移除。默认仅卸载程序本体，不会删除你的对话记录与数据目录。" "RikkaHub will be removed from the folder below. By default, your conversations and data directory are preserved."
!insertmacro RK_DEF_STR RK_UNCONFIRM_LOC "卸载目录" "Uninstall From"
!insertmacro RK_DEF_STR RK_UNCONFIRM_DEL_DATA "同时删除应用配置与本地缓存数据" "Also delete application config and local cache"
!insertmacro RK_DEF_STR RK_UNCONFIRM_DEL_HINT "勾选后将清除 %APPDATA% 中的应用配置与 WebView 缓存" "Removes app config and WebView cache under %APPDATA%"
!insertmacro RK_DEF_STR RK_UNINST_TITLE "正在卸载 RikkaHub" "Uninstalling RikkaHub"
!insertmacro RK_DEF_STR RK_UNINST_SUB "正在移除程序文件与快捷方式..." "Removing application files and shortcuts..."
!insertmacro RK_DEF_STR RK_UNINST_DONE_TITLE "卸载已完成" "Uninstall Complete"
!insertmacro RK_DEF_STR RK_UNINST_DONE_SUB "RikkaHub 已从你的电脑中移除。" "RikkaHub has been removed from your computer."
