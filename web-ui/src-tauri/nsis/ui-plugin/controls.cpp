#include "state.h"
#include <commctrl.h>
#include <uxtheme.h>
#include <algorithm>

#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "uxtheme.lib")

namespace rk {

namespace {

constexpr UINT_PTR kTimerAnim = 101;
constexpr DWORD kAnimDurationMs = 120;

struct ButtonData {
  ButtonVariant variant = ButtonVariant::Secondary;
  bool hovered = false;
  bool pressed = false;
  bool focused = false;
  float hoverT = 0.0f;
  float pressT = 0.0f;
  DWORD lastTick = 0;
};

void StepFloat(float& cur, float target, float dtSec) {
  float speed = 1000.0f / static_cast<float>(kAnimDurationMs);
  float delta = speed * dtSec;
  if (cur < target) cur = (cur + delta > target) ? target : (cur + delta);
  else if (cur > target) cur = (cur - delta < target) ? target : (cur - delta);
}

void DrawButton(HWND hwnd, HDC hdc, ButtonData* bd) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

  // Fill background matching parent surface so rounded corners blend cleanly.
  HWND parent = GetParent(hwnd);
  COLORREF parentBg = (parent == g_ui.hwndParent) ? g_ui.pal.footerBg : g_ui.pal.canvas;
  HBRUSH hbrBg = CreateSolidBrush(parentBg);
  FillRect(memDc, &rc, hbrBg);
  DeleteObject(hbrBg);

  Gdiplus::Graphics g(memDc);
  g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  bool enabled = IsWindowEnabled(hwnd) != FALSE;
  float hE = EaseOutCubic(bd->hoverT);
  float pE = EaseOutCubic(bd->pressT);
  float radius = ScaleDpiF(8.0f, g_ui.dpi);
  Gdiplus::RectF box(0.5f, 0.5f, static_cast<float>(w) - 1.0f, static_cast<float>(h) - 1.0f);

  COLORREF fill = g_ui.pal.surface;
  COLORREF border = g_ui.pal.border;
  COLORREF textCol = g_ui.pal.textPrimary;
  bool drawBorder = true;

  if (bd->variant == ButtonVariant::Primary) {
    drawBorder = false;
    if (!enabled) {
      fill = LerpColor(g_ui.pal.canvas, g_ui.pal.primary, 0.35f);
      textCol = LerpColor(fill, g_ui.pal.primaryText, 0.65f);
    } else {
      fill = LerpColor(g_ui.pal.primary, g_ui.pal.primaryHover, hE);
      fill = LerpColor(fill, g_ui.pal.primaryPressed, pE);
      textCol = g_ui.pal.primaryText;
    }
    FillRoundRect(g, box, radius, ToGdip(fill));
  } else if (bd->variant == ButtonVariant::Secondary) {
    if (!enabled) {
      fill = g_ui.pal.surfaceSubtle;
      border = g_ui.pal.divider;
      textCol = g_ui.pal.textTertiary;
    } else {
      fill = LerpColor(g_ui.pal.surface, g_ui.pal.hoverBg, hE);
      fill = LerpColor(fill, g_ui.pal.activeBg, pE);
      border = LerpColor(g_ui.pal.border, g_ui.pal.borderHover, hE);
      textCol = g_ui.pal.textPrimary;
    }
    FillRoundRect(g, box, radius, ToGdip(fill));
    if (drawBorder) {
      StrokeRoundRect(g, box, radius, ToGdip(border), 1.0f);
    }
  } else {
    // Ghost / subtle link pill (e.g. Show details)
    drawBorder = false;
    if (enabled && (hE > 0.01f || pE > 0.01f)) {
      COLORREF bg = LerpColor(parentBg, g_ui.pal.hoverBg, hE);
      bg = LerpColor(bg, g_ui.pal.activeBg, pE);
      FillRoundRect(g, box, ScaleDpiF(6.0f, g_ui.dpi), ToGdip(bg));
    }
    textCol = enabled ? g_ui.pal.textSecondary : g_ui.pal.textTertiary;
    if (enabled && hE > 0.2f) {
      textCol = LerpColor(g_ui.pal.textSecondary, g_ui.pal.textPrimary, hE);
    }
  }

  // Keyboard focus ring
  if (bd->focused && enabled) {
    Gdiplus::RectF focusBox(1.5f, 1.5f, static_cast<float>(w) - 3.0f, static_cast<float>(h) - 3.0f);
    COLORREF ring = (bd->variant == ButtonVariant::Primary) ? g_ui.pal.primaryText : g_ui.pal.primary;
    StrokeRoundRect(g, focusBox, radius - 1.0f, ToGdip(ring, 140), 1.5f);
  }

  // Crisp GDI ClearType text (strip Windows '&' mnemonic prefix visually when not Alt-active,
  // or let DT_HIDEPREFIX handle it cleanly!).
  WCHAR label[256] = {};
  GetWindowTextW(hwnd, label, 256);

  // Strip classic NSIS " >" / "< " directional ASCII arrows for a cleaner modern button look.
  std::wstring clean(label);
  auto trimArrow = [](std::wstring& s) {
    // Remove leading "< " or trailing " >" added by default NSIS English/Chinese LangStrings
    if (s.size() >= 2 && s[0] == L'<' && s[1] == L' ') s.erase(0, 2);
    if (s.size() >= 2 && s[s.size() - 2] == L' ' && s[s.size() - 1] == L'>') s.erase(s.size() - 2);
    // Also handle "(N) >" or "< (B)" variants if present
    while (!s.empty() && s.back() == L' ') s.pop_back();
    while (!s.empty() && s.front() == L' ') s.erase(s.begin());
  };
  trimArrow(clean);

  SetBkMode(memDc, TRANSPARENT);
  SetTextColor(memDc, textCol);
  HFONT font = (bd->variant == ButtonVariant::Primary) ? g_ui.fonts.bodyMedium
               : (bd->variant == ButtonVariant::Ghost) ? g_ui.fonts.caption
                                                       : g_ui.fonts.body;
  HGDIOBJ oldFont = SelectObject(memDc, font);
  RECT textRc = rc;
  if (bd->pressed && enabled) OffsetRect(&textRc, 0, 1);
  DrawTextW(memDc, clean.c_str(), -1, &textRc,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_HIDEPREFIX);
  SelectObject(memDc, oldFont);

  BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
  SelectObject(memDc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(memDc);
}

LRESULT CALLBACK ModernButtonProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                  UINT_PTR /*id*/, DWORD_PTR refData) {
  auto* bd = reinterpret_cast<ButtonData*>(refData);
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      DrawButton(hwnd, hdc, bd);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_MOUSEMOVE: {
      if (!bd->hovered) {
        bd->hovered = true;
        bd->lastTick = GetTickCount();
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        SetTimer(hwnd, kTimerAnim, 16, nullptr);
      }
      break;
    }
    case WM_MOUSELEAVE: {
      bd->hovered = false;
      bd->pressed = false;
      bd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      break;
    }
    case WM_LBUTTONDOWN: {
      bd->pressed = true;
      bd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    }
    case WM_LBUTTONUP: {
      bd->pressed = false;
      bd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    }
    case WM_SETFOCUS:
      bd->focused = true;
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_KILLFOCUS:
      bd->focused = false;
      bd->pressed = false;
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_ENABLE:
    case WM_SETTEXT:
    case BM_SETSTATE:
    case BM_SETSTYLE: {
      LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
      InvalidateRect(hwnd, nullptr, FALSE);
      return r;
    }
    case WM_TIMER: {
      if (wp == kTimerAnim) {
        DWORD now = GetTickCount();
        float dt = static_cast<float>(now - bd->lastTick) / 1000.0f;
        if (dt < 0.001f) dt = 0.016f;
        if (dt > 0.1f) dt = 0.1f;
        bd->lastTick = now;
        float hTarget = bd->hovered ? 1.0f : 0.0f;
        float pTarget = bd->pressed ? 1.0f : 0.0f;
        StepFloat(bd->hoverT, hTarget, dt);
        StepFloat(bd->pressT, pTarget, dt);
        InvalidateRect(hwnd, nullptr, FALSE);
        if (std::fabs(bd->hoverT - hTarget) < 0.005f &&
            std::fabs(bd->pressT - pTarget) < 0.005f) {
          bd->hoverT = hTarget;
          bd->pressT = pTarget;
          KillTimer(hwnd, kTimerAnim);
        }
        return 0;
      }
      break;
    }
    case WM_NCDESTROY: {
      KillTimer(hwnd, kTimerAnim);
      RemoveWindowSubclass(hwnd, ModernButtonProc, 1);
      delete bd;
      break;
    }
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

}  // namespace

void SubclassModernButton(HWND hwnd, ButtonVariant variant) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (GetWindowSubclass(hwnd, ModernButtonProc, 1, &existing)) {
    auto* bd = reinterpret_cast<ButtonData*>(existing);
    if (bd) bd->variant = variant;
    InvalidateRect(hwnd, nullptr, FALSE);
    return;
  }
  auto* bd = new ButtonData();
  bd->variant = variant;
  SetWindowTheme(hwnd, L"", L"");
  SetWindowSubclass(hwnd, ModernButtonProc, 1, reinterpret_cast<DWORD_PTR>(bd));
  InvalidateRect(hwnd, nullptr, FALSE);
}

// Placeholder stubs — full custom page controls implemented in next commit.
void SubclassModernRadioCard(HWND, const std::wstring&, const std::wstring&) {}
void SubclassModernCheckboxCard(HWND, const std::wstring&, bool) {}
void SubclassModernEdit(HWND, bool) {}
void SubclassModernProgressBar(HWND) {}
void UpdateRadioCardMeta(HWND, const std::wstring&, const std::wstring&) {}
void UpdateCheckboxCardMeta(HWND, const std::wstring&) {}

}  // namespace rk
