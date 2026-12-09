#pragma once

#include "theme.h"
#include <string>
#include <vector>

namespace rk {

// Logical DIP window geometry (640 x 440 balanced modern proportion)
constexpr int kWinWidthDip     = 640;
constexpr int kWinHeightDip    = 444;
constexpr int kTopBarDip       = 44;
constexpr int kHeaderBandDip   = 70;
constexpr int kFooterBarDip    = 62;
constexpr int kBrandPaneDip    = 216;
constexpr int kContentPadXDip  = 28;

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

struct FeatureItem {
  std::wstring title;
  std::wstring desc;
};

struct EditFrameSlot {
  HWND edit = nullptr;
  RECT boxRect{};      // In inner dialog client coordinates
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
  FontSet fonts{};

  // Cached solid brushes for WM_CTLCOLOR*
  HBRUSH hbrCanvas = nullptr;
  HBRUSH hbrSurface = nullptr;
  HBRUSH hbrSurfaceSubtle = nullptr;
  HBRUSH hbrFooter = nullptr;
  HBRUSH hbrInfo = nullptr;

  // Chrome metadata
  std::wstring version;
  std::wstring tagline;
  std::wstring footerHint;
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
  int stepIndex = 0;   // 1-based; 0 = hide stepper
  int stepTotal = 0;
  bool showLangToggle = true;

  // Welcome features
  FeatureItem features[3];

  // Inner page card/callout painting geometry (inner dialog client coords)
  bool hasInfoBanner = false;
  RECT rcInfoBanner{};
  std::wstring infoBannerText;

  bool hasTipCard = false;
  RECT rcTipCard{};
  std::wstring tipCardText;

  bool hasFieldLabel = false;
  RECT rcFieldLabel{};
  std::wstring fieldLabelText;

  bool hasMetricsRow = false;
  RECT rcMetricsRow{};
  HWND hwndSpaceReq = nullptr;
  HWND hwndSpaceAvail = nullptr;

  std::vector<EditFrameSlot> editFrames;

  // InstFiles state
  HWND hwndProgress = nullptr;
  HWND hwndLog = nullptr;
  HWND hwndDetailsBtn = nullptr;
  bool detailsExpanded = false;
  std::wstring showDetailsText;
  std::wstring hideDetailsText;

  void RebuildBrushes() {
    if (hbrCanvas)        DeleteObject(hbrCanvas);
    if (hbrSurface)       DeleteObject(hbrSurface);
    if (hbrSurfaceSubtle) DeleteObject(hbrSurfaceSubtle);
    if (hbrFooter)        DeleteObject(hbrFooter);
    if (hbrInfo)          DeleteObject(hbrInfo);
    hbrCanvas        = CreateSolidBrush(pal.canvas);
    hbrSurface       = CreateSolidBrush(pal.surface);
    hbrSurfaceSubtle = CreateSolidBrush(pal.surfaceSubtle);
    hbrFooter        = CreateSolidBrush(pal.footerBg);
    hbrInfo          = CreateSolidBrush(pal.infoBg);
  }

  void Cleanup() {
    fonts.Destroy();
    if (hbrCanvas)        { DeleteObject(hbrCanvas);        hbrCanvas        = nullptr; }
    if (hbrSurface)       { DeleteObject(hbrSurface);       hbrSurface       = nullptr; }
    if (hbrSurfaceSubtle) { DeleteObject(hbrSurfaceSubtle); hbrSurfaceSubtle = nullptr; }
    if (hbrFooter)        { DeleteObject(hbrFooter);        hbrFooter        = nullptr; }
    if (hbrInfo)          { DeleteObject(hbrInfo);          hbrInfo          = nullptr; }
    if (gdipToken)        { Gdiplus::GdiplusShutdown(gdipToken); gdipToken = 0; }
    initialized = false;
  }

  bool IsHeroPage() const {
    return page == PageKind::Welcome || page == PageKind::Finish;
  }
};

extern UiState g_ui;

// Controls API (controls.cpp)
enum class ButtonVariant {
  Primary,
  Secondary,
  Ghost,
};

void SubclassModernButton(HWND hwnd, ButtonVariant variant);
void SubclassModernRadioCard(HWND hwnd, const std::wstring& desc, const std::wstring& badge);
void SubclassModernCheckboxCard(HWND hwnd, const std::wstring& subtitle, bool dangerWhenChecked);
void SubclassModernEdit(HWND hwnd, bool readOnly);
void SubclassModernProgressBar(HWND hwnd);
void UpdateRadioCardMeta(HWND hwnd, const std::wstring& desc, const std::wstring& badge);
void UpdateCheckboxCardMeta(HWND hwnd, const std::wstring& subtitle);

// Page setup API (pages.cpp)
void LayoutOuterChrome();
void SetupWelcomePage(HWND inner, HWND title, HWND text, HWND image);
void SetupReinstallPage(HWND inner, HWND desc, HWND r1, HWND r2,
                        const std::wstring& r1Desc, const std::wstring& r2Desc,
                        const std::wstring& r1Badge, const std::wstring& r2Badge);
void SetupDirectoryPage(HWND inner, HWND text, HWND box, HWND edit, HWND browse,
                        HWND spaceReq, HWND spaceAvail, const std::wstring& labelText);
void SetupDataDirPage(HWND inner, HWND desc, HWND label, HWND edit, HWND browse, HWND tip);
void SetupInstFilesPage(HWND inner, HWND status, HWND prog, HWND detailsBtn, HWND log,
                        const std::wstring& showText, const std::wstring& hideText, bool isUninst);
void SetupFinishPage(HWND inner, HWND title, HWND text, HWND image, HWND runChk, HWND desktopChk);
void SetupUnConfirmPage(HWND inner, HWND text, HWND locLabel, HWND dirEdit, HWND delChk,
                        const std::wstring& delHint);
void PaintInnerPageBackground(HWND hwnd, HDC hdc);
void DetachInnerSubclass();

}  // namespace rk
