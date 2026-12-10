; Rikkahub modern NSIS UI glue: wires MUI2 & custom page callbacks into rikkahub_ui.dll,
; auto-detects Windows system UI language (Chinese vs English), and drives flicker-free
; live Chinese <-> English crossfade switching via $RikkahubLang.

; Called inside .onInit BEFORE NSIS locks its active LangString table so both custom UI
; and built-in NSIS dialogs strictly follow the Windows system UI language:
; any Chinese locale (zh-CN/zh-TW/zh-HK/zh-SG) -> Simplified Chinese, all others -> English.
Function RikkahubDetectSystemLang
  Push $0
  rikkahub_ui::GetSystemLang /NOUNLOAD
  Pop $0
  ${If} $0 == "zh"
    StrCpy $LANGUAGE ${LANG_SIMPCHINESE}
    StrCpy $RikkahubLang "zh"
  ${Else}
    StrCpy $LANGUAGE ${LANG_ENGLISH}
    StrCpy $RikkahubLang "en"
  ${EndIf}
  Pop $0
FunctionEnd

Function RikkahubInitLangState
  ${If} $RikkahubLang == ""
    Call RikkahubDetectSystemLang
  ${EndIf}
FunctionEnd

Function RikkahubSyncNavButtons
  Push $0
  !insertmacro RK_PICK $0 RK_BTN_BACK
  SendMessage $mui.Button.Back ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_BTN_CANCEL
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$0"
  ${If} $RikkahubCurPage == "finish"
    !insertmacro RK_PICK $0 RK_FINISH_BTN
  ${ElseIf} $RikkahubCurPage == "inapp_unconfirm"
    !insertmacro RK_PICK $0 RK_BTN_UNINSTALL
  ${ElseIf} $RikkahubCurPage == "instfiles"
  ${AndIf} $RikkahubUninstallMode = 1
    !insertmacro RK_PICK $0 RK_BTN_CLOSE
  ${Else}
    !insertmacro RK_PICK $0 RK_BTN_NEXT
  ${EndIf}
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$0"
  Pop $0
FunctionEnd

Function RikkahubGuiInit
  ${If} ${Silent}
    Return
  ${EndIf}
  Call RikkahubInitLangState
  StrCpy $RikkahubStepTotal "3"
  !insertmacro RK_PICK $1 RK_VERSION_LINE
  !insertmacro RK_PICK $2 RK_LANG_BTN
  GetFunctionAddress $0 RikkahubToggleLanguage
  rikkahub_ui::Init /NOUNLOAD "$1" "$2" "$0" "0"
FunctionEnd

Function RikkahubOnWelcomeShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "welcome"
  Push $0
  Push $1

  !insertmacro RK_PICK $0 RK_WELCOME_TITLE
  !insertmacro RK_PICK $1 RK_WELCOME_TEXT

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "0" "0" "1"
  rikkahub_ui::SetupWelcome /NOUNLOAD $mui.WelcomePage $mui.WelcomePage.Title \
    $mui.WelcomePage.Text $mui.WelcomePage.Image "$0" "$1"

  Pop $1
  Pop $0
FunctionEnd

Function RikkahubApplyReinstallUi
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "reinstall"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5

  ; Preserve $R0/$R2 (read later by PageLeaveReinstall).
  ${If} $RikkahubReinstKind = 0
    !insertmacro RK_PICK $4 RK_SAMEVER_HEADER_TITLE
    !insertmacro RK_PICK $5 RK_SAMEVER_HEADER_SUB
    !insertmacro MUI_HEADER_TEXT "$4" "$5"
    !insertmacro RK_PICK $3 RK_SAMEVER_OPT1_TITLE
    SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$3"
    !insertmacro RK_PICK $3 RK_SAMEVER_OPT2_TITLE
    SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$3"
    !insertmacro RK_PICK $0 RK_SAMEVER_OPT1_DESC
    !insertmacro RK_PICK $1 RK_SAMEVER_OPT2_DESC
    !insertmacro RK_PICK $2 RK_RECOMMENDED_BADGE
    !insertmacro RK_PICK $3 RK_SAMEVER_DESC
  ${ElseIf} $RikkahubReinstKind = 1
    !insertmacro RK_PICK $4 RK_UPGRADE_HEADER_TITLE
    !insertmacro RK_PICK $5 RK_UPGRADE_HEADER_SUB
    !insertmacro MUI_HEADER_TEXT "$4" "$5"
    !insertmacro RK_PICK $3 RK_UPGRADE_OPT1_TITLE
    SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$3"
    !insertmacro RK_PICK $3 RK_UPGRADE_OPT2_TITLE
    SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$3"
    !insertmacro RK_PICK $0 RK_UPGRADE_OPT1_DESC
    !insertmacro RK_PICK $1 RK_UPGRADE_OPT2_DESC
    !insertmacro RK_PICK $2 RK_RECOMMENDED_BADGE
    !insertmacro RK_PICK $3 RK_UPGRADE_DESC
  ${Else}
    !insertmacro RK_PICK $4 RK_DOWNGRADE_HEADER_TITLE
    !insertmacro RK_PICK $5 RK_DOWNGRADE_HEADER_SUB
    !insertmacro MUI_HEADER_TEXT "$4" "$5"
    !insertmacro RK_PICK $3 RK_DOWNGRADE_OPT1_TITLE
    SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$3"
    !if "${ALLOWDOWNGRADES}" == "true"
      !insertmacro RK_PICK $3 RK_DOWNGRADE_OPT2_TITLE
      !insertmacro RK_PICK $1 RK_DOWNGRADE_OPT2_DESC
    !else
      !insertmacro RK_PICK $3 RK_DOWNGRADE_OPT2_DISABLED
      !insertmacro RK_PICK $1 RK_DOWNGRADE_OPT2_DISABLED
    !endif
    SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$3"
    !insertmacro RK_PICK $0 RK_DOWNGRADE_OPT1_DESC
    !insertmacro RK_PICK $2 RK_RECOMMENDED_BADGE
    !insertmacro RK_PICK $3 RK_DOWNGRADE_DESC
  ${EndIf}

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "$4" "$5" "1" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupReinstall /NOUNLOAD $RikkahubReinstDlg $RikkahubReinstDesc \
    $RikkahubReinstR1 $RikkahubReinstR2 "$3" "$0" "$1" "$2" ""

  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubOnDirectoryShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "directory"
  Push $0
  Push $1
  Push $2
  Push $3

  !insertmacro RK_PICK $0 RK_DIR_HEADER_TITLE
  !insertmacro RK_PICK $1 RK_DIR_HEADER_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_DIR_TOP_TEXT
  !insertmacro RK_PICK $3 RK_DIR_LABEL

  Push $0
  !insertmacro RK_PICK $0 RK_BTN_BROWSE
  SendMessage $mui.DirectoryPage.BrowseButton ${WM_SETTEXT} 0 "STR:$0"
  Pop $0

  Push $4
  ${If} $RikkahubHasReinstall == "1"
    StrCpy $4 "2"
  ${Else}
    StrCpy $4 "1"
  ${EndIf}

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "$4" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupDirectory /NOUNLOAD $mui.DirectoryPage $mui.DirectoryPage.Text \
    $mui.DirectoryPage.DirectoryBox $mui.DirectoryPage.Directory $mui.DirectoryPage.BrowseButton \
    $mui.DirectoryPage.SpaceRequired $mui.DirectoryPage.SpaceAvailable "$2" "$3"

  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubOnDataDirShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "datadir"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5

  !insertmacro RK_PICK $0 RK_DATA_HEADER_TITLE
  !insertmacro RK_PICK $1 RK_DATA_HEADER_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_DATA_DESC
  !insertmacro RK_PICK $3 RK_DATA_LABEL
  !insertmacro RK_PICK $4 RK_DATA_TIP

  !insertmacro RK_PICK $5 RK_DATA_BROWSE
  SendMessage $RIKKAHUB_DATA_BROWSE ${WM_SETTEXT} 0 "STR:$5"

  ${If} $RikkahubHasReinstall == "1"
    StrCpy $RikkahubStepTotal "4"
    StrCpy $5 "3"
  ${Else}
    StrCpy $RikkahubStepTotal "3"
    StrCpy $5 "2"
  ${EndIf}

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "$5" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupDataDir /NOUNLOAD $RIKKAHUB_DATA_DLG $RIKKAHUB_DATA_DESC_CTL \
    $RIKKAHUB_DATA_LABEL_CTL $RIKKAHUB_DATA_TEXT $RIKKAHUB_DATA_BROWSE $RIKKAHUB_DATA_TIP_CTL \
    "$2" "$3" "$4"

  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubApplyInAppUnConfirmUi
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "inapp_unconfirm"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4

  !insertmacro RK_PICK $0 RK_UNCONFIRM_TITLE
  !insertmacro RK_PICK $1 RK_UNCONFIRM_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_UNCONFIRM_TEXT
  !insertmacro RK_PICK $3 RK_UNCONFIRM_LOC
  !insertmacro RK_PICK $4 RK_UNCONFIRM_DEL_HINT

  Push $0
  !insertmacro RK_PICK $0 RK_UNCONFIRM_DEL_DATA
  SendMessage $RikkahubInAppUnChk ${WM_SETTEXT} 0 "STR:$0"
  Pop $0

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "2" "3" "1"
  rikkahub_ui::SetupUnConfirm /NOUNLOAD $RikkahubInAppUnDlg 0 \
    0 $RikkahubInAppUnEdit $RikkahubInAppUnChk "$2" "$3" "$4"

  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubRunInAppUninstall
  Push $0
  Push $1
  Push $4

  !insertmacro RK_PICK $0 RK_UNINST_SUB
  DetailPrint "$0"
  rikkahub_ui::SetProgressHint /NOUNLOAD "25"

  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  ${IfThen} $4 == "" ${|} StrCpy $4 "$INSTDIR" ${|}
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "UninstallString"

  ${If} $1 != ""
    StrCpy $1 '$1 /S _?=$4'
    rikkahub_ui::RunSilentExec /NOUNLOAD '$1'
    Pop $0
    ${If} $0 == "-1"
      ClearErrors
      ExecWait '$1' $0
      ${IfThen} ${Errors} ${|} StrCpy $0 2 ${|}
    ${EndIf}
    ${If} $0 <> 0
    ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      Pop $4
      Pop $1
      Pop $0
      Abort "$(unableToUninstall)"
    ${EndIf}
  ${EndIf}

  rikkahub_ui::SetProgressHint /NOUNLOAD "85"

  ; Respect the "Also delete app config and local cache" checkbox from PageInAppUnConfirm
  ${If} $RikkahubInAppDelState = 1
    !insertmacro RK_PICK $0 RK_UNCONFIRM_DEL_HINT
    DetailPrint "$0"
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  rikkahub_ui::SetProgressHint /NOUNLOAD "100"
  !insertmacro RK_PICK $0 RK_UNINST_DONE_SUB
  DetailPrint "$0"
  Call RikkahubOnInstallDoneUi

  Pop $4
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubOnInstFilesShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "instfiles"
  Push $0
  Push $1
  Push $2
  Push $3

  ${If} $RikkahubUninstallMode = 1
    !insertmacro RK_PICK $0 RK_UNINST_TITLE
    !insertmacro RK_PICK $1 RK_UNINST_SUB
    StrCpy $3 "1"
  ${Else}
    !insertmacro RK_PICK $0 RK_INST_HEADER_TITLE
    !insertmacro RK_PICK $1 RK_INST_HEADER_SUB
    StrCpy $3 "0"
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_SHOW_DETAILS

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "$RikkahubStepTotal" "$RikkahubStepTotal" "0"
  rikkahub_ui::SetupInstFiles /NOUNLOAD $mui.InstFilesPage $mui.InstFilesPage.Text \
    $mui.InstFilesPage.ProgressBar $mui.InstFilesPage.ShowLogButton $mui.InstFilesPage.Log \
    "$2" "$3"

  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubOnInstallDoneUi
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    Return
  ${EndIf}
  Push $0
  Push $1
  ${If} $RikkahubUninstallMode = 1
    !insertmacro RK_PICK $0 RK_UNINST_DONE_TITLE
    !insertmacro RK_PICK $1 RK_UNINST_DONE_SUB
  ${Else}
    !insertmacro RK_PICK $0 RK_INST_DONE_TITLE
    !insertmacro RK_PICK $1 RK_INST_DONE_SUB
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "$RikkahubStepTotal" "$RikkahubStepTotal" "0"
  Call RikkahubSyncNavButtons
  rikkahub_ui::RefreshChrome /NOUNLOAD
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubOnInstFilesLeave
  ${If} ${Silent}
    Return
  ${EndIf}
  Push $0
  Push $1
  IfAbort rk_inst_abort
    ${If} $RikkahubUninstallMode = 1
      !insertmacro RK_PICK $0 RK_UNINST_DONE_TITLE
      !insertmacro RK_PICK $1 RK_UNINST_DONE_SUB
    ${Else}
      !insertmacro RK_PICK $0 RK_INST_DONE_TITLE
      !insertmacro RK_PICK $1 RK_INST_DONE_SUB
    ${EndIf}
    Goto rk_inst_done
  rk_inst_abort:
    !insertmacro RK_PICK $0 RK_INST_ABORT_TITLE
    !insertmacro RK_PICK $1 RK_INST_ABORT_SUB
  rk_inst_done:
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "$RikkahubStepTotal" "$RikkahubStepTotal" "0"
  Call RikkahubSyncNavButtons
  rikkahub_ui::RefreshChrome /NOUNLOAD
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubOnFinishShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "finish"
  Push $0
  Push $1
  Push $2

  !insertmacro RK_PICK $0 RK_FINISH_TITLE
  !insertmacro RK_PICK $1 RK_FINISH_TEXT
  !insertmacro RK_PICK $2 RK_FINISH_RUN
  SendMessage $mui.FinishPage.Run ${WM_SETTEXT} 0 "STR:$2"
  !insertmacro RK_PICK $2 RK_FINISH_DESKTOP
  SendMessage $mui.FinishPage.ShowReadme ${WM_SETTEXT} 0 "STR:$2"

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "0" "0" "1"
  rikkahub_ui::SetupFinish /NOUNLOAD $mui.FinishPage $mui.FinishPage.Title \
    $mui.FinishPage.Text $mui.FinishPage.Image $mui.FinishPage.Run $mui.FinishPage.ShowReadme \
    "$0" "$1"

  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function RikkahubToggleLanguage
  Push $0
  Push $1
  Push $2

  ; Batch all text & chrome updates behind a single 175ms Direct2D crossfade (zero flicker)
  rikkahub_ui::BeginTransition /NOUNLOAD "fade"

  ${If} $RikkahubLang == "en"
    StrCpy $RikkahubLang "zh"
    StrCpy $2 "2052"
  ${Else}
    StrCpy $RikkahubLang "en"
    StrCpy $2 "1033"
  ${EndIf}

  !insertmacro RK_PICK $0 RK_VERSION_LINE
  !insertmacro RK_PICK $1 RK_LANG_BTN
  rikkahub_ui::UpdateChrome /NOUNLOAD "$0" "$1" "$2"

  ${If} $RikkahubCurPage == "welcome"
    Call RikkahubOnWelcomeShow
  ${ElseIf} $RikkahubCurPage == "reinstall"
    Call RikkahubApplyReinstallUi
  ${ElseIf} $RikkahubCurPage == "inapp_unconfirm"
    Call RikkahubApplyInAppUnConfirmUi
  ${ElseIf} $RikkahubCurPage == "directory"
    Call RikkahubOnDirectoryShow
  ${ElseIf} $RikkahubCurPage == "datadir"
    Call RikkahubOnDataDirShow
  ${ElseIf} $RikkahubCurPage == "finish"
    Call RikkahubOnFinishShow
  ${EndIf}

  rikkahub_ui::EndTransition /NOUNLOAD

  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; --- Uninstaller UI Glue ------------------------------------------------------------

Function un.RikkahubDetectSystemLang
  Push $0
  rikkahub_ui::GetSystemLang /NOUNLOAD
  Pop $0
  ${If} $0 == "zh"
    StrCpy $LANGUAGE ${LANG_SIMPCHINESE}
    StrCpy $RikkahubLang "zh"
  ${Else}
    StrCpy $LANGUAGE ${LANG_ENGLISH}
    StrCpy $RikkahubLang "en"
  ${EndIf}
  Pop $0
FunctionEnd

Function un.RikkahubInitLangState
  ${If} $RikkahubLang == ""
    Call un.RikkahubDetectSystemLang
  ${EndIf}
FunctionEnd

Function un.RikkahubGuiInit
  ${If} ${Silent}
    Return
  ${EndIf}
  Call un.RikkahubInitLangState
  !insertmacro RK_PICK $1 RK_VERSION_LINE
  !insertmacro RK_PICK $2 RK_LANG_BTN
  GetFunctionAddress $0 un.RikkahubToggleLanguage
  rikkahub_ui::Init /NOUNLOAD "$1" "$2" "$0" "1"
FunctionEnd

Function un.RikkahubOnConfirmShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "unconfirm"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4

  !insertmacro RK_PICK $0 RK_UNCONFIRM_TITLE
  !insertmacro RK_PICK $1 RK_UNCONFIRM_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_UNCONFIRM_TEXT
  !insertmacro RK_PICK $3 RK_UNCONFIRM_LOC
  !insertmacro RK_PICK $4 RK_UNCONFIRM_DEL_HINT

  Push $0
  !insertmacro RK_PICK $0 RK_UNCONFIRM_DEL_DATA
  SendMessage $DeleteAppDataCheckbox ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_BTN_UNINSTALL
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_BTN_CANCEL
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$0"
  Pop $0

  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "1" "2" "1"
  rikkahub_ui::SetupUnConfirm /NOUNLOAD $mui.UnConfirmPage $mui.UnConfirmPage.Text \
    $mui.UnConfirmPage.DirectoryText $mui.UnConfirmPage.Directory \
    $DeleteAppDataCheckbox "$2" "$3" "$4"

  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function un.RikkahubOnInstFilesShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "uninstfiles"
  Push $0
  Push $1
  Push $2

  !insertmacro RK_PICK $0 RK_UNINST_TITLE
  !insertmacro RK_PICK $1 RK_UNINST_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_SHOW_DETAILS
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "2" "2" "0"
  rikkahub_ui::SetupInstFiles /NOUNLOAD $mui.InstFilesPage $mui.InstFilesPage.Text \
    $mui.InstFilesPage.ProgressBar $mui.InstFilesPage.ShowLogButton $mui.InstFilesPage.Log \
    "$2" "1"

  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function un.RikkahubOnUninstallDoneUi
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Return
  ${EndIf}
  Push $0
  Push $1
  !insertmacro RK_PICK $0 RK_UNINST_DONE_TITLE
  !insertmacro RK_PICK $1 RK_UNINST_DONE_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "2" "2" "0"
  !insertmacro RK_PICK $0 RK_BTN_CLOSE
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$0"
  rikkahub_ui::RefreshChrome /NOUNLOAD
  Pop $1
  Pop $0
FunctionEnd

Function un.RikkahubOnInstFilesLeave
  ${If} ${Silent}
    Return
  ${EndIf}
  Push $0
  Push $1
  !insertmacro RK_PICK $0 RK_UNINST_DONE_TITLE
  !insertmacro RK_PICK $1 RK_UNINST_DONE_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "2" "2" "0"
  !insertmacro RK_PICK $0 RK_BTN_CLOSE
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$0"
  rikkahub_ui::RefreshChrome /NOUNLOAD
  Pop $1
  Pop $0
FunctionEnd

Function un.RikkahubToggleLanguage
  Push $0
  Push $1
  Push $2

  rikkahub_ui::BeginTransition /NOUNLOAD "fade"

  ${If} $RikkahubLang == "en"
    StrCpy $RikkahubLang "zh"
    StrCpy $2 "2052"
  ${Else}
    StrCpy $RikkahubLang "en"
    StrCpy $2 "1033"
  ${EndIf}

  !insertmacro RK_PICK $0 RK_VERSION_LINE
  !insertmacro RK_PICK $1 RK_LANG_BTN
  rikkahub_ui::UpdateChrome /NOUNLOAD "$0" "$1" "$2"

  ${If} $RikkahubCurPage == "unconfirm"
    Call un.RikkahubOnConfirmShow
  ${EndIf}

  rikkahub_ui::EndTransition /NOUNLOAD

  Pop $2
  Pop $1
  Pop $0
FunctionEnd
