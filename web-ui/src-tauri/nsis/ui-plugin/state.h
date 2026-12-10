#pragma once

#include "d2d_engine.h"
#include <string>
#include <vector>

namespace rk {

// Refined, compact Apple/Linear desktop installer proportions (logical DIPs).
// Single unified stage rect (480 x 244) shared across ALL 7 pages for seamless transitions.
constexpr float kWinWidthDip    = 480.0f;
constexpr float kWinHeightDip   = 332.0f;
constexpr float kTopBarDip      = 36.0f;
constexpr float kFooterBarDip   = 52.0f;
constexpr float kStageHeightDip = kWinHeightDip - kTopBarDip - kFooterBarDip;  // 244.0
constexpr float kPadXDip        = 28.0f;
constexpr float kContentWDip    = kWinWidthDip - kPadXDip * 2.0f;               // 424.0

constexpr UINT kMsgHideParentAfterHandoff = WM_APP + 77;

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

enum class WidgetKind {
  ButtonPrimary,
  ButtonSecondary,
  TextLink,
  RadioRow,
  Checkbox,
};

struct CanvasWidget {
  int id = 0;
  WidgetKind kind = WidgetKind::ButtonSecondary;
  HWND nativeHwnd = nullptr;
  D2D1_RECT_F rect{};
  std::wstring title;       // Empty -> read live from nativeHwnd
  std::wstring desc;
  std::wstring badge;
  bool dangerWhenChecked = false;
  bool visible = true;

  // Smooth interactive animation state (0..1)
  bool hovered = false;
  bool pressed = false;
  bool focused = false;
  float hoverT = 0.0f;
  float pressT = 0.0f;
};

struct EditFrameSlot {
  HWND edit = nullptr;
  D2D1_RECT_F boxDip{};
  RECT editRectPx{};
  POINT textOffsetPx{};
  bool focused = false;
  bool readOnly = false;
};

struct TransitionState {
  bool active = false;
  int dir = 0;  // +1 next (slide from right), -1 back (slide from left), 0 pure crossfade
  double startMs = 0.0;
  double durationMs = 240.0;
  double curMs = 0.0;
  ID2D1Bitmap* bmpFrom = nullptr;
  ID2D1Bitmap* bmpTo = nullptr;

  float Progress() const {
    if (durationMs <= 0.1) return 1.0f;
    return Clamp01(static_cast<float>((curMs - startMs) / durationMs));
  }

  void Stop() {
    active = false;
    dir = 0;
    if (bmpFrom) { bmpFrom->Release(); bmpFrom = nullptr; }
    if (bmpTo)   { bmpTo->Release();   bmpTo = nullptr; }
  }
};

struct UiState {
  HMODULE hModule = nullptr;
  bool initialized = false;
  bool isUninstaller = false;

  HWND hwndParent = nullptr;
  WNDPROC origParentProc = nullptr;
  HWND hwndInner = nullptr;
  WNDPROC origInnerProc = nullptr;
  bool innerRedrawSuppressed = false;

  UINT dpi = 96;
  int langId = 2052;
  Palette pal{};
  D2DEngine d2d{};

  // Permanent GDI fonts & brushes for native Edit / ListView controls only
  HFONT hfontEdit = nullptr;
  HFONT hfontLog = nullptr;
  int editFontHeightPx = 16;
  HBRUSH hbrCanvas = nullptr;
  HBRUSH hbrSurface = nullptr;
  HBRUSH hbrSurfaceMuted = nullptr;

  // Reusable double-buffer DIB surfaces (zero per-frame allocation)
  DibSurface parentSurf{};
  DibSurface stageSurf{};
  DibSurface scratchSurf{};

  // Snapshot buffers for zero-flicker transitions across dialog & process boundaries
  std::vector<uint8_t> stageSnapFromBytes;
  int stageSnapW = 0;
  int stageSnapH = 0;
  std::vector<uint8_t> chromeSnapFromBytes;
  int chromeSnapW = 0;
  int chromeSnapH = 0;

  bool holdingSnapshot = false;
  bool inBatch = false;
  bool keyboardFocusVisible = false;
  int pendingNavDir = 0;  // +1 Next, -1 Back, 0 Fade
  TransitionState stageAnim{};
  TransitionState chromeAnim{};

  // Unified high-precision 8ms master frame loop (QPC + timeBeginPeriod(1) only while animating)
  bool masterTimerActive = false;
  bool highResTimerActive = false;
  double lastFrameMs = 0.0;

  // Seamless installer <-> uninstaller process handoff state
  bool fromInstaller = false;
  HWND handoffParentHwnd = nullptr;
  int backCallbackAddr = 0;

  // Chrome metadata
  std::wstring versionLine;
  std::wstring langBtnText;
  int langCallbackAddr = 0;

  // Topbar interactive hit rects (logical DIPs)
  D2D1_RECT_F rcLangBtn{};
  D2D1_RECT_F rcMinBtn{};
  D2D1_RECT_F rcCloseBtn{};
  int topHover = 0;    // 0=none, 1=lang, 2=min, 3=close
  int topPressed = 0;
  float topHoverT[4] = {};
  float topPressT[4] = {};
  bool parentTracking = false;

  // Footer Direct2D buttons (bound to off-screen native HWNDs 3=Back, 2=Cancel, 1=Next)
  std::vector<CanvasWidget> footerWidgets;
  int footerHoverIdx = -1;
  int footerPressIdx = -1;

  // Active page state
  PageKind page = PageKind::None;
  std::wstring headerTitle;
  std::wstring headerSubtitle;
  int stepIndex = 0;
  int stepTotal = 0;
  bool showLangToggle = true;

  // Inner stage content
  std::wstring heroTitle;
  std::wstring heroBody;

  bool hasFieldLabel = false;
  D2D1_RECT_F rcFieldLabel{};
  std::wstring fieldLabelText;

  bool hasFootnote = false;
  D2D1_RECT_F rcFootnote{};
  std::wstring footnoteText;

  std::vector<EditFrameSlot> editFrames;
  std::vector<CanvasWidget> stageWidgets;
  int stageHoverIdx = -1;
  int stagePressIdx = -1;
  bool stageTracking = false;

  // Directory space values (mirrored from off-screen native 1023/1024)
  HWND hwndSpaceReq = nullptr;
  HWND hwndSpaceAvail = nullptr;
  std::wstring spaceReqVal;
  std::wstring spaceAvailVal;
  D2D1_RECT_F rcSpaceMetrics{};
  bool hasSpaceMetrics = false;

  // InstFiles state (status & progress drawn atomically in Direct2D; log stays native ListView)
  HWND hwndStatus = nullptr;
  HWND hwndProgress = nullptr;
  HWND hwndLog = nullptr;
  HWND hwndDetailsBtn = nullptr;
  std::wstring statusText;
  float progTarget = 0.0f;
  float progDisplay = 0.0f;
  float progShimmer = 0.0f;
  float progDoneT = 0.0f;
  bool progAnimActive = false;

  void RebuildNativeResources() {
    if (hfontEdit) DeleteObject(hfontEdit);
    if (hfontLog)  DeleteObject(hfontLog);
    if (hbrCanvas)       DeleteObject(hbrCanvas);
    if (hbrSurface)      DeleteObject(hbrSurface);
    if (hbrSurfaceMuted) DeleteObject(hbrSurfaceMuted);

    hfontEdit       = d2d.MakeControlFont(12.0f, dpi, FW_NORMAL);
    hfontLog        = d2d.MakeControlFont(11.5f, dpi, FW_NORMAL);
    hbrCanvas       = CreateSolidBrush(pal.canvas);
    hbrSurface      = CreateSolidBrush(pal.surface);
    hbrSurfaceMuted = CreateSolidBrush(pal.surfaceMuted);

    editFontHeightPx = DipToPx(16.0f, dpi);
    HDC dc = GetDC(nullptr);
    if (dc && hfontEdit) {
      HGDIOBJ oldF = SelectObject(dc, hfontEdit);
      TEXTMETRICW tm{};
      if (GetTextMetricsW(dc, &tm) && tm.tmHeight > 0) {
        editFontHeightPx = tm.tmHeight;
      }
      SelectObject(dc, oldF);
      ReleaseDC(nullptr, dc);
    }
  }

  void ReleaseHighResTimer();

  void Cleanup() {
    ReleaseHighResTimer();
    stageAnim.Stop();
    chromeAnim.Stop();
    parentSurf.Destroy();
    stageSurf.Destroy();
    scratchSurf.Destroy();
    if (hfontEdit)       { DeleteObject(hfontEdit);       hfontEdit = nullptr; }
    if (hfontLog)        { DeleteObject(hfontLog);        hfontLog = nullptr; }
    if (hbrCanvas)       { DeleteObject(hbrCanvas);       hbrCanvas = nullptr; }
    if (hbrSurface)      { DeleteObject(hbrSurface);      hbrSurface = nullptr; }
    if (hbrSurfaceMuted) { DeleteObject(hbrSurfaceMuted); hbrSurfaceMuted = nullptr; }
    d2d.Shutdown();
    initialized = false;
  }

  bool IsCenteredPage() const {
    return page == PageKind::Welcome || page == PageKind::Finish;
  }
};

extern UiState g_ui;

// --- Shared Helpers (controls.cpp) --------------------------------------------------
std::wstring ReadCleanButtonText(HWND hwnd, bool syncNavLang);
void ParkNativeOffscreen(HWND hwnd);
void AttachStateObserver(HWND hwnd, bool isOuterFooter);
void AttachEditObserver(HWND hwnd, bool readOnly);
void AttachSpaceObserver(HWND hwnd, bool isRequired);
void AttachStatusObserver(HWND hwnd);
void AttachProgressObserver(HWND hwnd);
void SyncProgressFromNative();
void DrawCanvasWidget(const CanvasWidget& w, COLORREF parentBg);
void TriggerCanvasWidgetClick(const CanvasWidget& w);
bool StepWidgetAnimations(std::vector<CanvasWidget>& widgets, float dtSec);

// --- Outer Chrome, Master Frame Loop & Handoff (rikkahub_ui.cpp) --------------------
void LayoutOuterChrome();
void CaptureChromeSnapshot();
void CaptureStageSnapshot();
void BeginUiTransition(int dir);
void EndUiTransition();
void StartChromeCrossfade(double durationMs);
void InvalidateParentSafe();
void EnsureMasterTimer();

// --- Inner Stage & Pages (pages.cpp) ------------------------------------------------
void AttachInnerEarly(HWND inner);
void DetachInnerSubclass();
void ShowAllEditControls(bool show);
void RenderStageToSurface(DibSurface& target, bool forceDrawEditText);
void PaintStageWindow(HWND hwnd, HDC hdc);
void StartStageTransition(int dir, double durationMs);
void SnapStageTransitionNow();
bool TickStageAnimations(double nowMs, float dtSec, bool& stageDirty);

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

}  // namespace rk
