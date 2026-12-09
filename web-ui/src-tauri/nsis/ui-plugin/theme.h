#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <objidl.h>
#include <gdiplus.h>
#include <cmath>
#include <cstring>
#include <string>
#include <vector>

namespace rk {

// Clean, restrained, native Windows 11 Fluent neutral palette.
// Pure white / neutral zinc dark canvas, obsidian / off-white primary CTA,
// steel blue accent reserved strictly for active selection, focus, and progress.
struct Palette {
  bool dark = false;

  // Surfaces
  COLORREF canvas;          // Main window surface (#FFFFFF / #18181B)
  COLORREF surface;         // Interactive control fill (#FFFFFF / #202024)
  COLORREF surfaceSubtle;   // Recessed / read-only / footer (#F7F8FA / #1C1C20)
  COLORREF hoverBg;         // Subtle hover wash (#F3F4F6 / #27272C)
  COLORREF activeBg;        // Pressed wash (#E9EBEF / #303037)

  // Primary CTA (high-contrast monochrome — timeless, never clashes)
  COLORREF ctaFill;         // #18191D / #F4F4F6
  COLORREF ctaHover;        // #2B2D34 / #FFFFFF
  COLORREF ctaPressed;      // #0E0F12 / #E4E4E7
  COLORREF ctaText;         // #FFFFFF / #141417

  // Selection & Focus Accent (calm steel blue)
  COLORREF accent;          // #2563EB / #3B82F6
  COLORREF accentSoft;      // #EFF6FF / #1B2840
  COLORREF accentSoftText;  // #1D4ED8 / #93C5FD

  // Text hierarchy
  COLORREF textPrimary;     // #141518 / #F4F4F6
  COLORREF textSecondary;   // #5C616B / #A1A1AA
  COLORREF textTertiary;    // #8A909C / #71717A

  // Borders & hairlines
  COLORREF border;          // #E5E7EB / #2C2C32
  COLORREF borderHover;     // #CFD4DC / #3F3F48
  COLORREF divider;         // #ECEEF2 / #26262B
  COLORREF windowBorder;    // #DCDFE5 / #323239

  // Semantic accents
  COLORREF success;         // #16A34A / #22C55E
  COLORREF successSoft;     // #F0FDF4 / #16291D
  COLORREF danger;          // #DC2626 / #F87171
  COLORREF dangerSoft;      // #FEF2F2 / #2C191A
  COLORREF closeHover;      // #C42B1C / #C42B1C
};

inline bool DetectDarkMode() {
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
    p.canvas         = RGB(0xFF, 0xFF, 0xFF);
    p.surface        = RGB(0xFF, 0xFF, 0xFF);
    p.surfaceSubtle  = RGB(0xF7, 0xF8, 0xFA);
    p.hoverBg        = RGB(0xF2, 0xF4, 0xF7);
    p.activeBg       = RGB(0xE8, 0xEB, 0xF0);

    p.ctaFill        = RGB(0x18, 0x19, 0x1D);
    p.ctaHover       = RGB(0x2B, 0x2D, 0x35);
    p.ctaPressed     = RGB(0x0E, 0x0F, 0x12);
    p.ctaText        = RGB(0xFF, 0xFF, 0xFF);

    p.accent         = RGB(0x25, 0x63, 0xEB);
    p.accentSoft     = RGB(0xEF, 0xF6, 0xFF);
    p.accentSoftText = RGB(0x1D, 0x4E, 0xD8);

    p.textPrimary    = RGB(0x14, 0x15, 0x18);
    p.textSecondary  = RGB(0x5C, 0x61, 0x6B);
    p.textTertiary   = RGB(0x8A, 0x90, 0x9C);

    p.border         = RGB(0xE4, 0xE7, 0xEC);
    p.borderHover    = RGB(0xCD, 0xD3, 0xDC);
    p.divider        = RGB(0xEE, 0xF0, 0xF3);
    p.windowBorder   = RGB(0xDC, 0xE0, 0xE6);

    p.success        = RGB(0x16, 0xA3, 0x4A);
    p.successSoft    = RGB(0xEC, 0xFD, 0xF3);
    p.danger         = RGB(0xDC, 0x26, 0x26);
    p.dangerSoft     = RGB(0xFE, 0xF2, 0xF2);
    p.closeHover     = RGB(0xC4, 0x2B, 0x1C);
  } else {
    p.canvas         = RGB(0x18, 0x18, 0x1B);
    p.surface        = RGB(0x20, 0x20, 0x24);
    p.surfaceSubtle  = RGB(0x1C, 0x1C, 0x20);
    p.hoverBg        = RGB(0x27, 0x27, 0x2C);
    p.activeBg       = RGB(0x30, 0x30, 0x37);

    p.ctaFill        = RGB(0xF4, 0xF4, 0xF6);
    p.ctaHover       = RGB(0xFF, 0xFF, 0xFF);
    p.ctaPressed     = RGB(0xDF, 0xDF, 0xE4);
    p.ctaText        = RGB(0x14, 0x14, 0x17);

    p.accent         = RGB(0x3B, 0x82, 0xF6);
    p.accentSoft     = RGB(0x1B, 0x27, 0x3D);
    p.accentSoftText = RGB(0x93, 0xC5, 0xFD);

    p.textPrimary    = RGB(0xF4, 0xF4, 0xF6);
    p.textSecondary  = RGB(0xA1, 0xA1, 0xAA);
    p.textTertiary   = RGB(0x71, 0x71, 0x7A);

    p.border         = RGB(0x2D, 0x2D, 0x34);
    p.borderHover    = RGB(0x41, 0x41, 0x4B);
    p.divider        = RGB(0x26, 0x26, 0x2C);
    p.windowBorder   = RGB(0x34, 0x34, 0x3C);

    p.success        = RGB(0x22, 0xC5, 0x5E);
    p.successSoft    = RGB(0x16, 0x29, 0x1D);
    p.danger         = RGB(0xF8, 0x71, 0x71);
    p.dangerSoft     = RGB(0x2C, 0x19, 0x1A);
    p.closeHover     = RGB(0xC4, 0x2B, 0x1C);
  }
  return p;
}

inline Gdiplus::Color ToGdip(COLORREF c, BYTE alpha = 255) {
  return Gdiplus::Color(alpha, GetRValue(c), GetGValue(c), GetBValue(c));
}

inline COLORREF LerpColor(COLORREF a, COLORREF b, float t) {
  if (t <= 0.0f) return a;
  if (t >= 1.0f) return b;
  int r  = static_cast<int>(GetRValue(a) + (GetRValue(b) - GetRValue(a)) * t + 0.5f);
  int g  = static_cast<int>(GetGValue(a) + (GetGValue(b) - GetGValue(a)) * t + 0.5f);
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
  if (radius <= 0.5f || r.Width <= 1.0f || r.Height <= 1.0f) {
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

// Pixel-uniform rounded border: always inset by width*0.5 and use PenAlignmentCenter
// (avoids GDI+'s PenAlignmentInset rasterizer gap artifacts along bottom/right edges).
inline void StrokeRoundRect(Gdiplus::Graphics& g, Gdiplus::RectF r, float radius,
                            Gdiplus::Color stroke, float width = 1.0f) {
  float half = width * 0.5f;
  Gdiplus::RectF inset(r.X + half, r.Y + half, r.Width - width, r.Height - width);
  float innerRad = radius - half;
  if (innerRad < 0.0f) innerRad = 0.0f;
  Gdiplus::GraphicsPath path;
  AddRoundRectPath(path, inset, innerRad);
  Gdiplus::Pen pen(stroke, width);
  pen.SetAlignment(Gdiplus::PenAlignmentCenter);
  g.DrawPath(&pen, &path);
}

// Custom multi-line paragraph renderer with proper line-height (1.5x default),
// wrapping both Latin words and CJK characters cleanly without Win32 STATIC cramping.
inline int DrawParagraph(HDC hdc, HFONT font, COLORREF color, const std::wstring& text,
                         RECT rc, UINT alignFlags = DT_LEFT, float lineHeightMul = 1.48f) {
  if (text.empty()) return 0;
  HGDIOBJ oldF = SelectObject(hdc, font);
  SetBkMode(hdc, TRANSPARENT);
  SetTextColor(hdc, color);

  TEXTMETRICW tm{};
  GetTextMetricsW(hdc, &tm);
  int lineH = static_cast<int>(static_cast<float>(tm.tmHeight) * lineHeightMul + 0.5f);
  int maxW = rc.right - rc.left;
  if (maxW <= 0) {
    SelectObject(hdc, oldF);
    return 0;
  }

  // Word/CJK greedy line breaker
  std::vector<std::wstring> lines;
  auto isBreakable = [](WCHAR c) -> bool {
    return c == L' ' || c == L'\t' || (c >= 0x2E80 && c <= 0x9FFF) ||
           (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFF00 && c <= 0xFFEF);
  };

  size_t i = 0;
  const size_t n = text.size();
  while (i < n) {
    if (text[i] == L'\r') { ++i; continue; }
    if (text[i] == L'\n') { lines.emplace_back(); ++i; continue; }
    size_t start = i;
    size_t lastGood = start;
    while (i < n && text[i] != L'\n' && text[i] != L'\r') {
      size_t next = i + 1;
      SIZE sz{};
      GetTextExtentPoint32W(hdc, text.c_str() + start, static_cast<int>(next - start), &sz);
      if (sz.cx > maxW && next - start > 1) {
        if (lastGood > start) {
          i = lastGood;
        }
        break;
      }
      i = next;
      if (isBreakable(text[i - 1])) lastGood = i;
    }
    std::wstring line = text.substr(start, i - start);
    while (!line.empty() && line.back() == L' ') line.pop_back();
    lines.push_back(std::move(line));
    while (i < n && text[i] == L' ') ++i;
    if (i < n && text[i] == L'\r') ++i;
    if (i < n && text[i] == L'\n') ++i;
  }

  int y = rc.top;
  for (const auto& line : lines) {
    if (y >= rc.bottom) break;
    RECT lr{rc.left, y, rc.right, y + lineH};
    DrawTextW(hdc, line.c_str(), -1, &lr, alignFlags | DT_TOP | DT_SINGLELINE | DT_NOPREFIX);
    y += lineH;
  }

  SelectObject(hdc, oldF);
  return y - rc.top;
}

// Crisp vector RikkaHub Bunny Mark (exact geometry from web-ui/public/splash.html,
// viewBox="227 79 680 976").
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
      if (rel) { x1 += cx; y1 += cy; x2 += cx; y2 += cy; x += cx; y += cy; }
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

inline int CALLBACK CheckFontEnumProc(const LOGFONTW*, const TEXTMETRICW*, DWORD, LPARAM lp) {
  *reinterpret_cast<bool*>(lp) = true;
  return 0;
}

inline bool HasSystemFont(const WCHAR* faceName) {
  bool found = false;
  HDC hdc = GetDC(nullptr);
  if (hdc) {
    LOGFONTW lf{};
    lf.lfCharSet = DEFAULT_CHARSET;
    lstrcpynW(lf.lfFaceName, faceName, LF_FACESIZE);
    EnumFontFamiliesExW(hdc, &lf, CheckFontEnumProc, reinterpret_cast<LPARAM>(&found), 0);
    ReleaseDC(nullptr, hdc);
  }
  return found;
}

}  // namespace detail

inline void DrawRikkaHubLogo(Gdiplus::Graphics& g, float x, float y, float height,
                             Gdiplus::Color color) {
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

inline void DrawCheckIcon(Gdiplus::Graphics& g, float cx, float cy, float size,
                          Gdiplus::Color color, float strokeWidth = 1.9f) {
  Gdiplus::Pen pen(color, strokeWidth);
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);
  pen.SetLineJoin(Gdiplus::LineJoinRound);
  Gdiplus::PointF pts[3] = {
      {cx - size * 0.35f, cy + size * 0.02f},
      {cx - size * 0.08f, cy + size * 0.29f},
      {cx + size * 0.37f, cy - size * 0.27f},
  };
  g.DrawLines(&pen, pts, 3);
}

inline void DrawInfoIcon(Gdiplus::Graphics& g, float cx, float cy, float r,
                         Gdiplus::Color color) {
  Gdiplus::Pen pen(color, 1.3f);
  g.DrawEllipse(&pen, cx - r, cy - r, r * 2.0f, r * 2.0f);
  Gdiplus::SolidBrush br(color);
  float dot = r * 0.22f;
  g.FillEllipse(&br, cx - dot, cy - r * 0.52f, dot * 2.0f, dot * 2.0f);
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);
  g.DrawLine(&pen, cx, cy - r * 0.06f, cx, cy + r * 0.48f);
}

// Restrained, calibrated Fluent typography scale.
// Maintained as TWO permanent sets (fontsZh & fontsEn) so toggling language NEVER
// deletes an HFONT held by any live control.
struct FontSet {
  HFONT heroTitle  = nullptr;  // 16.5-17.5pt SemiBold (Welcome / Finish)
  HFONT pageTitle  = nullptr;  // 13.5-14pt SemiBold (Inner page title)
  HFONT cardTitle  = nullptr;  // 9.5pt SemiBold (Radio/checkbox title)
  HFONT body       = nullptr;  // 9pt Regular (Descriptions, inputs, secondary buttons)
  HFONT bodyMedium = nullptr;  // 9pt Medium (Primary CTA, field labels, tabular %)
  HFONT caption    = nullptr;  // 8.5pt Regular (Subtitles, hints, space metrics)
  HFONT micro      = nullptr;  // 8pt Medium (Step label, badge, topbar brand)

  void Destroy() {
    HFONT* all[] = {&heroTitle, &pageTitle, &cardTitle, &body, &bodyMedium, &caption, &micro};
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
    const WCHAR* displayFace = L"Segoe UI";
    const WCHAR* textFace = L"Segoe UI";
    if (cjk) {
      displayFace = L"Microsoft YaHei UI";
      textFace = L"Microsoft YaHei UI";
    } else if (detail::HasSystemFont(L"Segoe UI Variable Text")) {
      displayFace = detail::HasSystemFont(L"Segoe UI Variable Display")
                        ? L"Segoe UI Variable Display"
                        : L"Segoe UI Variable Text";
      textFace = L"Segoe UI Variable Text";
    }

    heroTitle  = MakeFont(displayFace, cjk ? 16.5f : 17.5f, FW_SEMIBOLD, dpi);
    pageTitle  = MakeFont(displayFace, cjk ? 13.5f : 14.0f, FW_SEMIBOLD, dpi);
    cardTitle  = MakeFont(textFace,    9.5f,                FW_SEMIBOLD, dpi);
    body       = MakeFont(textFace,    9.0f,                FW_NORMAL,   dpi);
    bodyMedium = MakeFont(textFace,    9.0f,                FW_MEDIUM,   dpi);
    caption    = MakeFont(textFace,    8.5f,                FW_NORMAL,   dpi);
    micro      = MakeFont(textFace,    8.0f,                FW_MEDIUM,   dpi);
  }
};

}  // namespace rk
