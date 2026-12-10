; Rikkahub NSIS installer & uninstaller localization (Simplified Chinese + English).
;
; Single source of truth: RK_DEF_STR defines both startup LangString and runtime _ZH/_EN
; constants so live Chinese <-> English switching updates every page deterministically.
; Version numbers come dynamically from ${VERSION} (injected from tauri.conf.json).

!macro RK_DEF_STR KEY ZH EN
  !define ${KEY}_ZH "${ZH}"
  !define ${KEY}_EN "${EN}"
  !if "${ZH}" != ""
    LangString ${KEY} ${LANG_SIMPCHINESE} "${ZH}"
  !endif
  !if "${EN}" != ""
    LangString ${KEY} ${LANG_ENGLISH} "${EN}"
  !endif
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
!insertmacro RK_DEF_STR RK_VERSION_LINE "${VERSION}" "${VERSION}"

!insertmacro RK_DEF_STR RK_BTN_NEXT "下一步" "Next"
!insertmacro RK_DEF_STR RK_BTN_BACK "上一步" "Back"
!insertmacro RK_DEF_STR RK_BTN_CANCEL "取消" "Cancel"
!insertmacro RK_DEF_STR RK_BTN_INSTALL "安装" "Install"
!insertmacro RK_DEF_STR RK_BTN_UNINSTALL "卸载" "Uninstall"
!insertmacro RK_DEF_STR RK_BTN_CLOSE "关闭" "Close"
!insertmacro RK_DEF_STR RK_BTN_BROWSE "浏览…" "Browse…"

; --- 1. Welcome Page ----------------------------------------------------------------
!insertmacro RK_DEF_STR RK_WELCOME_TITLE "RikkaHub" "RikkaHub"
!insertmacro RK_DEF_STR RK_WELCOME_TEXT "桌面端安装程序" "Desktop Installer"

; --- 2. Update / Reinstall / Downgrade Page -----------------------------------------
!insertmacro RK_DEF_STR RK_UPGRADE_HEADER_TITLE "更新 RikkaHub" "Update RikkaHub"
!insertmacro RK_DEF_STR RK_UPGRADE_HEADER_SUB "$RikkahubInstalledVer → ${VERSION}，对话与配置完整保留" "$RikkahubInstalledVer → ${VERSION} · Your data and settings stay intact"
!insertmacro RK_DEF_STR RK_UPGRADE_DESC "" ""
!insertmacro RK_DEF_STR RK_UPGRADE_OPT1_TITLE "直接更新" "Update in place"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT1_DESC "仅更新程序文件，保留全部数据与快捷方式" "Update app files while keeping all data and shortcuts"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT2_TITLE "卸载后重新安装" "Uninstall first, then install"
!insertmacro RK_DEF_STR RK_UPGRADE_OPT2_DESC "先移除旧程序再安装，个人数据不受影响" "Remove old app files first; user data stays intact"

!insertmacro RK_DEF_STR RK_SAMEVER_HEADER_TITLE "已安装 ${VERSION}" "${VERSION} Already Installed"
!insertmacro RK_DEF_STR RK_SAMEVER_HEADER_SUB "当前版本已安装，可重新写入程序文件或卸载" "This version is already installed. Repair or remove it below."
!insertmacro RK_DEF_STR RK_SAMEVER_DESC "" ""
!insertmacro RK_DEF_STR RK_SAMEVER_OPT1_TITLE "修复 / 重新安装" "Repair or Reinstall"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT1_DESC "重新写入程序文件，保留本地对话与配置" "Refresh app files while keeping local data and settings"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT2_TITLE "卸载 RikkaHub" "Uninstall RikkaHub"
!insertmacro RK_DEF_STR RK_SAMEVER_OPT2_DESC "启动卸载程序以移除当前安装" "Launch the uninstaller to remove RikkaHub"

!insertmacro RK_DEF_STR RK_DOWNGRADE_HEADER_TITLE "已安装更高版本" "Newer Version Installed"
!insertmacro RK_DEF_STR RK_DOWNGRADE_HEADER_SUB "当前为 $RikkahubInstalledVer，通常不建议降级至 ${VERSION}" "$RikkahubInstalledVer is installed. Downgrading to ${VERSION} is not recommended."
!insertmacro RK_DEF_STR RK_DOWNGRADE_DESC "" ""
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT1_TITLE "先卸载当前版本再安装" "Uninstall current version first"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT1_DESC "移除现有版本后再安装 ${VERSION}" "Remove the newer version before installing ${VERSION}"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_TITLE "不卸载直接降级" "Downgrade without uninstalling"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_DESC "直接以 ${VERSION} 替换当前程序文件" "Replace app files directly with ${VERSION}"
!insertmacro RK_DEF_STR RK_DOWNGRADE_OPT2_DISABLED "不支持未卸载直接降级" "Direct downgrade without uninstalling is disabled"

; --- 3. Install Directory Page ------------------------------------------------------
!insertmacro RK_DEF_STR RK_DIR_HEADER_TITLE "安装位置" "Install Location"
!insertmacro RK_DEF_STR RK_DIR_HEADER_SUB "选择 RikkaHub 程序文件的安装目录" "Choose where to install RikkaHub"
!insertmacro RK_DEF_STR RK_DIR_TOP_TEXT "" ""
!insertmacro RK_DEF_STR RK_DIR_LABEL "目标文件夹" "Destination"

; --- 4. Data Directory Page ---------------------------------------------------------
!insertmacro RK_DEF_STR RK_DATA_HEADER_TITLE "数据目录" "Data Location"
!insertmacro RK_DEF_STR RK_DATA_HEADER_SUB "存放对话记录、配置与上传文件，安装后暂不支持更改" "Stores conversations, settings, and uploads (fixed after install)"
!insertmacro RK_DEF_STR RK_DATA_DESC "" ""
!insertmacro RK_DEF_STR RK_DATA_LABEL "保存位置" "Data folder"
!insertmacro RK_DEF_STR RK_DATA_BROWSE "浏览…" "Browse…"
!insertmacro RK_DEF_STR RK_DATA_BROWSE_TITLE "选择数据目录" "Select Data Folder"
!insertmacro RK_DEF_STR RK_DATA_TIP "建议放在非系统盘（如 D 盘），路径避免特殊字符" "Prefer a non-system drive (e.g. D:) with a plain ASCII path"

; --- 5. Installing Page -------------------------------------------------------------
!insertmacro RK_DEF_STR RK_INST_HEADER_TITLE "正在安装 RikkaHub" "Installing RikkaHub"
!insertmacro RK_DEF_STR RK_INST_HEADER_SUB "正在写入文件，请稍候…" "Copying files, please wait…"
!insertmacro RK_DEF_STR RK_INST_DONE_TITLE "文件已就绪" "Files Ready"
!insertmacro RK_DEF_STR RK_INST_DONE_SUB "安装已完成，可继续下一步" "Files are in place. Continue to finish."
!insertmacro RK_DEF_STR RK_INST_ABORT_TITLE "安装未完成" "Installation Incomplete"
!insertmacro RK_DEF_STR RK_INST_ABORT_SUB "安装中断或出错，可展开详情查看日志" "Setup was interrupted or failed. View details for the log."
!insertmacro RK_DEF_STR RK_SHOW_DETAILS "查看详情" "Show details"
!insertmacro RK_DEF_STR RK_HIDE_DETAILS "收起详情" "Hide details"

; --- 6. Finish Page -----------------------------------------------------------------
!insertmacro RK_DEF_STR RK_FINISH_TITLE "安装完成" "Installation Complete"
!insertmacro RK_DEF_STR RK_FINISH_TEXT "RikkaHub ${VERSION} 已就绪" "RikkaHub ${VERSION} is ready"
!insertmacro RK_DEF_STR RK_FINISH_RUN "启动 RikkaHub" "Launch RikkaHub"
!insertmacro RK_DEF_STR RK_FINISH_DESKTOP "创建桌面快捷方式" "Create desktop shortcut"
!insertmacro RK_DEF_STR RK_FINISH_BTN "完成" "Finish"

; --- 7. Uninstaller Pages -----------------------------------------------------------
!insertmacro RK_DEF_STR RK_UNCONFIRM_TITLE "卸载 RikkaHub" "Uninstall RikkaHub"
!insertmacro RK_DEF_STR RK_UNCONFIRM_SUB "仅移除程序文件，保留对话记录与自定义数据目录" "Removes app files only; conversations and custom data stay intact"
!insertmacro RK_DEF_STR RK_UNCONFIRM_TEXT "" ""
!insertmacro RK_DEF_STR RK_UNCONFIRM_LOC "安装位置" "Install location"
!insertmacro RK_DEF_STR RK_UNCONFIRM_DEL_DATA "同时删除应用配置与本地缓存" "Also delete app config and local cache"
!insertmacro RK_DEF_STR RK_UNCONFIRM_DEL_HINT "清除 %APPDATA% 下的配置与 WebView 缓存" "Clears config and WebView cache under %APPDATA%"
!insertmacro RK_DEF_STR RK_UNINST_TITLE "正在卸载 RikkaHub" "Uninstalling RikkaHub"
!insertmacro RK_DEF_STR RK_UNINST_SUB "正在移除程序文件与快捷方式…" "Removing app files and shortcuts…"
!insertmacro RK_DEF_STR RK_UNINST_DONE_TITLE "卸载完成" "Uninstall Complete"
!insertmacro RK_DEF_STR RK_UNINST_DONE_SUB "RikkaHub 已从此电脑移除" "RikkaHub has been removed from this computer"
