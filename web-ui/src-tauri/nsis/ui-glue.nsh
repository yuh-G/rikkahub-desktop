; Rikkahub modern NSIS UI glue: wires MUI2 & custom page callbacks into rikkahub_ui.dll
; and drives live Chinese <-> English switching via $RikkahubLang (initialized from $LANGUAGE)
; so language changes take effect instantaneously on every page after .onInit.

Var RikkahubLang

Function RikkahubInitLangState
  ${If} $RikkahubLang == ""
    ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
      StrCpy $RikkahubLang "zh"
    ${Else}
      StrCpy $RikkahubLang "en"
    ${EndIf}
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
  !insertmacro RK_PICK $1 RK_TAGLINE
  !insertmacro RK_PICK $2 RK_FOOTER_HINT
  !insertmacro RK_PICK $3 RK_LANG_BTN
  GetFunctionAddress $0 RikkahubToggleLanguage
  rikkahub_ui::Init /NOUNLOAD "${VERSION}" "$1" "$2" "$3" "$0" "0"
FunctionEnd

Function RikkahubOnWelcomeShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "welcome"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5

  !insertmacro RK_PICK $0 RK_WELCOME_TITLE
  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_WELCOME_TEXT
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$0"

  !insertmacro RK_PICK $0 RK_FEAT_1_TITLE
  !insertmacro RK_PICK $1 RK_FEAT_1_DESC
  !insertmacro RK_PICK $2 RK_FEAT_2_TITLE
  !insertmacro RK_PICK $3 RK_FEAT_2_DESC
  !insertmacro RK_PICK $4 RK_FEAT_3_TITLE
  !insertmacro RK_PICK $5 RK_FEAT_3_DESC

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "0" "0" "1"
  rikkahub_ui::SetupWelcome /NOUNLOAD $mui.WelcomePage $mui.WelcomePage.Title $mui.WelcomePage.Text $mui.WelcomePage.Image \
    "$0" "$1" "$2" "$3" "$4" "$5"

  Pop $5
  Pop $4
  Pop $3
  Pop $2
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
    !insertmacro RK_PICK $4 RK_SAMEVER_DESC
    SendMessage $RikkahubReinstDesc ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $4 RK_SAMEVER_OPT1_TITLE
    SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $4 RK_SAMEVER_OPT2_TITLE
    SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $0 RK_SAMEVER_OPT1_DESC
    !insertmacro RK_PICK $1 RK_SAMEVER_OPT2_DESC
    !insertmacro RK_PICK $2 RK_RECOMMENDED_BADGE
    StrCpy $3 ""
  ${ElseIf} $RikkahubReinstKind = 1
    !insertmacro RK_PICK $4 RK_UPGRADE_HEADER_TITLE
    !insertmacro RK_PICK $5 RK_UPGRADE_HEADER_SUB
    !insertmacro MUI_HEADER_TEXT "$4" "$5"
    !insertmacro RK_PICK $4 RK_UPGRADE_DESC
    SendMessage $RikkahubReinstDesc ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $4 RK_UPGRADE_OPT1_TITLE
    SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $4 RK_UPGRADE_OPT2_TITLE
    SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $0 RK_UPGRADE_OPT1_DESC
    !insertmacro RK_PICK $1 RK_UPGRADE_OPT2_DESC
    !insertmacro RK_PICK $2 RK_RECOMMENDED_BADGE
    StrCpy $3 ""
  ${Else}
    !insertmacro RK_PICK $4 RK_DOWNGRADE_HEADER_TITLE
    !insertmacro RK_PICK $5 RK_DOWNGRADE_HEADER_SUB
    !insertmacro MUI_HEADER_TEXT "$4" "$5"
    !insertmacro RK_PICK $4 RK_DOWNGRADE_DESC
    SendMessage $RikkahubReinstDesc ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $4 RK_DOWNGRADE_OPT1_TITLE
    SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$4"
    !if "${ALLOWDOWNGRADES}" == "true"
      !insertmacro RK_PICK $4 RK_DOWNGRADE_OPT2_TITLE
      !insertmacro RK_PICK $1 RK_DOWNGRADE_OPT2_DESC
    !else
      !insertmacro RK_PICK $4 RK_DOWNGRADE_OPT2_DISABLED
      !insertmacro RK_PICK $1 RK_DOWNGRADE_OPT2_DISABLED
    !endif
    SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$4"
    !insertmacro RK_PICK $0 RK_DOWNGRADE_OPT1_DESC
    !insertmacro RK_PICK $2 RK_RECOMMENDED_BADGE
    StrCpy $3 ""
  ${EndIf}

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "1" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupReinstall /NOUNLOAD $RikkahubReinstDlg $RikkahubReinstDesc \
    $RikkahubReinstR1 $RikkahubReinstR2 "$0" "$1" "$2" "$3"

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

  !insertmacro RK_PICK $0 RK_DIR_HEADER_TITLE
  !insertmacro RK_PICK $1 RK_DIR_HEADER_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $0 RK_DIR_TOP_TEXT
  SendMessage $mui.DirectoryPage.Text ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_BTN_BROWSE
  SendMessage $mui.DirectoryPage.BrowseButton ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $2 RK_DIR_LABEL

  ${If} $RikkahubHasReinstall == "1"
    StrCpy $0 "2"
  ${Else}
    StrCpy $0 "1"
  ${EndIf}

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "$0" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupDirectory /NOUNLOAD $mui.DirectoryPage $mui.DirectoryPage.Text \
    $mui.DirectoryPage.DirectoryBox $mui.DirectoryPage.Directory $mui.DirectoryPage.BrowseButton \
    $mui.DirectoryPage.SpaceRequired $mui.DirectoryPage.SpaceAvailable "$2"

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

  !insertmacro RK_PICK $0 RK_DATA_HEADER_TITLE
  !insertmacro RK_PICK $1 RK_DATA_HEADER_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $0 RK_DATA_DESC
  SendMessage $RIKKAHUB_DATA_DESC_CTL ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_DATA_LABEL
  SendMessage $RIKKAHUB_DATA_LABEL_CTL ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_DATA_BROWSE
  SendMessage $RIKKAHUB_DATA_BROWSE ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_DATA_TIP
  SendMessage $RIKKAHUB_DATA_TIP_CTL ${WM_SETTEXT} 0 "STR:$0"

  ${If} $RikkahubHasReinstall == "1"
    StrCpy $RikkahubStepTotal "4"
    StrCpy $0 "3"
  ${Else}
    StrCpy $RikkahubStepTotal "3"
    StrCpy $0 "2"
  ${EndIf}

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "$0" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupDataDir /NOUNLOAD $RIKKAHUB_DATA_DLG $RIKKAHUB_DATA_DESC_CTL \
    $RIKKAHUB_DATA_LABEL_CTL $RIKKAHUB_DATA_TEXT $RIKKAHUB_DATA_BROWSE $RIKKAHUB_DATA_TIP_CTL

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

  !insertmacro RK_PICK $0 RK_INST_HEADER_TITLE
  !insertmacro RK_PICK $1 RK_INST_HEADER_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_SHOW_DETAILS
  !insertmacro RK_PICK $3 RK_HIDE_DETAILS

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "$RikkahubStepTotal" "$RikkahubStepTotal" "0"
  rikkahub_ui::SetupInstFiles /NOUNLOAD $mui.InstFilesPage $mui.InstFilesPage.Text \
    $mui.InstFilesPage.ProgressBar $mui.InstFilesPage.ShowLogButton $mui.InstFilesPage.Log \
    "$2" "$3" "0"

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
  !insertmacro RK_PICK $0 RK_INST_DONE_TITLE
  !insertmacro RK_PICK $1 RK_INST_DONE_SUB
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
    !insertmacro RK_PICK $0 RK_INST_DONE_TITLE
    !insertmacro RK_PICK $1 RK_INST_DONE_SUB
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

  !insertmacro RK_PICK $0 RK_FINISH_TITLE
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_FINISH_TEXT
  SendMessage $mui.FinishPage.Text ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_FINISH_RUN
  SendMessage $mui.FinishPage.Run ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_FINISH_DESKTOP
  SendMessage $mui.FinishPage.ShowReadme ${WM_SETTEXT} 0 "STR:$0"

  Call RikkahubSyncNavButtons
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "0" "0" "1"
  rikkahub_ui::SetupFinish /NOUNLOAD $mui.FinishPage $mui.FinishPage.Title \
    $mui.FinishPage.Text $mui.FinishPage.Image $mui.FinishPage.Run $mui.FinishPage.ShowReadme

  Pop $0
FunctionEnd

; Live Chinese <-> English switcher triggered by the top-right language pill.
; Preserves typed paths, radio/checkbox selections, and exact wizard step state.
Function RikkahubToggleLanguage
  Push $0
  Push $1
  Push $2
  Push $3

  ${If} $RikkahubLang == "en"
    StrCpy $RikkahubLang "zh"
    StrCpy $3 "2052"
  ${Else}
    StrCpy $RikkahubLang "en"
    StrCpy $3 "1033"
  ${EndIf}

  !insertmacro RK_PICK $0 RK_TAGLINE
  !insertmacro RK_PICK $1 RK_FOOTER_HINT
  !insertmacro RK_PICK $2 RK_LANG_BTN
  rikkahub_ui::UpdateChrome /NOUNLOAD "$0" "$1" "$2" "$3"

  ${If} $RikkahubCurPage == "welcome"
    Call RikkahubOnWelcomeShow
  ${ElseIf} $RikkahubCurPage == "reinstall"
    Call RikkahubApplyReinstallUi
  ${ElseIf} $RikkahubCurPage == "directory"
    Call RikkahubOnDirectoryShow
  ${ElseIf} $RikkahubCurPage == "datadir"
    Call RikkahubOnDataDirShow
  ${ElseIf} $RikkahubCurPage == "finish"
    Call RikkahubOnFinishShow
  ${EndIf}

  rikkahub_ui::RefreshChrome /NOUNLOAD

  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; --- Uninstaller UI Glue ------------------------------------------------------------

Function un.RikkahubInitLangState
  ${If} $RikkahubLang == ""
    ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
      StrCpy $RikkahubLang "zh"
    ${Else}
      StrCpy $RikkahubLang "en"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.RikkahubGuiInit
  ${If} ${Silent}
    Return
  ${EndIf}
  Call un.RikkahubInitLangState
  !insertmacro RK_PICK $1 RK_TAGLINE
  !insertmacro RK_PICK $2 RK_UNFOOTER_HINT
  !insertmacro RK_PICK $3 RK_LANG_BTN
  GetFunctionAddress $0 un.RikkahubToggleLanguage
  rikkahub_ui::Init /NOUNLOAD "${VERSION}" "$1" "$2" "$3" "$0" "1"
FunctionEnd

Function un.RikkahubOnConfirmShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "unconfirm"
  Push $0
  Push $1

  !insertmacro RK_PICK $0 RK_UNCONFIRM_TITLE
  !insertmacro RK_PICK $1 RK_UNCONFIRM_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $0 RK_UNCONFIRM_TEXT
  SendMessage $mui.UnConfirmPage.Text ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_UNCONFIRM_LOC
  SendMessage $mui.UnConfirmPage.DirectoryText ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_UNCONFIRM_DEL_DATA
  SendMessage $DeleteAppDataCheckbox ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_BTN_UNINSTALL
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_BTN_CANCEL
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$0"
  !insertmacro RK_PICK $0 RK_UNCONFIRM_DEL_HINT

  rikkahub_ui::SetHeader /NOUNLOAD "" "" "1" "2" "1"
  rikkahub_ui::SetupUnConfirm /NOUNLOAD $mui.UnConfirmPage $mui.UnConfirmPage.Text \
    $mui.UnConfirmPage.DirectoryText $mui.UnConfirmPage.Directory \
    $DeleteAppDataCheckbox "$0"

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
  Push $3

  !insertmacro RK_PICK $0 RK_UNINST_TITLE
  !insertmacro RK_PICK $1 RK_UNINST_SUB
  !insertmacro MUI_HEADER_TEXT "$0" "$1"
  !insertmacro RK_PICK $2 RK_SHOW_DETAILS
  !insertmacro RK_PICK $3 RK_HIDE_DETAILS
  rikkahub_ui::SetHeader /NOUNLOAD "$0" "$1" "2" "2" "0"
  rikkahub_ui::SetupInstFiles /NOUNLOAD $mui.InstFilesPage $mui.InstFilesPage.Text \
    $mui.InstFilesPage.ProgressBar $mui.InstFilesPage.ShowLogButton $mui.InstFilesPage.Log \
    "$2" "$3" "1"

  Pop $3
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
  Push $3

  ${If} $RikkahubLang == "en"
    StrCpy $RikkahubLang "zh"
    StrCpy $3 "2052"
  ${Else}
    StrCpy $RikkahubLang "en"
    StrCpy $3 "1033"
  ${EndIf}

  !insertmacro RK_PICK $0 RK_TAGLINE
  !insertmacro RK_PICK $1 RK_UNFOOTER_HINT
  !insertmacro RK_PICK $2 RK_LANG_BTN
  rikkahub_ui::UpdateChrome /NOUNLOAD "$0" "$1" "$2" "$3"

  ${If} $RikkahubCurPage == "unconfirm"
    Call un.RikkahubOnConfirmShow
  ${EndIf}

  rikkahub_ui::RefreshChrome /NOUNLOAD

  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
