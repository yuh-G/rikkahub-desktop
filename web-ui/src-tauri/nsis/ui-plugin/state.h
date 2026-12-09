#pragma once

#include "theme.h"
#include <string>
#include <vector>

namespace rk {

// Compact, crisp, single-column native Windows 11 installer proportions.
constexpr int kWinWidthDip    = 520;
constexpr int kWinHeightDip   = 380;
constexpr int kTopBarDip      = 40;
constexpr int kHeaderBandDip  = 74;
constexpr int kFooterBarDip   = 56;
constexpr int kPadXDip        = 32;

enum class PageKind {
  None = 0,
  Welcome,
  Reinstall,
  Directory,
  DataDir,
  InstFiles,
  Finish,
  UnConfirm,
  UnInstFiles,
};

struct EditFrameSlot {
  HWND edit = nullptr;
  RECT boxRect{};
  bool focused = false;
  bool readOnly = false;
};

struct UiState {
  HMODULE hModule = nullptr;
  ULONG_PTR gdipToken = 0;
  bool initialized = false;
  bool isUninstaller = false;

  HWND hwndParent = nullptr;
  WNDPROC origParentProc = nullptr;
  HWND hwndInner = nullptr;
  WNDPROC origInnerProc = nullptr;

  UINT dpi = 96;
  int langId = 2052;
  Palette pal{};

  // Dual permanent font sets: switching language NEVER deletes live HFONT handles.
  FontSet fontsZh{};
  FontSet fontsEn{};

  const FontSet& Fonts() const {
    return (langId == 2052) ? fontsZh : fontsEn;
  }

  // Solid brushes for WM_CTLCOLOR*
  HBRUSH hbrCanvas = nullptr;
  HBRUSH hbrSurface = nullptr;
  HBRUSH hbrSurfaceSubtle = nullptr;

  // Chrome metadata
  std::wstring versionLine;
  std::wstring langBtnText;
  int langCallbackAddr = 0;

  // Topbar interactive hit rects (parent client coords)
  RECT rcLangBtn{};
  RECT rcMinBtn{};
  RECT rcCloseBtn{};
  int topHover = 0;    // 0=none, 1=lang, 2=min, 3=close
  int topPressed = 0;
  bool trackingMouse = false;

  // Active page state
  PageKind page = PageKind::None;
  std::wstring headerTitle;
  std::wstring headerSubtitle;
  int stepIndex = 0;
  int stepTotal = 0;
  bool showLangToggle = true;

  // Inner page canvas text (rendered double-buffered with proper 1.5x line-height —
  // immune to Win32 STATIC font/erase glitches on live language toggling).
  std::wstring heroTitle;
  std::wstring heroBody;

  bool hasLeadText = false;
  RECT rcLeadText{};
  std::wstring leadText;

  bool hasFieldLabel = false;
  RECT rcFieldLabel{};
  std::wstring fieldLabelText;

  bool hasFootnote = false;
  RECT rcFootnote{};
  std::wstring footnoteText;

  std::vector<EditFrameSlot> editFrames;

  // Directory space labels
  HWND hwndSpaceReq = nullptr;
  HWND hwndSpaceAvail = nullptr;

  // InstFiles controls
  HWND hwndStatus = nullptr;
  HWND hwndProgress = nullptr;
  HWND hwndLog = nullptr;
  HWND hwndDetailsBtn = nullptr;

  void RebuildAllFonts() {
    fontsZh.Rebuild(dpi, true);
    fontsEn.Rebuild(dpi, false);
  }

  void RebuildBrushes() {
    if (hbrCanvas)        DeleteObject(hbrCanvas);
    if (hbrSurface)       DeleteObject(hbrSurface);
    if (hbrSurfaceSubtle) DeleteObject(hbrSurfaceSubtle);
    hbrCanvas        = CreateSolidBrush(pal.canvas);
    hbrSurface       = CreateSolidBrush(pal.surface);
    hbrSurfaceSubtle = CreateSolidBrush(pal.surfaceSubtle);
  }

  void Cleanup() {
    fontsZh.Destroy();
    fontsEn.Destroy();
    if (hbrCanvas)        { DeleteObject(hbrCanvas);        hbrCanvas        = nullptr; }
    if (hbrSurface)       { DeleteObject(hbrSurface);       hbrSurface       = nullptr; }
    if (hbrSurfaceSubtle) { DeleteObject(hbrSurfaceSubtle); hbrSurfaceSubtle = nullptr; }
    if (gdipToken)        { Gdiplus::GdiplusShutdown(gdipToken); gdipToken = 0; }
    initialized = false;
  }

  bool IsCenteredPage() const {
    return page == PageKind::Welcome || page == PageKind::Finish;
  }
};

extern UiState g_ui;

enum class ButtonVariant {
  Primary,
  Secondary,
  TextLink,
};

void SubclassModernButton(HWND hwnd, ButtonVariant variant);
void SubclassModernRadioRow(HWND hwnd, const std::wstring& desc, const std::wstring& badge);
void SubclassModernCheckbox(HWND hwnd, const std::wstring& subtitle, bool dangerWhenChecked);
void SubclassModernEdit(HWND hwnd, bool readOnly);
void SubclassModernProgressBar(HWND hwnd);

void LayoutOuterChrome();
void SetupWelcomePage(HWND inner, HWND title, HWND text, HWND image,
                      const std::wstring& titleStr, const std::wstring& textStr);
void SetupReinstallPage(HWND inner, HWND desc, HWND r1, HWND r2,
                        const std::wstring& descStr,
                        const std::wstring& r1Desc, const std::wstring& r2Desc,
                        const std::wstring& r1Badge, const std::wstring& r2Badge);
void SetupDirectoryPage(HWND inner, HWND text, HWND box, HWND edit, HWND browse,
                        HWND spaceReq, HWND spaceAvail,
                        const std::wstring& descStr, const std::wstring& labelStr);
void SetupDataDirPage(HWND inner, HWND desc, HWND label, HWND edit, HWND browse, HWND tip,
                      const std::wstring& descStr, const std::wstring& labelStr,
                      const std::wstring& tipStr);
void SetupInstFilesPage(HWND inner, HWND status, HWND prog, HWND detailsBtn, HWND log,
                        const std::wstring& showText, bool isUninst);
void SetupFinishPage(HWND inner, HWND title, HWND text, HWND image, HWND runChk, HWND desktopChk,
                     const std::wstring& titleStr, const std::wstring& textStr);
void SetupUnConfirmPage(HWND inner, HWND text, HWND locLabel, HWND dirEdit, HWND delChk,
                        const std::wstring& descStr, const std::wstring& locStr,
                        const std::wstring& delHint);
void PaintInnerPageBackground(HWND hwnd, HDC hdc);
void DetachInnerSubclass();

}  // namespace rk
