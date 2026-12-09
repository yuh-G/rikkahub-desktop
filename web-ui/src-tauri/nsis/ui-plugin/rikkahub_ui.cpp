#include "nsis_api.h"
#include "state.h"
#include <commctrl.h>
#include <dwmapi.h>
#include <windowsx.h>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "advapi32.lib")

namespace rk {
UiState g_ui;

namespace {

// DWM attributes for Windows 11 rounded corners & dark shadow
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

  // Extend 1px margin so Windows 10/11 renders a crisp native drop shadow.
  MARGINS margins = {0, 0, 0, 1};
  DwmExtendFrameIntoClientArea(hwnd, &margins);
}

void DrawTopBar(HDC hdc, Gdiplus::Graphics& g, int W) {
  const UINT d = g_ui.dpi;
  const int topH = ScaleDpi(kTopBarDip, d);

  // Seamless header strip background
  COLORREF barBg = g_ui.IsHeroPage() ? g_ui.pal.canvas : g_ui.pal.canvas;
  Gdiplus::SolidBrush brBar(ToGdip(barBg));
  g.FillRectangle(&brBar, 0, 0, W, topH);

  // On hero pages, continue left brand panel background seamlessly into topbar left!
  if (g_ui.IsHeroPage()) {
    int brandW = ScaleDpi(kBrandPaneDip, d);
    Gdiplus::SolidBrush brBrand(ToGdip(g_ui.pal.brandBgTop));
    g.FillRectangle(&brBrand, 0, 0, brandW, topH);
  }

  // Left brand mark + wordmark + version pill (shown on inner pages; hero pages show full brand pane)
  if (!g_ui.IsHeroPage()) {
    float logoH = ScaleDpiF(20.0f, d);
    float logoX = ScaleDpiF(static_cast<float>(kContentPadXDip), d);
    float logoY = (static_cast<float>(topH) - logoH) * 0.5f;
    DrawRikkaHubLogo(g, logoX, logoY, logoH, ToGdip(g_ui.pal.primary));

    int textX = ScaleDpi(kContentPadXDip + 22, d);
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, g_ui.pal.textPrimary);
    HGDIOBJ oldF = SelectObject(hdc, g_ui.fonts.topBrand);
    RECT rcName{textX, 0, textX + ScaleDpi(100, d), topH};
    DrawTextW(hdc, L"RikkaHub", -1, &rcName, DT_LEFT | DT_VCENTER | DT_SINGLELINE);

    SIZE nameSz{};
    GetTextExtentPoint32W(hdc, L"RikkaHub", 8, &nameSz);
    SelectObject(hdc, oldF);

    if (!g_ui.version.empty()) {
      std::wstring verText = L"v" + g_ui.version;
      oldF = SelectObject(hdc, g_ui.fonts.badge);
      SIZE verSz{};
      GetTextExtentPoint32W(hdc, verText.c_str(), static_cast<int>(verText.size()), &verSz);
      int pillX = textX + nameSz.cx + ScaleDpi(8, d);
      int pillW = verSz.cx + ScaleDpi(14, d);
      int pillH = ScaleDpi(20, d);
      int pillY = (topH - pillH) / 2;
      Gdiplus::RectF pr(static_cast<float>(pillX), static_cast<float>(pillY),
                        static_cast<float>(pillW), static_cast<float>(pillH));
      FillRoundRect(g, pr, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.primarySoft));
      SetTextColor(hdc, g_ui.pal.primarySoftText);
      RECT rcVer{pillX, pillY, pillX + pillW, pillY + pillH};
      DrawTextW(hdc, verText.c_str(), -1, &rcVer, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      SelectObject(hdc, oldF);
    }
  }

  // Language switcher pill (interactive pages only)
  if (g_ui.showLangToggle && !g_ui.langBtnText.empty()) {
    Gdiplus::RectF lr(static_cast<float>(g_ui.rcLangBtn.left),
                      static_cast<float>(g_ui.rcLangBtn.top),
                      static_cast<float>(g_ui.rcLangBtn.right - g_ui.rcLangBtn.left),
                      static_cast<float>(g_ui.rcLangBtn.bottom - g_ui.rcLangBtn.top));
    COLORREF bg = (g_ui.topPressed == 1) ? g_ui.pal.activeBg
                : (g_ui.topHover == 1)   ? g_ui.pal.hoverBg
                                         : g_ui.pal.surfaceSubtle;
    COLORREF brd = (g_ui.topHover == 1) ? g_ui.pal.borderHover : g_ui.pal.border;
    FillRoundRect(g, lr, ScaleDpiF(13.0f, d), ToGdip(bg));
    StrokeRoundRect(g, lr, ScaleDpiF(13.0f, d), ToGdip(brd), 1.0f);

    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, g_ui.pal.textSecondary);
    HGDIOBJ oldF = SelectObject(hdc, g_ui.fonts.badge);
    RECT rcL = g_ui.rcLangBtn;
    DrawTextW(hdc, g_ui.langBtnText.c_str(), -1, &rcL, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(hdc, oldF);
  }

  // Minimize button
  {
    Gdiplus::RectF mr(static_cast<float>(g_ui.rcMinBtn.left) + 2.0f,
                      static_cast<float>(g_ui.rcMinBtn.top) + 2.0f,
                      static_cast<float>(g_ui.rcMinBtn.right - g_ui.rcMinBtn.left) - 4.0f,
                      static_cast<float>(g_ui.rcMinBtn.bottom - g_ui.rcMinBtn.top) - 4.0f);
    if (g_ui.topHover == 2 || g_ui.topPressed == 2) {
      COLORREF bg = (g_ui.topPressed == 2) ? g_ui.pal.activeBg : g_ui.pal.hoverBg;
      FillRoundRect(g, mr, ScaleDpiF(6.0f, d), ToGdip(bg));
    }
    float cx = (mr.X + mr.X + mr.Width) * 0.5f;
    float cy = (mr.Y + mr.Y + mr.Height) * 0.5f;
    float half = ScaleDpiF(5.0f, d);
    Gdiplus::Pen pen(ToGdip(g_ui.pal.textSecondary), ScaleDpiF(1.3f, d));
    pen.SetStartCap(Gdiplus::LineCapRound);
    pen.SetEndCap(Gdiplus::LineCapRound);
    g.DrawLine(&pen, cx - half, cy, cx + half, cy);
  }

  // Close button
  {
    Gdiplus::RectF cr(static_cast<float>(g_ui.rcCloseBtn.left) + 2.0f,
                      static_cast<float>(g_ui.rcCloseBtn.top) + 2.0f,
                      static_cast<float>(g_ui.rcCloseBtn.right - g_ui.rcCloseBtn.left) - 4.0f,
                      static_cast<float>(g_ui.rcCloseBtn.bottom - g_ui.rcCloseBtn.top) - 4.0f);
    COLORREF iconCol = g_ui.pal.textSecondary;
    if (g_ui.topHover == 3 || g_ui.topPressed == 3) {
      FillRoundRect(g, cr, ScaleDpiF(6.0f, d), ToGdip(g_ui.pal.closeHover));
      iconCol = RGB(255, 255, 255);
    }
    float cx = (cr.X + cr.X + cr.Width) * 0.5f;
    float cy = (cr.Y + cr.Y + cr.Height) * 0.5f;
    float half = ScaleDpiF(4.6f, d);
    Gdiplus::Pen pen(ToGdip(iconCol), ScaleDpiF(1.35f, d));
    pen.SetStartCap(Gdiplus::LineCapRound);
    pen.SetEndCap(Gdiplus::LineCapRound);
    g.DrawLine(&pen, cx - half, cy - half, cx + half, cy + half);
    g.DrawLine(&pen, cx + half, cy - half, cx - half, cy + half);
  }
}

void DrawHeaderBand(HDC hdc, Gdiplus::Graphics& g, int W) {
  if (g_ui.IsHeroPage()) return;
  const UINT d = g_ui.dpi;
  const int topH = ScaleDpi(kTopBarDip, d);
  const int headH = ScaleDpi(kHeaderBandDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);

  Gdiplus::SolidBrush brBg(ToGdip(g_ui.pal.canvas));
  g.FillRectangle(&brBg, 0, topH, W, headH);

  // Subtle step indicator dots/capsule on the right
  int stepperLeft = W - padX;
  if (g_ui.stepTotal > 1 && g_ui.stepIndex >= 1) {
    float dotR = ScaleDpiF(3.5f, d);
    float pillW = ScaleDpiF(20.0f, d);
    float gap = ScaleDpiF(6.0f, d);
    float totalW = pillW + static_cast<float>(g_ui.stepTotal - 1) * (dotR * 2.0f) +
                   static_cast<float>(g_ui.stepTotal - 1) * gap;
    float sx = static_cast<float>(W - padX) - totalW;
    float sy = static_cast<float>(topH + ScaleDpi(21, d));
    stepperLeft = static_cast<int>(sx) - ScaleDpi(12, d);

    for (int i = 1; i <= g_ui.stepTotal; ++i) {
      if (i == g_ui.stepIndex) {
        Gdiplus::RectF pr(sx, sy - dotR, pillW, dotR * 2.0f);
        FillRoundRect(g, pr, dotR, ToGdip(g_ui.pal.primary));
        sx += pillW + gap;
      } else {
        COLORREF col = (i < g_ui.stepIndex)
                           ? LerpColor(g_ui.pal.canvas, g_ui.pal.primary, 0.45f)
                           : g_ui.pal.border;
        Gdiplus::SolidBrush br(ToGdip(col));
        g.FillEllipse(&br, sx, sy - dotR, dotR * 2.0f, dotR * 2.0f);
        sx += dotR * 2.0f + gap;
      }
    }
  }

  // Page Title & Subtitle: use explicit headerTitle if set, otherwise track live NSIS 1037/1038
  std::wstring title = g_ui.headerTitle;
  std::wstring sub = g_ui.headerSubtitle;
  if (title.empty()) {
    WCHAR buf[256] = {};
    if (HWND h = GetDlgItem(g_ui.hwndParent, 1037)) {
      GetWindowTextW(h, buf, 256);
      title = buf;
    }
  }
  if (sub.empty()) {
    WCHAR buf[512] = {};
    if (HWND h = GetDlgItem(g_ui.hwndParent, 1038)) {
      GetWindowTextW(h, buf, 512);
      sub = buf;
    }
  }

  SetBkMode(hdc, TRANSPARENT);
  HGDIOBJ oldF = SelectObject(hdc, g_ui.fonts.pageTitle);
  SetTextColor(hdc, g_ui.pal.textPrimary);
  RECT rcT{padX, topH + ScaleDpi(8, d), stepperLeft, topH + ScaleDpi(36, d)};
  DrawTextW(hdc, title.c_str(), -1, &rcT, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

  SelectObject(hdc, g_ui.fonts.body);
  SetTextColor(hdc, g_ui.pal.textSecondary);
  RECT rcS{padX, topH + ScaleDpi(38, d), W - padX, topH + ScaleDpi(60, d)};
  DrawTextW(hdc, sub.c_str(), -1, &rcS, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
  SelectObject(hdc, oldF);

  // Subtle hairline divider below header band
  Gdiplus::Pen penDiv(ToGdip(g_ui.pal.divider), 1.0f);
  g.DrawLine(&penDiv, static_cast<float>(padX), static_cast<float>(topH + headH - 1),
             static_cast<float>(W - padX), static_cast<float>(topH + headH - 1));
}

void DrawFooterBar(HDC hdc, Gdiplus::Graphics& g, int W, int H) {
  const UINT d = g_ui.dpi;
  const int footH = ScaleDpi(kFooterBarDip, d);
  const int footY = H - footH;
  const int padX = ScaleDpi(kContentPadXDip, d);

  Gdiplus::SolidBrush brFoot(ToGdip(g_ui.pal.footerBg));
  g.FillRectangle(&brFoot, 0, footY, W, footH);

  Gdiplus::Pen penDiv(ToGdip(g_ui.pal.divider), 1.0f);
  g.DrawLine(&penDiv, 0.0f, static_cast<float>(footY), static_cast<float>(W), static_cast<float>(footY));

  if (!g_ui.footerHint.empty()) {
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, g_ui.pal.textTertiary);
    HGDIOBJ oldF = SelectObject(hdc, g_ui.fonts.caption);
    RECT rcHint{padX, footY, W / 2, H};
    DrawTextW(hdc, g_ui.footerHint.c_str(), -1, &rcHint,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    SelectObject(hdc, oldF);
  }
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
  g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  DrawTopBar(memDc, g, w);
  DrawHeaderBand(memDc, g, w);
  DrawFooterBar(memDc, g, w, h);

  // Subtle 1px outer frame border (helps crisp separation on Windows 10 & light wallpapers)
  Gdiplus::Pen outerPen(ToGdip(g_ui.pal.windowBorder), 1.0f);
  g.DrawRectangle(&outerPen, 0.0f, 0.0f, static_cast<float>(w - 1), static_cast<float>(h - 1));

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
        g_ui.fonts.Rebuild(g_ui.dpi, g_ui.langId == 2052);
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
    case WM_DESTROY: {
      DetachInnerSubclass();
      break;
    }
  }
  return CallWindowProcW(g_ui.origParentProc, hwnd, msg, wp, lp);
}

UINT_PTR __cdecl PluginCallback(enum NSPIM msg) {
  if (msg == NSPIM_UNLOAD) {
    g_ui.Cleanup();
  }
  return 0;
}

LRESULT CALLBACK HeaderMirrorProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                  UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
  if (msg == WM_SETTEXT && g_ui.hwndParent && IsWindow(g_ui.hwndParent)) {
    // Repaint the custom header band whenever NSIS updates 1037/1038 via MUI_HEADER_TEXT.
    RECT rcH{0, ScaleDpi(kTopBarDip, g_ui.dpi),
             ScaleDpi(kWinWidthDip, g_ui.dpi),
             ScaleDpi(kTopBarDip + kHeaderBandDip, g_ui.dpi)};
    InvalidateRect(g_ui.hwndParent, &rcH, FALSE);
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, HeaderMirrorProc, 9);
  }
  return r;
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

// Init(version, tagline, footerHint, langBtnText, langCallbackAddr, isUninstaller)
NSIS_EXPORT Init(HWND hwndParent, int string_size, WCHAR* variables,
                 stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);

  WCHAR ver[128] = {}, tagline[256] = {}, footer[256] = {}, langBtn[32] = {};
  nsis::PopString(ver, 128);
  nsis::PopString(tagline, 256);
  nsis::PopString(footer, 256);
  nsis::PopString(langBtn, 32);
  int langCb = nsis::PopInt();
  int isUninst = nsis::PopInt();

  if (extra && extra->exec_flags && extra->exec_flags->silent) {
    return;
  }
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
  rk::g_ui.version = ver;
  rk::g_ui.tagline = tagline;
  rk::g_ui.footerHint = footer;
  rk::g_ui.langBtnText = langBtn;
  rk::g_ui.langCallbackAddr = langCb;
  rk::g_ui.langId = nsis::GetLangId();
  rk::g_ui.dpi = rk::GetWindowDpiSafe(hwndParent);
  rk::g_ui.pal = rk::MakePalette(rk::DetectDarkMode());
  rk::g_ui.fonts.Rebuild(rk::g_ui.dpi, rk::g_ui.langId == 2052);
  rk::g_ui.RebuildBrushes();

  // Strip classic Win32 caption/border while preserving minimize & taskbar presence.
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

  // Watch hidden MUI2 header text controls (1037/1038) so MUI_HEADER_TEXT repaints our header band.
  if (HWND h1037 = GetDlgItem(hwndParent, 1037)) {
    SetWindowSubclass(h1037, rk::HeaderMirrorProc, 9, 0);
  }
  if (HWND h1038 = GetDlgItem(hwndParent, 1038)) {
    SetWindowSubclass(h1038, rk::HeaderMirrorProc, 9, 0);
  }

  rk::g_ui.initialized = true;
  rk::LayoutOuterChrome();
}

// UpdateChrome(tagline, footerHint, langBtnText, langId)
NSIS_EXPORT UpdateChrome(HWND hwndParent, int string_size, WCHAR* variables,
                         stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  WCHAR tagline[256] = {}, footer[256] = {}, langBtn[32] = {};
  nsis::PopString(tagline, 256);
  nsis::PopString(footer, 256);
  nsis::PopString(langBtn, 32);
  int langId = nsis::PopInt();

  if (!rk::g_ui.initialized) return;
  rk::g_ui.tagline = tagline;
  rk::g_ui.footerHint = footer;
  rk::g_ui.langBtnText = langBtn;
  rk::g_ui.langId = langId ? langId : nsis::GetLangId();
  rk::g_ui.fonts.Rebuild(rk::g_ui.dpi, rk::g_ui.langId == 2052);
  if (hwndParent && IsWindow(hwndParent)) {
    InvalidateRect(hwndParent, nullptr, FALSE);
  }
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
  if (hwndParent && IsWindow(hwndParent)) {
    InvalidateRect(hwndParent, nullptr, FALSE);
  }
}

// SetupWelcome(inner, title, text, img, f1t, f1d, f2t, f2d, f3t, f3d)
NSIS_EXPORT SetupWelcome(HWND, int string_size, WCHAR* variables,
                         stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND title = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND img   = nsis::PopHwnd();
  for (int i = 0; i < 3; ++i) {
    WCHAR ft[128] = {}, fd[256] = {};
    nsis::PopString(ft, 128);
    nsis::PopString(fd, 256);
    rk::g_ui.features[i].title = ft;
    rk::g_ui.features[i].desc = fd;
  }
  if (!rk::g_ui.initialized) return;
  rk::SetupWelcomePage(inner, title, text, img);
}

// SetupReinstall(inner, desc, r1, r2, r1Desc, r2Desc, r1Badge, r2Badge)
NSIS_EXPORT SetupReinstall(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND desc  = nsis::PopHwnd();
  HWND r1    = nsis::PopHwnd();
  HWND r2    = nsis::PopHwnd();
  WCHAR d1[256] = {}, d2[256] = {}, b1[64] = {}, b2[64] = {};
  nsis::PopString(d1, 256);
  nsis::PopString(d2, 256);
  nsis::PopString(b1, 64);
  nsis::PopString(b2, 64);
  if (!rk::g_ui.initialized) return;
  rk::SetupReinstallPage(inner, desc, r1, r2, d1, d2, b1, b2);
}

// SetupDirectory(inner, text, box, edit, browse, spaceReq, spaceAvail, labelText)
NSIS_EXPORT SetupDirectory(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND box   = nsis::PopHwnd();
  HWND edit  = nsis::PopHwnd();
  HWND browse = nsis::PopHwnd();
  HWND sReq  = nsis::PopHwnd();
  HWND sAvail = nsis::PopHwnd();
  WCHAR lbl[128] = {};
  nsis::PopString(lbl, 128);
  if (!rk::g_ui.initialized) return;
  rk::SetupDirectoryPage(inner, text, box, edit, browse, sReq, sAvail, lbl);
}

// SetupDataDir(inner, desc, label, edit, browse, tip)
NSIS_EXPORT SetupDataDir(HWND, int string_size, WCHAR* variables,
                         stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner  = nsis::PopHwnd();
  HWND desc   = nsis::PopHwnd();
  HWND label  = nsis::PopHwnd();
  HWND edit   = nsis::PopHwnd();
  HWND browse = nsis::PopHwnd();
  HWND tip    = nsis::PopHwnd();
  if (!rk::g_ui.initialized) return;
  rk::SetupDataDirPage(inner, desc, label, edit, browse, tip);
}

// SetupInstFiles(inner, status, prog, detailsBtn, log, showText, hideText, isUninst)
NSIS_EXPORT SetupInstFiles(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner  = nsis::PopHwnd();
  HWND status = nsis::PopHwnd();
  HWND prog   = nsis::PopHwnd();
  HWND btn    = nsis::PopHwnd();
  HWND log    = nsis::PopHwnd();
  WCHAR showTxt[128] = {}, hideTxt[128] = {};
  nsis::PopString(showTxt, 128);
  nsis::PopString(hideTxt, 128);
  int isUninst = nsis::PopInt();
  if (!rk::g_ui.initialized) return;
  rk::SetupInstFilesPage(inner, status, prog, btn, log, showTxt, hideTxt, isUninst != 0);
}

// SetupFinish(inner, title, text, img, runChk, desktopChk)
NSIS_EXPORT SetupFinish(HWND, int string_size, WCHAR* variables,
                        stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND title = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND img   = nsis::PopHwnd();
  HWND runC  = nsis::PopHwnd();
  HWND deskC = nsis::PopHwnd();
  if (!rk::g_ui.initialized) return;
  rk::SetupFinishPage(inner, title, text, img, runC, deskC);
}

// SetupUnConfirm(inner, text, locLabel, dirEdit, delChk, delHint)
NSIS_EXPORT SetupUnConfirm(HWND, int string_size, WCHAR* variables,
                           stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  HWND inner = nsis::PopHwnd();
  HWND text  = nsis::PopHwnd();
  HWND loc   = nsis::PopHwnd();
  HWND edit  = nsis::PopHwnd();
  HWND chk   = nsis::PopHwnd();
  WCHAR hint[256] = {};
  nsis::PopString(hint, 256);
  if (!rk::g_ui.initialized) return;
  rk::SetupUnConfirmPage(inner, text, loc, edit, chk, hint);
}

// RefreshChrome() — re-applies outer chrome button layout & redraws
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
