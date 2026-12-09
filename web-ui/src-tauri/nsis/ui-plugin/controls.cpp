#include "state.h"
#include <commctrl.h>
#include <uxtheme.h>
#include <algorithm>
#include <cstdio>

#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "uxtheme.lib")

namespace rk {

namespace {

constexpr UINT_PTR kTimerAnim = 101;
constexpr UINT_PTR kTimerProg = 102;
constexpr DWORD kAnimDurationMs = 120;

void StepFloat(float& cur, float target, float dtSec) {
  float speed = 1000.0f / static_cast<float>(kAnimDurationMs);
  float delta = speed * dtSec;
  if (cur < target) cur = (cur + delta > target) ? target : (cur + delta);
  else if (cur > target) cur = (cur - delta < target) ? target : (cur - delta);
}

// --- 1. ModernButton ----------------------------------------------------------------
struct ButtonData {
  ButtonVariant variant = ButtonVariant::Secondary;
  bool hovered = false;
  bool pressed = false;
  bool focused = false;
  float hoverT = 0.0f;
  float pressT = 0.0f;
  DWORD lastTick = 0;
};

void DrawButton(HWND hwnd, HDC hdc, ButtonData* bd) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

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

  if (bd->variant == ButtonVariant::Primary) {
    if (!enabled) {
      fill = LerpColor(parentBg, g_ui.pal.primary, 0.32f);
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
    StrokeRoundRect(g, box, radius, ToGdip(border), 1.0f);
  } else {
    // Subtle pill button (e.g. Show details)
    COLORREF bg = enabled ? LerpColor(g_ui.pal.surfaceSubtle, g_ui.pal.hoverBg, hE) : parentBg;
    if (enabled && pE > 0.01f) bg = LerpColor(bg, g_ui.pal.activeBg, pE);
    FillRoundRect(g, box, ScaleDpiF(6.0f, g_ui.dpi), ToGdip(bg));
    COLORREF brd = enabled ? LerpColor(g_ui.pal.border, g_ui.pal.borderHover, hE) : g_ui.pal.divider;
    StrokeRoundRect(g, box, ScaleDpiF(6.0f, g_ui.dpi), ToGdip(brd), 1.0f);
    textCol = enabled ? LerpColor(g_ui.pal.textSecondary, g_ui.pal.textPrimary, hE)
                      : g_ui.pal.textTertiary;
  }

  if (bd->focused && enabled) {
    Gdiplus::RectF focusBox(1.5f, 1.5f, static_cast<float>(w) - 3.0f, static_cast<float>(h) - 3.0f);
    COLORREF ring = (bd->variant == ButtonVariant::Primary) ? g_ui.pal.primaryText : g_ui.pal.primary;
    StrokeRoundRect(g, focusBox, radius - 1.0f, ToGdip(ring, 140), 1.5f);
  }

  WCHAR label[256] = {};
  GetWindowTextW(hwnd, label, 256);
  std::wstring clean(label);
  // Strip classic NSIS "< " / " >" arrows & "(N)" style mnemonics for clean modern typography.
  if (clean.size() >= 2 && clean[0] == L'<' && clean[1] == L' ') clean.erase(0, 2);
  if (clean.size() >= 2 && clean[clean.size() - 2] == L' ' && clean[clean.size() - 1] == L'>')
    clean.erase(clean.size() - 2);
  // Strip trailing "(&N)" / "(&B)" / "(&C)" / "(&I)" / "(&R)" / "(&U)" / "(&L)" / "(&D)"
  size_t ampPos = clean.find(L"(&");
  if (ampPos != std::wstring::npos && ampPos + 3 < clean.size() && clean[ampPos + 3] == L')') {
    clean.erase(ampPos, 4);
  }
  while (!clean.empty() && clean.back() == L' ') clean.pop_back();
  while (!clean.empty() && clean.front() == L' ') clean.erase(clean.begin());

  // Keep built-in NSIS nav button captions aligned with live language toggle even after
  // NSIS resets button text at InstFiles completion.
  if (parent == g_ui.hwndParent) {
    struct NavPair { const WCHAR* zh; const WCHAR* en; };
    static const NavPair kPairs[] = {
        {L"下一步", L"Next"},       {L"上一步", L"Back"},
        {L"取消",   L"Cancel"},     {L"安装",   L"Install"},
        {L"完成",   L"Finish"},     {L"关闭",   L"Close"},
        {L"卸载",   L"Uninstall"},
    };
    std::wstring stripped;
    for (WCHAR ch : clean) { if (ch != L'&') stripped.push_back(ch); }
    for (const auto& pair : kPairs) {
      if (stripped == pair.zh || lstrcmpiW(stripped.c_str(), pair.en) == 0) {
        clean = (g_ui.langId == 2052) ? pair.zh : pair.en;
        break;
      }
    }
  }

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
    case WM_SETCURSOR:
      if (IsWindowEnabled(hwnd)) {
        SetCursor(LoadCursorW(nullptr, IDC_HAND));
        return TRUE;
      }
      break;
    case WM_MOUSEMOVE:
      if (!bd->hovered) {
        bd->hovered = true;
        bd->lastTick = GetTickCount();
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        SetTimer(hwnd, kTimerAnim, 16, nullptr);
      }
      break;
    case WM_MOUSELEAVE:
      bd->hovered = false;
      bd->pressed = false;
      bd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      break;
    case WM_LBUTTONDOWN:
      bd->pressed = true;
      bd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_LBUTTONUP:
      bd->pressed = false;
      bd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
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
    case WM_TIMER:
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
    case WM_NCDESTROY:
      KillTimer(hwnd, kTimerAnim);
      RemoveWindowSubclass(hwnd, ModernButtonProc, 1);
      delete bd;
      break;
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

// --- 2. ModernRadioCard -------------------------------------------------------------
struct RadioCardData {
  std::wstring desc;
  std::wstring badge;
  bool hovered = false;
  bool focused = false;
  float hoverT = 0.0f;
  DWORD lastTick = 0;
};

void RepaintSiblingButtons(HWND hwnd) {
  HWND parent = GetParent(hwnd);
  if (!parent) return;
  HWND child = GetWindow(parent, GW_CHILD);
  while (child) {
    WCHAR cls[32] = {};
    GetClassNameW(child, cls, 32);
    if (lstrcmpiW(cls, L"Button") == 0) {
      InvalidateRect(child, nullptr, FALSE);
    }
    child = GetWindow(child, GW_HWNDNEXT);
  }
}

void DrawRadioCard(HWND hwnd, HDC hdc, RadioCardData* rd) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

  HBRUSH hbrCanvas = CreateSolidBrush(g_ui.pal.canvas);
  FillRect(memDc, &rc, hbrCanvas);
  DeleteObject(hbrCanvas);

  Gdiplus::Graphics g(memDc);
  g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  const UINT d = g_ui.dpi;
  bool enabled = IsWindowEnabled(hwnd) != FALSE;
  bool checked = (SendMessageW(hwnd, BM_GETCHECK, 0, 0) == BST_CHECKED);
  float hE = enabled ? EaseOutCubic(rd->hoverT) : 0.0f;

  float radius = ScaleDpiF(10.0f, d);
  Gdiplus::RectF box(0.5f, 0.5f, static_cast<float>(w) - 1.0f, static_cast<float>(h) - 1.0f);

  COLORREF baseBg = checked ? LerpColor(g_ui.pal.surface, g_ui.pal.primarySoft, g_ui.pal.dark ? 0.45f : 0.38f)
                            : g_ui.pal.surface;
  if (!enabled) baseBg = g_ui.pal.surfaceSubtle;
  COLORREF fill = LerpColor(baseBg, g_ui.pal.hoverBg, hE * (checked ? 0.25f : 0.45f));
  COLORREF borderCol = !enabled ? g_ui.pal.divider
                       : checked ? g_ui.pal.primary
                                 : LerpColor(g_ui.pal.border, g_ui.pal.borderHover, hE);
  float borderW = checked ? ScaleDpiF(1.5f, d) : 1.0f;

  FillRoundRect(g, box, radius, ToGdip(fill));
  StrokeRoundRect(g, box, radius, ToGdip(borderCol), borderW);

  // Radio circle on the left
  float circleR = ScaleDpiF(8.5f, d);
  float cx = ScaleDpiF(22.0f, d);
  float cy = static_cast<float>(h) * 0.5f;
  if (checked) {
    Gdiplus::SolidBrush brDot(ToGdip(enabled ? g_ui.pal.primary : g_ui.pal.textTertiary));
    g.FillEllipse(&brDot, cx - circleR, cy - circleR, circleR * 2.0f, circleR * 2.0f);
    float innerR = ScaleDpiF(3.2f, d);
    Gdiplus::SolidBrush brInner(ToGdip(g_ui.pal.primaryText));
    g.FillEllipse(&brInner, cx - innerR, cy - innerR, innerR * 2.0f, innerR * 2.0f);
  } else {
    Gdiplus::Pen penRing(ToGdip(enabled ? g_ui.pal.borderHover : g_ui.pal.divider), ScaleDpiF(1.5f, d));
    g.DrawEllipse(&penRing, cx - circleR, cy - circleR, circleR * 2.0f, circleR * 2.0f);
  }

  // Title + optional Recommended badge + subtitle
  WCHAR titleBuf[256] = {};
  GetWindowTextW(hwnd, titleBuf, 256);

  int textLeft = ScaleDpi(44, d);
  int textRight = w - ScaleDpi(16, d);
  bool hasDesc = !rd->desc.empty();

  SetBkMode(memDc, TRANSPARENT);
  HGDIOBJ oldF = SelectObject(memDc, g_ui.fonts.cardTitle);
  SetTextColor(memDc, enabled ? g_ui.pal.textPrimary : g_ui.pal.textTertiary);

  int titleTop = hasDesc ? ScaleDpi(12, d) : 0;
  int titleBot = hasDesc ? ScaleDpi(34, d) : h;
  RECT rcTitle{textLeft, titleTop, textRight, titleBot};
  DrawTextW(memDc, titleBuf, -1, &rcTitle,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_HIDEPREFIX | DT_END_ELLIPSIS);

  if (!rd->badge.empty() && enabled) {
    SIZE tSz{};
    GetTextExtentPoint32W(memDc, titleBuf, lstrlenW(titleBuf), &tSz);
    SelectObject(memDc, g_ui.fonts.badge);
    SIZE bSz{};
    GetTextExtentPoint32W(memDc, rd->badge.c_str(), static_cast<int>(rd->badge.size()), &bSz);

    int bx = textLeft + tSz.cx + ScaleDpi(10, d);
    int bw = bSz.cx + ScaleDpi(14, d);
    int bh = ScaleDpi(19, d);
    int by = titleTop + (titleBot - titleTop - bh) / 2;
    if (bx + bw < textRight) {
      Gdiplus::RectF brRect(static_cast<float>(bx), static_cast<float>(by),
                            static_cast<float>(bw), static_cast<float>(bh));
      FillRoundRect(g, brRect, ScaleDpiF(9.5f, d), ToGdip(g_ui.pal.primarySoft));
      SetTextColor(memDc, g_ui.pal.primarySoftText);
      RECT rcBadge{bx, by, bx + bw, by + bh};
      DrawTextW(memDc, rd->badge.c_str(), -1, &rcBadge, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    }
  }

  if (hasDesc) {
    SelectObject(memDc, g_ui.fonts.caption);
    SetTextColor(memDc, enabled ? g_ui.pal.textSecondary : g_ui.pal.textTertiary);
    RECT rcDesc{textLeft, ScaleDpi(36, d), textRight, h - ScaleDpi(10, d)};
    DrawTextW(memDc, rd->desc.c_str(), -1, &rcDesc,
              DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
  }
  SelectObject(memDc, oldF);

  if (rd->focused && enabled) {
    Gdiplus::RectF fBox(2.5f, 2.5f, static_cast<float>(w) - 5.0f, static_cast<float>(h) - 5.0f);
    StrokeRoundRect(g, fBox, radius - 2.0f, ToGdip(g_ui.pal.primary, 90), 1.0f);
  }

  BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
  SelectObject(memDc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(memDc);
}

LRESULT CALLBACK ModernRadioCardProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                     UINT_PTR /*id*/, DWORD_PTR refData) {
  auto* rd = reinterpret_cast<RadioCardData*>(refData);
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      DrawRadioCard(hwnd, hdc, rd);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_SETCURSOR:
      if (IsWindowEnabled(hwnd)) {
        SetCursor(LoadCursorW(nullptr, IDC_HAND));
        return TRUE;
      }
      break;
    case WM_MOUSEMOVE:
      if (!rd->hovered) {
        rd->hovered = true;
        rd->lastTick = GetTickCount();
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        SetTimer(hwnd, kTimerAnim, 16, nullptr);
      }
      break;
    case WM_MOUSELEAVE:
      rd->hovered = false;
      rd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      break;
    case WM_SETFOCUS:
      rd->focused = true;
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_KILLFOCUS:
      rd->focused = false;
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_LBUTTONUP:
    case BM_SETCHECK:
    case WM_SETTEXT:
    case WM_ENABLE: {
      LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
      RepaintSiblingButtons(hwnd);
      return r;
    }
    case WM_TIMER:
      if (wp == kTimerAnim) {
        DWORD now = GetTickCount();
        float dt = static_cast<float>(now - rd->lastTick) / 1000.0f;
        if (dt < 0.001f) dt = 0.016f;
        if (dt > 0.1f) dt = 0.1f;
        rd->lastTick = now;
        float target = rd->hovered ? 1.0f : 0.0f;
        StepFloat(rd->hoverT, target, dt);
        InvalidateRect(hwnd, nullptr, FALSE);
        if (std::fabs(rd->hoverT - target) < 0.005f) {
          rd->hoverT = target;
          KillTimer(hwnd, kTimerAnim);
        }
        return 0;
      }
      break;
    case WM_NCDESTROY:
      KillTimer(hwnd, kTimerAnim);
      RemoveWindowSubclass(hwnd, ModernRadioCardProc, 2);
      delete rd;
      break;
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

// --- 3. ModernCheckboxCard ----------------------------------------------------------
struct CheckCardData {
  std::wstring subtitle;
  bool dangerWhenChecked = false;
  bool hovered = false;
  bool focused = false;
  float hoverT = 0.0f;
  DWORD lastTick = 0;
};

void DrawCheckboxCard(HWND hwnd, HDC hdc, CheckCardData* cd) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

  HBRUSH hbrCanvas = CreateSolidBrush(g_ui.pal.canvas);
  FillRect(memDc, &rc, hbrCanvas);
  DeleteObject(hbrCanvas);

  Gdiplus::Graphics g(memDc);
  g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  const UINT d = g_ui.dpi;
  bool enabled = IsWindowEnabled(hwnd) != FALSE;
  bool checked = (SendMessageW(hwnd, BM_GETCHECK, 0, 0) == BST_CHECKED);
  float hE = enabled ? EaseOutCubic(cd->hoverT) : 0.0f;

  float radius = ScaleDpiF(10.0f, d);
  Gdiplus::RectF box(0.5f, 0.5f, static_cast<float>(w) - 1.0f, static_cast<float>(h) - 1.0f);

  COLORREF accent = (cd->dangerWhenChecked && checked) ? g_ui.pal.danger : g_ui.pal.primary;
  COLORREF accentSoft = (cd->dangerWhenChecked && checked) ? g_ui.pal.dangerSoft : g_ui.pal.primarySoft;

  COLORREF baseBg = checked
                        ? LerpColor(g_ui.pal.surface, accentSoft, cd->dangerWhenChecked ? 0.72f : 0.30f)
                        : g_ui.pal.surface;
  COLORREF fill = LerpColor(baseBg, g_ui.pal.hoverBg, hE * 0.4f);
  COLORREF borderCol = checked
                           ? (cd->dangerWhenChecked ? g_ui.pal.danger
                                                    : LerpColor(g_ui.pal.border, g_ui.pal.primary, 0.65f))
                           : LerpColor(g_ui.pal.border, g_ui.pal.borderHover, hE);

  FillRoundRect(g, box, radius, ToGdip(fill));
  StrokeRoundRect(g, box, radius, ToGdip(borderCol),
                  (checked && cd->dangerWhenChecked) ? ScaleDpiF(1.4f, d) : 1.0f);

  // Rounded square checkbox indicator
  float chkSz = ScaleDpiF(17.0f, d);
  float chkX = ScaleDpiF(14.0f, d);
  float chkY = (static_cast<float>(h) - chkSz) * 0.5f;
  Gdiplus::RectF chkRect(chkX, chkY, chkSz, chkSz);
  float chkRad = ScaleDpiF(4.5f, d);

  if (checked) {
    FillRoundRect(g, chkRect, chkRad, ToGdip(accent));
    COLORREF markCol = cd->dangerWhenChecked ? RGB(255, 255, 255) : g_ui.pal.primaryText;
    DrawCheckIcon(g, chkX + chkSz * 0.5f, chkY + chkSz * 0.5f, chkSz * 0.72f,
                  ToGdip(markCol), ScaleDpiF(1.85f, d));
  } else {
    FillRoundRect(g, chkRect, chkRad, ToGdip(g_ui.pal.surface));
    StrokeRoundRect(g, chkRect, chkRad, ToGdip(g_ui.pal.borderHover), ScaleDpiF(1.35f, d));
  }

  WCHAR labelBuf[256] = {};
  GetWindowTextW(hwnd, labelBuf, 256);

  int textLeft = ScaleDpi(42, d);
  int textRight = w - ScaleDpi(14, d);
  bool hasSub = !cd->subtitle.empty();

  SetBkMode(memDc, TRANSPARENT);
  HGDIOBJ oldF = SelectObject(memDc, hasSub ? g_ui.fonts.cardTitle : g_ui.fonts.body);
  SetTextColor(memDc, (cd->dangerWhenChecked && checked) ? g_ui.pal.danger : g_ui.pal.textPrimary);

  if (hasSub) {
    RECT rcT{textLeft, ScaleDpi(9, d), textRight, ScaleDpi(30, d)};
    DrawTextW(memDc, labelBuf, -1, &rcT,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_HIDEPREFIX | DT_END_ELLIPSIS);
    SelectObject(memDc, g_ui.fonts.caption);
    SetTextColor(memDc, g_ui.pal.textSecondary);
    RECT rcS{textLeft, ScaleDpi(30, d), textRight, h - ScaleDpi(8, d)};
    DrawTextW(memDc, cd->subtitle.c_str(), -1, &rcS,
              DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
  } else {
    RECT rcT{textLeft, 0, textRight, h};
    DrawTextW(memDc, labelBuf, -1, &rcT,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_HIDEPREFIX | DT_END_ELLIPSIS);
  }
  SelectObject(memDc, oldF);

  if (cd->focused && enabled) {
    Gdiplus::RectF fBox(2.0f, 2.0f, static_cast<float>(w) - 4.0f, static_cast<float>(h) - 4.0f);
    StrokeRoundRect(g, fBox, radius - 1.5f, ToGdip(accent, 90), 1.0f);
  }

  BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
  SelectObject(memDc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(memDc);
}

LRESULT CALLBACK ModernCheckboxCardProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                        UINT_PTR /*id*/, DWORD_PTR refData) {
  auto* cd = reinterpret_cast<CheckCardData*>(refData);
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      DrawCheckboxCard(hwnd, hdc, cd);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_SETCURSOR:
      if (IsWindowEnabled(hwnd)) {
        SetCursor(LoadCursorW(nullptr, IDC_HAND));
        return TRUE;
      }
      break;
    case WM_MOUSEMOVE:
      if (!cd->hovered) {
        cd->hovered = true;
        cd->lastTick = GetTickCount();
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        SetTimer(hwnd, kTimerAnim, 16, nullptr);
      }
      break;
    case WM_MOUSELEAVE:
      cd->hovered = false;
      cd->lastTick = GetTickCount();
      SetTimer(hwnd, kTimerAnim, 16, nullptr);
      break;
    case WM_SETFOCUS:
      cd->focused = true;
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_KILLFOCUS:
      cd->focused = false;
      InvalidateRect(hwnd, nullptr, FALSE);
      break;
    case WM_LBUTTONUP:
    case BM_SETCHECK:
    case WM_SETTEXT:
    case WM_ENABLE: {
      LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
      InvalidateRect(hwnd, nullptr, FALSE);
      return r;
    }
    case WM_TIMER:
      if (wp == kTimerAnim) {
        DWORD now = GetTickCount();
        float dt = static_cast<float>(now - cd->lastTick) / 1000.0f;
        if (dt < 0.001f) dt = 0.016f;
        if (dt > 0.1f) dt = 0.1f;
        cd->lastTick = now;
        float target = cd->hovered ? 1.0f : 0.0f;
        StepFloat(cd->hoverT, target, dt);
        InvalidateRect(hwnd, nullptr, FALSE);
        if (std::fabs(cd->hoverT - target) < 0.005f) {
          cd->hoverT = target;
          KillTimer(hwnd, kTimerAnim);
        }
        return 0;
      }
      break;
    case WM_NCDESTROY:
      KillTimer(hwnd, kTimerAnim);
      RemoveWindowSubclass(hwnd, ModernCheckboxCardProc, 3);
      delete cd;
      break;
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

// --- 4. ModernEdit (Focus ring notifier for parent rounded input card) --------------
LRESULT CALLBACK ModernEditProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  if (msg == WM_SETFOCUS || msg == WM_KILLFOCUS) {
    bool focused = (msg == WM_SETFOCUS);
    for (auto& slot : g_ui.editFrames) {
      if (slot.edit == hwnd) {
        slot.focused = focused;
        if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
          RECT r = slot.boxRect;
          InflateRect(&r, 4, 4);
          InvalidateRect(g_ui.hwndInner, &r, FALSE);
        }
        break;
      }
    }
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, ModernEditProc, 4);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

// --- 5. ModernProgressBar (Smooth rounded GDI+ track + shimmer + percentage) --------
struct ProgData {
  float displayPct = 0.0f;
  float targetPct = 0.0f;
  float shimmer = 0.0f;
  DWORD lastTick = 0;
  bool timerActive = false;
};

float ReadProgressPct(HWND hwnd) {
  PBRANGE rng{0, 100};
  SendMessageW(hwnd, PBM_GETRANGE, FALSE, reinterpret_cast<LPARAM>(&rng));
  int pos = static_cast<int>(SendMessageW(hwnd, PBM_GETPOS, 0, 0));
  int span = rng.iHigh - rng.iLow;
  if (span <= 0) return 0.0f;
  float pct = static_cast<float>(pos - rng.iLow) / static_cast<float>(span);
  if (pct < 0.0f) pct = 0.0f;
  if (pct > 1.0f) pct = 1.0f;
  return pct;
}

void EnsureProgTimer(HWND hwnd, ProgData* pd) {
  if (!pd->timerActive) {
    pd->timerActive = true;
    pd->lastTick = GetTickCount();
    SetTimer(hwnd, kTimerProg, 16, nullptr);
  }
}

void DrawProgressBar(HWND hwnd, HDC hdc, ProgData* pd) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

  HBRUSH hbrCanvas = CreateSolidBrush(g_ui.pal.canvas);
  FillRect(memDc, &rc, hbrCanvas);
  DeleteObject(hbrCanvas);

  Gdiplus::Graphics g(memDc);
  g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  const UINT d = g_ui.dpi;
  int pctW = ScaleDpi(44, d);
  float trackH = ScaleDpiF(9.0f, d);
  float trackY = (static_cast<float>(h) - trackH) * 0.5f;
  float trackW = static_cast<float>(w - pctW - ScaleDpi(10, d));
  if (trackW < 20.0f) trackW = static_cast<float>(w);
  float radius = trackH * 0.5f;

  // Track background
  Gdiplus::RectF trackRect(0.0f, trackY, trackW, trackH);
  COLORREF trackBg = g_ui.pal.dark ? g_ui.pal.hoverBg : g_ui.pal.divider;
  FillRoundRect(g, trackRect, radius, ToGdip(trackBg));

  // Progress fill
  float pct = pd->displayPct;
  bool done = (pd->targetPct >= 0.999f && pd->displayPct >= 0.995f);
  if (pct > 0.002f) {
    float fillW = trackW * pct;
    if (fillW < trackH) fillW = trackH;
    Gdiplus::RectF fillRect(0.0f, trackY, fillW, trackH);
    COLORREF fillCol = done ? g_ui.pal.success : g_ui.pal.primary;
    FillRoundRect(g, fillRect, radius, ToGdip(fillCol));

    // Subtle moving highlight sheen while actively installing
    if (!done && pct > 0.03f && pct < 0.999f) {
      Gdiplus::GraphicsPath clipPath;
      AddRoundRectPath(clipPath, fillRect, radius);
      g.SetClip(&clipPath);
      float sheenW = ScaleDpiF(90.0f, d);
      float sheenX = -sheenW + (fillW + sheenW * 2.0f) * pd->shimmer;
      Gdiplus::RectF sheenRc(sheenX, trackY, sheenW, trackH);
      Gdiplus::LinearGradientBrush sheenBr(
          Gdiplus::PointF(sheenX, trackY),
          Gdiplus::PointF(sheenX + sheenW, trackY),
          Gdiplus::Color(0, 255, 255, 255),
          Gdiplus::Color(0, 255, 255, 255));
      Gdiplus::Color colors[3] = {
          Gdiplus::Color(0, 255, 255, 255),
          Gdiplus::Color(g_ui.pal.dark ? 70 : 55, 255, 255, 255),
          Gdiplus::Color(0, 255, 255, 255),
      };
      Gdiplus::REAL pos[3] = {0.0f, 0.5f, 1.0f};
      sheenBr.SetInterpolationColors(colors, pos, 3);
      g.FillRectangle(&sheenBr, sheenRc);
      g.ResetClip();
    }
  }

  // Right-aligned tabular percentage text
  int pctNum = static_cast<int>(pd->targetPct * 100.0f + 0.5f);
  if (pctNum < 0) pctNum = 0;
  if (pctNum > 100) pctNum = 100;
  WCHAR pctBuf[16] = {};
  swprintf_s(pctBuf, L"%d%%", pctNum);

  SetBkMode(memDc, TRANSPARENT);
  SetTextColor(memDc, done ? g_ui.pal.success : g_ui.pal.textPrimary);
  HGDIOBJ oldF = SelectObject(memDc, g_ui.fonts.bodyMedium);
  RECT rcPct{w - pctW, 0, w, h};
  DrawTextW(memDc, pctBuf, -1, &rcPct, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  SelectObject(memDc, oldF);

  BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
  SelectObject(memDc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(memDc);
}

LRESULT CALLBACK ModernProgressProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                    UINT_PTR /*id*/, DWORD_PTR refData) {
  auto* pd = reinterpret_cast<ProgData*>(refData);
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      pd->targetPct = ReadProgressPct(hwnd);
      if (pd->targetPct > pd->displayPct + 0.002f || (pd->targetPct > 0.0f && pd->targetPct < 0.999f)) {
        EnsureProgTimer(hwnd, pd);
      }
      DrawProgressBar(hwnd, hdc, pd);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case PBM_SETPOS:
    case PBM_DELTAPOS:
    case PBM_SETRANGE:
    case PBM_SETRANGE32:
    case PBM_STEPIT: {
      LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
      pd->targetPct = ReadProgressPct(hwnd);
      if (pd->targetPct < pd->displayPct) pd->displayPct = pd->targetPct;
      EnsureProgTimer(hwnd, pd);
      InvalidateRect(hwnd, nullptr, FALSE);
      return r;
    }
    case WM_TIMER:
      if (wp == kTimerProg) {
        DWORD now = GetTickCount();
        float dt = static_cast<float>(now - pd->lastTick) / 1000.0f;
        if (dt < 0.001f) dt = 0.016f;
        if (dt > 0.1f) dt = 0.1f;
        pd->lastTick = now;

        pd->targetPct = ReadProgressPct(hwnd);
        // Smoothly chase targetPct
        float diff = pd->targetPct - pd->displayPct;
        if (std::fabs(diff) < 0.003f) {
          pd->displayPct = pd->targetPct;
        } else {
          pd->displayPct += diff * (std::min)(1.0f, dt * 12.0f);
        }

        // Advance gentle shimmer cycle (1.6s loop, matching --ds-loop in app.css!)
        pd->shimmer += dt / 1.6f;
        if (pd->shimmer >= 1.0f) pd->shimmer -= 1.0f;

        InvalidateRect(hwnd, nullptr, FALSE);

        // Stop timer once settled at 0% or 100% -> 0% idle CPU
        if ((pd->targetPct >= 0.999f && pd->displayPct >= 0.998f) ||
            (pd->targetPct <= 0.001f && pd->displayPct <= 0.001f)) {
          pd->displayPct = pd->targetPct;
          KillTimer(hwnd, kTimerProg);
          pd->timerActive = false;
        }
        return 0;
      }
      break;
    case WM_NCDESTROY:
      KillTimer(hwnd, kTimerProg);
      RemoveWindowSubclass(hwnd, ModernProgressProc, 5);
      delete pd;
      break;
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

void SubclassModernRadioCard(HWND hwnd, const std::wstring& desc, const std::wstring& badge) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (GetWindowSubclass(hwnd, ModernRadioCardProc, 2, &existing)) {
    auto* rd = reinterpret_cast<RadioCardData*>(existing);
    if (rd) { rd->desc = desc; rd->badge = badge; }
    InvalidateRect(hwnd, nullptr, FALSE);
    return;
  }
  auto* rd = new RadioCardData();
  rd->desc = desc;
  rd->badge = badge;
  SetWindowTheme(hwnd, L"", L"");
  SetWindowSubclass(hwnd, ModernRadioCardProc, 2, reinterpret_cast<DWORD_PTR>(rd));
  InvalidateRect(hwnd, nullptr, FALSE);
}

void UpdateRadioCardMeta(HWND hwnd, const std::wstring& desc, const std::wstring& badge) {
  SubclassModernRadioCard(hwnd, desc, badge);
}

void SubclassModernCheckboxCard(HWND hwnd, const std::wstring& subtitle, bool dangerWhenChecked) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (GetWindowSubclass(hwnd, ModernCheckboxCardProc, 3, &existing)) {
    auto* cd = reinterpret_cast<CheckCardData*>(existing);
    if (cd) { cd->subtitle = subtitle; cd->dangerWhenChecked = dangerWhenChecked; }
    InvalidateRect(hwnd, nullptr, FALSE);
    return;
  }
  auto* cd = new CheckCardData();
  cd->subtitle = subtitle;
  cd->dangerWhenChecked = dangerWhenChecked;
  SetWindowTheme(hwnd, L"", L"");
  SetWindowSubclass(hwnd, ModernCheckboxCardProc, 3, reinterpret_cast<DWORD_PTR>(cd));
  InvalidateRect(hwnd, nullptr, FALSE);
}

void UpdateCheckboxCardMeta(HWND hwnd, const std::wstring& subtitle) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (GetWindowSubclass(hwnd, ModernCheckboxCardProc, 3, &existing)) {
    auto* cd = reinterpret_cast<CheckCardData*>(existing);
    if (cd) cd->subtitle = subtitle;
    InvalidateRect(hwnd, nullptr, FALSE);
  }
}

void SubclassModernEdit(HWND hwnd, bool /*readOnly*/) {
  if (!hwnd || !IsWindow(hwnd)) return;
  LONG_PTR st = GetWindowLongPtrW(hwnd, GWL_STYLE);
  st &= ~WS_BORDER;
  SetWindowLongPtrW(hwnd, GWL_STYLE, st);

  LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  ex &= ~(WS_EX_CLIENTEDGE | WS_EX_STATICEDGE | WS_EX_WINDOWEDGE);
  SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex);
  SetWindowPos(hwnd, nullptr, 0, 0, 0, 0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);

  SendMessageW(hwnd, WM_SETFONT, reinterpret_cast<WPARAM>(g_ui.fonts.body), TRUE);

  DWORD_PTR existing = 0;
  if (!GetWindowSubclass(hwnd, ModernEditProc, 4, &existing)) {
    SetWindowSubclass(hwnd, ModernEditProc, 4, 0);
  }
}

void SubclassModernProgressBar(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (GetWindowSubclass(hwnd, ModernProgressProc, 5, &existing)) {
    InvalidateRect(hwnd, nullptr, FALSE);
    return;
  }
  auto* pd = new ProgData();
  pd->targetPct = ReadProgressPct(hwnd);
  pd->displayPct = pd->targetPct;
  SetWindowTheme(hwnd, L"", L"");
  SetWindowSubclass(hwnd, ModernProgressProc, 5, reinterpret_cast<DWORD_PTR>(pd));
  InvalidateRect(hwnd, nullptr, FALSE);
}

}  // namespace rk
