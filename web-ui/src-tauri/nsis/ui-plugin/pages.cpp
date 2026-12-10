#include "state.h"
#include <commctrl.h>
#include <uxtheme.h>
#include <windowsx.h>
#include <algorithm>
#include <cmath>
#include <cstdio>

namespace rk {

namespace {

void ClearStageState() {
  g_ui.stageAnim.Stop();
  g_ui.editFrames.clear();
  g_ui.stageWidgets.clear();
  g_ui.stageHoverIdx = -1;
  g_ui.stagePressIdx = -1;
  g_ui.stageTracking = false;
  g_ui.progAnimActive = false;

  g_ui.heroTitle.clear();
  g_ui.heroBody.clear();
  g_ui.hasFieldLabel = false;
  g_ui.fieldLabelText.clear();
  g_ui.hasFootnote = false;
  g_ui.footnoteText.clear();
  g_ui.hasSpaceMetrics = false;
  g_ui.hwndSpaceReq = nullptr;
  g_ui.hwndSpaceAvail = nullptr;
  g_ui.hwndStatus = nullptr;
  g_ui.hwndProgress = nullptr;
  g_ui.hwndLog = nullptr;
  g_ui.hwndDetailsBtn = nullptr;
}

void PositionEditControl(HWND edit, D2D1_RECT_F boxDip, bool readOnly) {
  if (!edit || !IsWindow(edit)) return;
  AttachEditObserver(edit, readOnly);
  const UINT d = g_ui.dpi;
  int padX = DipToPx(11.0f, d);
  int bx = DipToPx(boxDip.left, d);
  int by = DipToPx(boxDip.top, d);
  int bw = DipToPx(boxDip.right - boxDip.left, d);
  int bh = DipToPx(boxDip.bottom - boxDip.top, d);
  int fontH = g_ui.editFontHeightPx > 0 ? g_ui.editFontHeightPx : DipToPx(16.0f, d);
  int editH = fontH + 2;
  int editY = by + (bh - fontH) / 2;

  RECT editRc{bx + padX, editY, bx + bw - padX, editY + editH};
  SetWindowPos(edit, nullptr, editRc.left, editRc.top,
               editRc.right - editRc.left, editRc.bottom - editRc.top,
               SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);

  // Query the Edit control's exact internal formatting rect so our transition preview
  // draws with the EXACT same GDI font & exact (x, y) pixel offset (0.0px handoff shift!).
  RECT fmtRc{};
  SendMessageW(edit, EM_GETRECT, 0, reinterpret_cast<LPARAM>(&fmtRc));

  EditFrameSlot slot{};
  slot.edit = edit;
  slot.boxDip = boxDip;
  slot.editRectPx = editRc;
  slot.textOffsetPx = {fmtRc.left, fmtRc.top};
  slot.focused = (GetFocus() == edit);
  slot.readOnly = readOnly;
  g_ui.editFrames.push_back(slot);
}

// Paint pixel-identical GDI Edit text into the offscreen DIB during transitions so revealing
// the live Win32 Edit control at t = 1.0 causes literally 0.0px font/baseline jump!
void DrawEditPreviewsGdi(DibSurface& target, bool forceDrawEditText) {
  if (!target.hdc || !g_ui.hfontEdit) return;
  const Palette& p = g_ui.pal;

  for (const auto& slot : g_ui.editFrames) {
    if (!slot.edit || !IsWindow(slot.edit)) continue;
    if (!forceDrawEditText && IsWindowVisible(slot.edit)) continue;

    WCHAR buf[1024] = {};
    int len = GetWindowTextW(slot.edit, buf, 1024);
    if (len <= 0) continue;

    COLORREF bg = slot.readOnly ? p.surfaceMuted : p.surface;
    COLORREF fg = slot.readOnly ? p.textSecondary : p.textPrimary;

    HGDIOBJ oldF = SelectObject(target.hdc, g_ui.hfontEdit);
    SetBkMode(target.hdc, OPAQUE);
    SetBkColor(target.hdc, bg);
    SetTextColor(target.hdc, fg);

    int drawX = slot.editRectPx.left + slot.textOffsetPx.x;
    int drawY = slot.editRectPx.top + slot.textOffsetPx.y;
    ExtTextOutW(target.hdc, drawX, drawY, ETO_CLIPPED | ETO_OPAQUE,
                &slot.editRectPx, buf, static_cast<UINT>(len), nullptr);
    SelectObject(target.hdc, oldF);

    // GDI text clears the 4th byte (alpha=0) in 32-bit DIBs; restore 0xFF for premultiplied D2D.
    target.ForceOpaqueRect(slot.editRectPx);
  }
}

int HitTestStageWidgets(float dipX, float dipY) {
  for (size_t i = 0; i < g_ui.stageWidgets.size(); ++i) {
    const auto& w = g_ui.stageWidgets[i];
    if (!w.visible) continue;
    if (w.nativeHwnd && (!IsWindow(w.nativeHwnd) || !IsWindowEnabled(w.nativeHwnd))) continue;
    if (PtInRectF(w.rect, dipX, dipY)) return static_cast<int>(i);
  }
  return -1;
}

void DrawWelcomeContent() {
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;
  const float cx = kWinWidthDip * 0.5f;

  float logoH = 50.0f;
  float logoW = logoH * (680.0f / 976.0f);
  d2d.DrawRikkaLogo(cx - logoW * 0.5f, 44.0f, logoH, ToD2D(p.textPrimary));

  d2d.DrawText(g_ui.heroTitle, d2d.fmtHero,
               D2D1::RectF(32.0f, 108.0f, kWinWidthDip - 32.0f, 138.0f),
               ToD2D(p.textPrimary),
               DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
               -0.35f, false, true);

  if (!g_ui.versionLine.empty()) {
    d2d.DrawText(g_ui.versionLine, d2d.fmtCaption,
                 D2D1::RectF(32.0f, 139.0f, kWinWidthDip - 32.0f, 158.0f),
                 ToD2D(p.textTertiary),
                 DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, false, true);
  }

  if (!g_ui.heroBody.empty()) {
    d2d.DrawText(g_ui.heroBody, d2d.fmtBody,
                 D2D1::RectF(48.0f, 166.0f, kWinWidthDip - 48.0f, 212.0f),
                 ToD2D(p.textSecondary),
                 DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                 0.0f, false, false, 19.0f);
  }
}

void DrawFinishContent() {
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;
  const float cx = kWinWidthDip * 0.5f;

  float badgeR = 21.0f;
  float cy = 48.0f;
  d2d.FillCircle(cx, cy, badgeR, ToD2D(p.successSoft));
  d2d.DrawCheckmark(cx, cy, 18.0f, ToD2D(p.success), 2.1f);

  d2d.DrawText(g_ui.heroTitle, d2d.fmtHero,
               D2D1::RectF(32.0f, 80.0f, kWinWidthDip - 32.0f, 108.0f),
               ToD2D(p.textPrimary),
               DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
               -0.30f, false, true);

  if (!g_ui.heroBody.empty()) {
    d2d.DrawText(g_ui.heroBody, d2d.fmtBody,
                 D2D1::RectF(44.0f, 111.0f, kWinWidthDip - 44.0f, 134.0f),
                 ToD2D(p.textSecondary),
                 DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                 0.0f, false, true);
  }
}

void DrawStageHeader() {
  if (g_ui.IsCenteredPage()) return;
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;

  std::wstring title = g_ui.headerTitle;
  std::wstring sub = g_ui.headerSubtitle;
  if (title.empty() && g_ui.hwndParent) {
    WCHAR buf[256] = {};
    if (HWND h = GetDlgItem(g_ui.hwndParent, 1037)) { GetWindowTextW(h, buf, 256); title = buf; }
  }
  if (sub.empty() && g_ui.hwndParent) {
    WCHAR buf[512] = {};
    if (HWND h = GetDlgItem(g_ui.hwndParent, 1038)) { GetWindowTextW(h, buf, 512); sub = buf; }
  }

  float stepReserve = (g_ui.stepTotal > 1 && g_ui.stepIndex >= 1) ? 46.0f : 0.0f;
  d2d.DrawText(title, d2d.fmtPageTitle,
               D2D1::RectF(kPadXDip, 6.0f, kWinWidthDip - kPadXDip - stepReserve, 32.0f),
               ToD2D(p.textPrimary),
               DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
               -0.20f, false, true);

  if (g_ui.stepTotal > 1 && g_ui.stepIndex >= 1) {
    WCHAR stepBuf[32] = {};
    swprintf_s(stepBuf, L"%d / %d", g_ui.stepIndex, g_ui.stepTotal);
    d2d.DrawText(stepBuf, d2d.fmtMicro,
                 D2D1::RectF(kWinWidthDip - kPadXDip - 44.0f, 8.0f, kWinWidthDip - kPadXDip, 31.0f),
                 ToD2D(p.textTertiary),
                 DWRITE_TEXT_ALIGNMENT_TRAILING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, true, true);
  }

  if (!sub.empty()) {
    d2d.DrawText(sub, d2d.fmtBody,
                 D2D1::RectF(kPadXDip, 35.0f, kWinWidthDip - kPadXDip, 71.0f),
                 ToD2D(p.textSecondary),
                 DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                 0.0f, false, false, 17.5f);
  }
}

void DrawInstFilesContent() {
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;
  const float px1 = 96.0f / static_cast<float>(g_ui.dpi);

  float pctX = kWinWidthDip - kPadXDip - 44.0f;
  d2d.DrawText(g_ui.statusText, d2d.fmtBody,
               D2D1::RectF(kPadXDip, 80.0f, pctX - 8.0f, 100.0f),
               ToD2D(p.textSecondary),
               DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
               0.0f, false, true);

  int pctNum = static_cast<int>(g_ui.progTarget * 100.0f + 0.5f);
  if (pctNum < 0) pctNum = 0;
  if (pctNum > 100) pctNum = 100;
  WCHAR pctBuf[16] = {};
  swprintf_s(pctBuf, L"%d%%", pctNum);
  COLORREF pctCol = LerpColor(p.textPrimary, p.success, EaseOutCubic(g_ui.progDoneT));
  d2d.DrawText(pctBuf, d2d.fmtBodyMedium,
               D2D1::RectF(pctX, 80.0f, kWinWidthDip - kPadXDip, 100.0f),
               ToD2D(pctCol),
               DWRITE_TEXT_ALIGNMENT_TRAILING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
               0.0f, true, true);

  float barY = 108.0f;
  float barH = 5.0f;
  float barR = barH * 0.5f;
  D2D1_RECT_F trackRc = D2D1::RectF(kPadXDip, barY, kWinWidthDip - kPadXDip, barY + barH);
  d2d.FillRoundRect(trackRc, barR, ToD2D(p.trackBg));

  if (g_ui.progDisplay > 0.002f) {
    float fillW = kContentWDip * g_ui.progDisplay;
    if (fillW < barH) fillW = barH;
    D2D1_RECT_F fillRc = D2D1::RectF(kPadXDip, barY, kPadXDip + fillW, barY + barH);
    COLORREF barCol = LerpColor(p.ink, p.success, EaseOutCubic(g_ui.progDoneT));
    d2d.FillRoundRect(fillRc, barR, ToD2D(barCol));

    if (g_ui.progDoneT < 0.05f && g_ui.progDisplay > 0.04f && g_ui.progDisplay < 0.999f) {
      ID2D1DCRenderTarget* rt = d2d.RT();
      rt->PushAxisAlignedClip(fillRc, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
      float sheenW = 68.0f;
      float sheenX = kPadXDip - sheenW + (fillW + sheenW * 2.0f) * g_ui.progShimmer;
      D2D1_GRADIENT_STOP stops[3] = {
          {0.0f, D2D1::ColorF(1.0f, 1.0f, 1.0f, 0.0f)},
          {0.5f, D2D1::ColorF(1.0f, 1.0f, 1.0f, p.dark ? 0.28f : 0.22f)},
          {1.0f, D2D1::ColorF(1.0f, 1.0f, 1.0f, 0.0f)},
      };
      ID2D1GradientStopCollection* sc = nullptr;
      if (SUCCEEDED(rt->CreateGradientStopCollection(stops, 3, &sc))) {
        ID2D1LinearGradientBrush* lgb = nullptr;
        if (SUCCEEDED(rt->CreateLinearGradientBrush(
                D2D1::LinearGradientBrushProperties(
                    D2D1::Point2F(sheenX, barY),
                    D2D1::Point2F(sheenX + sheenW, barY)),
                sc, &lgb))) {
          rt->FillRectangle(D2D1::RectF(sheenX, barY, sheenX + sheenW, barY + barH), lgb);
          lgb->Release();
        }
        sc->Release();
      }
      rt->PopAxisAlignedClip();
    }
  }

  bool logVisible = (g_ui.hwndLog && IsWindowVisible(g_ui.hwndLog));
  for (auto& w : g_ui.stageWidgets) {
    if (w.kind == WidgetKind::TextLink) {
      w.visible = !logVisible && g_ui.hwndDetailsBtn &&
                  ((GetWindowLongPtrW(g_ui.hwndDetailsBtn, GWL_STYLE) & WS_VISIBLE) != 0);
    }
  }

  if (logVisible) {
    D2D1_RECT_F logFrame = D2D1::RectF(kPadXDip, 124.0f, kWinWidthDip - kPadXDip, 232.0f);
    d2d.FillRoundRect(logFrame, 7.0f, ToD2D(p.surfaceMuted));
    d2d.StrokeRoundRect(logFrame, 7.0f, ToD2D(p.border), px1);
  }
}

void FinishPageSetup() {
  if (g_ui.inBatch) {
    return;
  }

  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner) && g_ui.innerRedrawSuppressed) {
    SendMessageW(g_ui.hwndInner, WM_SETREDRAW, TRUE, 0);
    g_ui.innerRedrawSuppressed = false;
  }

  LayoutOuterChrome();

  bool hasPrevSnap = !g_ui.stageSnapFromBytes.empty() && g_ui.stageSnapW > 0 && g_ui.stageSnapH > 0;
  if (hasPrevSnap) {
    int dir = g_ui.pendingNavDir;
    g_ui.pendingNavDir = 0;

    // Arm transition BEFORE revealing hwndInner so frame t=0 is pixel-identical to outgoing page.
    double dur = (dir == 0) ? 175.0 : 240.0;
    StartStageTransition(dir, dur);
    if (!g_ui.chromeSnapFromBytes.empty()) {
      StartChromeCrossfade(175.0);
    }

    // Show & synchronously flush frame t=0 BEFORE clearing holdingSnapshot -> ZERO gap frame!
    if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
      ShowWindow(g_ui.hwndInner, SW_SHOWNOACTIVATE);
      RedrawWindow(g_ui.hwndInner, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
    }
    g_ui.holdingSnapshot = false;
    if (g_ui.hwndParent && IsWindow(g_ui.hwndParent)) {
      if (!IsWindowVisible(g_ui.hwndParent)) {
        ShowWindow(g_ui.hwndParent, SW_SHOW);
      }
      RedrawWindow(g_ui.hwndParent, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
    }

    // If launched via seamless process handoff from parent installer, tell parent to hide now
    // that our t=0 frame is painted seamlessly on top of it at the exact same (x, y)!
    if (g_ui.handoffParentHwnd) {
      PostMessageW(g_ui.handoffParentHwnd, kMsgHideParentAfterHandoff, 0, 0);
      g_ui.handoffParentHwnd = nullptr;
    }
  } else {
    g_ui.holdingSnapshot = false;
    ShowAllEditControls(true);
    if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
      ShowWindow(g_ui.hwndInner, SW_SHOWNOACTIVATE);
      RedrawWindow(g_ui.hwndInner, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
    }
    InvalidateParentSafe();
  }
}

LRESULT CALLBACK InnerDialogProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC hdc = BeginPaint(hwnd, &ps);
      PaintStageWindow(hwnd, hdc);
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
          COLORREF bg = slot.readOnly ? g_ui.pal.surfaceMuted : g_ui.pal.surface;
          SetBkColor(hdc, bg);
          SetTextColor(hdc, slot.readOnly ? g_ui.pal.textSecondary : g_ui.pal.textPrimary);
          return reinterpret_cast<LRESULT>(slot.readOnly ? g_ui.hbrSurfaceMuted : g_ui.hbrSurface);
        }
      }
      SetBkMode(hdc, TRANSPARENT);
      SetTextColor(hdc, g_ui.pal.textSecondary);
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
    case WM_SETCURSOR: {
      if (LOWORD(lp) == HTCLIENT) {
        POINT pt{};
        GetCursorPos(&pt);
        ScreenToClient(hwnd, &pt);
        float dx = PxToDip(pt.x, g_ui.dpi);
        float dy = PxToDip(pt.y, g_ui.dpi);
        if (HitTestStageWidgets(dx, dy) >= 0) {
          SetCursor(LoadCursorW(nullptr, IDC_HAND));
          return TRUE;
        }
      }
      break;
    }
    case WM_MOUSEMOVE: {
      float dx = PxToDip(GET_X_LPARAM(lp), g_ui.dpi);
      float dy = PxToDip(GET_Y_LPARAM(lp), g_ui.dpi);
      if (!g_ui.stageTracking) {
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        g_ui.stageTracking = true;
      }
      int hit = HitTestStageWidgets(dx, dy);
      if (hit != g_ui.stageHoverIdx) {
        g_ui.stageHoverIdx = hit;
        for (size_t i = 0; i < g_ui.stageWidgets.size(); ++i) {
          g_ui.stageWidgets[i].hovered = (static_cast<int>(i) == hit);
        }
        EnsureMasterTimer();
      }
      break;
    }
    case WM_MOUSELEAVE: {
      g_ui.stageTracking = false;
      bool changed = (g_ui.stageHoverIdx != -1 || g_ui.stagePressIdx != -1);
      g_ui.stageHoverIdx = -1;
      for (auto& w : g_ui.stageWidgets) w.hovered = false;
      if (changed) EnsureMasterTimer();
      break;
    }
    case WM_LBUTTONDOWN: {
      if (g_ui.keyboardFocusVisible) {
        g_ui.keyboardFocusVisible = false;
        InvalidateParentSafe();
      }
      if (g_ui.stageAnim.active) SnapStageTransitionNow();
      float dx = PxToDip(GET_X_LPARAM(lp), g_ui.dpi);
      float dy = PxToDip(GET_Y_LPARAM(lp), g_ui.dpi);
      int hit = HitTestStageWidgets(dx, dy);
      if (hit >= 0) {
        g_ui.stagePressIdx = hit;
        g_ui.stageWidgets[static_cast<size_t>(hit)].pressed = true;
        SetCapture(hwnd);
        EnsureMasterTimer();
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      for (const auto& slot : g_ui.editFrames) {
        if (PtInRectF(slot.boxDip, dx, dy) && slot.edit && IsWindow(slot.edit)) {
          SetFocus(slot.edit);
          return 0;
        }
      }
      break;
    }
    case WM_LBUTTONUP: {
      if (g_ui.stagePressIdx >= 0) {
        int pressed = g_ui.stagePressIdx;
        g_ui.stagePressIdx = -1;
        if (static_cast<size_t>(pressed) < g_ui.stageWidgets.size()) {
          g_ui.stageWidgets[static_cast<size_t>(pressed)].pressed = false;
        }
        ReleaseCapture();
        EnsureMasterTimer();

        float dx = PxToDip(GET_X_LPARAM(lp), g_ui.dpi);
        float dy = PxToDip(GET_Y_LPARAM(lp), g_ui.dpi);
        int hit = HitTestStageWidgets(dx, dy);
        InvalidateRect(hwnd, nullptr, FALSE);
        if (hit == pressed && static_cast<size_t>(pressed) < g_ui.stageWidgets.size()) {
          TriggerCanvasWidgetClick(g_ui.stageWidgets[static_cast<size_t>(pressed)]);
        }
        return 0;
      }
      break;
    }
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

void EnsureInnerAttached(HWND inner) {
  if (!inner || !IsWindow(inner)) return;
  bool sameInner = (g_ui.hwndInner == inner);
  ClearStageState();
  if (!sameInner) {
    DetachInnerSubclass();
    g_ui.hwndInner = inner;
    LONG_PTR st = GetWindowLongPtrW(inner, GWL_STYLE);
    st |= WS_CLIPCHILDREN | WS_CLIPSIBLINGS;
    SetWindowLongPtrW(inner, GWL_STYLE, st);
    g_ui.origInnerProc = reinterpret_cast<WNDPROC>(
        SetWindowLongPtrW(inner, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(InnerDialogProc)));
  }
  int W = DipToPx(kWinWidthDip, g_ui.dpi);
  int topH = DipToPx(kTopBarDip, g_ui.dpi);
  int stageH = DipToPx(kStageHeightDip, g_ui.dpi);
  SetWindowPos(inner, nullptr, 0, topH, W, stageH, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);
}

}  // namespace

void ShowAllEditControls(bool show) {
  for (const auto& slot : g_ui.editFrames) {
    if (slot.edit && IsWindow(slot.edit)) {
      bool curVis = (IsWindowVisible(slot.edit) != FALSE);
      if (curVis != show) {
        ShowWindow(slot.edit, show ? SW_SHOWNOACTIVATE : SW_HIDE);
      }
    }
  }
}

void AttachInnerEarly(HWND inner) {
  if (!inner || !IsWindow(inner) || g_ui.hwndInner == inner) return;
  DetachInnerSubclass();
  g_ui.hwndInner = inner;
  g_ui.innerRedrawSuppressed = true;
  LONG_PTR st = GetWindowLongPtrW(inner, GWL_STYLE);
  st |= WS_CLIPCHILDREN | WS_CLIPSIBLINGS;
  SetWindowLongPtrW(inner, GWL_STYLE, st);
  g_ui.origInnerProc = reinterpret_cast<WNDPROC>(
      SetWindowLongPtrW(inner, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(InnerDialogProc)));
  int W = DipToPx(kWinWidthDip, g_ui.dpi);
  int topH = DipToPx(kTopBarDip, g_ui.dpi);
  int stageH = DipToPx(kStageHeightDip, g_ui.dpi);
  SetWindowPos(inner, nullptr, 0, topH, W, stageH, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);
}

void DetachInnerSubclass() {
  if (g_ui.hwndInner && g_ui.origInnerProc && IsWindow(g_ui.hwndInner)) {
    SetWindowLongPtrW(g_ui.hwndInner, GWLP_WNDPROC,
                      reinterpret_cast<LONG_PTR>(g_ui.origInnerProc));
  }
  g_ui.hwndInner = nullptr;
  g_ui.origInnerProc = nullptr;
  g_ui.innerRedrawSuppressed = false;
  ClearStageState();
}

void SnapStageTransitionNow() {
  bool wasActive = g_ui.stageAnim.active;
  g_ui.stageAnim.Stop();
  ShowAllEditControls(true);
  if (wasActive && g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    RedrawWindow(g_ui.hwndInner, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }
}

void StartStageTransition(int dir, double durationMs) {
  if (!g_ui.hwndInner || !IsWindow(g_ui.hwndInner)) return;
  g_ui.stageAnim.Stop();

  int pxW = DipToPx(kWinWidthDip, g_ui.dpi);
  int pxH = DipToPx(kStageHeightDip, g_ui.dpi);
  if (g_ui.stageSnapFromBytes.empty() || g_ui.stageSnapW != pxW || g_ui.stageSnapH != pxH) {
    g_ui.stageSnapFromBytes.clear();
    ShowAllEditControls(true);
    InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    return;
  }

  ShowAllEditControls(false);

  if (!g_ui.scratchSurf.Ensure(pxW, pxH)) {
    g_ui.stageSnapFromBytes.clear();
    ShowAllEditControls(true);
    InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    return;
  }
  RenderStageToSurface(g_ui.scratchSurf, true);

  std::vector<uint8_t> toBytes;
  int toW = 0, toH = 0;
  if (!g_ui.scratchSurf.CopyPixelsTo(toBytes, toW, toH)) {
    g_ui.stageSnapFromBytes.clear();
    ShowAllEditControls(true);
    InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    return;
  }

  g_ui.stageAnim.bmpFrom = g_ui.d2d.CreateSnapshotBitmap(
      g_ui.stageSnapFromBytes, g_ui.stageSnapW, g_ui.stageSnapH, g_ui.dpi);
  g_ui.stageAnim.bmpTo = g_ui.d2d.CreateSnapshotBitmap(toBytes, toW, toH, g_ui.dpi);
  g_ui.stageSnapFromBytes.clear();

  if (!g_ui.stageAnim.bmpFrom || !g_ui.stageAnim.bmpTo) {
    g_ui.stageAnim.Stop();
    ShowAllEditControls(true);
    InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    return;
  }

  double now = NowMs();
  g_ui.stageAnim.active = true;
  g_ui.stageAnim.dir = dir;
  g_ui.stageAnim.startMs = now;
  g_ui.stageAnim.curMs = now;
  g_ui.stageAnim.durationMs = durationMs;
  EnsureMasterTimer();
}

bool TickStageAnimations(double nowMs, float dtSec, bool& stageDirty) {
  bool keepRunning = false;
  if (!g_ui.hwndInner || !IsWindow(g_ui.hwndInner)) return false;

  if (g_ui.stageAnim.active) {
    g_ui.stageAnim.curMs = nowMs;
    if (nowMs - g_ui.stageAnim.startMs >= g_ui.stageAnim.durationMs) {
      g_ui.stageAnim.Stop();
      ShowAllEditControls(true);
      stageDirty = true;
    } else {
      keepRunning = true;
      stageDirty = true;
    }
  }

  if (StepWidgetAnimations(g_ui.stageWidgets, dtSec)) {
    keepRunning = true;
    stageDirty = true;
  }

  if (g_ui.progAnimActive) {
    SyncProgressFromNative();
    float diff = g_ui.progTarget - g_ui.progDisplay;
    if (std::fabs(diff) < 0.0015f) {
      g_ui.progDisplay = g_ui.progTarget;
    } else {
      g_ui.progDisplay += diff * (std::min)(1.0f, dtSec * 14.0f);
    }

    if (g_ui.progTarget >= 0.999f && g_ui.progDisplay >= 0.995f) {
      g_ui.progDoneT = Clamp01(g_ui.progDoneT + dtSec / 0.24f);
    } else {
      g_ui.progDoneT = 0.0f;
      if (g_ui.progTarget > 0.0f) {
        g_ui.progShimmer += dtSec * 0.62f;
        if (g_ui.progShimmer > 1.0f) g_ui.progShimmer -= 1.0f;
      }
    }

    stageDirty = true;
    if (g_ui.progTarget >= 0.999f && g_ui.progDisplay >= 0.999f && g_ui.progDoneT >= 0.999f) {
      g_ui.progAnimActive = false;
    } else {
      keepRunning = true;
    }
  }

  return keepRunning;
}

void RenderStageToSurface(DibSurface& target, bool forceDrawEditText) {
  if (!g_ui.d2d.BeginFrame(target, g_ui.dpi)) return;

  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;
  const float px1 = 96.0f / static_cast<float>(g_ui.dpi);

  d2d.FillRect(D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kStageHeightDip), ToD2D(p.canvas));

  if (g_ui.page == PageKind::Welcome) {
    DrawWelcomeContent();
  } else if (g_ui.page == PageKind::Finish) {
    DrawFinishContent();
  } else {
    DrawStageHeader();
    if (g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles) {
      DrawInstFilesContent();
    }
  }

  if (g_ui.hasFieldLabel && !g_ui.fieldLabelText.empty()) {
    d2d.DrawText(g_ui.fieldLabelText, d2d.fmtBodyMedium, g_ui.rcFieldLabel,
                 ToD2D(p.textSecondary),
                 DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, false, true);
  }

  // Crisp 7 DIP input frames
  for (const auto& slot : g_ui.editFrames) {
    COLORREF fill = slot.readOnly ? p.surfaceMuted : p.surface;
    d2d.FillRoundRect(slot.boxDip, 7.0f, ToD2D(fill));
    if (slot.focused && !slot.readOnly) {
      D2D1_RECT_F halo = D2D1::RectF(slot.boxDip.left - 2.0f, slot.boxDip.top - 2.0f,
                                     slot.boxDip.right + 2.0f, slot.boxDip.bottom + 2.0f);
      d2d.StrokeRoundRect(halo, 9.0f, ToD2D(p.ink, p.dark ? 0.16f : 0.10f), 2.0f);
      d2d.StrokeRoundRect(slot.boxDip, 7.0f, ToD2D(p.borderSelected), 1.25f);
    } else {
      d2d.StrokeRoundRect(slot.boxDip, 7.0f, ToD2D(p.border), px1);
    }
  }

  // Single clean inline disk-space metrics on Install Directory page
  if (g_ui.hasSpaceMetrics) {
    std::wstring line;
    if (g_ui.langId == 2052) {
      if (!g_ui.spaceReqVal.empty()) line += L"所需空间 " + g_ui.spaceReqVal;
      if (!g_ui.spaceReqVal.empty() && !g_ui.spaceAvailVal.empty()) line += L"  ·  ";
      if (!g_ui.spaceAvailVal.empty()) line += L"可用空间 " + g_ui.spaceAvailVal;
    } else {
      if (!g_ui.spaceReqVal.empty()) line += L"Required " + g_ui.spaceReqVal;
      if (!g_ui.spaceReqVal.empty() && !g_ui.spaceAvailVal.empty()) line += L"  ·  ";
      if (!g_ui.spaceAvailVal.empty()) line += L"Available " + g_ui.spaceAvailVal;
    }
    if (!line.empty()) {
      d2d.DrawText(line, d2d.fmtCaption, g_ui.rcSpaceMetrics, ToD2D(p.textTertiary),
                   DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                   0.0f, true, true);
    }
  }

  // Subtle inline footnote with vector info circle (Data Directory page)
  if (g_ui.hasFootnote && !g_ui.footnoteText.empty()) {
    d2d.DrawInfoIcon(g_ui.rcFootnote.left + 5.5f, g_ui.rcFootnote.top + 8.5f,
                     5.2f, ToD2D(p.textTertiary));
    D2D1_RECT_F tx = g_ui.rcFootnote;
    tx.left += 16.0f;
    d2d.DrawText(g_ui.footnoteText, d2d.fmtCaption, tx, ToD2D(p.textTertiary),
                 DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                 0.0f, false, false, 16.5f);
  }

  for (const auto& w : g_ui.stageWidgets) {
    DrawCanvasWidget(w, p.canvas);
  }

  d2d.DrawLine(px1 * 0.5f, 0.0f, px1 * 0.5f, kStageHeightDip, ToD2D(p.windowBorder), px1);
  d2d.DrawLine(kWinWidthDip - px1 * 0.5f, 0.0f, kWinWidthDip - px1 * 0.5f, kStageHeightDip,
               ToD2D(p.windowBorder), px1);

  d2d.EndFrame();

  // Draw pixel-identical GDI Edit text previews after D2D EndFrame -> 0.0px handoff shift!
  DrawEditPreviewsGdi(target, forceDrawEditText);
}

void PaintStageWindow(HWND hwnd, HDC hdc) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int pxW = rc.right - rc.left;
  int pxH = rc.bottom - rc.top;
  if (pxW <= 0 || pxH <= 0) return;

  if (!g_ui.stageSurf.Ensure(pxW, pxH)) return;

  if (g_ui.stageAnim.active && g_ui.stageAnim.bmpFrom && g_ui.stageAnim.bmpTo) {
    float rawT = g_ui.stageAnim.Progress();
    if (g_ui.d2d.BeginFrame(g_ui.stageSurf, g_ui.dpi)) {
      const Palette& p = g_ui.pal;
      const float px1 = 96.0f / static_cast<float>(g_ui.dpi);
      g_ui.d2d.FillRect(D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kStageHeightDip), ToD2D(p.canvas));

      ID2D1DCRenderTarget* rt = g_ui.d2d.RT();
      rt->PushAxisAlignedClip(D2D1::RectF(px1, 0.0f, kWinWidthDip - px1, kStageHeightDip),
                              D2D1_ANTIALIAS_MODE_ALIASED);

      if (g_ui.stageAnim.dir == 0) {
        // Mathematically exact zero-dip cross-dissolve: e * To + (1 - e) * From.
        // Unchanged pixels (bunny mark, borders, path text, cards) stay 100.0% rock solid!
        float e = EaseOutCubic(rawT);
        D2D1_RECT_F full = D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kStageHeightDip);
        rt->DrawBitmap(g_ui.stageAnim.bmpFrom, full, 1.0f,
                       D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
        if (e > 0.002f) {
          rt->DrawBitmap(g_ui.stageAnim.bmpTo, full, e,
                         D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
        }
      } else {
        // Silky Apple-grade directional glide (240ms EaseOutQuint, +-14 DIP)
        float e = EaseOutQuint(rawT);
        float dir = static_cast<float>(g_ui.stageAnim.dir);
        float slide = 14.0f;

        float alphaOut = 1.0f - EaseOutCubic(Clamp01(rawT * 1.35f));
        float alphaIn  = EaseOutCubic(Clamp01(rawT * 1.15f));
        float dxOut = -dir * slide * 0.45f * e;
        float dxIn  =  dir * slide * (1.0f - e);

        if (alphaOut > 0.004f) {
          rt->DrawBitmap(g_ui.stageAnim.bmpFrom,
                         D2D1::RectF(dxOut, 0.0f, kWinWidthDip + dxOut, kStageHeightDip),
                         alphaOut, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR);
        }
        if (alphaIn > 0.004f) {
          rt->DrawBitmap(g_ui.stageAnim.bmpTo,
                         D2D1::RectF(dxIn, 0.0f, kWinWidthDip + dxIn, kStageHeightDip),
                         alphaIn, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR);
        }
      }

      rt->PopAxisAlignedClip();
      g_ui.d2d.DrawLine(px1 * 0.5f, 0.0f, px1 * 0.5f, kStageHeightDip,
                        ToD2D(p.windowBorder), px1);
      g_ui.d2d.DrawLine(kWinWidthDip - px1 * 0.5f, 0.0f,
                        kWinWidthDip - px1 * 0.5f, kStageHeightDip,
                        ToD2D(p.windowBorder), px1);
      g_ui.d2d.EndFrame();
    }
  } else {
    RenderStageToSurface(g_ui.stageSurf, false);
  }

  g_ui.stageSurf.Present(hdc);
}

// --- 1. Welcome Page ----------------------------------------------------------------
void SetupWelcomePage(HWND inner, HWND title, HWND text, HWND image,
                      const std::wstring& titleStr, const std::wstring& textStr) {
  g_ui.page = PageKind::Welcome;
  g_ui.showLangToggle = true;
  EnsureInnerAttached(inner);

  if (image) ShowWindow(image, SW_HIDE);
  if (title) ShowWindow(title, SW_HIDE);
  if (text)  ShowWindow(text, SW_HIDE);

  g_ui.heroTitle = titleStr;
  g_ui.heroBody = textStr;
  FinishPageSetup();
}

// --- 2. Update / Reinstall / Downgrade Page -----------------------------------------
void SetupReinstallPage(HWND inner, HWND desc, HWND r1, HWND r2,
                        const std::wstring& /*descStr*/,
                        const std::wstring& r1Desc, const std::wstring& r2Desc,
                        const std::wstring& r1Badge, const std::wstring& r2Badge) {
  g_ui.page = PageKind::Reinstall;
  g_ui.showLangToggle = true;
  EnsureInnerAttached(inner);

  if (desc) ShowWindow(desc, SW_HIDE);

  const float rowY = 74.0f;
  const float rowH = 62.0f;
  const float gap = 10.0f;

  if (r1) {
    ParkNativeOffscreen(r1);
    AttachStateObserver(r1, false);
    CanvasWidget w{};
    w.id = 1;
    w.kind = WidgetKind::RadioRow;
    w.nativeHwnd = r1;
    w.rect = D2D1::RectF(kPadXDip, rowY, kPadXDip + kContentWDip, rowY + rowH);
    w.desc = r1Desc;
    w.badge = r1Badge;
    g_ui.stageWidgets.push_back(std::move(w));
  }
  if (r2) {
    ParkNativeOffscreen(r2);
    AttachStateObserver(r2, false);
    CanvasWidget w{};
    w.id = 2;
    w.kind = WidgetKind::RadioRow;
    w.nativeHwnd = r2;
    w.rect = D2D1::RectF(kPadXDip, rowY + rowH + gap,
                         kPadXDip + kContentWDip, rowY + rowH * 2.0f + gap);
    w.desc = r2Desc;
    w.badge = r2Badge;
    g_ui.stageWidgets.push_back(std::move(w));
  }

  FinishPageSetup();
}

// --- 3. Install Directory Page ------------------------------------------------------
void SetupDirectoryPage(HWND inner, HWND text, HWND box, HWND edit, HWND browse,
                        HWND spaceReq, HWND spaceAvail,
                        const std::wstring& /*descStr*/, const std::wstring& labelStr) {
  g_ui.page = PageKind::Directory;
  g_ui.showLangToggle = true;
  EnsureInnerAttached(inner);

  if (box)  ShowWindow(box, SW_HIDE);
  if (text) ShowWindow(text, SW_HIDE);

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = D2D1::RectF(kPadXDip, 76.0f, kPadXDip + kContentWDip, 94.0f);
  g_ui.fieldLabelText = labelStr;

  float btnW = 80.0f;
  float gap = 8.0f;
  float inputY = 100.0f;
  float inputH = 34.0f;
  float editW = kContentWDip - btnW - gap;

  PositionEditControl(edit, D2D1::RectF(kPadXDip, inputY, kPadXDip + editW, inputY + inputH), false);

  if (browse) {
    ParkNativeOffscreen(browse);
    AttachStateObserver(browse, false);
    CanvasWidget w{};
    w.id = 10;
    w.kind = WidgetKind::ButtonSecondary;
    w.nativeHwnd = browse;
    w.rect = D2D1::RectF(kPadXDip + editW + gap, inputY,
                         kPadXDip + kContentWDip, inputY + inputH);
    g_ui.stageWidgets.push_back(std::move(w));
  }

  g_ui.hwndSpaceReq = spaceReq;
  g_ui.hwndSpaceAvail = spaceAvail;
  g_ui.hasSpaceMetrics = true;
  g_ui.rcSpaceMetrics = D2D1::RectF(kPadXDip, 148.0f, kPadXDip + kContentWDip, 168.0f);
  AttachSpaceObserver(spaceReq, true);
  AttachSpaceObserver(spaceAvail, false);

  FinishPageSetup();
}

// --- 4. Data Directory Page ---------------------------------------------------------
void SetupDataDirPage(HWND inner, HWND desc, HWND label, HWND edit, HWND browse, HWND tip,
                      const std::wstring& /*descStr*/, const std::wstring& labelStr,
                      const std::wstring& tipStr) {
  g_ui.page = PageKind::DataDir;
  g_ui.showLangToggle = true;
  EnsureInnerAttached(inner);

  if (desc)  ShowWindow(desc, SW_HIDE);
  if (label) ShowWindow(label, SW_HIDE);
  if (tip)   ShowWindow(tip, SW_HIDE);

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = D2D1::RectF(kPadXDip, 76.0f, kPadXDip + kContentWDip, 94.0f);
  g_ui.fieldLabelText = labelStr;

  float btnW = 80.0f;
  float gap = 8.0f;
  float inputY = 100.0f;
  float inputH = 34.0f;
  float editW = kContentWDip - btnW - gap;

  PositionEditControl(edit, D2D1::RectF(kPadXDip, inputY, kPadXDip + editW, inputY + inputH), false);

  if (browse) {
    ParkNativeOffscreen(browse);
    AttachStateObserver(browse, false);
    CanvasWidget w{};
    w.id = 11;
    w.kind = WidgetKind::ButtonSecondary;
    w.nativeHwnd = browse;
    w.rect = D2D1::RectF(kPadXDip + editW + gap, inputY,
                         kPadXDip + kContentWDip, inputY + inputH);
    g_ui.stageWidgets.push_back(std::move(w));
  }

  g_ui.hasFootnote = !tipStr.empty();
  g_ui.rcFootnote = D2D1::RectF(kPadXDip, 148.0f, kPadXDip + kContentWDip, 194.0f);
  g_ui.footnoteText = tipStr;

  FinishPageSetup();
}

// --- 5. Installing & Uninstalling Page ----------------------------------------------
void SetupInstFilesPage(HWND inner, HWND status, HWND prog, HWND detailsBtn, HWND log,
                        const std::wstring& showText, bool isUninst) {
  g_ui.page = isUninst ? PageKind::UnInstFiles : PageKind::InstFiles;
  g_ui.showLangToggle = false;
  g_ui.backCallbackAddr = 0;  // Disable synthetic back once actual uninstall begins
  EnsureInnerAttached(inner);

  g_ui.hwndStatus = status;
  g_ui.hwndProgress = prog;
  g_ui.hwndDetailsBtn = detailsBtn;
  g_ui.hwndLog = log;
  g_ui.progDisplay = 0.0f;
  g_ui.progTarget = 0.0f;
  g_ui.progShimmer = 0.0f;
  g_ui.progDoneT = 0.0f;
  g_ui.progAnimActive = true;

  AttachStatusObserver(status);
  AttachProgressObserver(prog);

  if (detailsBtn) {
    if (!showText.empty()) SetWindowTextW(detailsBtn, showText.c_str());
    ParkNativeOffscreen(detailsBtn);
    AttachStateObserver(detailsBtn, false);
    float linkW = g_ui.d2d.MeasureTextWidth(showText, g_ui.d2d.fmtMicro) + 28.0f;
    if (linkW < 92.0f) linkW = 92.0f;
    CanvasWidget w{};
    w.id = 12;
    w.kind = WidgetKind::TextLink;
    w.nativeHwnd = detailsBtn;
    w.rect = D2D1::RectF(kPadXDip - 6.0f, 124.0f, kPadXDip - 6.0f + linkW, 150.0f);
    w.visible = !(log && IsWindowVisible(log));
    g_ui.stageWidgets.push_back(std::move(w));
  }

  if (log && IsWindow(log)) {
    LONG_PTR ex = GetWindowLongPtrW(log, GWL_EXSTYLE);
    ex &= ~(WS_EX_CLIENTEDGE | WS_EX_STATICEDGE);
    SetWindowLongPtrW(log, GWL_EXSTYLE, ex);
    LONG_PTR st = GetWindowLongPtrW(log, GWL_STYLE);
    st &= ~WS_BORDER;
    SetWindowLongPtrW(log, GWL_STYLE, st);
    SetWindowPos(log, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);

    SetWindowTheme(log, g_ui.pal.dark ? L"DarkMode_Explorer" : L"Explorer", nullptr);
    SendMessageW(log, WM_SETFONT, reinterpret_cast<WPARAM>(g_ui.hfontLog), FALSE);
    SendMessageW(log, LVM_SETBKCOLOR, 0, static_cast<LPARAM>(g_ui.pal.surfaceMuted));
    SendMessageW(log, LVM_SETTEXTBKCOLOR, 0, static_cast<LPARAM>(g_ui.pal.surfaceMuted));
    SendMessageW(log, LVM_SETTEXTCOLOR, 0, static_cast<LPARAM>(g_ui.pal.textSecondary));

    const UINT d = g_ui.dpi;
    int lx = DipToPx(kPadXDip + 5.0f, d);
    int ly = DipToPx(129.0f, d);
    int lw = DipToPx(kContentWDip - 10.0f, d);
    int lh = DipToPx(98.0f, d);
    SetWindowPos(log, nullptr, lx, ly, lw, lh, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);
    SendMessageW(log, LVM_SETCOLUMNWIDTH, 0, static_cast<LPARAM>(lw - DipToPx(22.0f, d)));
  }

  FinishPageSetup();
  EnsureMasterTimer();
}

// --- 6. Finish Page -----------------------------------------------------------------
void SetupFinishPage(HWND inner, HWND title, HWND text, HWND image, HWND runChk, HWND desktopChk,
                     const std::wstring& titleStr, const std::wstring& textStr) {
  g_ui.page = PageKind::Finish;
  g_ui.showLangToggle = true;
  EnsureInnerAttached(inner);

  if (image) ShowWindow(image, SW_HIDE);
  if (title) ShowWindow(title, SW_HIDE);
  if (text)  ShowWindow(text, SW_HIDE);

  g_ui.heroTitle = titleStr;
  g_ui.heroBody = textStr;

  float w1 = runChk ? g_ui.d2d.MeasureTextWidth(ReadCleanButtonText(runChk, false), g_ui.d2d.fmtBody) : 0.0f;
  float w2 = desktopChk ? g_ui.d2d.MeasureTextWidth(ReadCleanButtonText(desktopChk, false), g_ui.d2d.fmtBody) : 0.0f;
  float rowW = (std::max)((std::max)(w1, w2) + 46.0f, 188.0f);
  if (rowW > 320.0f) rowW = 320.0f;
  float rowX = (kWinWidthDip - rowW) * 0.5f;
  float rowY = 148.0f;
  const float rowH = 30.0f;

  if (runChk) {
    ParkNativeOffscreen(runChk);
    AttachStateObserver(runChk, false);
    CanvasWidget w{};
    w.id = 20;
    w.kind = WidgetKind::Checkbox;
    w.nativeHwnd = runChk;
    w.rect = D2D1::RectF(rowX, rowY, rowX + rowW, rowY + rowH);
    g_ui.stageWidgets.push_back(std::move(w));
    rowY += rowH + 4.0f;
  }
  if (desktopChk) {
    ParkNativeOffscreen(desktopChk);
    AttachStateObserver(desktopChk, false);
    CanvasWidget w{};
    w.id = 21;
    w.kind = WidgetKind::Checkbox;
    w.nativeHwnd = desktopChk;
    w.rect = D2D1::RectF(rowX, rowY, rowX + rowW, rowY + rowH);
    g_ui.stageWidgets.push_back(std::move(w));
  }

  FinishPageSetup();
}

// --- 7. Uninstaller Confirm Page ----------------------------------------------------
void SetupUnConfirmPage(HWND inner, HWND text, HWND locLabel, HWND dirEdit, HWND delChk,
                        const std::wstring& /*descStr*/, const std::wstring& locStr,
                        const std::wstring& delHint) {
  g_ui.page = PageKind::UnConfirm;
  g_ui.showLangToggle = true;
  EnsureInnerAttached(inner);

  if (text)     ShowWindow(text, SW_HIDE);
  if (locLabel) ShowWindow(locLabel, SW_HIDE);

  g_ui.hasFieldLabel = true;
  g_ui.rcFieldLabel = D2D1::RectF(kPadXDip, 74.0f, kPadXDip + kContentWDip, 92.0f);
  g_ui.fieldLabelText = locStr;

  PositionEditControl(dirEdit, D2D1::RectF(kPadXDip, 96.0f, kPadXDip + kContentWDip, 130.0f), true);

  if (delChk) {
    ParkNativeOffscreen(delChk);
    AttachStateObserver(delChk, false);
    CanvasWidget w{};
    w.id = 30;
    w.kind = WidgetKind::Checkbox;
    w.nativeHwnd = delChk;
    w.rect = D2D1::RectF(kPadXDip - 10.0f, 144.0f, kPadXDip + kContentWDip + 10.0f, 198.0f);
    w.desc = delHint;
    w.dangerWhenChecked = true;
    g_ui.stageWidgets.push_back(std::move(w));
  }

  FinishPageSetup();
}

}  // namespace rk
