#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d2d1_1.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>

namespace rk {

// Calm, restrained monochrome architectural palette (zero Tailwind blue).
// Grounded in RikkaHub's iconic monochrome brand mark with subtle tonal elevation.
struct Palette {
  bool dark = false;

  // Surfaces
  COLORREF canvas;          // Main window canvas (#FAFAFA / #131316)
  COLORREF surface;         // Elevated interactive surface (#FFFFFF / #1C1C21)
  COLORREF surfaceMuted;    // Footer, read-only field, quiet fills (#F3F3F5 / #17171B)
  COLORREF hoverBg;         // Subtle hover wash (#EFEFF2 / #25252C)
  COLORREF activeBg;        // Pressed wash (#E6E6EA / #2E2E37)

  // Monochrome Ink (primary CTA, active selection, radio dot, checkbox, progress)
  COLORREF ink;             // #18181B / #F2F2F5
  COLORREF inkHover;        // #2C2C32 / #FFFFFF
  COLORREF inkPressed;      // #0E0E11 / #DCDCE2
  COLORREF inkText;         // #FFFFFF / #121215

  // Text hierarchy
  COLORREF textPrimary;     // #141417 / #F2F2F5
  COLORREF textSecondary;   // #62626B / #9A9AA6
  COLORREF textTertiary;    // #93939E / #676773

  // Borders & hairlines
  COLORREF border;          // #E4E4E8 / #2A2A32
  COLORREF borderHover;     // #CFCFD6 / #3D3D48
  COLORREF borderSelected;  // #18181B / #D4D4DC
  COLORREF divider;         // #ECECEF / #23232A
  COLORREF windowBorder;    // #D8D8DF / #2E2E37

  // Neutral badge (e.g. "推荐" / "Recommended")
  COLORREF badgeBg;         // #EFEFF2 / #282830
  COLORREF badgeText;       // #3E3E46 / #D4D4DC

  // Track & semantic accents (used sparingly: completion & destructive option only)
  COLORREF trackBg;         // #E6E6EB / #27272F
  COLORREF success;         // #16A34A / #22C55E
  COLORREF successSoft;     // #EAF7EE / #14291C
  COLORREF danger;          // #DC2626 / #F87171
  COLORREF dangerSoft;      // #FEF2F2 / #2B181A
  COLORREF dangerBorder;    // #F3C4C4 / #5C2A2E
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

inline bool DetectSystemChinese() {
  WCHAR env[32] = {};
  if (GetEnvironmentVariableW(L"RIKKAHUB_INSTALLER_LANG", env, 32) > 0) {
    if (lstrcmpiW(env, L"zh") == 0 || lstrcmpiW(env, L"zh-cn") == 0) return true;
    if (lstrcmpiW(env, L"en") == 0 || lstrcmpiW(env, L"en-us") == 0) return false;
  }
  LANGID uiLang = GetUserDefaultUILanguage();
  return PRIMARYLANGID(uiLang) == LANG_CHINESE;
}

inline Palette MakePalette(bool dark) {
  Palette p{};
  p.dark = dark;
  if (!dark) {
    p.canvas         = RGB(0xFA, 0xFA, 0xFA);
    p.surface        = RGB(0xFF, 0xFF, 0xFF);
    p.surfaceMuted   = RGB(0xF3, 0xF3, 0xF5);
    p.hoverBg        = RGB(0xEF, 0xEF, 0xF2);
    p.activeBg       = RGB(0xE6, 0xE6, 0xEA);

    p.ink            = RGB(0x18, 0x18, 0x1B);
    p.inkHover       = RGB(0x2C, 0x2C, 0x32);
    p.inkPressed     = RGB(0x0E, 0x0E, 0x11);
    p.inkText        = RGB(0xFF, 0xFF, 0xFF);

    p.textPrimary    = RGB(0x14, 0x14, 0x17);
    p.textSecondary  = RGB(0x62, 0x62, 0x6B);
    p.textTertiary   = RGB(0x93, 0x93, 0x9E);

    p.border         = RGB(0xE4, 0xE4, 0xE8);
    p.borderHover    = RGB(0xCF, 0xCF, 0xD6);
    p.borderSelected = RGB(0x18, 0x18, 0x1B);
    p.divider        = RGB(0xEC, 0xEC, 0xEF);
    p.windowBorder   = RGB(0xD8, 0xD8, 0xDF);

    p.badgeBg        = RGB(0xEF, 0xEF, 0xF2);
    p.badgeText      = RGB(0x3E, 0x3E, 0x46);

    p.trackBg        = RGB(0xE6, 0xE6, 0xEB);
    p.success        = RGB(0x16, 0xA3, 0x4A);
    p.successSoft    = RGB(0xEA, 0xF7, 0xEE);
    p.danger         = RGB(0xDC, 0x26, 0x26);
    p.dangerSoft     = RGB(0xFE, 0xF2, 0xF2);
    p.dangerBorder   = RGB(0xF3, 0xC4, 0xC4);
    p.closeHover     = RGB(0xC4, 0x2B, 0x1C);
  } else {
    p.canvas         = RGB(0x13, 0x13, 0x16);
    p.surface        = RGB(0x1C, 0x1C, 0x21);
    p.surfaceMuted   = RGB(0x17, 0x17, 0x1B);
    p.hoverBg        = RGB(0x25, 0x25, 0x2C);
    p.activeBg       = RGB(0x2E, 0x2E, 0x37);

    p.ink            = RGB(0xF2, 0xF2, 0xF5);
    p.inkHover       = RGB(0xFF, 0xFF, 0xFF);
    p.inkPressed     = RGB(0xDC, 0xDC, 0xE2);
    p.inkText        = RGB(0x12, 0x12, 0x15);

    p.textPrimary    = RGB(0xF2, 0xF2, 0xF5);
    p.textSecondary  = RGB(0x9A, 0x9A, 0xA6);
    p.textTertiary   = RGB(0x67, 0x67, 0x73);

    p.border         = RGB(0x2A, 0x2A, 0x32);
    p.borderHover    = RGB(0x3D, 0x3D, 0x48);
    p.borderSelected = RGB(0xD4, 0xD4, 0xDC);
    p.divider        = RGB(0x23, 0x23, 0x2A);
    p.windowBorder   = RGB(0x2E, 0x2E, 0x37);

    p.badgeBg        = RGB(0x28, 0x28, 0x30);
    p.badgeText      = RGB(0xD4, 0xD4, 0xDC);

    p.trackBg        = RGB(0x27, 0x27, 0x2F);
    p.success        = RGB(0x22, 0xC5, 0x5E);
    p.successSoft    = RGB(0x14, 0x29, 0x1C);
    p.danger         = RGB(0xF8, 0x71, 0x71);
    p.dangerSoft     = RGB(0x2B, 0x18, 0x1A);
    p.dangerBorder   = RGB(0x5C, 0x2A, 0x2E);
    p.closeHover     = RGB(0xC4, 0x2B, 0x1C);
  }
  return p;
}

inline D2D1_COLOR_F ToD2D(COLORREF c, float alpha = 1.0f) {
  return D2D1::ColorF(
      static_cast<float>(GetRValue(c)) / 255.0f,
      static_cast<float>(GetGValue(c)) / 255.0f,
      static_cast<float>(GetBValue(c)) / 255.0f,
      alpha);
}

inline COLORREF LerpColor(COLORREF a, COLORREF b, float t) {
  if (t <= 0.0f) return a;
  if (t >= 1.0f) return b;
  int r  = static_cast<int>(GetRValue(a) + (GetRValue(b) - GetRValue(a)) * t + 0.5f);
  int g  = static_cast<int>(GetGValue(a) + (GetGValue(b) - GetGValue(a)) * t + 0.5f);
  int bl = static_cast<int>(GetBValue(a) + (GetBValue(b) - GetBValue(a)) * t + 0.5f);
  return RGB(r, g, bl);
}

inline float Clamp01(float v) {
  return v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v);
}

inline bool StepTowards(float& cur, float target, float dtSec, float durationSec = 0.11f) {
  float delta = dtSec / durationSec;
  if (std::fabs(cur - target) <= delta) {
    if (cur == target) return false;
    cur = target;
    return true;
  }
  cur += (cur < target) ? delta : -delta;
  return true;
}

// Apple-like quintic ease-out (matches --ds-ease-soft: cubic-bezier(0.22, 1, 0.36, 1))
inline float EaseOutQuint(float t) {
  t = Clamp01(t);
  float inv = 1.0f - t;
  return 1.0f - inv * inv * inv * inv * inv;
}

inline float EaseOutCubic(float t) {
  t = Clamp01(t);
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

inline int DipToPx(float dip, UINT dpi) {
  return static_cast<int>(std::lround(dip * static_cast<float>(dpi) / 96.0f));
}

inline float PxToDip(int px, UINT dpi) {
  return static_cast<float>(px) * 96.0f / static_cast<float>(dpi);
}

inline bool PtInRectF(D2D1_RECT_F r, float x, float y) {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

// High-resolution monotonic clock in milliseconds (sub-microsecond precision,
// eliminates Windows GetTickCount 15.6ms stutter during 60/120fps animations).
inline double NowMs() {
  static LARGE_INTEGER freq = [] {
    LARGE_INTEGER f{};
    QueryPerformanceFrequency(&f);
    return f;
  }();
  LARGE_INTEGER cur{};
  QueryPerformanceCounter(&cur);
  return static_cast<double>(cur.QuadPart) * 1000.0 / static_cast<double>(freq.QuadPart);
}

}  // namespace rk
