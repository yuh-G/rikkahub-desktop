#include "state.h"
#include <commctrl.h>
#include <uxtheme.h>

namespace rk {

namespace {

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

LRESULT CALLBACK StatusLabelProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                 UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  if (msg == WM_SETTEXT && lp) {
    const WCHAR* raw = reinterpret_cast<const WCHAR*>(lp);
    if (g_ui.langId != 2052 && lstrcmpW(raw, L"已完成") == 0) {
      return DefSubclassProc(hwnd, msg, wp, reinterpret_cast<LPARAM>(L"Completed"));
    }
    if (g_ui.langId == 2052 && lstrcmpiW(raw, L"Completed") == 0) {
      return DefSubclassProc(hwnd, msg, wp, reinterpret_cast<LPARAM>(L"已完成"));
    }
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, StatusLabelProc, 10);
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
  SetWindowTextW(hwnd, next.c_str());
  InvalidateRect(hwnd, nullptr, TRUE);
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
      for (const auto& slot : g_ui.editFrames) {
        if (slot.edit == ctrl) {
          COLORREF bg = slot.readOnly ? g_ui.pal.surfaceSubtle : g_ui.pal.surface;
          SetBkColor(hdc, bg);
          SetTextColor(hdc, slot.readOnly ? g_ui.pal.textSecondary : g_ui.pal.textPrimary);
          return reinterpret_cast<LRESULT>(slot.readOnly ? g_ui.hbrSurfaceSubtle : g_ui.hbrSurface);
        }
      }
      SetBkMode(hdc, OPAQUE);
      SetBkColor(hdc, g_ui.pal.canvas);
      if (ctrl == g_ui.hwndSpaceReq || ctrl == g_ui.hwndSpaceAvail) {
        SetTextColor(hdc, g_ui.pal.textTertiary);
      } else {
        SetTextColor(hdc, g_ui.pal.textSecondary);
      }
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    }
    case WM_CTLCOLOREDIT: {
      HDC hdc = reinterpret_cast<HDC>(wp);
      SetBkColor(hdc, g_ui.pal.surface);
      SetTextColor(hdc, g_ui.pal.textPrimary);
      return reinterpret_cast<LRESULT>(g_ui.hbrSurface);
    }
    case WM_CTLCOLORBTN:
      return reinterpret_cast<LRESULT>(g_ui.hbrCanvas);
    case WM_COMMAND: {
      LRESULT res = CallWindowProcW(g_ui.origInnerProc, hwnd, msg, wp, lp);
      if (LOWORD(wp) == 1027 &&
          (g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles)) {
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

void ClearPageCanvasState() {
  g_ui.editFrames.clear();
  g_ui.heroTitle.clear();
  g_ui.heroBody.clear();
  g_ui.hasLeadText = false;
  g_ui.leadText.clear();
  g_ui.hasFieldLabel = false;
  g_ui.fieldLabelText.clear();
  g_ui.hasFootnote = false;
  g_ui.footnoteText.clear();
  g_ui.hwndSpaceReq = nullptr;
  g_ui.hwndSpaceAvail = nullptr;
}

void AttachInnerSubclass(HWND inner) {
  if (!inner || !IsWindow(inner)) return;
  ClearPageCanvasState();
  if (g_ui.hwndInner != inner) {
    DetachInnerSubclass();
    g_ui.hwndInner = inner;
    LONG_PTR st = GetWindowLongPtrW(inner, GWL_STYLE);
    st |= WS_CLIPCHILDREN | WS_CLIPSIBLINGS;
    SetWindowLongPtrW(inner, GWL_STYLE, st);
    g_ui.origInnerProc = reinterpret_cast<WNDPROC>(
        SetWindowLongPtrW(inner, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(InnerDialogProc)));
  }
}

void RegisterEditBox(HWND edit, int x, int y, int w, int h, bool readOnly) {
  if (!edit || !IsWindow(edit)) return;
  const UINT d = g_ui.dpi;
  SubclassModernEdit(edit, readOnly);
  int editH = ScaleDpi(19, d);
  int padX = ScaleDpi(10, d);
  int editY = y + (h - editH) / 2 + ScaleDpi(1, d);
  MoveWindow(edit, x + padX, editY, w - padX * 2, editH, TRUE);
  ShowWindow(edit, SW_SHOW);
  InvalidateRect(edit, nullptr, TRUE);

  EditFrameSlot slot{};
  slot.edit = edit;
  slot.boxRect = {x, y, x + w, y + h};
  slot.focused = (GetFocus() == edit);
  slot.readOnly = readOnly;
  g_ui.editFrames.push_back(slot);
}

void DrawWelcomeCanvas(HDC hdc, Gdiplus::Graphics& g, int w) {
  const UINT d = g_ui.dpi;
  const float cx = static_cast<float>(w) * 0.5f;

  // Clean monochrome bunny mark centered cleanly (matching RikkaHub's iconic splash)
  float logoH = ScaleDpiF(52.0f, d);
  float logoW = logoH * (680.0f / 976.0f);
  DrawRikkaHubLogo(g, cx - logoW * 0.5f, ScaleDpiF(46.0f, d), logoH, ToGdip(g_ui.pal.textPrimary));

  // Hero title
  SetBkMode(hdc, TRANSPARENT);
  HGDIOBJ oldF = SelectObject(hdc, g_ui.Fonts().heroTitle);
  SetTextColor(hdc, g_ui.pal.textPrimary);
  RECT rcT{ScaleDpi(40, d), ScaleDpi(118, d), w - ScaleDpi(40, d), ScaleDpi(152, d)};
  DrawTextW(hdc, g_ui.heroTitle.c_str(), -1, &rcT, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);

  // Quiet version line
  if (!g_ui.versionLine.empty()) {
    SelectObject(hdc, g_ui.Fonts().caption);
    SetTextColor(hdc, g_ui.pal.textTertiary);
    RECT rcV{ScaleDpi(40, d), ScaleDpi(154, d), w - ScaleDpi(40, d), ScaleDpi(176, d)};
    DrawTextW(hdc, g_ui.versionLine.c_str(), -1, &rcV, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
  }
  SelectObject(hdc, oldF);

  // Concise centered description with generous 1.5x line-height
  RECT rcB{ScaleDpi(72, d), ScaleDpi(190, d), w - ScaleDpi(72, d), ScaleDpi(260, d)};
  DrawParagraph(hdc, g_ui.Fonts().body, g_ui.pal.textSecondary, g_ui.heroBody, rcB, DT_CENTER, 1.55f);
}

void DrawFinishCanvas(HDC hdc, Gdiplus::Graphics& g, int w) {
  const UINT d = g_ui.dpi;
  const float cx = static_cast<float>(w) * 0.5f;

  // Delicate completion checkmark circle
  float sz = ScaleDpiF(44.0f, d);
  float bx = cx - sz * 0.5f;
  float by = ScaleDpiF(28.0f, d);
  Gdiplus::SolidBrush br(ToGdip(g_ui.pal.successSoft));
  g.FillEllipse(&br, bx, by, sz, sz);
  DrawCheckIcon(g, cx, by + sz * 0.5f, ScaleDpiF(19.0f, d),
                ToGdip(g_ui.pal.success), ScaleDpiF(2.1f, d));

  SetBkMode(hdc, TRANSPARENT);
  HGDIOBJ oldF = SelectObject(hdc, g_ui.Fonts().heroTitle);
  SetTextColor(hdc, g_ui.pal.textPrimary);
  RECT rcT{ScaleDpi(40, d), ScaleDpi(86, d), w - ScaleDpi(40, d), ScaleDpi(118, d)};
  DrawTextW(hdc, g_ui.heroTitle.c_str(), -1, &rcT, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
  SelectObject(hdc, oldF);

  RECT rcB{ScaleDpi(64, d), ScaleDpi(122, d), w - ScaleDpi(64, d), ScaleDpi(164, d)};
  DrawParagraph(hdc, g_ui.Fonts().body, g_ui.pal.textSecondary, g_ui.heroBody, rcB, DT_CENTER, 1.5f);
}

}  // namespace

void DetachInnerSubclass() {
  if (g_ui.hwndInner && g_ui.origInnerProc && IsWindow(g_ui.hwndInner)) {
    SetWindowLongPtrW(g_ui.hwndInner, GWLP_WNDPROC,
                      reinterpret_cast<LONG_PTR>(g_ui.origInnerProc));
  }
  g_ui.hwndInner = nullptr;
  g_ui.origInnerProc = nullptr;
  ClearPageCanvasState();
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
  g.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);
  g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

  const UINT d = g_ui.dpi;

  if (g_ui.page == PageKind::Welcome) {
    DrawWelcomeCanvas(memDc, g, w);
  } else if (g_ui.page == PageKind::Finish) {
    DrawFinishCanvas(memDc, g, w);
  }

  if (g_ui.hasLeadText && !g_ui.leadText.empty()) {
    DrawParagraph(memDc, g_ui.Fonts().body, g_ui.pal.textSecondary,
                  g_ui.leadText, g_ui.rcLeadText, DT_LEFT, 1.5f);
  }

  if (g_ui.hasFieldLabel && !g_ui.fieldLabelText.empty()) {
    SetBkMode(memDc, TRANSPARENT);
    SetTextColor(memDc, g_ui.pal.textSecondary);
    HGDIOBJ oldF = SelectObject(memDc, g_ui.Fonts().bodyMedium);
    RECT lr = g_ui.rcFieldLabel;
    DrawTextW(memDc, g_ui.fieldLabelText.c_str(), -1, &lr,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    SelectObject(memDc, oldF);
  }

  // Crisp 6px Fluent input borders (PenAlignmentCenter -> zero corner/edge artifacts)
  for (const auto& slot : g_ui.editFrames) {
    Gdiplus::RectF r(static_cast<float>(slot.boxRect.left),
                     static_cast<float>(slot.boxRect.top),
                     static_cast<float>(slot.boxRect.right - slot.boxRect.left),
                     static_cast<float>(slot.boxRect.bottom - slot.boxRect.top));
    float rad = ScaleDpiF(6.0f, d);
    COLORREF fill = slot.readOnly ? g_ui.pal.surfaceSubtle : g_ui.pal.surface;
    FillRoundRect(g, r, rad, ToGdip(fill));
    if (slot.focused && !slot.readOnly) {
      Gdiplus::RectF halo(r.X - 2.0f, r.Y - 2.0f, r.Width + 4.0f, r.Height + 4.0f);
      StrokeRoundRect(g, halo, rad + 2.0f, ToGdip(g_ui.pal.accent, 42), 2.0f);
      StrokeRoundRect(g, r, rad, ToGdip(g_ui.pal.accent), ScaleDpiF(1.4f, d));
    } else {
      StrokeRoundRect(g, r, rad, ToGdip(g_ui.pal.border), 1.0f);
    }
  }

  // Quiet inline footnote with subtle info icon (Data Directory page — no giant box!)
  if (g_ui.hasFootnote && !g_ui.footnoteText.empty()) {
    float iconR = ScaleDpiF(5.5f, d);
    DrawInfoIcon(g, static_cast<float>(g_ui.rcFootnote.left) + iconR + 1.0f,
                 static_cast<float>(g_ui.rcFootnote.top) + ScaleDpiF(8.0f, d),
                 iconR, ToGdip(g_ui.pal.textTertiary));
    RECT tx = g_ui.rcFootnote;
    tx.left += ScaleDpi(18, d);
    DrawParagraph(memDc, g_ui.Fonts().caption, g_ui.pal.textTertiary,
                  g_ui.footnoteText, tx, DT_LEFT, 1.5f);
  }

  // Clean recessed frame around expanded InstFiles log
  if ((g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles) &&
      g_ui.hwndLog && IsWindowVisible(g_ui.hwndLog)) {
    RECT lrc{};
    GetWindowRect(g_ui.hwndLog, &lrc);
    MapWindowPoints(HWND_DESKTOP, hwnd, reinterpret_cast<LPPOINT>(&lrc), 2);
    Gdiplus::RectF frame(static_cast<float>(lrc.left - ScaleDpi(5, d)),
                         static_cast<float>(lrc.top - ScaleDpi(5, d)),
                         static_cast<float>(lrc.right - lrc.left + ScaleDpi(10, d)),
                         static_cast<float>(lrc.bottom - lrc.top + ScaleDpi(10, d)));
    FillRoundRect(g, frame, ScaleDpiF(6.0f, d), ToGdip(g_ui.pal.surfaceSubtle));
    StrokeRoundRect(g, frame, ScaleDpiF(6.0f, d), ToGdip(g_ui.pal.border), 1.0f);
  }

  // Outer 1px left/right border continuity with parent frame
  Gdiplus::Pen edgePen(ToGdip(g_ui.pal.windowBorder), 1.0f);
  g.DrawLine(&edgePen, 0.5f, 0.0f, 0.5f, static_cast<float>(h));
  g.DrawLine(&edgePen, static_cast<float>(w) - 0.5f, 0.0f, static_cast<float>(w) - 0.5f, static_cast<float>(h));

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
  const int padX = ScaleDpi(kPadXDip, d);

  // Hide ALL legacy MUI2 static chrome controls on outer dialog
  const int legacyIds[] = {1028, 1256, 1034, 1035, 1036, 1037, 1038, 1039, 1045, 1046};
  for (int id : legacyIds) {
    HWND ctrl = GetDlgItem(g_ui.hwndParent, id);
    if (ctrl) ShowWindow(ctrl, SW_HIDE);
  }
  HWND child = GetWindow(g_ui.hwndParent, GW_CHILD);
  while (child) {
    int cid = GetDlgCtrlID(child);
    if (cid != 1 && cid != 2 && cid != 3 && cid != 1018 && cid != 1044 && child != g_ui.hwndInner) {
      WCHAR cls[32] = {};
      GetClassNameW(child, cls, 32);
      if (lstrcmpiW(cls, L"Static") == 0) ShowWindow(child, SW_HIDE);
    }
    child = GetWindow(child, GW_HWNDNEXT);
  }

  HWND h1018 = GetDlgItem(g_ui.hwndParent, 1018);
  if (h1018) MoveWindow(h1018, 0, topH + headH, W, H - topH - headH - footH, FALSE);
  HWND h1044 = GetDlgItem(g_ui.hwndParent, 1044);
  if (h1044) MoveWindow(h1044, 0, topH, W, H - topH - footH, FALSE);

  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    if (g_ui.IsCenteredPage()) {
      MoveWindow(g_ui.hwndInner, 0, topH, W, H - topH - footH, TRUE);
    } else {
      MoveWindow(g_ui.hwndInner, 0, topH + headH, W, H - topH - headH - footH, TRUE);
    }
  }

  // Balanced native footer layout: [Back] on left, [Cancel] [Primary CTA] on right
  HWND btnNext   = GetDlgItem(g_ui.hwndParent, 1);
  HWND btnCancel = GetDlgItem(g_ui.hwndParent, 2);
  HWND btnBack   = GetDlgItem(g_ui.hwndParent, 3);

  auto hasVisibleStyle = [](HWND h) -> bool {
    return h && ((GetWindowLongPtrW(h, GWL_STYLE) & WS_VISIBLE) != 0);
  };

  const int btnH = ScaleDpi(32, d);
  const int btnWNext = ScaleDpi(92, d);
  const int btnWStd  = ScaleDpi(80, d);
  const int gap = ScaleDpi(8, d);
  const int btnY = H - footH + (footH - btnH) / 2;

  // Right-aligned: [Cancel] [Primary]
  int rightX = W - padX;
  if (btnNext) {
    rightX -= btnWNext;
    MoveWindow(btnNext, rightX, btnY, btnWNext, btnH, TRUE);
    SubclassModernButton(btnNext, ButtonVariant::Primary);
    rightX -= gap;
  }

  bool hideCancel = (g_ui.page == PageKind::Finish && btnCancel && !IsWindowEnabled(btnCancel));
  if (btnCancel) {
    if (hideCancel) {
      ShowWindow(btnCancel, SW_HIDE);
    } else if (hasVisibleStyle(btnCancel)) {
      rightX -= btnWStd;
      MoveWindow(btnCancel, rightX, btnY, btnWStd, btnH, TRUE);
      SubclassModernButton(btnCancel, ButtonVariant::Secondary);
    }
  }

  // Left-aligned: [Back]
  if (btnBack) {
    bool hideBack = (!IsWindowEnabled(btnBack)) &&
                    (g_ui.page == PageKind::Welcome || g_ui.page == PageKind::Finish ||
                     g_ui.page == PageKind::UnConfirm ||
                     g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles);
    if (hideBack) {
      ShowWindow(btnBack, SW_HIDE);
    } else if (hasVisibleStyle(btnBack)) {
      MoveWindow(btnBack, padX, btnY, btnWStd, btnH, TRUE);
      SubclassModernButton(btnBack, ButtonVariant::Secondary);
    }
  }

  // Topbar hit boxes
  const int winBtnW = ScaleDpi(36, d);
  const int winBtnH = ScaleDpi(28, d);
  const int winBtnY = (topH - winBtnH) / 2;
  const int rightPad = ScaleDpi(6, d);
  g_ui.rcCloseBtn = {W - rightPad - winBtnW, winBtnY, W - rightPad, winBtnY + winBtnH};
  g_ui.rcMinBtn   = {g_ui.rcCloseBtn.left - winBtnW, winBtnY, g_ui.rcCloseBtn.left, winBtnY + winBtnH};

  const int langW = ScaleDpi(54, d);
  const int langH = ScaleDpi(24, d);
  const int langY = (topH - langH) / 2;
  g_ui.rcLangBtn  = {g_ui.rcMinBtn.left - ScaleDpi(6, d) - langW, langY,
                     g_ui.rcMinBtn.left - ScaleDpi(6, d), langY + langH};

  InvalidateRect(g_ui.hwndParent, nullptr, FALSE);
}

// --- 1. Welcome Page ----------------------------------------------------------------
void SetupWelcomePage(HWND inner, HWND title, HWND text, HWND image,
                      const std::wstring& titleStr, const std::wstring& textStr) {
  g_ui.page = PageKind::Welcome;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  // Hide Win32 STATICs and render cleanly in our double-buffered canvas (zero toggle loss!)
  if (image) ShowWindow(image, SW_HIDE);
  if (title) ShowWindow(title, SW_HIDE);
  if (text)  ShowWindow(text, SW_HIDE);

  g_ui.heroTitle = titleStr;
  g_ui.heroBody = textStr;
  InvalidateRect(inner, nullptr, FALSE);
}

// --- 2. Update / Reinstall / Downgrade Page -----------------------------------------
void SetupReinstallPage(HWND inner, HWND desc, HWND r1, HWND r2,
                        const std::wstring& descStr,
                        const std::wstring& r1Desc, const std::wstring& r2Desc,
                        const std::wstring& r1Badge, const std::wstring& r2Badge) {
  g_ui.page = PageKind::Reinstall;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kPadXDip, d);
  const int contentW = W - padX * 2;

  if (desc) ShowWindow(desc, SW_HIDE);
  int cardY = ScaleDpi(14, d);
  if (!descStr.empty()) {
    g_ui.hasLeadText = true;
    g_ui.rcLeadText = {padX, ScaleDpi(4, d), padX + contentW, ScaleDpi(44, d)};
    g_ui.leadText = descStr;
    cardY = ScaleDpi(52, d);
  }

  int cardH = ScaleDpi(60, d);
  int cardGap = ScaleDpi(10, d);

  if (r1) {
    MoveWindow(r1, padX, cardY, contentW, cardH, TRUE);
    SubclassModernRadioRow(r1, r1Desc, r1Badge);
  }
  if (r2) {
    MoveWindow(r2, padX, cardY + cardH + cardGap, contentW, cardH, TRUE);
    SubclassModernRadioRow(r2, r2Desc, r2Badge);
  }
  InvalidateRect(inner, nullptr, FALSE);
}

// --- 3. Install Directory Page ------------------------------------------------------
void SetupDirectoryPage(HWND inner, HWND text, HWND box, HWND edit, HWND browse,
                        HWND spaceReq, HWND spaceAvail,
                        const std::wstring& descStr, const std::wstring& labelStr) {
  g_ui.page = PageKind::Directory;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kPadXDip, d);
  const int contentW = W - padX * 2;

  if (box)  ShowWindow(box, SW_HIDE);
  if (text) ShowWindow(text, SW_HIDE);

  int baseTop = ScaleDpi(18, d);
  if (!descStr.empty()) {
    g_ui.hasLeadText = true;
    g_ui.rcLeadText = {padX, ScaleDpi(4, d), padX + contentW, ScaleDpi(42, d)};
    g_ui.leadText = descStr;
    baseTop = ScaleDpi(50, d);
  }

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = {padX, baseTop, padX + contentW, baseTop + ScaleDpi(20, d)};
  g_ui.fieldLabelText = labelStr;

  int btnW = ScaleDpi(82, d);
  int gap = ScaleDpi(8, d);
  int inputY = baseTop + ScaleDpi(26, d);
  int inputH = ScaleDpi(34, d);
  int editW = contentW - btnW - gap;

  RegisterEditBox(edit, padX, inputY, editW, inputH, false);

  if (browse) {
    MoveWindow(browse, padX + editW + gap, inputY, btnW, inputH, TRUE);
    SubclassModernButton(browse, ButtonVariant::Secondary);
  }

  // Quiet inline space metrics right beneath the input (zero clutter box!)
  g_ui.hwndSpaceReq = spaceReq;
  g_ui.hwndSpaceAvail = spaceAvail;
  int metY = inputY + inputH + ScaleDpi(14, d);
  int halfW = contentW / 2;
  if (spaceReq) {
    SetControlFont(spaceReq, g_ui.Fonts().caption);
    AttachSpaceLabel(spaceReq, true);
    MoveWindow(spaceReq, padX, metY, halfW, ScaleDpi(20, d), TRUE);
  }
  if (spaceAvail) {
    SetControlFont(spaceAvail, g_ui.Fonts().caption);
    AttachSpaceLabel(spaceAvail, false);
    MoveWindow(spaceAvail, padX + halfW, metY, halfW, ScaleDpi(20, d), TRUE);
  }

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 4. Data Directory Page ---------------------------------------------------------
void SetupDataDirPage(HWND inner, HWND desc, HWND label, HWND edit, HWND browse, HWND tip,
                      const std::wstring& descStr, const std::wstring& labelStr,
                      const std::wstring& tipStr) {
  g_ui.page = PageKind::DataDir;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kPadXDip, d);
  const int contentW = W - padX * 2;

  if (desc)  ShowWindow(desc, SW_HIDE);
  if (label) ShowWindow(label, SW_HIDE);
  if (tip)   ShowWindow(tip, SW_HIDE);

  int baseTop = ScaleDpi(18, d);
  if (!descStr.empty()) {
    g_ui.hasLeadText = true;
    g_ui.rcLeadText = {padX, ScaleDpi(4, d), padX + contentW, ScaleDpi(42, d)};
    g_ui.leadText = descStr;
    baseTop = ScaleDpi(52, d);
  }

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = {padX, baseTop, padX + contentW, baseTop + ScaleDpi(20, d)};
  g_ui.fieldLabelText = labelStr;

  int btnW = ScaleDpi(82, d);
  int gap = ScaleDpi(8, d);
  int inputY = baseTop + ScaleDpi(26, d);
  int inputH = ScaleDpi(34, d);
  int editW = contentW - btnW - gap;

  RegisterEditBox(edit, padX, inputY, editW, inputH, false);

  if (browse) {
    MoveWindow(browse, padX + editW + gap, inputY, btnW, inputH, TRUE);
    SubclassModernButton(browse, ButtonVariant::Secondary);
  }

  g_ui.hasFootnote = true;
  g_ui.rcFootnote = {padX, inputY + inputH + ScaleDpi(14, d), padX + contentW, inputY + inputH + ScaleDpi(64, d)};
  g_ui.footnoteText = tipStr;

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 5. Installing & Uninstalling Page ----------------------------------------------
void SetupInstFilesPage(HWND inner, HWND status, HWND prog, HWND detailsBtn, HWND log,
                        const std::wstring& showText, bool isUninst) {
  g_ui.page = isUninst ? PageKind::UnInstFiles : PageKind::InstFiles;
  g_ui.showLangToggle = false;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  g_ui.hwndStatus = status;
  g_ui.hwndProgress = prog;
  g_ui.hwndDetailsBtn = detailsBtn;
  g_ui.hwndLog = log;

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int innerH = ScaleDpi(kWinHeightDip - kTopBarDip - kHeaderBandDip - kFooterBarDip, d);
  const int padX = ScaleDpi(kPadXDip, d);
  const int contentW = W - padX * 2;

  if (status) {
    SetControlFont(status, g_ui.Fonts().body);
    DWORD_PTR existing = 0;
    if (!GetWindowSubclass(status, StatusLabelProc, 10, &existing)) {
      SetWindowSubclass(status, StatusLabelProc, 10, 0);
    }
    MoveWindow(status, padX, ScaleDpi(14, d), contentW, ScaleDpi(20, d), TRUE);
  }
  if (prog) {
    MoveWindow(prog, padX, ScaleDpi(40, d), contentW, ScaleDpi(22, d), TRUE);
    SubclassModernProgressBar(prog);
  }
  if (detailsBtn) {
    if (!showText.empty()) SetWindowTextW(detailsBtn, showText.c_str());
    MoveWindow(detailsBtn, padX - ScaleDpi(6, d), ScaleDpi(72, d), ScaleDpi(118, d), ScaleDpi(26, d), TRUE);
    SubclassModernButton(detailsBtn, ButtonVariant::TextLink);
  }
  if (log) {
    LONG_PTR ex = GetWindowLongPtrW(log, GWL_EXSTYLE);
    ex &= ~(WS_EX_CLIENTEDGE | WS_EX_STATICEDGE);
    SetWindowLongPtrW(log, GWL_EXSTYLE, ex);
    LONG_PTR st = GetWindowLongPtrW(log, GWL_STYLE);
    st &= ~WS_BORDER;
    SetWindowLongPtrW(log, GWL_STYLE, st);
    SetWindowPos(log, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);

    SetControlFont(log, g_ui.Fonts().caption);
    SendMessageW(log, LVM_SETBKCOLOR, 0, static_cast<LPARAM>(g_ui.pal.surfaceSubtle));
    SendMessageW(log, LVM_SETTEXTBKCOLOR, 0, static_cast<LPARAM>(g_ui.pal.surfaceSubtle));
    SendMessageW(log, LVM_SETTEXTCOLOR, 0, static_cast<LPARAM>(g_ui.pal.textSecondary));

    int logTop = ScaleDpi(74, d);
    int logH = innerH - logTop - ScaleDpi(14, d);
    MoveWindow(log, padX + ScaleDpi(5, d), logTop, contentW - ScaleDpi(10, d), logH, TRUE);
    SendMessageW(log, LVM_SETCOLUMNWIDTH, 0, static_cast<LPARAM>(contentW - ScaleDpi(32, d)));
  }

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 6. Finish Page -----------------------------------------------------------------
void SetupFinishPage(HWND inner, HWND title, HWND text, HWND image, HWND runChk, HWND desktopChk,
                     const std::wstring& titleStr, const std::wstring& textStr) {
  g_ui.page = PageKind::Finish;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  if (image) ShowWindow(image, SW_HIDE);
  if (title) ShowWindow(title, SW_HIDE);
  if (text)  ShowWindow(text, SW_HIDE);

  g_ui.heroTitle = titleStr;
  g_ui.heroBody = textStr;

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int rowW = ScaleDpi(240, d);
  const int rowX = (W - rowW) / 2;
  int rowY = ScaleDpi(176, d);
  const int rowH = ScaleDpi(32, d);
  const int gap = ScaleDpi(4, d);

  if (runChk) {
    MoveWindow(runChk, rowX, rowY, rowW, rowH, TRUE);
    SubclassModernCheckbox(runChk, L"", false);
    rowY += rowH + gap;
  }
  if (desktopChk) {
    MoveWindow(desktopChk, rowX, rowY, rowW, rowH, TRUE);
    SubclassModernCheckbox(desktopChk, L"", false);
  }

  InvalidateRect(inner, nullptr, FALSE);
}

// --- 7. Uninstaller Confirm Page ----------------------------------------------------
void SetupUnConfirmPage(HWND inner, HWND text, HWND locLabel, HWND dirEdit, HWND delChk,
                        const std::wstring& descStr, const std::wstring& locStr,
                        const std::wstring& delHint) {
  g_ui.page = PageKind::UnConfirm;
  g_ui.showLangToggle = true;
  AttachInnerSubclass(inner);
  LayoutOuterChrome();

  const UINT d = g_ui.dpi;
  const int W = ScaleDpi(kWinWidthDip, d);
  const int padX = ScaleDpi(kPadXDip, d);
  const int contentW = W - padX * 2;

  if (text)     ShowWindow(text, SW_HIDE);
  if (locLabel) ShowWindow(locLabel, SW_HIDE);

  int baseTop = ScaleDpi(18, d);
  if (!descStr.empty()) {
    g_ui.hasLeadText = true;
    g_ui.rcLeadText = {padX, ScaleDpi(4, d), padX + contentW, ScaleDpi(42, d)};
    g_ui.leadText = descStr;
    baseTop = ScaleDpi(50, d);
  }

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = {padX, baseTop, padX + contentW, baseTop + ScaleDpi(20, d)};
  g_ui.fieldLabelText = locStr;

  int inputY = baseTop + ScaleDpi(26, d);
  RegisterEditBox(dirEdit, padX, inputY, contentW, ScaleDpi(34, d), true);

  if (delChk) {
    MoveWindow(delChk, padX - ScaleDpi(4, d), inputY + ScaleDpi(50, d), contentW + ScaleDpi(8, d), ScaleDpi(52, d), TRUE);
    SubclassModernCheckbox(delChk, delHint, true);
  }

  InvalidateRect(inner, nullptr, FALSE);
}

}  // namespace rk
