#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <objidl.h>
#include <gdiplus.h>
#include <cmath>
#include <cstring>

namespace rk {

// RikkaHub design tokens (aligned 1:1 with web-ui/app/app.css A0 theme)
struct Palette {
  bool dark = false;

  // Core surfaces
  COLORREF canvas;          // Outer warm cream #F2EEE6 / dark charcoal #191A1A
  COLORREF surface;         // Elevated card/input #FFFFFF / #202221
  COLORREF surfaceSubtle;   // Secondary linen #FAF9F5 / #1D1F1E
  COLORREF footerBg;        // Footer action bar #F6F4EF / #1F2120
  COLORREF hoverBg;         // Subtle hover fill #EAE5DC / #292C2B
  COLORREF activeBg;        // Subtle active fill #E2DDD3 / #303433

  // Brand panel (hero split left pane)
  COLORREF brandBgTop;      // Deep forest green #2D4739 / deep charcoal-pine #1B2420
  COLORREF brandBgBottom;   // Richer pine #21362B / deeper #141B18
  COLORREF brandText;       // Cream white #F8F6F1 / #EFF3F0
  COLORREF brandSubtext;    // Muted light #C6D4CC / #8FA599
  COLORREF brandRing;       // Subtle geometric accent ring

  // Brand primary CTA & accents
  COLORREF primary;         // #2D4739 / #36D385
  COLORREF primaryHover;    // #23382D / #48DC92
  COLORREF primaryPressed;  // #1B2C23 / #2AC277
  COLORREF primaryText;     // #FFFFFF / #0E1612
  COLORREF primarySoft;     // Soft tint badge/selected bg #E4ECE7 / #1D3328
  COLORREF primarySoftText; // Badge text #243C30 / #5CE29E

  // Text hierarchy
  COLORREF textPrimary;     // #181B19 / #EBEEEC
  COLORREF textSecondary;   // #595E5B / #9DA3A0
  COLORREF textTertiary;    // #848986 / #6E7471

  // Borders & hairlines
  COLORREF border;          // #DDD9D0 / #313533
  COLORREF borderHover;     // #C6C1B6 / #434946
  COLORREF divider;         // #E6E2D9 / #282B2A
  COLORREF windowBorder;    // Outer crisp 1px edge #D2CEC4 / #363A38

  // Semantic accents
  COLORREF success;         // #287D46 / #36D385
  COLORREF successSoft;     // #E6F3EA / #1A3024
  COLORREF infoBg;          // #F4EFE3 / #26251F
  COLORREF infoBorder;      // #E3D9C1 / #3E3A2A
  COLORREF infoText;        // #6B5724 / #D8C285
  COLORREF danger;          // #B64A34 / #E56555
  COLORREF dangerSoft;      // #F9ECE9 / #35211F
  COLORREF closeHover;      // #C42B1C / #C42B1C
};

inline bool DetectDarkMode() {
  // Allow explicit theme override for deterministic visual QA.
  WCHAR env[32] = {};
  if (GetEnvironmentVariableW(L"RIKKAHUB_INSTALLER_THEME", env, 32) > 0) {
    if (lstrcmpiW(env, L"dark") == 0) return true;
    if (lstrcmpiW(env, L"light") == 0) return false;
  }
  DWORD val = 1;
  DWORD size = sizeof(val);
  HKEY hKey = nullptr;
  if (RegOpenKeyExW(
          HKEY_CURRENT_USER,
          L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
          0, KEY_READ, &hKey) == ERROR_SUCCESS) {
    RegQueryValueExW(hKey, L"AppsUseLightTheme", nullptr, nullptr,
                     reinterpret_cast<LPBYTE>(&val), &size);
    RegCloseKey(hKey);
  }
  return val == 0;
}

inline Palette MakePalette(bool dark) {
  Palette p{};
  p.dark = dark;
  if (!dark) {
    p.canvas          = RGB(0xF2, 0xEE, 0xE6);
    p.surface         = RGB(0xFF, 0xFF, 0xFF);
    p.surfaceSubtle   = RGB(0xFA, 0xF9, 0xF5);
    p.footerBg        = RGB(0xF6, 0xF4, 0xEF);
    p.hoverBg         = RGB(0xEA, 0xE5, 0xDC);
    p.activeBg        = RGB(0xE0, 0xDA, 0xCF);

    p.brandBgTop      = RGB(0x2D, 0x47, 0x39);
    p.brandBgBottom   = RGB(0x1F, 0x34, 0x29);
    p.brandText       = RGB(0xF7, 0xF5, 0xF0);
    p.brandSubtext    = RGB(0xC2, 0xD2, 0xC9);
    p.brandRing       = RGB(0x3D, 0x5B, 0x4B);

    p.primary         = RGB(0x2D, 0x47, 0x39);
    p.primaryHover    = RGB(0x23, 0x38, 0x2D);
    p.primaryPressed  = RGB(0x1B, 0x2C, 0x23);
    p.primaryText     = RGB(0xFF, 0xFF, 0xFF);
    p.primarySoft     = RGB(0xE3, 0xEC, 0xE7);
    p.primarySoftText = RGB(0x24, 0x3D, 0x30);

    p.textPrimary     = RGB(0x18, 0x1B, 0x19);
    p.textSecondary   = RGB(0x5A, 0x5F, 0x5C);
    p.textTertiary    = RGB(0x82, 0x87, 0x84);

    p.border          = RGB(0xDC, 0xD7, 0xCE);
    p.borderHover     = RGB(0xC4, 0xBE, 0xB3);
    p.divider         = RGB(0xE6, 0xE2, 0xD9);
    p.windowBorder    = RGB(0xD2, 0xCD, 0xC3);

    p.success         = RGB(0x28, 0x7D, 0x46);
    p.successSoft     = RGB(0xE5, 0xF3, 0xEA);
    p.infoBg          = RGB(0xF6, 0xF0, 0xE2);
    p.infoBorder      = RGB(0xE4, 0xD9, 0xC1);
    p.infoText        = RGB(0x6B, 0x56, 0x24);
    p.danger          = RGB(0xB6, 0x4A, 0x34);
    p.dangerSoft      = RGB(0xFA, 0xEC, 0xE9);
    p.closeHover      = RGB(0xC4, 0x2B, 0x1C);
  } else {
    p.canvas          = RGB(0x19, 0x1A, 0x1A);
    p.surface         = RGB(0x21, 0x23, 0x22);
    p.surfaceSubtle   = RGB(0x1D, 0x1F, 0x1E);
    p.footerBg        = RGB(0x1E, 0x20, 0x1F);
    p.hoverBg         = RGB(0x2A, 0x2D, 0x2C);
    p.activeBg        = RGB(0x32, 0x36, 0x34);

    p.brandBgTop      = RGB(0x1D, 0x28, 0x23);
    p.brandBgBottom   = RGB(0x13, 0x1A, 0x17);
    p.brandText       = RGB(0xEE, 0xF3, 0xF0);
    p.brandSubtext    = RGB(0x90, 0xA5, 0x9A);
    p.brandRing       = RGB(0x28, 0x3B, 0x32);

    p.primary         = RGB(0x36, 0xD3, 0x85);
    p.primaryHover    = RGB(0x49, 0xDC, 0x93);
    p.primaryPressed  = RGB(0x2A, 0xBD, 0x74);
    p.primaryText     = RGB(0x0E, 0x17, 0x12);
    p.primarySoft     = RGB(0x1C, 0x32, 0x27);
    p.primarySoftText = RGB(0x5B, 0xE3, 0x9F);

    p.textPrimary     = RGB(0xEB, 0xEE, 0xEC);
    p.textSecondary   = RGB(0x9E, 0xA4, 0xA1);
    p.textTertiary    = RGB(0x70, 0x76, 0x73);

    p.border          = RGB(0x32, 0x36, 0x34);
    p.borderHover     = RGB(0x46, 0x4C, 0x49);
    p.divider         = RGB(0x28, 0x2B, 0x2A);
    p.windowBorder    = RGB(0x38, 0x3C, 0x3A);

    p.success         = RGB(0x36, 0xD3, 0x85);
    p.successSoft     = RGB(0x1B, 0x31, 0x25);
    p.infoBg          = RGB(0x26, 0x24, 0x1D);
    p.infoBorder      = RGB(0x3F, 0x3A, 0x2A);
    p.infoText        = RGB(0xDC, 0xC6, 0x88);
    p.danger          = RGB(0xE5, 0x65, 0x55);
    p.dangerSoft      = RGB(0x36, 0x22, 0x20);
    p.closeHover      = RGB(0xC4, 0x2B, 0x1C);
  }
  return p;
}

inline Gdiplus::Color ToGdip(COLORREF c, BYTE alpha = 255) {
  return Gdiplus::Color(alpha, GetRValue(c), GetGValue(c), GetBValue(c));
}

inline COLORREF LerpColor(COLORREF a, COLORREF b, float t) {
  if (t <= 0.0f) return a;
  if (t >= 1.0f) return b;
  int r = static_cast<int>(GetRValue(a) + (GetRValue(b) - GetRValue(a)) * t + 0.5f);
  int g = static_cast<int>(GetGValue(a) + (GetGValue(b) - GetGValue(a)) * t + 0.5f);
  int bl = static_cast<int>(GetBValue(a) + (GetBValue(b) - GetBValue(a)) * t + 0.5f);
  return RGB(r, g, bl);
}

inline float EaseOutCubic(float t) {
  float inv = 1.0f - t;
  return 1.0f - inv * inv * inv;
}

inline UINT GetWindowDpiSafe(HWND hwnd) {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
    auto fn = reinterpret_cast<GetDpiForWindowFn>(
        GetProcAddress(user32, "GetDpiForWindow"));
    if (fn && hwnd) {
      UINT d = fn(hwnd);
      if (d >= 72 && d <= 480) return d;
    }
  }
  HDC hdc = GetDC(hwnd);
  UINT dpi = hdc ? static_cast<UINT>(GetDeviceCaps(hdc, LOGPIXELSX)) : 96;
  if (hdc) ReleaseDC(hwnd, hdc);
  return dpi ? dpi : 96;
}

inline int ScaleDpi(int dip, UINT dpi) {
  return MulDiv(dip, static_cast<int>(dpi), 96);
}

inline float ScaleDpiF(float dip, UINT dpi) {
  return dip * (static_cast<float>(dpi) / 96.0f);
}

inline void AddRoundRectPath(Gdiplus::GraphicsPath& path, Gdiplus::RectF r, float radius) {
  if (radius <= 0.5f) {
    path.AddRectangle(r);
    return;
  }
  float d = radius * 2.0f;
  if (d > r.Width) d = r.Width;
  if (d > r.Height) d = r.Height;
  path.AddArc(r.X, r.Y, d, d, 180.0f, 90.0f);
  path.AddArc(r.X + r.Width - d, r.Y, d, d, 270.0f, 90.0f);
  path.AddArc(r.X + r.Width - d, r.Y + r.Height - d, d, d, 0.0f, 90.0f);
  path.AddArc(r.X, r.Y + r.Height - d, d, d, 90.0f, 90.0f);
  path.CloseFigure();
}

inline void FillRoundRect(Gdiplus::Graphics& g, Gdiplus::RectF r, float radius,
                          Gdiplus::Color fill) {
  Gdiplus::GraphicsPath path;
  AddRoundRectPath(path, r, radius);
  Gdiplus::SolidBrush br(fill);
  g.FillPath(&br, &path);
}

inline void StrokeRoundRect(Gdiplus::Graphics& g, Gdiplus::RectF r, float radius,
                            Gdiplus::Color stroke, float width = 1.0f) {
  Gdiplus::GraphicsPath path;
  AddRoundRectPath(path, r, radius);
  Gdiplus::Pen pen(stroke, width);
  pen.SetAlignment(Gdiplus::PenAlignmentInset);
  g.DrawPath(&pen, &path);
}

// Crisp vector RikkaHub Bunny Mark (exact geometry from web-ui/public/splash.html,
// viewBox="227 79 680 976"). Rendered via GDI+ Bezier curves for razor-sharp HiDPI scaling.
namespace detail {

inline bool ReadSvgFloat(const char*& p, float& out) {
  while (*p == ' ' || *p == ',' || *p == '\t' || *p == '\n' || *p == '\r') ++p;
  if (!*p) return false;
  char* end = nullptr;
  float v = strtof(p, &end);
  if (end == p) return false;
  out = v;
  p = end;
  return true;
}

inline void AppendSvgPath(Gdiplus::GraphicsPath& path, const char* d) {
  float cx = 0, cy = 0, sx = 0, sy = 0;
  float lastCtrlX = 0, lastCtrlY = 0;
  char prevCmd = 0;
  const char* p = d;
  while (*p) {
    while (*p == ' ' || *p == ',' || *p == '\t' || *p == '\n' || *p == '\r') ++p;
    if (!*p) break;
    char cmd = *p;
    if ((cmd >= 'A' && cmd <= 'Z') || (cmd >= 'a' && cmd <= 'z')) {
      ++p;
    } else {
      cmd = prevCmd;
      if (cmd == 'M') cmd = 'L';
      else if (cmd == 'm') cmd = 'l';
    }
    bool rel = (cmd >= 'a' && cmd <= 'z');
    char ucmd = rel ? static_cast<char>(cmd - 32) : cmd;

    if (ucmd == 'M') {
      float x, y;
      if (!ReadSvgFloat(p, x) || !ReadSvgFloat(p, y)) break;
      if (rel) { x += cx; y += cy; }
      path.StartFigure();
      cx = sx = x; cy = sy = y;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'L') {
      float x, y;
      if (!ReadSvgFloat(p, x) || !ReadSvgFloat(p, y)) break;
      if (rel) { x += cx; y += cy; }
      path.AddLine(cx, cy, x, y);
      cx = x; cy = y;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'H') {
      float x;
      if (!ReadSvgFloat(p, x)) break;
      if (rel) x += cx;
      path.AddLine(cx, cy, x, cy);
      cx = x;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'V') {
      float y;
      if (!ReadSvgFloat(p, y)) break;
      if (rel) y += cy;
      path.AddLine(cx, cy, cx, y);
      cy = y;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'C') {
      float x1, y1, x2, y2, x, y;
      if (!ReadSvgFloat(p, x1) || !ReadSvgFloat(p, y1) ||
          !ReadSvgFloat(p, x2) || !ReadSvgFloat(p, y2) ||
          !ReadSvgFloat(p, x)  || !ReadSvgFloat(p, y)) break;
      if (rel) {
        x1 += cx; y1 += cy; x2 += cx; y2 += cy; x += cx; y += cy;
      }
      path.AddBezier(cx, cy, x1, y1, x2, y2, x, y);
      lastCtrlX = x2; lastCtrlY = y2;
      cx = x; cy = y;
    } else if (ucmd == 'S') {
      float x2, y2, x, y;
      if (!ReadSvgFloat(p, x2) || !ReadSvgFloat(p, y2) ||
          !ReadSvgFloat(p, x)  || !ReadSvgFloat(p, y)) break;
      float x1 = (prevCmd == 'C' || prevCmd == 'c' || prevCmd == 'S' || prevCmd == 's')
                     ? (2.0f * cx - lastCtrlX) : cx;
      float y1 = (prevCmd == 'C' || prevCmd == 'c' || prevCmd == 'S' || prevCmd == 's')
                     ? (2.0f * cy - lastCtrlY) : cy;
      if (rel) { x2 += cx; y2 += cy; x += cx; y += cy; }
      path.AddBezier(cx, cy, x1, y1, x2, y2, x, y);
      lastCtrlX = x2; lastCtrlY = y2;
      cx = x; cy = y;
    } else if (ucmd == 'Z') {
      path.CloseFigure();
      cx = sx; cy = sy;
      lastCtrlX = cx; lastCtrlY = cy;
    } else {
      break;
    }
    prevCmd = cmd;
  }
}

}  // namespace detail

inline void DrawRikkaHubLogo(Gdiplus::Graphics& g, float x, float y, float height,
                             Gdiplus::Color color) {
  // Original viewBox: x=227, y=79, w=680, h=976 (aspect ~0.6967)
  static const char* kPathOutline =
      "M876.11 661.31 777.97 491.4c-7.69-13.37-17.78-24.86-30.02-34.32-3.4-2.64-4.91-6.56-4.16-10.34"
      "l29.27-128.16c2.01-8.7 2.01-18.04 0-26.87l-35.45-155.78C731.3 108.3 707.09 89 678.7 89h-31.03"
      "c-28.38 0-52.47 19.3-58.78 46.93l-22.08 96.75-22.07-96.75C538.43 108.3 514.34 89 485.96 89"
      "h-31.03c-28.39 0-52.6 19.3-58.91 46.93l-35.45 155.78c-2.02 8.83-2.02 18.17 0 26.87l29.14 128.16"
      "c.88 3.78-.63 7.7-4.03 10.34-12.24 9.46-22.33 20.95-30.03 34.32l-98.13 169.91"
      "c-27.38 47.55-27.38 106.59 0 154.01l87.91 152.38c27.5 47.44 78.59 76.95 133.46 76.95h175.85"
      "c54.87 0 105.96-29.51 133.45-76.95l87.92-152.38c13.75-23.71 20.56-50.32 20.56-76.94"
      "s-6.81-53.23-20.56-77.07Z"
      "M832.34 790.1l-87.92 152.38c-18.41 31.91-52.73 51.72-89.68 51.72H478.89"
      "c-36.95 0-71.27-19.81-89.68-51.72L301.16 790.1c-18.42-31.91-18.42-71.65.12-103.57l98.02-169.9"
      "c4.41-7.57 10.21-14.26 17.28-19.68 18.8-14.51 27.62-38.6 22.33-61.44l-29.14-128.16"
      "c-.38-1.38-.38-2.9 0-4.41l35.44-155.78c1.01-4.55 5.05-7.7 9.72-7.7h31.03"
      "c4.66 0 8.58 3.15 9.59 7.7l35.57 155.78c.25 1.51.25 3.03 0 4.41l-23.09 101.3"
      "c-4.16 18.03.13 36.7 11.6 51.08 11.49 14.38 28.77 22.71 47.18 22.71 18.42 0 35.7-8.33 47.18-22.71"
      "s15.77-33.05 11.6-51.08l-23.08-101.3c-.25-1.38-.25-2.9 0-4.41l35.57-155.78"
      "c1.01-4.55 4.92-7.7 9.59-7.7h31.03c4.67 0 8.58 3.15 9.72 7.7l35.44 155.78"
      "c.38 1.51.38 3.03 0 4.41l-29.14 128.16c-5.29 22.84 3.53 46.93 22.33 61.44"
      " 7.07 5.42 12.87 12.11 17.28 19.68l98.01 169.9c18.55 31.92 18.55 71.66 0 103.57Z"
      "M557.22 419.87l9.59-42.13 9.59 42.13c1.01 4.04-.76 7.06-1.89 8.46-1.14 1.38-3.53 3.65-7.7 3.65"
      "-4.16 0-6.55-2.27-7.69-3.65-1.14-1.4-2.91-4.42-1.9-8.46Z";
  static const char* kPathEyes =
      "M464.71 879c-18.69 0-33.84-15.14-33.84-33.83V712.86c0-18.69 15.15-33.83 33.84-33.83"
      " 18.68 0 33.83 15.14 33.83 33.83v132.31c0 18.69-15.15 33.83-33.83 33.83Z"
      "m203 0c-18.69 0-33.83-15.14-33.83-33.83V712.86c0-18.69 15.14-33.83 33.83-33.83"
      "s33.83 15.14 33.83 33.83v132.31c0 18.69-15.14 33.83-33.83 33.83Z";

  Gdiplus::GraphicsState st = g.Save();
  float scale = height / 976.0f;
  g.TranslateTransform(x - 227.0f * scale, y - 79.0f * scale);
  g.ScaleTransform(scale, scale);

  Gdiplus::GraphicsPath outline(Gdiplus::FillModeAlternate);
  detail::AppendSvgPath(outline, kPathOutline);
  Gdiplus::GraphicsPath eyes(Gdiplus::FillModeWinding);
  detail::AppendSvgPath(eyes, kPathEyes);

  Gdiplus::SolidBrush br(color);
  Gdiplus::Pen pen(color, 18.0f);
  pen.SetLineJoin(Gdiplus::LineJoinRound);
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);

  g.FillPath(&br, &outline);
  g.DrawPath(&pen, &outline);
  g.FillPath(&br, &eyes);

  g.Restore(st);
}

// Clean minimalist vector icons for Welcome features, Finish badge, Tips, and Chrome
inline void DrawCheckIcon(Gdiplus::Graphics& g, float cx, float cy, float size,
                          Gdiplus::Color color, float strokeWidth = 2.0f) {
  Gdiplus::Pen pen(color, strokeWidth);
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);
  pen.SetLineJoin(Gdiplus::LineJoinRound);
  Gdiplus::PointF pts[3] = {
      {cx - size * 0.36f, cy + size * 0.02f},
      {cx - size * 0.08f, cy + size * 0.30f},
      {cx + size * 0.38f, cy - size * 0.28f},
  };
  g.DrawLines(&pen, pts, 3);
}

inline void DrawInfoIcon(Gdiplus::Graphics& g, float cx, float cy, float r,
                         Gdiplus::Color color) {
  Gdiplus::Pen pen(color, 1.5f);
  g.DrawEllipse(&pen, cx - r, cy - r, r * 2.0f, r * 2.0f);
  Gdiplus::SolidBrush br(color);
  float dot = r * 0.24f;
  g.FillEllipse(&br, cx - dot, cy - r * 0.52f, dot * 2.0f, dot * 2.0f);
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);
  g.DrawLine(&pen, cx, cy - r * 0.05f, cx, cy + r * 0.48f);
}

inline void DrawFeatureIcon(Gdiplus::Graphics& g, int index, float cx, float cy, float r,
                            Gdiplus::Color color) {
  Gdiplus::Pen pen(color, 1.55f);
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);
  pen.SetLineJoin(Gdiplus::LineJoinRound);
  if (index == 0) {
    // Sparkle / multi-model diamond star
    Gdiplus::PointF pts[8] = {
        {cx, cy - r},
        {cx + r * 0.28f, cy - r * 0.28f},
        {cx + r, cy},
        {cx + r * 0.28f, cy + r * 0.28f},
        {cx, cy + r},
        {cx - r * 0.28f, cy + r * 0.28f},
        {cx - r, cy},
        {cx - r * 0.28f, cy - r * 0.28f},
    };
    g.DrawPolygon(&pen, pts, 8);
  } else if (index == 1) {
    // Stacked layers / workspace tools
    Gdiplus::PointF top[4] = {
        {cx, cy - r * 0.85f}, {cx + r * 0.9f, cy - r * 0.35f},
        {cx, cy + r * 0.15f}, {cx - r * 0.9f, cy - r * 0.35f},
    };
    g.DrawPolygon(&pen, top, 4);
    g.DrawLine(&pen, cx - r * 0.85f, cy + r * 0.18f, cx, cy + r * 0.62f);
    g.DrawLine(&pen, cx, cy + r * 0.62f, cx + r * 0.85f, cy + r * 0.18f);
  } else {
    // Shield / local-first privacy
    Gdiplus::GraphicsPath shield;
    shield.AddLine(cx, cy - r * 0.92f, cx + r * 0.78f, cy - r * 0.56f);
    shield.AddLine(cx + r * 0.78f, cy - r * 0.56f, cx + r * 0.78f, cy + r * 0.05f);
    shield.AddBezier(cx + r * 0.78f, cy + r * 0.05f,
                     cx + r * 0.78f, cy + r * 0.62f,
                     cx + r * 0.30f, cy + r * 0.82f,
                     cx, cy + r * 0.96f);
    shield.AddBezier(cx, cy + r * 0.96f,
                     cx - r * 0.30f, cy + r * 0.82f,
                     cx - r * 0.78f, cy + r * 0.62f,
                     cx - r * 0.78f, cy + r * 0.05f);
    shield.AddLine(cx - r * 0.78f, cy + r * 0.05f, cx - r * 0.78f, cy - r * 0.56f);
    shield.CloseFigure();
    g.DrawPath(&pen, &shield);
  }
}

struct FontSet {
  HFONT heroTitle = nullptr;   // 20pt SemiBold
  HFONT pageTitle = nullptr;   // 14.5pt SemiBold
  HFONT cardTitle = nullptr;   // 10pt SemiBold
  HFONT body = nullptr;        // 9.5pt Regular
  HFONT bodyMedium = nullptr;  // 9.5pt SemiBold
  HFONT caption = nullptr;     // 8.5pt Regular
  HFONT badge = nullptr;       // 8pt SemiBold
  HFONT brandName = nullptr;   // 15pt SemiBold
  HFONT topBrand = nullptr;    // 9.5pt SemiBold
  bool isCjk = false;

  void Destroy() {
    HFONT* all[] = {&heroTitle, &pageTitle, &cardTitle, &body, &bodyMedium,
                    &caption, &badge, &brandName, &topBrand};
    for (HFONT* f : all) {
      if (*f) { DeleteObject(*f); *f = nullptr; }
    }
  }

  static HFONT MakeFont(const WCHAR* face, float pt, int weight, UINT dpi) {
    int h = -static_cast<int>(pt * static_cast<float>(dpi) / 72.0f + 0.5f);
    return CreateFontW(h, 0, 0, 0, weight, FALSE, FALSE, FALSE,
                       DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                       CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, face);
  }

  void Rebuild(UINT dpi, bool cjk) {
    Destroy();
    isCjk = cjk;
    const WCHAR* face = cjk ? L"Microsoft YaHei UI" : L"Segoe UI";
    heroTitle  = MakeFont(face, cjk ? 19.5f : 20.5f, FW_SEMIBOLD, dpi);
    pageTitle  = MakeFont(face, cjk ? 14.0f : 14.5f, FW_SEMIBOLD, dpi);
    cardTitle  = MakeFont(face, 10.0f, FW_SEMIBOLD, dpi);
    body       = MakeFont(face, 9.5f,  FW_NORMAL,   dpi);
    bodyMedium = MakeFont(face, 9.5f,  FW_SEMIBOLD, dpi);
    caption    = MakeFont(face, 8.5f,  FW_NORMAL,   dpi);
    badge      = MakeFont(face, 8.0f,  FW_SEMIBOLD, dpi);
    brandName  = MakeFont(L"Segoe UI", 16.0f, FW_SEMIBOLD, dpi);
    topBrand   = MakeFont(L"Segoe UI", 9.5f,  FW_SEMIBOLD, dpi);
  }
};

}  // namespace rk
