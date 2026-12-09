; Rikkahub NSIS installer & uninstaller localization (Simplified Chinese + English).
;
; Single source of truth: RK_DEF_STR defines both startup LangString and runtime _ZH/_EN
; constants so live Chinese <-> English switching updates every page deterministically.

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

; --- Chrome & Navigation ------------------------------------------------------------
!insertmacro RK_DEF_STR RK_LANG_BTN "English" "中文"
!insertmacro RK_DEF_STR RK_RECOMMENDED_BADGE "推荐" "Recommended"
!insertmacro RK_DEF_STR RK_VERSION_LINE "版本 ${VERSION}" "Version ${VERSION}"

!insertmacro RK_DEF_STR RK_BTN_NEXT "下一步" "Next"
!insertmacro RK_DEF_STR RK_BTN_BACK "上一步" "Back"
!insertmacro RK_DEF_STR RK_BTN_CANCEL "取消" "Cancel"
!insertmacro RK_DEF_STR RK_BTN_INSTALL "安装" "Install"
!insertmacro RK_DEF_STR RK_BTN_UNINSTALL "卸载" "Uninstall"
!insertmacro RK_DEF_STR RK_BTN_CLOSE "关闭" "Close"
!insertmacro RK_DEF_STR RK_BTN_BROWSE "浏览…" "Browse…"

; --- 1. Welcome Page (clean, focused, zero marketing fluff) -------------------------
!insertmacro RK_DEF_STR RK_WELCOME_TITLE "安装 RikkaHub" "Install RikkaHub"
!insertmacro RK_DEF_STR RK_WELCOME_TEXT "将 RikkaHub 安装到这台电脑。点击「下一步」开始设置安装路径。" "Set up RikkaHub on this computer. Click Next to choose your install location."

; --- 2. Update / Reinstall / Downgrade Page -----------------------------------------
!insertmacro RK_DEF_STR RK_UPGRADE_HEADER_TITLE "更新 RikkaHub" "Update RikkaHub"
!insertmacro RK_DEF_STR RK_UPGRADE_HEADER_SUB "检测到已安装旧版本 $RikkahubInstalledVer，即将更新至 ${VERSION}。" "Version $RikkahubInstalledVer is installed. Ready to update to ${VERSION}."
!insertmacro RK_DEF_STR RK_UPGRADE_DESC "选择更新方式。无论哪种方式，你的对话记录、配置与本地数据都会完整保留。" "Choose how to update. Your conversations, settings, and local data stay intact either way."
!insertmacro RK_DEF_STR RK_UPGRADE_OPT1_TITLE "直接更新到 ${VERSION}" "Update directly to ${VERSION}"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT1_DESC "替换程序文件并保留全部数据、配置与快捷方式" "Update app files while keeping all data, settings, and shortcuts"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT2_TITLE "卸载旧版本后重新安装" "Uninstall old version first"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT2_DESC "先移除旧程序文件再安装新版本，对话与配置仍会保留" "Remove old app files before installing; user data is preserved"

!insertmacro RK_DEF_STR RK_SAMEVER_HEADER_TITLE "已安装相同版本" "Already Installed"
!insertmacro RK_DEF_STR RK_SAMEVER_HEADER_SUB "当前电脑已安装 RikkaHub ${VERSION}。" "RikkaHub ${VERSION} is already installed on this computer."
!insertmacro RK_DEF_STR RK_SAMEVER_DESC "请选择要执行的维护操作。" "Choose a maintenance option to continue."
!insertmacro RK_DEF_STR RK_SAMEVER_OPT1_TITLE "修复 / 重新安装" "Repair or Reinstall"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT1_DESC "重新写入程序文件，保留全部本地对话与配置" "Refresh application files while keeping all local data and settings"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT2_TITLE "卸载 RikkaHub" "Uninstall RikkaHub"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT2_DESC "启动卸载程序以移除当前安装" "Launch the uninstaller to remove the current installation"

!insertmacro RK_DEF_STR RK_DOWNGRADE_HEADER_TITLE "检测到更高版本" "Newer Version Installed"
!insertmacro RK_DEF_STR RK_DOWNGRADE_HEADER_SUB "已安装版本（$RikkahubInstalledVer）高于当前安装包（${VERSION}）。" "Installed version ($RikkahubInstalledVer) is newer than this installer (${VERSION})."
!insertmacro RK_DEF_STR RK_DOWNGRADE_DESC "通常不建议降级。如确需安装旧版本，建议先卸载当前版本。" "Downgrading is not recommended. If you need this older version, uninstall first."
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT1_TITLE "先卸载当前版本再安装" "Uninstall current version first"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT1_DESC "移除现有高版本后再安装 ${VERSION}" "Remove the newer version before installing ${VERSION}"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_TITLE "不卸载直接降级" "Downgrade without uninstalling"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_DESC "直接用 ${VERSION} 替换当前程序文件" "Replace application files directly with ${VERSION}"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_DISABLED "此安装包不支持未卸载直接降级" "Direct downgrade without uninstalling is disabled"

; --- 3. Install Directory Page ------------------------------------------------------
!insertmacro RK_DEF_STR RK_DIR_HEADER_TITLE "选择安装位置" "Install Location"
!insertmacro RK_DEF_STR RK_DIR_HEADER_SUB "选择 RikkaHub 程序文件的安装文件夹。" "Choose where to install RikkaHub."
!insertmacro RK_DEF_STR RK_DIR_TOP_TEXT "程序将安装到以下目录，如需更换请点击「浏览」。" "RikkaHub will be installed in the folder below."
!insertmacro RK_DEF_STR RK_DIR_LABEL "安装路径" "Destination folder"

; --- 4. Data Directory Page ---------------------------------------------------------
!insertmacro RK_DEF_STR RK_DATA_HEADER_TITLE "选择数据目录" "Data Location"
!insertmacro RK_DEF_STR RK_DATA_HEADER_SUB "对话记录、应用配置与上传文件将保存在此目录。" "Conversations, settings, and uploads will be stored here."
!insertmacro RK_DEF_STR RK_DATA_DESC "安装后暂不支持在应用内更改数据目录，建议提前选择空间充足的磁盘位置。" "Changing the data folder inside the app is not yet supported, so choose a spacious location now."
!insertmacro RK_DEF_STR RK_DATA_LABEL "数据保存目录" "Data folder"
!insertmacro RK_DEF_STR RK_DATA_BROWSE "浏览…" "Browse…"
!insertmacro RK_DEF_STR RK_DATA_BROWSE_TITLE "选择数据保存位置" "Select Data Folder"
!insertmacro RK_DEF_STR RK_DATA_TIP "建议放在非系统盘（如 D 盘），路径尽量避免中文或特殊字符。" "Tip: Prefer a non-system drive (e.g. D:) and an ASCII path without special characters."

; --- 5. Installing Page -------------------------------------------------------------
!insertmacro RK_DEF_STR RK_INST_HEADER_TITLE "正在安装 RikkaHub" "Installing RikkaHub"
!insertmacro RK_DEF_STR RK_INST_HEADER_SUB "正在写入程序文件并配置环境，请稍候…" "Copying files and configuring your environment…"
!insertmacro RK_DEF_STR RK_INST_DONE_TITLE "文件已就绪" "Files Installed"
!insertmacro RK_DEF_STR RK_INST_DONE_SUB "点击「下一步」完成安装。" "Click Next to finish setup."
!insertmacro RK_DEF_STR RK_INST_ABORT_TITLE "安装未完成" "Installation Incomplete"
!insertmacro RK_DEF_STR RK_INST_ABORT_SUB "安装过程中断或出现错误，可展开详情排查原因。" "Setup was interrupted or failed. Expand details to inspect the log."
!insertmacro RK_DEF_STR RK_SHOW_DETAILS "查看详细信息" "Show details"
!insertmacro RK_DEF_STR RK_HIDE_DETAILS "收起详细信息" "Hide details"

; --- 6. Finish Page -----------------------------------------------------------------
!insertmacro RK_DEF_STR RK_FINISH_TITLE "安装完成" "Installation Complete"
!insertmacro RK_DEF_STR RK_FINISH_TEXT "RikkaHub ${VERSION} 已安装到这台电脑。" "RikkaHub ${VERSION} is ready to use on this computer."
!insertmacro RK_DEF_STR RK_FINISH_RUN "立即启动 RikkaHub" "Launch RikkaHub"
!insertmacro RK_DEF_STR RK_FINISH_DESKTOP "创建桌面快捷方式" "Create desktop shortcut"
!insertmacro RK_DEF_STR RK_FINISH_BTN "完成" "Finish"

; --- 7. Uninstaller Pages -----------------------------------------------------------
!insertmacro RK_DEF_STR RK_UNCONFIRM_TITLE "卸载 RikkaHub" "Uninstall RikkaHub"
!insertmacro RK_DEF_STR RK_UNCONFIRM_SUB "将从此电脑中移除 RikkaHub 程序文件。" "Remove RikkaHub from this computer."
!insertmacro RK_DEF_STR RK_UNCONFIRM_TEXT "默认仅移除程序本体，不会删除你的对话记录与数据目录。" "Only application files will be removed by default. Your conversations and data folder stay intact."
!insertmacro RK_DEF_STR RK_UNCONFIRM_LOC "卸载路径" "Install location"
!insertmacro RK_DEF_STR RK_UNCONFIRM_DEL_DATA "同时删除应用配置与本地缓存" "Also delete application config and local cache"
!insertmacro RK_DEF_STR RK_UNCONFIRM_DEL_HINT "勾选后将清除 %APPDATA% 下的配置文件与 WebView 缓存" "Clears app config and WebView cache under %APPDATA%"
!insertmacro RK_DEF_STR RK_UNINST_TITLE "正在卸载 RikkaHub" "Uninstalling RikkaHub"
!insertmacro RK_DEF_STR RK_UNINST_SUB "正在移除程序文件与快捷方式…" "Removing application files and shortcuts…"
!insertmacro RK_DEF_STR RK_UNINST_DONE_TITLE "卸载完成" "Uninstall Complete"
!insertmacro RK_DEF_STR RK_UNINST_DONE_SUB "RikkaHub 已从此电脑移除。" "RikkaHub has been removed from this computer."
