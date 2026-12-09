#include "state.h"
#include <commctrl.h>
#include <uxtheme.h>

namespace rk {

namespace {

void DrawBrandHeroPanel(HDC hdc, Gdiplus::Graphics& g, int panelH) {
  const UINT d = g_ui.dpi;
  const int bw = ScaleDpi(kBrandPaneDip, d);

  // Rich botanical gradient
  Gdiplus::LinearGradientBrush grad(
      Gdiplus::PointF(0.0f, 0.0f),
      Gdiplus::PointF(0.0f, static_cast<float>(panelH)),
      ToGdip(g_ui.pal.brandBgTop),
      ToGdip(g_ui.pal.brandBgBottom));
  g.FillRectangle(&grad, 0, 0, bw, panelH);

  // Subtle architectural concentric arcs (restrained, editorial texture)
  {
    Gdiplus::GraphicsState st = g.Save();
    g.SetClip(Gdiplus::Rect(0, 0, bw, panelH));
    float cx = static_cast<float>(bw) * 0.5f;
    float cy = static_cast<float>(panelH) * 0.36f;
    for (int i = 1; i <= 3; ++i) {
      float r = ScaleDpiF(54.0f + i * 38.0f, d);
      Gdiplus::Pen ringPen(ToGdip(g_ui.pal.brandRing, static_cast<BYTE>(95 - i * 22)), 1.0f);
      g.DrawEllipse(&ringPen, cx - r, cy - r, r * 2.0f, r * 2.0f);
    }
    g.Restore(st);
  }

  // Frosted squircle badge holding crisp vector RikkaHub bunny logo
  float badgeSz = ScaleDpiF(74.0f, d);
  float badgeX = (static_cast<float>(bw) - badgeSz) * 0.5f;
  float badgeY = ScaleDpiF(68.0f, d);
  Gdiplus::RectF badgeRc(badgeX, badgeY, badgeSz, badgeSz);
  FillRoundRect(g, badgeRc, ScaleDpiF(20.0f, d), Gdiplus::Color(24, 255, 255, 255));
  StrokeRoundRect(g, badgeRc, ScaleDpiF(20.0f, d), Gdiplus::Color(48, 255, 255, 255), 1.0f);

  float logoH = ScaleDpiF(42.0f, d);
  float logoW = logoH * (680.0f / 976.0f);
  DrawRikkaHubLogo(g, badgeX + (badgeSz - logoW) * 0.5f, badgeY + (badgeSz - logoH) * 0.5f,
                   logoH, ToGdip(g_ui.pal.brandText));

  // Brand name + tagline
  SetBkMode(hdc, TRANSPARENT);
  HGDIOBJ oldF = SelectObject(hdc, g_ui.fonts.brandName);
  SetTextColor(hdc, g_ui.pal.brandText);
  int nameTop = ScaleDpi(156, d);
  RECT rcName{ScaleDpi(16, d), nameTop, bw - ScaleDpi(16, d), nameTop + ScaleDpi(28, d)};
  DrawTextW(hdc, L"RikkaHub", -1, &rcName, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

  SelectObject(hdc, g_ui.fonts.caption);
  SetTextColor(hdc, g_ui.pal.brandSubtext);
  RECT rcTag{ScaleDpi(20, d), nameTop + ScaleDpi(32, d), bw - ScaleDpi(20, d),
             nameTop + ScaleDpi(74, d)};
  DrawTextW(hdc, g_ui.tagline.c_str(), -1, &rcTag, DT_CENTER | DT_TOP | DT_WORDBREAK);

  // Subtle version capsule near the bottom of the brand pane
  if (!g_ui.version.empty()) {
    std::wstring ver = L"v" + g_ui.version;
    SelectObject(hdc, g_ui.fonts.badge);
    SIZE vsz{};
    GetTextExtentPoint32W(hdc, ver.c_str(), static_cast<int>(ver.size()), &vsz);
    int pw = vsz.cx + ScaleDpi(18, d);
    int ph = ScaleDpi(22, d);
    int px = (bw - pw) / 2;
    int py = panelH - ScaleDpi(44, d);
    Gdiplus::RectF pr(static_cast<float>(px), static_cast<float>(py),
                      static_cast<float>(pw), static_cast<float>(ph));
    FillRoundRect(g, pr, ScaleDpiF(11.0f, d), Gdiplus::Color(22, 255, 255, 255));
    StrokeRoundRect(g, pr, ScaleDpiF(11.0f, d), Gdiplus::Color(40, 255, 255, 255), 1.0f);
    SetTextColor(hdc, g_ui.pal.brandSubtext);
    RECT rcV{px, py, px + pw, py + ph};
    DrawTextW(hdc, ver.c_str(), -1, &rcV, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  }
  SelectObject(hdc, oldF);
}

void DrawWelcomeFeatures(HDC hdc, Gdiplus::Graphics& g, int W) {
  const UINT d = g_ui.dpi;
  int left = ScaleDpi(kBrandPaneDip + 32, d);
  int right = W - ScaleDpi(28, d);

  // Hairline divider separating intro text from feature list
  int divY = ScaleDpi(126, d);
  Gdiplus::Pen penDiv(ToGdip(g_ui.pal.divider), 1.0f);
  g.DrawLine(&penDiv, static_cast<float>(left), static_cast<float>(divY),
             static_cast<float>(right), static_cast<float>(divY));

  int rowY = ScaleDpi(144, d);
  int rowH = ScaleDpi(54, d);
  float iconBox = ScaleDpiF(32.0f, d);

  SetBkMode(hdc, TRANSPARENT);
  for (int i = 0; i < 3; ++i) {
    if (g_ui.features[i].title.empty()) continue;

    float iy = static_cast<float>(rowY + ScaleDpi(4, d));
    Gdiplus::RectF ir(static_cast<float>(left), iy, iconBox, iconBox);
    FillRoundRect(g, ir, ScaleDpiF(9.0f, d), ToGdip(g_ui.pal.primarySoft));
    DrawFeatureIcon(g, i, ir.X + iconBox * 0.5f, ir.Y + iconBox * 0.5f,
                    ScaleDpiF(7.2f, d), ToGdip(g_ui.pal.primary));

    int tx = left + ScaleDpi(44, d);
    HGDIOBJ oldF = SelectObject(hdc, g_ui.fonts.bodyMedium);
    SetTextColor(hdc, g_ui.pal.textPrimary);
    RECT rcT{tx, rowY, right, rowY + ScaleDpi(20, d)};
    DrawTextW(hdc, g_ui.features[i].title.c_str(), -1, &rcT,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

    SelectObject(hdc, g_ui.fonts.caption);
    SetTextColor(hdc, g_ui.pal.textSecondary);
    RECT rcD{tx, rowY + ScaleDpi(20, d), right, rowY + ScaleDpi(42, d)};
    DrawTextW(hdc, g_ui.features[i].desc.c_str(), -1, &rcD,
              DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
    SelectObject(hdc, oldF);

    rowY += rowH;
  }
}

void DrawFinishBadge(Gdiplus::Graphics& g) {
  const UINT d = g_ui.dpi;
  float sz = ScaleDpiF(40.0f, d);
  float bx = ScaleDpiF(static_cast<float>(kBrandPaneDip + 32), d);
  float by = ScaleDpiF(28.0f, d);
  Gdiplus::SolidBrush br(ToGdip(g_ui.pal.successSoft));
  g.FillEllipse(&br, bx, by, sz, sz);
  Gdiplus::Pen ring(ToGdip(g_ui.pal.success, 70), 1.0f);
  g.DrawEllipse(&ring, bx, by, sz, sz);
  DrawCheckIcon(g, bx + sz * 0.5f, by + sz * 0.5f, ScaleDpiF(18.0f, d),
                ToGdip(g_ui.pal.success), ScaleDpiF(2.2f, d));
}

LRESULT CALLBACK InnerDialogProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      PaintInnerPageBackground(hwnd, hdc);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_CTLCOLORDLG:
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    case WM_CTLCOLORSTATIC: {
      HDC hdc = reinterpret_cast<HDC>(wp);
      HWND ctrl = reinterpret_cast<HWND>(lp);
      // Read-only Edit controls send WM_CTLCOLORSTATIC on Windows!
      for (const auto& slot : g_ui.editFrames) {
        if (slot.edit == ctrl) {
          SetBkColor(hdc, g_ui.pal.surface);
          SetTextColor(hdc, g_ui.pal.textPrimary);
          return reinterpret_cast<LRESULT>(g_ui.hbrSurface);
        }
      }
      // Space metrics labels sit inside the subtle metrics pill card
      if (ctrl == g_ui.hwndSpaceReq || ctrl == g_ui.hwndSpaceAvail) {
        SetBkMode(hdc, OPAQUE);
        SetBkColor(hdc, g_ui.pal.surfaceSubtle);
        SetTextColor(hdc, g_ui.pal.textSecondary);
        return reinterpret_cast<LRESULT>(g_ui.hbrSurfaceSubtle);
      }
      SetBkMode(hdc, OPAQUE);
      SetBkColor(hdc, g_ui.pal.canvas);
      // Hero titles use textPrimary; standard instructional text uses textSecondary
      bool isPrimaryTitle = (g_ui.IsHeroPage() &&
                             GetWindowLongPtrW(ctrl, GWLP_USERDATA) == 0x524B54);
      SetTextColor(hdc, isPrimaryTitle ? g_ui.pal.textPrimary : g_ui.pal.textSecondary);
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    }
    case WM_CTLCOLOREDIT: {
      HDC hdc = reinterpret_cast<HDC>(wp);
      SetBkColor(hdc, g_ui.pal.surface);
      SetTextColor(hdc, g_ui.pal.textPrimary);
      return reinterpret_cast<LRESULT>(g_ui.hbrSurface);
    }
    case WM_CTLCOLORBTN: {
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    }
    case WM_COMMAND: {
      LRESULT res = CallWindowProcW(g_ui.origInnerProc, hwnd, msg, wp, lp);
      // If Show Details button (1027) was clicked on InstFiles page, repaint rounded log frame
      if (LOWORD(wp) == 1027 &&
          (g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles)) {
        g_ui.detailsExpanded = (g_ui.hwndLog && IsWindowVisible(g_ui.hwndLog));
        InvalidateRect(hwnd, nullptr, FALSE);
      }
      return res;
    }
    case WM_DESTROY: {
      WNDPROC orig = g_ui.origInnerProc;
      DetachInnerSubclass();
      if (orig) return CallWindowProcW(orig, hwnd, msg, wp, lp);
      break;
    }
  }
  if (g_ui.origInnerProc) {
    return CallWindowProcW(g_ui.origInnerProc, hwnd, msg, wp, lp);
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

void AttachInnerSubclass(HWND inner) {
  if (!inner || !IsWindow(inner)) return;
  if (g_ui.hwndInner != inner) {
    DetachInnerSubclass();
    g_ui.hwndInner = inner;
    LONG_PTR st = GetWindowLongPtrW(inner, GWL_STYLE);
    st |= WS_CLIPCHILDREN | WS_CLIPSIBLINGS;
    SetWindowLongPtrW(inner, GWL_STYLE, st);
    g_ui.origInnerProc = reinterpret_cast<WNDPROC>(
        SetWindowLongPtrW(inner, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(InnerDialogProc)));
  } else {
    g_ui.editFrames.clear();
    g_ui.hasInfoBanner = false;
    g_ui.hasTipCard = false;
    g_ui.hasFieldLabel = false;
    g_ui.hasMetricsRow = false;
  }
}

void SetControlFont(HWND hwnd, HFONT font) {
  if (hwnd && IsWindow(hwnd) && font) {
    SendMessageW(hwnd, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
  }
}

std::wstring TranslateSpaceText(const WCHAR* raw, bool isRequired) {
  std::wstring s(raw ? raw : L"");
  size_t colon = s.find(L':');
  if (colon == std::wstring::npos) colon = s.find(L'：');
  if (colon == std::wstring::npos) return s;
  std::wstring val = s.substr(colon + 1);
  while (!val.empty() && val.front() == L' ') val.erase(val.begin());
  std::wstring prefix = (g_ui.langId == 2052)
                            ? (isRequired ? L"所需空间: " : L"可用空间: ")
                            : (isRequired ? L"Space required: " : L"Space available: ");
  return prefix + val;
}

LRESULT CALLBACK SpaceLabelProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                UINT_PTR /*id*/, DWORD_PTR refData) {
  if (msg == WM_SETTEXT && lp) {
    bool isReq = (refData != 0);
    std::wstring translated = TranslateSpaceText(reinterpret_cast<const WCHAR*>(lp), isReq);
    return DefSubclassProc(hwnd, msg, wp, reinterpret_cast<LPARAM>(translated.c_str()));
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, SpaceLabelProc, 8);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

void AttachSpaceLabel(HWND hwnd, bool isRequired) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (!GetWindowSubclass(hwnd, SpaceLabelProc, 8, &existing)) {
    SetWindowSubclass(hwnd, SpaceLabelProc, 8, isRequired ? 1 : 0);
  }
  WCHAR buf[128] = {};
  GetWindowTextW(hwnd, buf, 128);
  std::wstring next = TranslateSpaceText(buf, isRequired);
  if (next != buf) {
    SetWindowTextW(hwnd, next.c_str());
  }
}

void RegisterEditCard(HWND edit, int cardX, int cardY, int cardW, int cardH, bool readOnly) {
  if (!edit || !IsWindow(edit)) return;
  const UINT d = g_ui.dpi;
  SubclassModernEdit(edit, readOnly);
  // Vertically center single-line text inside the 36-DIP rounded card
  int editH = ScaleDpi(20, d);
  int editPadX = ScaleDpi(12, d);
  int editY = cardY + (cardH - editH) / 2 + ScaleDpi(1, d);
  MoveWindow(edit, cardX + editPadX, editY, cardW - editPadX * 2, editH, TRUE);
  ShowWindow(edit, SW_SHOW);

  EditFrameSlot slot{};
  slot.edit = edit;
  slot.boxRect = {cardX, cardY, cardX + cardW, cardY + cardH};
  slot.focused = (GetFocus() == edit);
  slot.readOnly = readOnly;
  g_ui.editFrames.push_back(slot);
}

}  // namespace

void DetachInnerSubclass() {
  if (g_ui.hwndInner && g_ui.origInnerProc && IsWindow(g_ui.hwndInner)) {
    SetWindowLongPtrW(g_ui.hwndInner, GWLP_WNDPROC,
                      reinterpret_cast<LONG_PTR>(g_ui.origInnerProc));
  }
  g_ui.hwndInner = nullptr;
  g_ui.origInnerProc = nullptr;
  g_ui.editFrames.clear();
  g_ui.hasInfoBanner = false;
  g_ui.hasTipCard = false;
  g_ui.hasFieldLabel = false;
  g_ui.hasMetricsRow = false;
  g_ui.hwndSpaceReq = nullptr;
  g_ui.hwndSpaceAvail = nullptr;
}

void PaintInnerPageBackground(HWND hwnd, HDC hdc) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC memDc = CreateCompatibleDC(hdc);
  HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
  HGDIOBJ oldBmp = SelectObject(memDc, bmp);

  HBRUSH hbrBg = CreateSolidBrush(g_ui.pal.canvas);
  FillRect(memDc, &rc, hbrBg);
  DeleteObject(hbrBg);

  Gdiplus::Graphics g(memDc);
  g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  const UINT d = g_ui.dpi;

  if (g_ui.page == PageKind::Welcome) {
    DrawBrandHeroPanel(memDc, g, h);
    DrawWelcomeFeatures(memDc, g, w);
  } else if (g_ui.page == PageKind::Finish) {
    DrawBrandHeroPanel(memDc, g, h);
    DrawFinishBadge(g);
  }

  // Subtle info banner card (Reinstall page)
  if (g_ui.hasInfoBanner) {
    Gdiplus::RectF r(static_cast<float>(g_ui.rcInfoBanner.left),
                     static_cast<float>(g_ui.rcInfoBanner.top),
                     static_cast<float>(g_ui.rcInfoBanner.right - g_ui.rcInfoBanner.left),
                     static_cast<float>(g_ui.rcInfoBanner.bottom - g_ui.rcInfoBanner.top));
    FillRoundRect(g, r, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.surfaceSubtle));
    StrokeRoundRect(g, r, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.border), 1.0f);
    if (!g_ui.infoBannerText.empty()) {
      SetBkMode(memDc, TRANSPARENT);
      SetTextColor(memDc, g_ui.pal.textSecondary);
      HGDIOBJ oldF = SelectObject(memDc, g_ui.fonts.body);
      int padH = ScaleDpi(14, d);
      RECT calc{g_ui.rcInfoBanner.left + padH, 0, g_ui.rcInfoBanner.right - padH, 0};
      DrawTextW(memDc, g_ui.infoBannerText.c_str(), -1, &calc, DT_LEFT | DT_WORDBREAK | DT_CALCRECT | DT_NOPREFIX);
      int textH = calc.bottom - calc.top;
      int boxH = g_ui.rcInfoBanner.bottom - g_ui.rcInfoBanner.top;
      int topY = g_ui.rcInfoBanner.top + (boxH - textH) / 2;
      RECT tr{g_ui.rcInfoBanner.left + padH, topY, g_ui.rcInfoBanner.right - padH, topY + textH + 2};
      DrawTextW(memDc, g_ui.infoBannerText.c_str(), -1, &tr, DT_LEFT | DT_WORDBREAK | DT_NOPREFIX);
      SelectObject(memDc, oldF);
    }
  }

  // Field label above elevated edit card
  if (g_ui.hasFieldLabel && !g_ui.fieldLabelText.empty()) {
    SetBkMode(memDc, TRANSPARENT);
    SetTextColor(memDc, g_ui.pal.textPrimary);
    HGDIOBJ oldF = SelectObject(memDc, g_ui.fonts.bodyMedium);
    RECT lr = g_ui.rcFieldLabel;
    DrawTextW(memDc, g_ui.fieldLabelText.c_str(), -1, &lr, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    SelectObject(memDc, oldF);
  }

  // Elevated rounded input cards around Edit controls
  for (const auto& slot : g_ui.editFrames) {
    Gdiplus::RectF r(static_cast<float>(slot.boxRect.left),
                     static_cast<float>(slot.boxRect.top),
                     static_cast<float>(slot.boxRect.right - slot.boxRect.left),
                     static_cast<float>(slot.boxRect.bottom - slot.boxRect.top));
    float rad = ScaleDpiF(8.0f, d);
    if (slot.focused && !slot.readOnly) {
      Gdiplus::RectF halo(r.X - 2.0f, r.Y - 2.0f, r.Width + 4.0f, r.Height + 4.0f);
      StrokeRoundRect(g, halo, rad + 2.0f, ToGdip(g_ui.pal.primary, 42), 2.5f);
    }
    FillRoundRect(g, r, rad, ToGdip(g_ui.pal.surface));
    COLORREF brd = (slot.focused && !slot.readOnly) ? g_ui.pal.primary : g_ui.pal.border;
    StrokeRoundRect(g, r, rad, ToGdip(brd), (slot.focused && !slot.readOnly) ? ScaleDpiF(1.4f, d) : 1.0f);
  }

  // Space metrics subtle bar (Directory page)
  if (g_ui.hasMetricsRow) {
    Gdiplus::RectF mr(static_cast<float>(g_ui.rcMetricsRow.left),
                      static_cast<float>(g_ui.rcMetricsRow.top),
                      static_cast<float>(g_ui.rcMetricsRow.right - g_ui.rcMetricsRow.left),
                      static_cast<float>(g_ui.rcMetricsRow.bottom - g_ui.rcMetricsRow.top));
    FillRoundRect(g, mr, ScaleDpiF(8.0f, d), ToGdip(g_ui.pal.surfaceSubtle));
    StrokeRoundRect(g, mr, ScaleDpiF(8.0f, d), ToGdip(g_ui.pal.divider), 1.0f);
  }

  // Warm tinted tip callout card (Data Directory page)
  if (g_ui.hasTipCard) {
    Gdiplus::RectF tr(static_cast<float>(g_ui.rcTipCard.left),
                      static_cast<float>(g_ui.rcTipCard.top),
                      static_cast<float>(g_ui.rcTipCard.right - g_ui.rcTipCard.left),
                      static_cast<float>(g_ui.rcTipCard.bottom - g_ui.rcTipCard.top));
    FillRoundRect(g, tr, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.infoBg));
    StrokeRoundRect(g, tr, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.infoBorder), 1.0f);

    float iconR = ScaleDpiF(7.0f, d);
    float iconCy = tr.Y + tr.Height * 0.5f;
    DrawInfoIcon(g, tr.X + ScaleDpiF(20.0f, d), iconCy,
                 iconR, ToGdip(g_ui.pal.infoText));

    if (!g_ui.tipCardText.empty()) {
      SetBkMode(memDc, TRANSPARENT);
      SetTextColor(memDc, g_ui.pal.infoText);
      HGDIOBJ oldF = SelectObject(memDc, g_ui.fonts.caption);
      int leftX = g_ui.rcTipCard.left + ScaleDpi(36, d);
      int rightX = g_ui.rcTipCard.right - ScaleDpi(14, d);
      RECT calc{leftX, 0, rightX, 0};
      DrawTextW(memDc, g_ui.tipCardText.c_str(), -1, &calc, DT_LEFT | DT_WORDBREAK | DT_CALCRECT | DT_NOPREFIX);
      int textH = calc.bottom - calc.top;
      int boxH = g_ui.rcTipCard.bottom - g_ui.rcTipCard.top;
      int topY = g_ui.rcTipCard.top + (boxH - textH) / 2;
      RECT tx{leftX, topY, rightX, topY + textH + 2};
      DrawTextW(memDc, g_ui.tipCardText.c_str(), -1, &tx, DT_LEFT | DT_WORDBREAK | DT_NOPREFIX);
      SelectObject(memDc, oldF);
    }
  }

  // Rounded frame around expanded InstFiles log listview
  if ((g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles) &&
      g_ui.hwndLog && IsWindowVisible(g_ui.hwndLog)) {
    RECT lrc{};
    GetWindowRect(g_ui.hwndLog, &lrc);
    MapWindowPoints(HWND_DESKTOP, hwnd, reinterpret_cast<LPPOINT>(&lrc), 2);
    Gdiplus::RectF frame(static_cast<float>(lrc.left - ScaleDpi(6, d)),
                         static_cast<float>(lrc.top - ScaleDpi(6, d)),
                         static_cast<float>(lrc.right - lrc.left + ScaleDpi(12, d)),
                         static_cast<float>(lrc.bottom - lrc.top + ScaleDpi(12, d)));
    FillRoundRect(g, frame, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.surface));
    StrokeRoundRect(g, frame, ScaleDpiF(10.0f, d), ToGdip(g_ui.pal.border), 1.0f);
  }

  // Subtle 1px outer left/right border continuity with parent frame
  Gdiplus::Pen edgePen(ToGdip(g_ui.pal.windowBorder), 1.0f);
  g.DrawLine(&edgePen, 0.0f, 0.0f, 0.0f, static_cast<float>(h));
  g.DrawLine(&edgePen, static_cast<float>(w - 1), 0.0f, static_cast<float>(w - 1), static_cast<float>(h));

  BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
  SelectObject(memDc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(memDc);
}

void LayoutOuterChrome() {
  if (!g_ui.hwndParent || !IsWindow(g_ui.hwndParent)) return;

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int H = ScaleDpi(kWinHeightDip, d);
  const int topH = ScaleDpi(kTopBarDip, d);
  const int headH = ScaleDpi(kHeaderBandDip, d);
  const int footH = ScaleDpi(kFooterBarDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);

  // Hide ALL legacy MUI2 static chrome controls (including 1036 header etched line!)
  const int legacyIds[] = {1028, 1256, 1034, 1035, 1036, 1037, 1038, 1039, 1045, 1046};
  for (int id : legacyIds) {
    HWND ctrl = GetDlgItem(g_ui.hwndParent, id);
    if (ctrl) ShowWindow(ctrl, SW_HIDE);
  }
  // Safety sweep: hide any other direct Static children on outer dialog (e.g. unnamed etched lines)
  HWND child = GetWindow(g_ui.hwndParent, GW_CHILD);
  while (child) {
    int cid = GetDlgCtrlID(child);
    if (cid != 1 && cid != 2 && cid != 3 && cid != 1018 && cid != 1044 && child != g_ui.hwndInner) {
      WCHAR cls[32] = {};
      GetClassNameW(child, cls, 32);
      if (lstrcmpiW(cls, L"Static") == 0) {
        ShowWindow(child, SW_HIDE);
      }
    }
    child = GetWindow(child, GW_HWNDNEXT);
  }

  HWND h1018 = GetDlgItem(g_ui.hwndParent, 1018);
  if (h1018) MoveWindow(h1018, 0, topH + headH, W, H - topH - headH - footH, FALSE);
  HWND h1044 = GetDlgItem(g_ui.hwndParent, 1044);
  if (h1044) MoveWindow(h1044, 0, topH, W, H - topH - footH, FALSE);

  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    if (g_ui.IsHeroPage()) {
      MoveWindow(g_ui.hwndInner, 0, topH, W, H - topH - footH, TRUE);
    } else {
      MoveWindow(g_ui.hwndInner, 0, topH + headH, W, H - topH - headH - footH, TRUE);
    }
  }

  HWND btnNext   = GetDlgItem(g_ui.hwndParent, 1);
  HWND btnCancel = GetDlgItem(g_ui.hwndParent, 2);
  HWND btnBack   = GetDlgItem(g_ui.hwndParent, 3);

  auto hasVisibleStyle = [](HWND h) -> bool {
    return h && ((GetWindowLongPtrW(h, GWL_STYLE) & WS_VISIBLE) != 0);
  };

  const int btnH = ScaleDpi(34, d);
  const int btnWNext = ScaleDpi(102, d);
  const int btnWStd  = ScaleDpi(86, d);
  const int gap = ScaleDpi(10, d);
  const int btnY = H - footH + (footH - btnH) / 2;

  int rightX = W - padX;
  bool hideCancelOnFinish = (g_ui.page == PageKind::Finish && btnCancel && !IsWindowEnabled(btnCancel));
  if (btnCancel) {
    if (hideCancelOnFinish) {
      ShowWindow(btnCancel, SW_HIDE);
    } else if (hasVisibleStyle(btnCancel)) {
      rightX -= btnWStd;
      MoveWindow(btnCancel, rightX, btnY, btnWStd, btnH, TRUE);
      SubclassModernButton(btnCancel, ButtonVariant::Secondary);
      rightX -= gap;
    }
  }

  if (btnNext) {
    rightX -= btnWNext;
    MoveWindow(btnNext, rightX, btnY, btnWNext, btnH, TRUE);
    SubclassModernButton(btnNext, ButtonVariant::Primary);
    rightX -= gap;
  }

  if (btnBack) {
    bool hideBack = (!IsWindowEnabled(btnBack)) &&
                    (g_ui.page == PageKind::Welcome || g_ui.page == PageKind::Finish ||
                     g_ui.page == PageKind::UnConfirm ||
                     g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles);
    if (hideBack) {
      ShowWindow(btnBack, SW_HIDE);
    } else if (hasVisibleStyle(btnBack)) {
      rightX -= btnWStd;
      MoveWindow(btnBack, rightX, btnY, btnWStd, btnH, TRUE);
      SubclassModernButton(btnBack, ButtonVariant::Secondary);
    }
  }

  const int winBtnW = ScaleDpi(38, d);
  const int winBtnH = ScaleDpi(30, d);
  const int winBtnY = (topH - winBtnH) / 2;
  const int rightPad = ScaleDpi(8, d);
  g_ui.rcCloseBtn = {W - rightPad - winBtnW, winBtnY, W - rightPad, winBtnY + winBtnH};
  g_ui.rcMinBtn   = {g_ui.rcCloseBtn.left - winBtnW, winBtnY, g_ui.rcCloseBtn.left, winBtnY + winBtnH};

  const int langW = ScaleDpi(52, d);
  const int langH = ScaleDpi(25, d);
  const int langY = (topH - langH) / 2;
  g_ui.rcLangBtn  = {g_ui.rcMinBtn.left - ScaleDpi(8, d) - langW, langY,
                     g_ui.rcMinBtn.left - ScaleDpi(8, d), langY + langH};

  InvalidateRect(g_ui.hwndParent, nullptr, FALSE);
}

// --- 1. Welcome Page ----------------------------------------------------------------
void SetupWelcomePage(HWND inner, HWND title, HWND text, HWND image) {
  g_ui.page = PageKind::Welcome;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  int left = ScaleDpi(kBrandPaneDip + 32, d);
  int rightW = W - left - ScaleDpi(28, d);

  if (image) ShowWindow(image, SW_HIDE);

  if (title) {
    SetWindowLongPtrW(title, GWLP_USERDATA, 0x524B54);
    SetControlFont(title, g_ui.fonts.heroTitle);
    MoveWindow(title, left, ScaleDpi(30, d), rightW, ScaleDpi(36, d), TRUE);
  }
  if (text) {
    SetWindowLongPtrW(text, GWLP_USERDATA, 0);
    SetControlFont(text, g_ui.fonts.body);
    MoveWindow(text, left, ScaleDpi(72, d), rightW, ScaleDpi(44, d), TRUE);
  }
  InvalidateRect(inner, nullptr, FALSE);
}

// --- 2. Reinstall / Upgrade / Downgrade Page ----------------------------------------
void SetupReinstallPage(HWND inner, HWND desc, HWND r1, HWND r2,
                        const std::wstring& r1Desc, const std::wstring& r2Desc,
                        const std::wstring& r1Badge, const std::wstring& r2Badge) {
  g_ui.page = PageKind::Reinstall;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);
  const int contentW = W - padX * 2;

  // Read description from hidden static label and render inside our styled rounded banner
  WCHAR descBuf[512] = {};
  if (desc) {
    GetWindowTextW(desc, descBuf, 512);
    ShowWindow(desc, SW_HIDE);
  }
  g_ui.hasInfoBanner = true;
  g_ui.rcInfoBanner = {padX, ScaleDpi(16, d), padX + contentW, ScaleDpi(70, d)};
  g_ui.infoBannerText = descBuf;

  int cardY = ScaleDpi(86, d);
  int cardH = ScaleDpi(68, d);
  int cardGap = ScaleDpi(12, d);

  if (r1) {
    MoveWindow(r1, padX, cardY, contentW, cardH, TRUE);
    SubclassModernRadioCard(r1, r1Desc, r1Badge);
  }
  if (r2) {
    MoveWindow(r2, padX, cardY + cardH + cardGap, contentW, cardH, TRUE);
    SubclassModernRadioCard(r2, r2Desc, r2Badge);
  }
  InvalidateRect(inner, nullptr, FALSE);
}

// --- 3. Install Directory Page ------------------------------------------------------
void SetupDirectoryPage(HWND inner, HWND text, HWND box, HWND edit, HWND browse,
                        HWND spaceReq, HWND spaceAvail, const std::wstring& labelText) {
  g_ui.page = PageKind::Directory;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);
  const int contentW = W - padX * 2;

  if (box) ShowWindow(box, SW_HIDE);

  if (text) {
    SetControlFont(text, g_ui.fonts.body);
    MoveWindow(text, padX, ScaleDpi(18, d), contentW, ScaleDpi(42, d), TRUE);
  }

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = {padX, ScaleDpi(70, d), padX + contentW, ScaleDpi(92, d)};
  g_ui.fieldLabelText = labelText;

  int btnW = ScaleDpi(96, d);
  int gap = ScaleDpi(10, d);
  int inputY = ScaleDpi(98, d);
  int inputH = ScaleDpi(38, d);
  int editCardW = contentW - btnW - gap;

  RegisterEditCard(edit, padX, inputY, editCardW, inputH, false);

  if (browse) {
    MoveWindow(browse, padX + editCardW + gap, inputY, btnW, inputH, TRUE);
    SubclassModernButton(browse, ButtonVariant::Secondary);
  }

  // Space required & available neatly laid out inside subtle metric row
  int metY = ScaleDpi(156, d);
  int metH = ScaleDpi(42, d);
  g_ui.hasMetricsRow = true;
  g_ui.rcMetricsRow = {padX, metY, padX + contentW, metY + metH};
  g_ui.hwndSpaceReq = spaceReq;
  g_ui.hwndSpaceAvail = spaceAvail;

  int halfW = (contentW - ScaleDpi(36, d)) / 2;
  int labelH = ScaleDpi(20, d);
  int labelY = metY + (metH - labelH) / 2;
  if (spaceReq) {
    SetControlFont(spaceReq, g_ui.fonts.caption);
    AttachSpaceLabel(spaceReq, true);
    MoveWindow(spaceReq, padX + ScaleDpi(14, d), labelY, halfW, labelH, TRUE);
  }
  if (spaceAvail) {
    SetControlFont(spaceAvail, g_ui.fonts.caption);
    AttachSpaceLabel(spaceAvail, false);
    MoveWindow(spaceAvail, padX + ScaleDpi(22, d) + halfW, labelY, halfW, labelH, TRUE);
  }

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 4. Data Directory Page ---------------------------------------------------------
void SetupDataDirPage(HWND inner, HWND desc, HWND label, HWND edit, HWND browse, HWND tip) {
  g_ui.page = PageKind::DataDir;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);
  const int contentW = W - padX * 2;

  if (desc) {
    SetControlFont(desc, g_ui.fonts.body);
    MoveWindow(desc, padX, ScaleDpi(16, d), contentW, ScaleDpi(46, d), TRUE);
  }

  WCHAR lblBuf[128] = {};
  if (label) {
    GetWindowTextW(label, lblBuf, 128);
    ShowWindow(label, SW_HIDE);
  }
  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = {padX, ScaleDpi(70, d), padX + contentW, ScaleDpi(92, d)};
  g_ui.fieldLabelText = lblBuf;

  int btnW = ScaleDpi(96, d);
  int gap = ScaleDpi(10, d);
  int inputY = ScaleDpi(98, d);
  int inputH = ScaleDpi(38, d);
  int editCardW = contentW - btnW - gap;

  RegisterEditCard(edit, padX, inputY, editCardW, inputH, false);

  if (browse) {
    MoveWindow(browse, padX + editCardW + gap, inputY, btnW, inputH, TRUE);
    SubclassModernButton(browse, ButtonVariant::Secondary);
  }

  WCHAR tipBuf[512] = {};
  if (tip) {
    GetWindowTextW(tip, tipBuf, 512);
    ShowWindow(tip, SW_HIDE);
  }
  g_ui.hasTipCard = true;
  g_ui.rcTipCard = {padX, ScaleDpi(156, d), padX + contentW, ScaleDpi(216, d)};
  g_ui.tipCardText = tipBuf;

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 5. Installing & Uninstalling Page ----------------------------------------------
void SetupInstFilesPage(HWND inner, HWND status, HWND prog, HWND detailsBtn, HWND log,
                        const std::wstring& showText, const std::wstring& hideText, bool isUninst) {
  g_ui.page = isUninst ? PageKind::UnInstFiles : PageKind::InstFiles;
  g_ui.showLangToggle = false;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  g_ui.hwndProgress = prog;
  g_ui.hwndDetailsBtn = detailsBtn;
  g_ui.hwndLog = log;
  g_ui.showDetailsText = showText;
  g_ui.hideDetailsText = hideText;
  g_ui.detailsExpanded = (log && IsWindowVisible(log));

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int innerH = ScaleDpi(kWinHeightDip - kTopBarDip - kHeaderBandDip - kFooterBarDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);
  const int contentW = W - padX * 2;

  if (status) {
    SetControlFont(status, g_ui.fonts.body);
    MoveWindow(status, padX, ScaleDpi(22, d), contentW, ScaleDpi(22, d), TRUE);
  }
  if (prog) {
    MoveWindow(prog, padX, ScaleDpi(52, d), contentW, ScaleDpi(24, d), TRUE);
    SubclassModernProgressBar(prog);
  }
  if (detailsBtn) {
    if (!showText.empty()) SetWindowTextW(detailsBtn, showText.c_str());
    MoveWindow(detailsBtn, padX, ScaleDpi(88, d), ScaleDpi(114, d), ScaleDpi(28, d), TRUE);
    SubclassModernButton(detailsBtn, ButtonVariant::Ghost);
  }
  if (log) {
    // Strip classic sunken border and apply clean theme colors to the SysListView32 log.
    LONG_PTR ex = GetWindowLongPtrW(log, GWL_EXSTYLE);
    ex &= ~(WS_EX_CLIENTEDGE | WS_EX_STATICEDGE);
    SetWindowLongPtrW(log, GWL_EXSTYLE, ex);
    LONG_PTR st = GetWindowLongPtrW(log, GWL_STYLE);
    st &= ~WS_BORDER;
    SetWindowLongPtrW(log, GWL_STYLE, st);
    SetWindowPos(log, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);

    SetControlFont(log, g_ui.fonts.caption);
    SendMessageW(log, LVM_SETBKCOLOR, 0, static_cast<LPARAM>(g_ui.pal.surface));
    SendMessageW(log, LVM_SETTEXTBKCOLOR, 0, static_cast<LPARAM>(g_ui.pal.surface));
    SendMessageW(log, LVM_SETTEXTCOLOR, 0, static_cast<LPARAM>(g_ui.pal.textSecondary));

    int logTop = ScaleDpi(94, d);
    int logH = innerH - logTop - ScaleDpi(18, d);
    MoveWindow(log, padX + ScaleDpi(6, d), logTop, contentW - ScaleDpi(12, d), logH, TRUE);
    SendMessageW(log, LVM_SETCOLUMNWIDTH, 0, static_cast<LPARAM>(contentW - ScaleDpi(34, d)));
  }

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 6. Finish Page -----------------------------------------------------------------
void SetupFinishPage(HWND inner, HWND title, HWND text, HWND image, HWND runChk, HWND desktopChk) {
  g_ui.page = PageKind::Finish;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  int left = ScaleDpi(kBrandPaneDip + 32, d);
  int rightW = W - left - ScaleDpi(28, d);

  if (image) ShowWindow(image, SW_HIDE);

  if (title) {
    SetWindowLongPtrW(title, GWLP_USERDATA, 0x524B54);
    SetControlFont(title, g_ui.fonts.heroTitle);
    MoveWindow(title, left, ScaleDpi(80, d), rightW, ScaleDpi(36, d), TRUE);
  }
  if (text) {
    SetWindowLongPtrW(text, GWLP_USERDATA, 0);
    SetControlFont(text, g_ui.fonts.body);
    MoveWindow(text, left, ScaleDpi(120, d), rightW, ScaleDpi(46, d), TRUE);
  }

  int cardY = ScaleDpi(182, d);
  int cardH = ScaleDpi(46, d);
  int gap = ScaleDpi(10, d);

  if (runChk) {
    MoveWindow(runChk, left, cardY, rightW, cardH, TRUE);
    SubclassModernCheckboxCard(runChk, L"", false);
    cardY += cardH + gap;
  }
  if (desktopChk) {
    MoveWindow(desktopChk, left, cardY, rightW, cardH, TRUE);
    SubclassModernCheckboxCard(desktopChk, L"", false);
  }

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 7. Uninstaller Confirm Page ----------------------------------------------------
void SetupUnConfirmPage(HWND inner, HWND text, HWND locLabel, HWND dirEdit, HWND delChk,
                        const std::wstring& delHint) {
  g_ui.page = PageKind::UnConfirm;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kContentPadXDip, d);
  const int contentW = W - padX * 2;

  if (text) {
    SetControlFont(text, g_ui.fonts.body);
    MoveWindow(text, padX, ScaleDpi(18, d), contentW, ScaleDpi(42, d), TRUE);
  }

  WCHAR lblBuf[128] = {};
  if (locLabel) {
    GetWindowTextW(locLabel, lblBuf, 128);
    ShowWindow(locLabel, SW_HIDE);
  }
  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = {padX, ScaleDpi(70, d), padX + contentW, ScaleDpi(92, d)};
  g_ui.fieldLabelText = lblBuf;

  RegisterEditCard(dirEdit, padX, ScaleDpi(98, d), contentW, ScaleDpi(38, d), true);

  if (delChk) {
    MoveWindow(delChk, padX, ScaleDpi(156, d), contentW, ScaleDpi(58, d), TRUE);
    SubclassModernCheckboxCard(delChk, delHint, true);
  }

  InvalidateRect(inner, nullptr, FALSE);
}

}  // namespace rk
