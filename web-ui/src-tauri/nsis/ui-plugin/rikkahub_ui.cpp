#include "nsis_api.h"
#include "state.h"
#include <commctrl.h>
#include <dwmapi.h>
#include <windowsx.h>
#include <cstdio>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "advapi32.lib")

namespace rk {
UiState g_ui;

namespace {

constexpr DWORD kDwmwaUseImmersiveDarkMode = 20;
constexpr DWORD kDwmwaWindowCornerPreference = 33;
constexpr DWORD kDwmwaBorderColor = 34;
constexpr DWORD kDwmwcpRound = 2;

void ApplyDwmFrame(HWND hwnd) {
  BOOL dark = g_ui.pal.dark ? TRUE : FALSE;
  DwmSetWindowAttribute(hwnd, kDwmwaUseImmersiveDarkMode, &dark, sizeof(dark));

  DWORD corner = kDwmwcpRound;
  DwmSetWindowAttribute(hwnd, kDwmwaWindowCornerPreference, &corner, sizeof(corner));

  COLORREF borderCol = g_ui.pal.windowBorder;
  DwmSetWindowAttribute(hwnd, kDwmwaBorderColor, &borderCol, sizeof(borderCol));

  MARGINS margins = {0, 0, 0, 1};
  DwmExtendFrameIntoClientArea(hwnd, &margins);
}

void DrawTopBar(HDC hdc, Gdiplus::Graphics& g, int W) {
  const UINT d = g_ui.dpi;
  const int topH = ScaleDpi(kTopBarDip, d);

  Gdiplus::SolidBrush brBar(ToGdip(g_ui.pal.canvas));
  g.FillRectangle(&brBar, 0, 0, W, topH);

  // Quiet brand indicator on inner pages only (Welcome & Finish keep topbar completely serene)
  if (!g_ui.IsCenteredPage()) {
    float logoH = ScaleDpiF(15.0f, d);
    float logoX = ScaleDpiF(static_cast<float>(kPadXDip), d);
    float logoY = (static_cast<float>(topH) - logoH) * 0.5f;
    DrawRikkaHubLogo(g, logoX, logoY, logoH, ToGdip(g_ui.pal.textSecondary));

    int textX = ScaleDpi(kPadXDip + 17, d);
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, g_ui.pal.textSecondary);
    HGDIOBJ oldF = SelectObject(hdc, g_ui.Fonts().micro);
    RECT rcName{textX, 0, textX + ScaleDpi(120, d), topH};
    DrawTextW(hdc, L"RikkaHub", -1, &rcName, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    SelectObject(hdc, oldF);
  }

  // Borderless subtle language toggle (soft pill only on hover/press)
  if (g_ui.showLangToggle && !g_ui.langBtnText.empty()) {
    if (g_ui.topHover == 1 || g_ui.topPressed == 1) {
      Gdiplus::RectF lr(static_cast<float>(g_ui.rcLangBtn.left),
                        static_cast<float>(g_ui.rcLangBtn.top),
                        static_cast<float>(g_ui.rcLangBtn.right - g_ui.rcLangBtn.left),
                        static_cast<float>(g_ui.rcLangBtn.bottom - g_ui.rcLangBtn.top));
      COLORREF bg = (g_ui.topPressed == 1) ? g_ui.pal.activeBg : g_ui.pal.hoverBg;
      FillRoundRect(g, lr, ScaleDpiF(5.0f, d), ToGdip(bg));
    }
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, (g_ui.topHover == 1) ? g_ui.pal.textPrimary : g_ui.pal.textTertiary);
    HGDIOBJ oldF = SelectObject(hdc, g_ui.Fonts().micro);
    RECT rcL = g_ui.rcLangBtn;
    DrawTextW(hdc, g_ui.langBtnText.c_str(), -1, &rcL,
              DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    SelectObject(hdc, oldF);
  }

  // Minimize button
  {
    Gdiplus::RectF mr(static_cast<float>(g_ui.rcMinBtn.left) + 2.0f,
                      static_cast<float>(g_ui.rcMinBtn.top) + 1.0f,
                      static_cast<float>(g_ui.rcMinBtn.right - g_ui.rcMinBtn.left) - 4.0f,
                      static_cast<float>(g_ui.rcMinBtn.bottom - g_ui.rcMinBtn.top) - 2.0f);
    if (g_ui.topHover == 2 || g_ui.topPressed == 2) {
      COLORREF bg = (g_ui.topPressed == 2) ? g_ui.pal.activeBg : g_ui.pal.hoverBg;
      FillRoundRect(g, mr, ScaleDpiF(5.0f, d), ToGdip(bg));
    }
    float cx = mr.X + mr.Width * 0.5f;
    float cy = mr.Y + mr.Height * 0.5f;
    float half = ScaleDpiF(4.5f, d);
    Gdiplus::Pen pen(ToGdip(g_ui.pal.textSecondary), ScaleDpiF(1.2f, d));
    pen.SetStartCap(Gdiplus::LineCapRound);
    pen.SetEndCap(Gdiplus::LineCapRound);
    g.DrawLine(&pen, cx - half, cy, cx + half, cy);
  }

  // Close button
  {
    Gdiplus::RectF cr(static_cast<float>(g_ui.rcCloseBtn.left) + 2.0f,
                      static_cast<float>(g_ui.rcCloseBtn.top) + 1.0f,
                      static_cast<float>(g_ui.rcCloseBtn.right - g_ui.rcCloseBtn.left) - 4.0f,
                      static_cast<float>(g_ui.rcCloseBtn.bottom - g_ui.rcCloseBtn.top) - 2.0f);
    COLORREF iconCol = g_ui.pal.textSecondary;
    if (g_ui.topHover == 3 || g_ui.topPressed == 3) {
      FillRoundRect(g, cr, ScaleDpiF(5.0f, d), ToGdip(g_ui.pal.closeHover));
      iconCol = RGB(255, 255, 255);
    }
    float cx = cr.X + cr.Width * 0.5f;
    float cy = cr.Y + cr.Height * 0.5f;
    float half = ScaleDpiF(4.2f, d);
    Gdiplus::Pen pen(ToGdip(iconCol), ScaleDpiF(1.25f, d));
    pen.SetStartCap(Gdiplus::LineCapRound);
    pen.SetEndCap(Gdiplus::LineCapRound);
    g.DrawLine(&pen, cx - half, cy - half, cx + half, cy + half);
    g.DrawLine(&pen, cx + half, cy - half, cx - half, cy + half);
  }
}

void DrawHeaderBand(HDC hdc, Gdiplus::Graphics& g, int W) {
  if (g_ui.IsCenteredPage()) return;
  const UINT d = g_ui.dpi;
  const int topH = ScaleDpi(kTopBarDip, d);
  const int headH = ScaleDpi(kHeaderBandDip, d);
  const int padX = ScaleDpi(kPadXDip, d);

  Gdiplus::SolidBrush brBg(ToGdip(g_ui.pal.canvas));
  g.FillRectangle(&brBg, 0, topH, W, headH);

  std::wstring title = g_ui.headerTitle;
  std::wstring sub = g_ui.headerSubtitle;
  if (title.empty()) {
    WCHAR buf[256] = {};
    if (HWND h = GetDlgItem(g_ui.hwndParent, 1037)) { GetWindowTextW(h, buf, 256); title = buf; }
  }
  if (sub.empty()) {
    WCHAR buf[512] = {};
    if (HWND h = GetDlgItem(g_ui.hwndParent, 1038)) { GetWindowTextW(h, buf, 512); sub = buf; }
  }

  SetBkMode(hdc, TRANSPARENT);
  HGDIOBJ oldF = nullptr;

  // Quiet step caption (e.g. "步骤 1 / 3" or "Step 1 of 3")
  if (g_ui.stepTotal > 1 && g_ui.stepIndex >= 1) {
    WCHAR stepBuf[64] = {};
    if (g_ui.langId == 2052) {
      swprintf_s(stepBuf, L"步骤 %d / %d", g_ui.stepIndex, g_ui.stepTotal);
    } else {
      swprintf_s(stepBuf, L"Step %d of %d", g_ui.stepIndex, g_ui.stepTotal);
    }
    oldF = SelectObject(hdc, g_ui.Fonts().micro);
    SetTextColor(hdc, g_ui.pal.textTertiary);
    RECT rcStep{padX, topH + ScaleDpi(2, d), W - padX, topH + ScaleDpi(18, d)};
    DrawTextW(hdc, stepBuf, -1, &rcStep, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    SelectObject(hdc, oldF);
  }

  oldF = SelectObject(hdc, g_ui.Fonts().pageTitle);
  SetTextColor(hdc, g_ui.pal.textPrimary);
  RECT rcT{padX, topH + ScaleDpi(18, d), W - padX, topH + ScaleDpi(44, d)};
  DrawTextW(hdc, title.c_str(), -1, &rcT,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

  SelectObject(hdc, g_ui.Fonts().body);
  SetTextColor(hdc, g_ui.pal.textSecondary);
  RECT rcS{padX, topH + ScaleDpi(45, d), W - padX, topH + ScaleDpi(68, d)};
  DrawTextW(hdc, sub.c_str(), -1, &rcS,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
  SelectObject(hdc, oldF);
}

void DrawFooterBar(Gdiplus::Graphics& g, int W, int H) {
  const UINT d = g_ui.dpi;
  const int footH = ScaleDpi(kFooterBarDip, d);
  const int footY = H - footH;

  Gdiplus::SolidBrush brFoot(ToGdip(g_ui.pal.surfaceSubtle));
  g.FillRectangle(&brFoot, 0, footY, W, footH);

  Gdiplus::Pen penDiv(ToGdip(g_ui.pal.divider), 1.0f);
  g.DrawLine(&penDiv, 0.0f, static_cast<float>(footY) + 0.5f,
             static_cast<float>(W), static_cast<float>(footY) + 0.5f);
}

void PaintParentWindow(HWND hwnd, HDC hdc) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

  HBRUSH br = CreateSolidBrush(g_ui.pal.canvas);
  FillRect(memDc, &rc, br);
  DeleteObject(br);

  Gdiplus::Graphics g(memDc);
  g.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  DrawTopBar(memDc, g, w);
  DrawHeaderBand(memDc, g, w);
  DrawFooterBar(g, w, h);

  Gdiplus::Pen outerPen(ToGdip(g_ui.pal.windowBorder), 1.0f);
  g.DrawRectangle(&outerPen, 0.5f, 0.5f, static_cast<float>(w - 1), static_cast<float>(h - 1));

  BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
  SelectObject(memDc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(memDc);
}

int HitTestTopButtons(POINT pt) {
  if (PtInRect(&g_ui.rcCloseBtn, pt)) return 3;
  if (PtInRect(&g_ui.rcMinBtn, pt)) return 2;
  if (g_ui.showLangToggle && !g_ui.langBtnText.empty() && PtInRect(&g_ui.rcLangBtn, pt)) return 1;
  return 0;
}

LRESULT CALLBACK OuterParentProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      PaintParentWindow(hwnd, hdc);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_NCHITTEST: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      ScreenToClient(hwnd, &pt);
      int topH = ScaleDpi(kTopBarDip, g_ui.dpi);
      if (pt.y >= 0 && pt.y < topH) {
        if (HitTestTopButtons(pt) != 0) return HTCLIENT;
        return HTCAPTION;
      }
      return HTCLIENT;
    }
    case WM_MOUSEMOVE: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      int hit = HitTestTopButtons(pt);
      if (!g_ui.trackingMouse) {
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        g_ui.trackingMouse = true;
      }
      if (hit != g_ui.topHover) {
        g_ui.topHover = hit;
        RECT rcTop{0, 0, ScaleDpi(kWinWidthDip, g_ui.dpi), ScaleDpi(kTopBarDip, g_ui.dpi)};
        InvalidateRect(hwnd, &rcTop, FALSE);
      }
      if (hit != 0) {
        SetCursor(LoadCursorW(nullptr, IDC_HAND));
        return 0;
      }
      break;
    }
    case WM_MOUSELEAVE: {
      g_ui.trackingMouse = false;
      if (g_ui.topHover != 0 || g_ui.topPressed != 0) {
        g_ui.topHover = 0;
        g_ui.topPressed = 0;
        RECT rcTop{0, 0, ScaleDpi(kWinWidthDip, g_ui.dpi), ScaleDpi(kTopBarDip, g_ui.dpi)};
        InvalidateRect(hwnd, &rcTop, FALSE);
      }
      break;
    }
    case WM_LBUTTONDOWN: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      int hit = HitTestTopButtons(pt);
      if (hit != 0) {
        g_ui.topPressed = hit;
        SetCapture(hwnd);
        RECT rcTop{0, 0, ScaleDpi(kWinWidthDip, g_ui.dpi), ScaleDpi(kTopBarDip, g_ui.dpi)};
        InvalidateRect(hwnd, &rcTop, FALSE);
        return 0;
      }
      break;
    }
    case WM_LBUTTONUP: {
      if (g_ui.topPressed != 0) {
        int pressed = g_ui.topPressed;
        g_ui.topPressed = 0;
        ReleaseCapture();
        POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
        int hit = HitTestTopButtons(pt);
        RECT rcTop{0, 0, ScaleDpi(kWinWidthDip, g_ui.dpi), ScaleDpi(kTopBarDip, g_ui.dpi)};
        InvalidateRect(hwnd, &rcTop, FALSE);
        if (hit == pressed) {
          if (hit == 2) {
            ShowWindow(hwnd, SW_MINIMIZE);
          } else if (hit == 3) {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
          } else if (hit == 1 && g_ui.langCallbackAddr > 0 && nsis::g_extra &&
                     nsis::g_extra->ExecuteCodeSegment) {
            nsis::g_extra->ExecuteCodeSegment(g_ui.langCallbackAddr - 1, hwnd);
          }
        }
        return 0;
      }
      break;
    }
    case WM_CTLCOLORDLG:
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    case WM_CTLCOLORSTATIC: {
      HDC hdc = reinterpret_cast<HDC>(wp);
      SetBkMode(hdc, TRANSPARENT);
      SetTextColor(hdc, g_ui.pal.textPrimary);
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    }
    case WM_DPICHANGED: {
      UINT newDpi = HIWORD(wp);
      if (newDpi >= 72 && newDpi <= 480) {
        g_ui.dpi = newDpi;
        g_ui.RebuildAllFonts();
        const RECT* suggested = reinterpret_cast<const RECT*>(lp);
        if (suggested) {
          SetWindowPos(hwnd, nullptr, suggested->left, suggested->top,
                       ScaleDpi(kWinWidthDip, g_ui.dpi), ScaleDpi(kWinHeightDip, g_ui.dpi),
                       SWP_NOZORDER | SWP_NOACTIVATE);
        }
        LayoutOuterChrome();
      }
      return 0;
    }
    case WM_DESTROY:
      DetachInnerSubclass();
      break;
  }
  return CallWindowProcW(g_ui.origParentProc, hwnd, msg, wp, lp);
}

LRESULT CALLBACK HeaderMirrorProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                  UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
  if (msg == WM_SETTEXT && g_ui.hwndParent && IsWindow(g_ui.hwndParent)) {
    RECT rcH{0, ScaleDpi(kTopBarDip, g_ui.dpi),
             ScaleDpi(kWinWidthDip, g_ui.dpi),
             ScaleDpi(kTopBarDip + kHeaderBandDip, g_ui.dpi)};
    InvalidateRect(g_ui.hwndParent, &rcH, FALSE);
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, HeaderMirrorProc, 9);
  }
  return r;
}

UINT_PTR __cdecl PluginCallback(enum NSPIM msg) {
  if (msg == NSPIM_UNLOAD) g_ui.Cleanup();
  return 0;
}

void CenterWindowOnMonitor(HWND hwnd, int w, int h) {
  HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
  MONITORINFO mi{sizeof(mi)};
  int x = 100, y = 100;
  if (GetMonitorInfoW(mon, &mi)) {
    x = mi.rcWork.left + (mi.rcWork.right - mi.rcWork.left - w) / 2;
    y = mi.rcWork.top + (mi.rcWork.bottom - mi.rcWork.top - h) / 2;
  }
  SetWindowPos(hwnd, nullptr, x, y, w, h, SWP_NOZORDER | SWP_FRAMECHANGED);
}

}  // namespace
}  // namespace rk

// --- NSIS Plugin Exports ------------------------------------------------------------

// Init(versionLine, langBtnText, langCallbackAddr, isUninstaller)
NSIS_EXPORT Init(HWND hwndParent, int string_size, WCHAR* variables,
                 stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);

  WCHAR verLine[128] = {}, langBtn[32] = {};
  nsis::PopString(verLine, 128);
  nsis::PopString(langBtn, 32);
  int langCb = nsis::PopInt();
  int isUninst = nsis::PopInt();

  if (extra && extra->exec_flags && extra->exec_flags->silent) return;
  if (!hwndParent || !IsWindow(hwndParent)) return;

  if (extra && extra->RegisterPluginCallback) {
    extra->RegisterPluginCallback(rk::g_ui.hModule, rk::PluginCallback);
  }

  if (!rk::g_ui.gdipToken) {
    Gdiplus::GdiplusStartupInput input;
    Gdiplus::GdiplusStartup(&rk::g_ui.gdipToken, &input, nullptr);
  }

  rk::g_ui.hwndParent = hwndParent;
  rk::g_ui.isUninstaller = (isUninst != 0);
  rk::g_ui.versionLine = verLine;
  rk::g_ui.langBtnText = langBtn;
  rk::g_ui.langCallbackAddr = langCb;
  rk::g_ui.langId = nsis::GetLangId();
  rk::g_ui.dpi = rk::GetWindowDpiSafe(hwndParent);
  rk::g_ui.pal = rk::MakePalette(rk::DetectDarkMode());
  rk::g_ui.RebuildAllFonts();
  rk::g_ui.RebuildBrushes();

  LONG_PTR style = GetWindowLongPtrW(hwndParent, GWL_STYLE);
  style &= ~(WS_CAPTION | WS_DLGFRAME | WS_BORDER | WS_THICKFRAME | DS_MODALFRAME);
  style |= (WS_POPUP | WS_MINIMIZEBOX | WS_SYSMENU | WS_CLIPCHILDREN | WS_CLIPSIBLINGS);
  SetWindowLongPtrW(hwndParent, GWL_STYLE, style);

  LONG_PTR exStyle = GetWindowLongPtrW(hwndParent, GWL_EXSTYLE);
  exStyle &= ~(WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE);
  SetWindowLongPtrW(hwndParent, GWL_EXSTYLE, exStyle);

  rk::ApplyDwmFrame(hwndParent);

  if (!rk::g_ui.origParentProc) {
    rk::g_ui.origParentProc = reinterpret_cast<WNDPROC>(
        SetWindowLongPtrW(hwndParent, GWLP_WNDPROC,
                          reinterpret_cast<LONG_PTR>(rk::OuterParentProc)));
  }

  int w = rk::ScaleDpi(rk::kWinWidthDip, rk::g_ui.dpi);
  int h = rk::ScaleDpi(rk::kWinHeightDip, rk::g_ui.dpi);
  rk::CenterWindowOnMonitor(hwndParent, w, h);

  if (HWND h1037 = GetDlgItem(hwndParent, 1037)) {
    SetWindowSubclass(h1037, rk::HeaderMirrorProc, 9, 0);
  }
  if (HWND h1038 = GetDlgItem(hwndParent, 1038)) {
    SetWindowSubclass(h1038, rk::HeaderMirrorProc, 9, 0);
  }

  rk::g_ui.initialized = true;
  rk::LayoutOuterChrome();
}

// UpdateChrome(versionLine, langBtnText, langId)
NSIS_EXPORT UpdateChrome(HWND hwndParent, int string_size, WCHAR* variables,
                         stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  WCHAR verLine[128] = {}, langBtn[32] = {};
  nsis::PopString(verLine, 128);
  nsis::PopString(langBtn, 32);
  int langId = nsis::PopInt();

  if (!rk::g_ui.initialized) return;
  rk::g_ui.versionLine = verLine;
  rk::g_ui.langBtnText = langBtn;
  rk::g_ui.langId = langId ? langId : nsis::GetLangId();
  // Never delete live fonts — both fontsZh and fontsEn stay permanently allocated!
  if (hwndParent && IsWindow(hwndParent)) InvalidateRect(hwndParent, nullptr, FALSE);
  if (rk::g_ui.hwndInner && IsWindow(rk::g_ui.hwndInner)) {
    InvalidateRect(rk::g_ui.hwndInner, nullptr, FALSE);
  }
}

// SetHeader(title, subtitle, stepIndex, stepTotal, showLangToggle)
NSIS_EXPORT SetHeader(HWND hwndParent, int string_size, WCHAR* variables,
                      stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  WCHAR title[256] = {}, sub[512] = {};
  nsis::PopString(title, 256);
  nsis::PopString(sub, 512);
  int stepIdx = nsis::PopInt();
  int stepTotal = nsis::PopInt();
  int showLang = nsis::PopInt();

  if (!rk::g_ui.initialized) return;
  rk::g_ui.headerTitle = title;
  rk::g_ui.headerSubtitle = sub;
  rk::g_ui.stepIndex = stepIdx;
  rk::g_ui.stepTotal = stepTotal;
  rk::g_ui.showLangToggle = (showLang != 0);
  if (hwndParent && IsWindow(hwndParent)) InvalidateRect(hwndParent, nullptr, FALSE);
}

// SetupWelcome(inner, title, text, img, titleStr, textStr)
NSIS_EXPORT SetupWelcome(HWND, int string_size, WCHAR* variables,
                         stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND title = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND img   = nsis::PopHwnd();
  WCHAR tStr[256] = {}, bStr[512] = {};
  nsis::PopString(tStr, 256);
  nsis::PopString(bStr, 512);
  if (!rk::g_ui.initialized) return;
  rk::SetupWelcomePage(inner, title, text, img, tStr, bStr);
}

// SetupReinstall(inner, desc, r1, r2, descStr, r1Desc, r2Desc, r1Badge, r2Badge)
NSIS_EXPORT SetupReinstall(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND desc  = nsis::PopHwnd();
  HWND r1    = nsis::PopHwnd();
  HWND r2    = nsis::PopHwnd();
  WCHAR dStr[512] = {}, d1[256] = {}, d2[256] = {}, b1[64] = {}, b2[64] = {};
  nsis::PopString(dStr, 512);
  nsis::PopString(d1, 256);
  nsis::PopString(d2, 256);
  nsis::PopString(b1, 64);
  nsis::PopString(b2, 64);
  if (!rk::g_ui.initialized) return;
  rk::SetupReinstallPage(inner, desc, r1, r2, dStr, d1, d2, b1, b2);
}

// SetupDirectory(inner, text, box, edit, browse, spaceReq, spaceAvail, descStr, labelStr)
NSIS_EXPORT SetupDirectory(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner  = nsis::PopHwnd();
  HWND text   = nsis::PopHwnd();
  HWND box    = nsis::PopHwnd();
  HWND edit   = nsis::PopHwnd();
  HWND browse = nsis::PopHwnd();
  HWND sReq   = nsis::PopHwnd();
  HWND sAvail = nsis::PopHwnd();
  WCHAR dStr[512] = {}, lStr[128] = {};
  nsis::PopString(dStr, 512);
  nsis::PopString(lStr, 128);
  if (!rk::g_ui.initialized) return;
  rk::SetupDirectoryPage(inner, text, box, edit, browse, sReq, sAvail, dStr, lStr);
}

// SetupDataDir(inner, desc, label, edit, browse, tip, descStr, labelStr, tipStr)
NSIS_EXPORT SetupDataDir(HWND, int string_size, WCHAR* variables,
                         stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner  = nsis::PopHwnd();
  HWND desc   = nsis::PopHwnd();
  HWND label  = nsis::PopHwnd();
  HWND edit   = nsis::PopHwnd();
  HWND browse = nsis::PopHwnd();
  HWND tip    = nsis::PopHwnd();
  WCHAR dStr[512] = {}, lStr[128] = {}, tStr[512] = {};
  nsis::PopString(dStr, 512);
  nsis::PopString(lStr, 128);
  nsis::PopString(tStr, 512);
  if (!rk::g_ui.initialized) return;
  rk::SetupDataDirPage(inner, desc, label, edit, browse, tip, dStr, lStr, tStr);
}

// SetupInstFiles(inner, status, prog, detailsBtn, log, showText, isUninst)
NSIS_EXPORT SetupInstFiles(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner  = nsis::PopHwnd();
  HWND status = nsis::PopHwnd();
  HWND prog   = nsis::PopHwnd();
  HWND btn    = nsis::PopHwnd();
  HWND log    = nsis::PopHwnd();
  WCHAR showTxt[128] = {};
  nsis::PopString(showTxt, 128);
  int isUninst = nsis::PopInt();
  if (!rk::g_ui.initialized) return;
  rk::SetupInstFilesPage(inner, status, prog, btn, log, showTxt, isUninst != 0);
}

// SetupFinish(inner, title, text, img, runChk, desktopChk, titleStr, textStr)
NSIS_EXPORT SetupFinish(HWND, int string_size, WCHAR* variables,
                        stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND title = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND img   = nsis::PopHwnd();
  HWND runC  = nsis::PopHwnd();
  HWND deskC = nsis::PopHwnd();
  WCHAR tStr[256] = {}, bStr[512] = {};
  nsis::PopString(tStr, 256);
  nsis::PopString(bStr, 512);
  if (!rk::g_ui.initialized) return;
  rk::SetupFinishPage(inner, title, text, img, runC, deskC, tStr, bStr);
}

// SetupUnConfirm(inner, text, locLabel, dirEdit, delChk, descStr, locStr, delHint)
NSIS_EXPORT SetupUnConfirm(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND loc   = nsis::PopHwnd();
  HWND edit  = nsis::PopHwnd();
  HWND chk   = nsis::PopHwnd();
  WCHAR dStr[512] = {}, lStr[128] = {}, hint[256] = {};
  nsis::PopString(dStr, 512);
  nsis::PopString(lStr, 128);
  nsis::PopString(hint, 256);
  if (!rk::g_ui.initialized) return;
  rk::SetupUnConfirmPage(inner, text, loc, edit, chk, dStr, lStr, hint);
}

// RefreshChrome()
NSIS_EXPORT RefreshChrome(HWND, int string_size, WCHAR* variables,
                          stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  if (!rk::g_ui.initialized) return;
  rk::LayoutOuterChrome();
}

BOOL WINAPI DllMain(HINSTANCE hInst, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    rk::g_ui.hModule = hInst;
    DisableThreadLibraryCalls(hInst);
  }
  return TRUE;
}
