; Rikkahub modern NSIS UI glue: wires MUI2 & custom page callbacks into rikkahub_ui.dll
; and handles live Chinese <-> English switching without losing user input or changing step flow.

Function RikkahubGuiInit
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubStepTotal "3"
  GetFunctionAddress $0 RikkahubToggleLanguage
  rikkahub_ui::Init /NOUNLOAD "${VERSION}" "$(RK_TAGLINE)" "$(RK_FOOTER_HINT)" "$(RK_LANG_BTN)" "$0" "0"
FunctionEnd

Function RikkahubOnWelcomeShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "welcome"
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "0" "0" "1"
  rikkahub_ui::SetupWelcome /NOUNLOAD $mui.WelcomePage $mui.WelcomePage.Title $mui.WelcomePage.Text $mui.WelcomePage.Image \
    "$(RK_FEAT_1_TITLE)" "$(RK_FEAT_1_DESC)" \
    "$(RK_FEAT_2_TITLE)" "$(RK_FEAT_2_DESC)" \
    "$(RK_FEAT_3_TITLE)" "$(RK_FEAT_3_DESC)"
FunctionEnd

Function RikkahubApplyReinstallUi
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "reinstall"
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "1" "$RikkahubStepTotal" "1"

  ; Preserve $R0/$R2 (read later by PageLeaveReinstall); use $0..$3 for metadata.
  ${If} $RikkahubReinstKind = 0
    StrCpy $0 "$(RK_SAMEVER_OPT1_DESC)"
    StrCpy $1 "$(RK_SAMEVER_OPT2_DESC)"
    StrCpy $2 "$(RK_RECOMMENDED_BADGE)"
    StrCpy $3 ""
  ${ElseIf} $RikkahubReinstKind = 1
    StrCpy $0 "$(RK_UPGRADE_OPT1_DESC)"
    StrCpy $1 "$(RK_UPGRADE_OPT2_DESC)"
    StrCpy $2 "$(RK_RECOMMENDED_BADGE)"
    StrCpy $3 ""
  ${Else}
    StrCpy $0 "$(RK_DOWNGRADE_OPT1_DESC)"
    !if "${ALLOWDOWNGRADES}" == "true"
      StrCpy $1 "$(RK_DOWNGRADE_OPT2_DESC)"
    !else
      StrCpy $1 "$(RK_DOWNGRADE_OPT2_DISABLED)"
    !endif
    StrCpy $2 "$(RK_RECOMMENDED_BADGE)"
    StrCpy $3 ""
  ${EndIf}

  rikkahub_ui::SetupReinstall /NOUNLOAD $RikkahubReinstDlg $RikkahubReinstDesc \
    $RikkahubReinstR1 $RikkahubReinstR2 "$0" "$1" "$2" "$3"
FunctionEnd

Function RikkahubOnDirectoryShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "directory"
  ${If} $RikkahubHasReinstall == "1"
    StrCpy $0 "2"
  ${Else}
    StrCpy $0 "1"
  ${EndIf}
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "$0" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupDirectory /NOUNLOAD $mui.DirectoryPage $mui.DirectoryPage.Text \
    $mui.DirectoryPage.DirectoryBox $mui.DirectoryPage.Directory $mui.DirectoryPage.BrowseButton \
    $mui.DirectoryPage.SpaceRequired $mui.DirectoryPage.SpaceAvailable "$(RK_DIR_LABEL)"
FunctionEnd

Function RikkahubOnDataDirShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "datadir"
  ${If} $RikkahubHasReinstall == "1"
    StrCpy $RikkahubStepTotal "4"
    StrCpy $0 "3"
  ${Else}
    StrCpy $RikkahubStepTotal "3"
    StrCpy $0 "2"
  ${EndIf}
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "$0" "$RikkahubStepTotal" "1"
  rikkahub_ui::SetupDataDir /NOUNLOAD $RIKKAHUB_DATA_DLG $RIKKAHUB_DATA_DESC_CTL \
    $RIKKAHUB_DATA_LABEL_CTL $RIKKAHUB_DATA_TEXT $RIKKAHUB_DATA_BROWSE $RIKKAHUB_DATA_TIP_CTL
FunctionEnd

Function RikkahubOnInstFilesShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "instfiles"
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "$RikkahubStepTotal" "$RikkahubStepTotal" "0"
  rikkahub_ui::SetupInstFiles /NOUNLOAD $mui.InstFilesPage $mui.InstFilesPage.Text \
    $mui.InstFilesPage.ProgressBar $mui.InstFilesPage.ShowLogButton $mui.InstFilesPage.Log \
    "$(RK_SHOW_DETAILS)" "$(RK_HIDE_DETAILS)" "0"
FunctionEnd

Function RikkahubOnInstFilesLeave
  ${If} ${Silent}
    Return
  ${EndIf}
  rikkahub_ui::RefreshChrome /NOUNLOAD
FunctionEnd

Function RikkahubOnFinishShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "finish"
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "0" "0" "1"
  rikkahub_ui::SetupFinish /NOUNLOAD $mui.FinishPage $mui.FinishPage.Title \
    $mui.FinishPage.Text $mui.FinishPage.Image $mui.FinishPage.Run $mui.FinishPage.ShowReadme
FunctionEnd

; Live Chinese <-> English switcher triggered by the top-right language pill.
; Preserves typed paths, radio/checkbox selections, and exact wizard step state.
Function RikkahubToggleLanguage
  Push $0
  Push $1
  Push $2
  Push $3

  ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
    StrCpy $LANGUAGE ${LANG_ENGLISH}
  ${Else}
    StrCpy $LANGUAGE ${LANG_SIMPCHINESE}
  ${EndIf}

  rikkahub_ui::UpdateChrome /NOUNLOAD "$(RK_TAGLINE)" "$(RK_FOOTER_HINT)" "$(RK_LANG_BTN)" "$LANGUAGE"

  ; Refresh outer navigation buttons
  SendMessage $mui.Button.Back ${WM_SETTEXT} 0 "STR:$(^BackBtn)"
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$(^CancelBtn)"
  ${If} $RikkahubCurPage == "finish"
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$(RK_FINISH_BTN)"
  ${Else}
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$(^NextBtn)"
  ${EndIf}

  ; Refresh current page copy in-place
  ${If} $RikkahubCurPage == "welcome"
    SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(RK_WELCOME_TITLE)"
    SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(RK_WELCOME_TEXT)"
    Call RikkahubOnWelcomeShow
  ${ElseIf} $RikkahubCurPage == "reinstall"
    ${If} $RikkahubReinstKind = 0
      !insertmacro MUI_HEADER_TEXT "$(RK_SAMEVER_HEADER_TITLE)" "$(RK_SAMEVER_HEADER_SUB)"
      SendMessage $RikkahubReinstDesc ${WM_SETTEXT} 0 "STR:$(RK_SAMEVER_DESC)"
      SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$(RK_SAMEVER_OPT1_TITLE)"
      SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$(RK_SAMEVER_OPT2_TITLE)"
    ${ElseIf} $RikkahubReinstKind = 1
      !insertmacro MUI_HEADER_TEXT "$(RK_UPGRADE_HEADER_TITLE)" "$(RK_UPGRADE_HEADER_SUB)"
      SendMessage $RikkahubReinstDesc ${WM_SETTEXT} 0 "STR:$(RK_UPGRADE_DESC)"
      SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$(RK_UPGRADE_OPT1_TITLE)"
      SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$(RK_UPGRADE_OPT2_TITLE)"
    ${Else}
      !insertmacro MUI_HEADER_TEXT "$(RK_DOWNGRADE_HEADER_TITLE)" "$(RK_DOWNGRADE_HEADER_SUB)"
      SendMessage $RikkahubReinstDesc ${WM_SETTEXT} 0 "STR:$(RK_DOWNGRADE_DESC)"
      SendMessage $RikkahubReinstR1 ${WM_SETTEXT} 0 "STR:$(RK_DOWNGRADE_OPT1_TITLE)"
      !if "${ALLOWDOWNGRADES}" == "true"
        SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$(RK_DOWNGRADE_OPT2_TITLE)"
      !else
        SendMessage $RikkahubReinstR2 ${WM_SETTEXT} 0 "STR:$(RK_DOWNGRADE_OPT2_DISABLED)"
      !endif
    ${EndIf}
    Call RikkahubApplyReinstallUi
  ${ElseIf} $RikkahubCurPage == "directory"
    !insertmacro MUI_HEADER_TEXT "$(RK_DIR_HEADER_TITLE)" "$(RK_DIR_HEADER_SUB)"
    SendMessage $mui.DirectoryPage.Text ${WM_SETTEXT} 0 "STR:$(RK_DIR_TOP_TEXT)"
    SendMessage $mui.DirectoryPage.BrowseButton ${WM_SETTEXT} 0 "STR:$(^BrowseBtn)"
    Call RikkahubOnDirectoryShow
  ${ElseIf} $RikkahubCurPage == "datadir"
    !insertmacro MUI_HEADER_TEXT "$(RK_DATA_HEADER_TITLE)" "$(RK_DATA_HEADER_SUB)"
    SendMessage $RIKKAHUB_DATA_DESC_CTL ${WM_SETTEXT} 0 "STR:$(RK_DATA_DESC)"
    SendMessage $RIKKAHUB_DATA_LABEL_CTL ${WM_SETTEXT} 0 "STR:$(RK_DATA_LABEL)"
    SendMessage $RIKKAHUB_DATA_BROWSE ${WM_SETTEXT} 0 "STR:$(RK_DATA_BROWSE)"
    SendMessage $RIKKAHUB_DATA_TIP_CTL ${WM_SETTEXT} 0 "STR:$(RK_DATA_TIP)"
    Call RikkahubOnDataDirShow
  ${ElseIf} $RikkahubCurPage == "finish"
    SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(RK_FINISH_TITLE)"
    SendMessage $mui.FinishPage.Text ${WM_SETTEXT} 0 "STR:$(RK_FINISH_TEXT)"
    SendMessage $mui.FinishPage.Run ${WM_SETTEXT} 0 "STR:$(RK_FINISH_RUN)"
    SendMessage $mui.FinishPage.ShowReadme ${WM_SETTEXT} 0 "STR:$(RK_FINISH_DESKTOP)"
    Call RikkahubOnFinishShow
  ${EndIf}

  rikkahub_ui::RefreshChrome /NOUNLOAD

  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; --- Uninstaller UI Glue ------------------------------------------------------------

Function un.RikkahubGuiInit
  ${If} ${Silent}
    Return
  ${EndIf}
  GetFunctionAddress $0 un.RikkahubToggleLanguage
  rikkahub_ui::Init /NOUNLOAD "${VERSION}" "$(RK_TAGLINE)" "$(RK_UNFOOTER_HINT)" "$(RK_LANG_BTN)" "$0" "1"
FunctionEnd

Function un.RikkahubOnConfirmShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "unconfirm"
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "1" "2" "1"
  rikkahub_ui::SetupUnConfirm /NOUNLOAD $mui.UnConfirmPage $mui.UnConfirmPage.Text \
    $mui.UnConfirmPage.DirectoryText $mui.UnConfirmPage.Directory \
    $DeleteAppDataCheckbox "$(RK_UNCONFIRM_DEL_HINT)"
FunctionEnd

Function un.RikkahubOnInstFilesShow
  ${If} ${Silent}
    Return
  ${EndIf}
  StrCpy $RikkahubCurPage "uninstfiles"
  rikkahub_ui::SetHeader /NOUNLOAD "" "" "2" "2" "0"
  rikkahub_ui::SetupInstFiles /NOUNLOAD $mui.InstFilesPage $mui.InstFilesPage.Text \
    $mui.InstFilesPage.ProgressBar $mui.InstFilesPage.ShowLogButton $mui.InstFilesPage.Log \
    "$(RK_SHOW_DETAILS)" "$(RK_HIDE_DETAILS)" "1"
FunctionEnd

Function un.RikkahubOnInstFilesLeave
  ${If} ${Silent}
    Return
  ${EndIf}
  rikkahub_ui::RefreshChrome /NOUNLOAD
FunctionEnd

Function un.RikkahubToggleLanguage
  ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
    StrCpy $LANGUAGE ${LANG_ENGLISH}
  ${Else}
    StrCpy $LANGUAGE ${LANG_SIMPCHINESE}
  ${EndIf}

  rikkahub_ui::UpdateChrome /NOUNLOAD "$(RK_TAGLINE)" "$(RK_UNFOOTER_HINT)" "$(RK_LANG_BTN)" "$LANGUAGE"
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$(^UninstallBtn)"
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$(^CancelBtn)"

  ${If} $RikkahubCurPage == "unconfirm"
    !insertmacro MUI_HEADER_TEXT "$(RK_UNCONFIRM_TITLE)" "$(RK_UNCONFIRM_SUB)"
    SendMessage $mui.UnConfirmPage.Text ${WM_SETTEXT} 0 "STR:$(RK_UNCONFIRM_TEXT)"
    SendMessage $mui.UnConfirmPage.DirectoryText ${WM_SETTEXT} 0 "STR:$(RK_UNCONFIRM_LOC)"
    SendMessage $DeleteAppDataCheckbox ${WM_SETTEXT} 0 "STR:$(RK_UNCONFIRM_DEL_DATA)"
    Call un.RikkahubOnConfirmShow
  ${EndIf}

  rikkahub_ui::RefreshChrome /NOUNLOAD
FunctionEnd
