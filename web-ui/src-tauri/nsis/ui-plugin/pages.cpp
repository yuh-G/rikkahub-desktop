#include "state.h"

namespace rk {

// Base chrome layout helper — full page-specific layouts added in next commit.
void LayoutOuterChrome() {
  if (!g_ui.hwndParent || !IsWindow(g_ui.hwndParent)) return;

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int H = ScaleDpi(kWinHeightDip, d);
  const int topH = ScaleDpi(kTopBarDip, d);
  const int headH = ScaleDpi(kHeaderBandDip, d);
  const int footH = ScaleDpi(kFooterBarDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);

  // Hide legacy MUI2 chrome controls (header bg/text/subtext/img, etched lines, branding)
  const int legacyIds[] = {1028, 1256, 1034, 1035, 1037, 1038, 1039, 1045, 1046};
  for (int id : legacyIds) {
    HWND ctrl = GetDlgItem(g_ui.hwndParent, id);
    if (ctrl) ShowWindow(ctrl, SW_HIDE);
  }

  // Reposition inner dialog containers (1018 = standard, 1044 = full-window hero)
  HWND h1018 = GetDlgItem(g_ui.hwndParent, 1018);
  if (h1018) {
    MoveWindow(h1018, 0, topH + headH, W, H - topH - headH - footH, FALSE);
  }
  HWND h1044 = GetDlgItem(g_ui.hwndParent, 1044);
  if (h1044) {
    MoveWindow(h1044, 0, topH, W, H - topH - footH, FALSE);
  }

  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    if (g_ui.IsHeroPage()) {
      MoveWindow(g_ui.hwndInner, 0, topH, W, H - topH - footH, TRUE);
    } else {
      MoveWindow(g_ui.hwndInner, 0, topH + headH, W, H - topH - headH - footH, TRUE);
    }
  }

  // Reposition outer footer buttons (Back=3, Next/Install/Finish=1, Cancel=2)
  HWND btnNext   = GetDlgItem(g_ui.hwndParent, 1);
  HWND btnCancel = GetDlgItem(g_ui.hwndParent, 2);
  HWND btnBack   = GetDlgItem(g_ui.hwndParent, 3);

  const int btnH = ScaleDpi(34, d);
  const int btnWNext = ScaleDpi(100, d);
  const int btnWStd  = ScaleDpi(86, d);
  const int gap = ScaleDpi(10, d);
  const int btnY = H - footH + (footH - btnH) / 2;

  int rightX = W - padX;
  bool showCancel = btnCancel && IsWindowVisible(btnCancel) &&
                    !(g_ui.page == PageKind::Finish && !IsWindowEnabled(btnCancel));
  if (btnCancel) {
    if (g_ui.page == PageKind::Finish && !IsWindowEnabled(btnCancel)) {
      ShowWindow(btnCancel, SW_HIDE);
    }
  }

  if (showCancel) {
    rightX -= btnWStd;
    MoveWindow(btnCancel, rightX, btnY, btnWStd, btnH, TRUE);
    SubclassModernButton(btnCancel, ButtonVariant::Secondary);
    rightX -= gap;
  }

  if (btnNext) {
    rightX -= btnWNext;
    MoveWindow(btnNext, rightX, btnY, btnWNext, btnH, TRUE);
    SubclassModernButton(btnNext, ButtonVariant::Primary);
    rightX -= gap;
  }

  if (btnBack) {
    bool hideBack = (g_ui.page == PageKind::Welcome || g_ui.page == PageKind::Finish ||
                     g_ui.page == PageKind::UnConfirm ||
                     ((g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles) &&
                      !IsWindowEnabled(btnBack)));
    if (hideBack && !IsWindowEnabled(btnBack)) {
      ShowWindow(btnBack, SW_HIDE);
    } else if (IsWindowVisible(btnBack)) {
      rightX -= btnWStd;
      MoveWindow(btnBack, rightX, btnY, btnWStd, btnH, TRUE);
      SubclassModernButton(btnBack, ButtonVariant::Secondary);
    }
  }

  // Topbar hit boxes (close, min, lang pill)
  const int winBtnW = ScaleDpi(40, d);
  const int winBtnH = ScaleDpi(32, d);
  const int winBtnY = (topH - winBtnH) / 2;
  const int rightPad = ScaleDpi(8, d);
  g_ui.rcCloseBtn = {W - rightPad - winBtnW, winBtnY, W - rightPad, winBtnY + winBtnH};
  g_ui.rcMinBtn   = {g_ui.rcCloseBtn.left - winBtnW, winBtnY, g_ui.rcCloseBtn.left, winBtnY + winBtnH};

  const int langW = ScaleDpi(52, d);
  const int langH = ScaleDpi(26, d);
  const int langY = (topH - langH) / 2;
  g_ui.rcLangBtn  = {g_ui.rcMinBtn.left - ScaleDpi(10, d) - langW, langY,
                     g_ui.rcMinBtn.left - ScaleDpi(10, d), langY + langH};

  InvalidateRect(g_ui.hwndParent, nullptr, FALSE);
}

void DetachInnerSubclass() {
  if (g_ui.hwndInner && g_ui.origInnerProc && IsWindow(g_ui.hwndInner)) {
    SetWindowLongPtrW(g_ui.hwndInner, GWLP_WNDPROC,
                      reinterpret_cast<LONG_PTR>(g_ui.origInnerProc));
  }
  g_ui.hwndInner = nullptr;
  g_ui.origInnerProc = nullptr;
  g_ui.editFrames.clear();
  g_ui.hasInfoBanner = false;
  g_ui.hasTipCard = false;
  g_ui.hasFieldLabel = false;
  g_ui.hasMetricsRow = false;
}

void PaintInnerPageBackground(HWND, HDC) {}
void SetupWelcomePage(HWND, HWND, HWND, HWND) {}
void SetupReinstallPage(HWND, HWND, HWND, HWND, const std::wstring&, const std::wstring&,
                        const std::wstring&, const std::wstring&) {}
void SetupDirectoryPage(HWND, HWND, HWND, HWND, HWND, HWND, HWND, const std::wstring&) {}
void SetupDataDirPage(HWND, HWND, HWND, HWND, HWND, HWND) {}
void SetupInstFilesPage(HWND, HWND, HWND, HWND, HWND, const std::wstring&, const std::wstring&, bool) {}
void SetupFinishPage(HWND, HWND, HWND, HWND, HWND, HWND) {}
void SetupUnConfirmPage(HWND, HWND, HWND, HWND, HWND, const std::wstring&) {}

}  // namespace rk
