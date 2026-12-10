#include "nsis_api.h"
#include "state.h"
#include <commctrl.h>
#include <dwmapi.h>
#include <mmsystem.h>
#include <windowsx.h>
#include <algorithm>
#include <cmath>
#include <cstring>

#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "winmm.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "advapi32.lib")

namespace rk {
UiState g_ui;

void UiState::ReleaseHighResTimer() {
  if (highResTimerActive) {
    timeEndPeriod(1);
    highResTimerActive = false;
  }
}

namespace {

constexpr DWORD kDwmwaUseImmersiveDarkMode = 20;
constexpr DWORD kDwmwaWindowCornerPreference = 33;
constexpr DWORD kDwmwaBorderColor = 34;
constexpr DWORD kDwmwcpRound = 2;

constexpr UINT_PTR kTimerMasterFrame = 301;
constexpr UINT_PTR kTimerRedrawGuard = 303;
constexpr float kHoverDurSec = 0.11f;

constexpr uint32_t kMagicForward = 0x57464B52u;  // 'RKFW'
constexpr uint32_t kMagicBack    = 0x4B424B52u;  // 'RKBK'

struct HandoffHeader {
  uint32_t magic;
  int32_t  winX;
  int32_t  winY;
  uint32_t dpi;
  int32_t  langId;
  uint32_t parentHwnd32;
  int32_t  stageW;
  int32_t  stageH;
  int32_t  chromeW;
  int32_t  chromeH;
};

std::wstring GetHandoffPath() {
  WCHAR tmp[MAX_PATH] = {};
  DWORD len = GetTempPathW(MAX_PATH, tmp);
  if (len == 0 || len >= MAX_PATH) return L"";
  std::wstring p(tmp);
  if (!p.empty() && p.back() != L'\\') p.push_back(L'\\');
  p += L"rikkahub_ui_handoff.bin";
  return p;
}

bool WriteHandoffFile(uint32_t magic) {
  std::wstring path = GetHandoffPath();
  if (path.empty() || !g_ui.hwndParent) return false;

  RECT wr{};
  GetWindowRect(g_ui.hwndParent, &wr);

  HandoffHeader hdr{};
  hdr.magic = magic;
  hdr.winX = wr.left;
  hdr.winY = wr.top;
  hdr.dpi = g_ui.dpi;
  hdr.langId = g_ui.langId;
  hdr.parentHwnd32 = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(g_ui.hwndParent));
  hdr.stageW = g_ui.stageSnapW;
  hdr.stageH = g_ui.stageSnapH;
  hdr.chromeW = g_ui.chromeSnapW;
  hdr.chromeH = g_ui.chromeSnapH;

  HANDLE hFile = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr,
                             CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
  if (hFile == INVALID_HANDLE_VALUE) return false;

  DWORD written = 0;
  bool ok = (WriteFile(hFile, &hdr, sizeof(hdr), &written, nullptr) != FALSE) &&
            (written == sizeof(hdr));
  if (ok && !g_ui.stageSnapFromBytes.empty()) {
    DWORD sz = static_cast<DWORD>(g_ui.stageSnapFromBytes.size());
    ok = (WriteFile(hFile, g_ui.stageSnapFromBytes.data(), sz, &written, nullptr) != FALSE) &&
         (written == sz);
  }
  if (ok && !g_ui.chromeSnapFromBytes.empty()) {
    DWORD sz = static_cast<DWORD>(g_ui.chromeSnapFromBytes.size());
    ok = (WriteFile(hFile, g_ui.chromeSnapFromBytes.data(), sz, &written, nullptr) != FALSE) &&
         (written == sz);
  }
  CloseHandle(hFile);
  return ok;
}

bool ReadAndDeleteHandoffFile(uint32_t expectedMagic, HandoffHeader& outHdr,
                              std::vector<uint8_t>& outStage,
                              std::vector<uint8_t>& outChrome) {
  std::wstring path = GetHandoffPath();
  if (path.empty()) return false;

  HANDLE hFile = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                             OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (hFile == INVALID_HANDLE_VALUE) return false;

  DWORD rd = 0;
  bool ok = (ReadFile(hFile, &outHdr, sizeof(outHdr), &rd, nullptr) != FALSE) &&
            (rd == sizeof(outHdr)) && (outHdr.magic == expectedMagic);
  if (ok && outHdr.stageW > 0 && outHdr.stageH > 0 &&
      outHdr.stageW <= 4096 && outHdr.stageH <= 4096) {
    size_t bytes = static_cast<size_t>(outHdr.stageW) * static_cast<size_t>(outHdr.stageH) * 4u;
    outStage.resize(bytes);
    ok = (ReadFile(hFile, outStage.data(), static_cast<DWORD>(bytes), &rd, nullptr) != FALSE) &&
         (rd == static_cast<DWORD>(bytes));
  }
  if (ok && outHdr.chromeW > 0 && outHdr.chromeH > 0 &&
      outHdr.chromeW <= 4096 && outHdr.chromeH <= 4096) {
    size_t bytes = static_cast<size_t>(outHdr.chromeW) * static_cast<size_t>(outHdr.chromeH) * 4u;
    outChrome.resize(bytes);
    ok = (ReadFile(hFile, outChrome.data(), static_cast<DWORD>(bytes), &rd, nullptr) != FALSE) &&
         (rd == static_cast<DWORD>(bytes));
  }
  CloseHandle(hFile);
  DeleteFileW(path.c_str());
  return ok;
}

bool StepFloat(float& cur, float target, float dtSec) {
  float delta = dtSec / kHoverDurSec;
  if (std::fabs(cur - target) <= delta) {
    if (cur == target) return false;
    cur = target;
    return true;
  }
  cur += (cur < target) ? delta : -delta;
  return true;
}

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

void DrawTopBarDirect2D() {
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;

  d2d.FillRect(D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kTopBarDip), ToD2D(p.canvas));

  if (!g_ui.IsCenteredPage()) {
    float logoH = 14.0f;
    float logoY = (kTopBarDip - logoH) * 0.5f;
    d2d.DrawRikkaLogo(kPadXDip, logoY, logoH, ToD2D(p.textSecondary));
    d2d.DrawText(L"RikkaHub", d2d.fmtMicro,
                 D2D1::RectF(kPadXDip + 15.5f, 0.0f, kPadXDip + 120.0f, kTopBarDip),
                 ToD2D(p.textSecondary),
                 DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 -0.1f, false, true);
  }

  if (g_ui.showLangToggle && !g_ui.langBtnText.empty()) {
    float hE = EaseOutCubic(g_ui.topHoverT[1]);
    float pE = EaseOutCubic(g_ui.topPressT[1]);
    if (hE > 0.01f || pE > 0.01f) {
      COLORREF bg = LerpColor(p.canvas, p.hoverBg, hE);
      bg = LerpColor(bg, p.activeBg, pE);
      d2d.FillRoundRect(g_ui.rcLangBtn, 5.0f, ToD2D(bg));
    }
    COLORREF txt = LerpColor(p.textTertiary, p.textPrimary, hE);
    d2d.DrawText(g_ui.langBtnText, d2d.fmtMicro, g_ui.rcLangBtn, ToD2D(txt),
                 DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, false, true);
  }

  {
    float hE = EaseOutCubic(g_ui.topHoverT[2]);
    float pE = EaseOutCubic(g_ui.topPressT[2]);
    D2D1_RECT_F mr = D2D1::RectF(g_ui.rcMinBtn.left + 2.0f, g_ui.rcMinBtn.top + 1.0f,
                                 g_ui.rcMinBtn.right - 2.0f, g_ui.rcMinBtn.bottom - 1.0f);
    if (hE > 0.01f || pE > 0.01f) {
      COLORREF bg = LerpColor(p.canvas, p.hoverBg, hE);
      bg = LerpColor(bg, p.activeBg, pE);
      d2d.FillRoundRect(mr, 5.0f, ToD2D(bg));
    }
    float cx = (mr.left + mr.right) * 0.5f;
    float cy = (mr.top + mr.bottom) * 0.5f;
    COLORREF ic = LerpColor(p.textSecondary, p.textPrimary, hE);
    d2d.DrawLine(cx - 4.2f, cy, cx + 4.2f, cy, ToD2D(ic), 1.15f, true);
  }

  {
    float hE = EaseOutCubic(g_ui.topHoverT[3]);
    float pE = EaseOutCubic(g_ui.topPressT[3]);
    D2D1_RECT_F cr = D2D1::RectF(g_ui.rcCloseBtn.left + 2.0f, g_ui.rcCloseBtn.top + 1.0f,
                                 g_ui.rcCloseBtn.right - 2.0f, g_ui.rcCloseBtn.bottom - 1.0f);
    if (hE > 0.01f || pE > 0.01f) {
      COLORREF bg = LerpColor(p.canvas, p.closeHover, (std::max)(hE, pE));
      d2d.FillRoundRect(cr, 5.0f, ToD2D(bg));
    }
    COLORREF ic = LerpColor(p.textSecondary, RGB(255, 255, 255), (std::max)(hE, pE));
    float cx = (cr.left + cr.right) * 0.5f;
    float cy = (cr.top + cr.bottom) * 0.5f;
    float half = 3.9f;
    d2d.DrawLine(cx - half, cy - half, cx + half, cy + half, ToD2D(ic), 1.2f, true);
    d2d.DrawLine(cx + half, cy - half, cx - half, cy + half, ToD2D(ic), 1.2f, true);
  }
}

void DrawFooterDirect2D() {
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;
  const float px1 = 96.0f / static_cast<float>(g_ui.dpi);
  const float footY = kWinHeightDip - kFooterBarDip;

  d2d.FillRect(D2D1::RectF(0.0f, footY, kWinWidthDip, kWinHeightDip), ToD2D(p.surfaceMuted));
  d2d.DrawLine(0.0f, footY + px1 * 0.5f, kWinWidthDip, footY + px1 * 0.5f,
               ToD2D(p.divider), px1);

  for (const auto& w : g_ui.footerWidgets) {
    DrawCanvasWidget(w, p.surfaceMuted);
  }
}

void RenderParentToSurface(DibSurface& target) {
  if (!g_ui.d2d.BeginFrame(target, g_ui.dpi)) return;

  const Palette& p = g_ui.pal;
  const float px1 = 96.0f / static_cast<float>(g_ui.dpi);

  g_ui.d2d.FillRect(D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kWinHeightDip), ToD2D(p.canvas));

  if (g_ui.holdingSnapshot && !g_ui.stageSnapFromBytes.empty() &&
      g_ui.stageSnapW > 0 && g_ui.stageSnapH > 0) {
    ID2D1Bitmap* snap = g_ui.d2d.CreateSnapshotBitmap(
        g_ui.stageSnapFromBytes, g_ui.stageSnapW, g_ui.stageSnapH, g_ui.dpi);
    if (snap) {
      g_ui.d2d.RT()->DrawBitmap(
          snap, D2D1::RectF(0.0f, kTopBarDip, kWinWidthDip, kTopBarDip + kStageHeightDip),
          1.0f, D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
      snap->Release();
    }
  }

  DrawTopBarDirect2D();
  DrawFooterDirect2D();

  g_ui.d2d.StrokeRoundRect(D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kWinHeightDip),
                           0.0f, ToD2D(p.windowBorder), px1);

  g_ui.d2d.EndFrame();
}

void PaintParentWindow(HWND hwnd, HDC hdc) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  int pxW = rc.right - rc.left;
  int pxH = rc.bottom - rc.top;
  if (pxW <= 0 || pxH <= 0) return;

  if (!g_ui.parentSurf.Ensure(pxW, pxH)) return;

  if (g_ui.chromeAnim.active && g_ui.chromeAnim.bmpFrom && g_ui.chromeAnim.bmpTo) {
    // Exact zero-dip Porter-Duff linear crossfade: e * To + (1 - e) * From.
    // Keeps solid obsidian CTA & window icons 100% solid while smoothly dissolving labels!
    float e = EaseOutCubic(g_ui.chromeAnim.Progress());
    if (g_ui.d2d.BeginFrame(g_ui.parentSurf, g_ui.dpi)) {
      ID2D1DCRenderTarget* rt = g_ui.d2d.RT();
      D2D1_RECT_F full = D2D1::RectF(0.0f, 0.0f, kWinWidthDip, kWinHeightDip);
      rt->DrawBitmap(g_ui.chromeAnim.bmpFrom, full, 1.0f,
                     D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
      if (e > 0.002f) {
        rt->DrawBitmap(g_ui.chromeAnim.bmpTo, full, e,
                       D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
      }
      g_ui.d2d.EndFrame();
    }
  } else {
    RenderParentToSurface(g_ui.parentSurf);
  }

  g_ui.parentSurf.Present(hdc);
}

int HitTestTopButtons(float dx, float dy) {
  if (PtInRectF(g_ui.rcCloseBtn, dx, dy)) return 3;
  if (PtInRectF(g_ui.rcMinBtn, dx, dy)) return 2;
  if (g_ui.showLangToggle && !g_ui.langBtnText.empty() && PtInRectF(g_ui.rcLangBtn, dx, dy)) {
    return 1;
  }
  return 0;
}

int HitTestFooterWidgets(float dx, float dy) {
  for (size_t i = 0; i < g_ui.footerWidgets.size(); ++i) {
    const auto& w = g_ui.footerWidgets[i];
    if (!w.visible) continue;
    if (w.nativeHwnd && (!IsWindow(w.nativeHwnd) || !IsWindowEnabled(w.nativeHwnd))) continue;
    if (PtInRectF(w.rect, dx, dy)) return static_cast<int>(i);
  }
  return -1;
}

void TickMasterFrame(HWND hwndParent) {
  double now = NowMs();
  float dtSec = static_cast<float>((now - g_ui.lastFrameMs) / 1000.0);
  if (dtSec < 0.001f) dtSec = 0.008f;
  if (dtSec > 0.05f) dtSec = 0.05f;
  g_ui.lastFrameMs = now;

  bool parentDirty = false;
  bool stageDirty = false;
  bool keepRunning = false;

  if (g_ui.chromeAnim.active) {
    g_ui.chromeAnim.curMs = now;
    if (now - g_ui.chromeAnim.startMs >= g_ui.chromeAnim.durationMs) {
      g_ui.chromeAnim.Stop();
      parentDirty = true;
    } else {
      keepRunning = true;
      parentDirty = true;
    }
  }

  if (StepWidgetAnimations(g_ui.footerWidgets, dtSec)) {
    keepRunning = true;
    parentDirty = true;
  }
  for (int i = 1; i <= 3; ++i) {
    if (StepFloat(g_ui.topHoverT[i], (g_ui.topHover == i) ? 1.0f : 0.0f, dtSec)) {
      keepRunning = true;
      parentDirty = true;
    }
    if (StepFloat(g_ui.topPressT[i], (g_ui.topPressed == i) ? 1.0f : 0.0f, dtSec)) {
      keepRunning = true;
      parentDirty = true;
    }
  }

  if (TickStageAnimations(now, dtSec, stageDirty)) {
    keepRunning = true;
  }

  // Synchronous lockstep presentation of both chrome & stage on the exact same VSync frame
  if (stageDirty && g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    RedrawWindow(g_ui.hwndInner, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }
  if (parentDirty && hwndParent && IsWindow(hwndParent)) {
    RedrawWindow(hwndParent, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }

  if (!keepRunning) {
    KillTimer(hwndParent, kTimerMasterFrame);
    g_ui.masterTimerActive = false;
    g_ui.ReleaseHighResTimer();
  }
}

LRESULT CALLBACK HeaderMirrorProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                  UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
  if (msg == WM_SETTEXT && !g_ui.inBatch && g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, HeaderMirrorProc, 9);
  }
  return r;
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
    case kMsgHideParentAfterHandoff: {
      ShowWindow(hwnd, SW_HIDE);
      return 0;
    }
    case WM_PARENTNOTIFY: {
      if (LOWORD(wp) == WM_CREATE) {
        HWND child = reinterpret_cast<HWND>(lp);
        WCHAR cls[32] = {};
        if (child && GetClassNameW(child, cls, 32) > 0 && lstrcmpiW(cls, L"#32770") == 0) {
          SendMessageW(child, WM_SETREDRAW, FALSE, 0);
          AttachInnerEarly(child);
          SetTimer(hwnd, kTimerRedrawGuard, 150, nullptr);
        }
      }
      break;
    }
    case WM_COMMAND: {
      WORD id = LOWORD(wp);
      WORD code = HIWORD(wp);
      if (code == BN_CLICKED && (id == 1 || id == 3) &&
          g_ui.page != PageKind::Finish && g_ui.page != PageKind::None) {
        HWND prevInner = g_ui.hwndInner;
        CaptureStageSnapshot();
        CaptureChromeSnapshot();
        g_ui.pendingNavDir = (id == 1) ? +1 : -1;
        g_ui.holdingSnapshot = true;

        LRESULT res = CallWindowProcW(g_ui.origParentProc, hwnd, msg, wp, lp);

        // If PageLeave aborted (e.g., invalid path or seamless Back handoff) on the same page:
        // only clear snapshot if no active transition was launched during the callback!
        if (g_ui.holdingSnapshot && !g_ui.stageAnim.active &&
            g_ui.hwndInner == prevInner && prevInner && IsWindow(prevInner)) {
          g_ui.holdingSnapshot = false;
          g_ui.stageSnapFromBytes.clear();
          g_ui.chromeSnapFromBytes.clear();
          g_ui.pendingNavDir = 0;
          InvalidateParentSafe();
        }
        return res;
      }
      break;
    }
    case WM_NCHITTEST: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      ScreenToClient(hwnd, &pt);
      float dx = PxToDip(pt.x, g_ui.dpi);
      float dy = PxToDip(pt.y, g_ui.dpi);
      if (dy >= 0.0f && dy < kTopBarDip) {
        if (HitTestTopButtons(dx, dy) != 0) return HTCLIENT;
        return HTCAPTION;
      }
      return HTCLIENT;
    }
    case WM_SETCURSOR: {
      if (LOWORD(lp) == HTCLIENT) {
        POINT pt{};
        GetCursorPos(&pt);
        ScreenToClient(hwnd, &pt);
        float dx = PxToDip(pt.x, g_ui.dpi);
        float dy = PxToDip(pt.y, g_ui.dpi);
        if (HitTestTopButtons(dx, dy) != 0 || HitTestFooterWidgets(dx, dy) >= 0) {
          SetCursor(LoadCursorW(nullptr, IDC_HAND));
          return TRUE;
        }
      }
      break;
    }
    case WM_MOUSEMOVE: {
      float dx = PxToDip(GET_X_LPARAM(lp), g_ui.dpi);
      float dy = PxToDip(GET_Y_LPARAM(lp), g_ui.dpi);
      if (!g_ui.parentTracking) {
        TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
        TrackMouseEvent(&tme);
        g_ui.parentTracking = true;
      }
      int topHit = HitTestTopButtons(dx, dy);
      int footHit = (topHit == 0) ? HitTestFooterWidgets(dx, dy) : -1;
      if (topHit != g_ui.topHover || footHit != g_ui.footerHoverIdx) {
        g_ui.topHover = topHit;
        g_ui.footerHoverIdx = footHit;
        for (size_t i = 0; i < g_ui.footerWidgets.size(); ++i) {
          g_ui.footerWidgets[i].hovered = (static_cast<int>(i) == footHit);
        }
        EnsureMasterTimer();
      }
      break;
    }
    case WM_MOUSELEAVE: {
      g_ui.parentTracking = false;
      bool changed = (g_ui.topHover != 0 || g_ui.footerHoverIdx != -1);
      g_ui.topHover = 0;
      g_ui.footerHoverIdx = -1;
      for (auto& w : g_ui.footerWidgets) w.hovered = false;
      if (changed) EnsureMasterTimer();
      break;
    }
    case WM_UPDATEUISTATE: {
      if ((HIWORD(wp) & UISF_HIDEFOCUS) != 0) {
        bool nextVis = (LOWORD(wp) == UIS_CLEAR);
        if (nextVis != g_ui.keyboardFocusVisible) {
          g_ui.keyboardFocusVisible = nextVis;
          InvalidateParentSafe();
          if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
            InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
          }
        }
      }
      break;
    }
    case WM_LBUTTONDOWN: {
      if (g_ui.keyboardFocusVisible) {
        g_ui.keyboardFocusVisible = false;
        InvalidateParentSafe();
        if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
          InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
        }
      }
      float dx = PxToDip(GET_X_LPARAM(lp), g_ui.dpi);
      float dy = PxToDip(GET_Y_LPARAM(lp), g_ui.dpi);
      int topHit = HitTestTopButtons(dx, dy);
      if (topHit != 0) {
        g_ui.topPressed = topHit;
        SetCapture(hwnd);
        EnsureMasterTimer();
        InvalidateParentSafe();
        return 0;
      }
      int footHit = HitTestFooterWidgets(dx, dy);
      if (footHit >= 0) {
        g_ui.footerPressIdx = footHit;
        g_ui.footerWidgets[static_cast<size_t>(footHit)].pressed = true;
        SetCapture(hwnd);
        EnsureMasterTimer();
        InvalidateParentSafe();
        return 0;
      }
      break;
    }
    case WM_LBUTTONUP: {
      float dx = PxToDip(GET_X_LPARAM(lp), g_ui.dpi);
      float dy = PxToDip(GET_Y_LPARAM(lp), g_ui.dpi);
      if (g_ui.topPressed != 0) {
        int pressed = g_ui.topPressed;
        g_ui.topPressed = 0;
        ReleaseCapture();
        int hit = HitTestTopButtons(dx, dy);
        if (hit == pressed && hit == 1 && g_ui.langCallbackAddr > 0 && nsis::g_extra &&
            nsis::g_extra->ExecuteCodeSegment) {
          // Avoid queuing an extra pre-transition repaint right before BeginTransition("fade")
          g_ui.topPressT[1] = 0.0f;
          nsis::g_extra->ExecuteCodeSegment(g_ui.langCallbackAddr - 1, hwnd);
          return 0;
        }
        EnsureMasterTimer();
        InvalidateParentSafe();
        if (hit == pressed) {
          if (hit == 2) {
            ShowWindow(hwnd, SW_MINIMIZE);
          } else if (hit == 3) {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
          }
        }
        return 0;
      }
      if (g_ui.footerPressIdx >= 0) {
        int pressed = g_ui.footerPressIdx;
        g_ui.footerPressIdx = -1;
        if (static_cast<size_t>(pressed) < g_ui.footerWidgets.size()) {
          g_ui.footerWidgets[static_cast<size_t>(pressed)].pressed = false;
        }
        ReleaseCapture();
        int hit = HitTestFooterWidgets(dx, dy);
        if (hit == pressed && static_cast<size_t>(pressed) < g_ui.footerWidgets.size()) {
          const CanvasWidget w = g_ui.footerWidgets[static_cast<size_t>(pressed)];
          // Handle synthetic Back button on UnConfirm when launched from Installer Reinstall page
          if (w.id == 3 && g_ui.backCallbackAddr > 0 && nsis::g_extra &&
              nsis::g_extra->ExecuteCodeSegment) {
            CaptureStageSnapshot();
            CaptureChromeSnapshot();
            WriteHandoffFile(kMagicBack);
            nsis::g_extra->ExecuteCodeSegment(g_ui.backCallbackAddr - 1, hwnd);
            return 0;
          }
          TriggerCanvasWidgetClick(w);
          return 0;
        }
        EnsureMasterTimer();
        InvalidateParentSafe();
        return 0;
      }
      break;
    }
    case WM_TIMER: {
      if (wp == kTimerMasterFrame) {
        TickMasterFrame(hwnd);
        return 0;
      }
      if (wp == kTimerRedrawGuard) {
        KillTimer(hwnd, kTimerRedrawGuard);
        if (g_ui.innerRedrawSuppressed && g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
          SendMessageW(g_ui.hwndInner, WM_SETREDRAW, TRUE, 0);
          g_ui.innerRedrawSuppressed = false;
          InvalidateRect(g_ui.hwndInner, nullptr, TRUE);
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
        g_ui.RebuildNativeResources();
        const RECT* suggested = reinterpret_cast<const RECT*>(lp);
        if (suggested) {
          SetWindowPos(hwnd, nullptr, suggested->left, suggested->top,
                       DipToPx(kWinWidthDip, g_ui.dpi), DipToPx(kWinHeightDip, g_ui.dpi),
                       SWP_NOZORDER | SWP_NOACTIVATE);
        }
        LayoutOuterChrome();
      }
      return 0;
    }
    case WM_DESTROY:
      KillTimer(hwnd, kTimerMasterFrame);
      KillTimer(hwnd, kTimerRedrawGuard);
      g_ui.masterTimerActive = false;
      g_ui.ReleaseHighResTimer();
      DetachInnerSubclass();
      break;
  }
  return CallWindowProcW(g_ui.origParentProc, hwnd, msg, wp, lp);
}

UINT_PTR __cdecl PluginCallback(enum NSPIM msg) {
  if (msg == NSPIM_UNLOAD) g_ui.Cleanup();
  return 0;
}

DWORD WaitProcessPumpingMessages(HANDLE hProcess) {
  for (;;) {
    DWORD wait = MsgWaitForMultipleObjects(1, &hProcess, FALSE, INFINITE, QS_ALLINPUT);
    if (wait == WAIT_OBJECT_0) break;
    if (wait == WAIT_OBJECT_0 + 1) {
      MSG msg{};
      while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) {
          PostQuitMessage(static_cast<int>(msg.wParam));
          break;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
    } else {
      break;
    }
  }
  DWORD code = 0;
  GetExitCodeProcess(hProcess, &code);
  return code;
}

}  // namespace

void InvalidateParentSafe() {
  if (!g_ui.inBatch && g_ui.hwndParent && IsWindow(g_ui.hwndParent)) {
    InvalidateRect(g_ui.hwndParent, nullptr, FALSE);
  }
}

void EnsureMasterTimer() {
  if (!g_ui.hwndParent || !IsWindow(g_ui.hwndParent)) return;
  if (!g_ui.highResTimerActive) {
    timeBeginPeriod(1);
    g_ui.highResTimerActive = true;
  }
  if (!g_ui.masterTimerActive) {
    g_ui.masterTimerActive = true;
    g_ui.lastFrameMs = NowMs();
    // 8ms interval (125Hz capable) with timeBeginPeriod(1) delivers buttery 60-120fps motion
    // and is released the exact millisecond animations finish (0% idle CPU).
    SetTimer(g_ui.hwndParent, kTimerMasterFrame, 8, nullptr);
  }
}

void CaptureStageSnapshot() {
  if (!g_ui.hwndInner || !IsWindow(g_ui.hwndInner)) return;
  SnapStageTransitionNow();
  int pxW = DipToPx(kWinWidthDip, g_ui.dpi);
  int pxH = DipToPx(kStageHeightDip, g_ui.dpi);
  if (!g_ui.scratchSurf.Ensure(pxW, pxH)) return;
  RenderStageToSurface(g_ui.scratchSurf, true);
  g_ui.scratchSurf.CopyPixelsTo(g_ui.stageSnapFromBytes, g_ui.stageSnapW, g_ui.stageSnapH);
}

void CaptureChromeSnapshot() {
  if (!g_ui.hwndParent || !IsWindow(g_ui.hwndParent)) return;
  g_ui.chromeAnim.Stop();
  int pxW = DipToPx(kWinWidthDip, g_ui.dpi);
  int pxH = DipToPx(kWinHeightDip, g_ui.dpi);
  if (!g_ui.parentSurf.Ensure(pxW, pxH)) return;
  RenderParentToSurface(g_ui.parentSurf);
  g_ui.parentSurf.CopyPixelsTo(g_ui.chromeSnapFromBytes, g_ui.chromeSnapW, g_ui.chromeSnapH);
}

void StartChromeCrossfade(double durationMs) {
  if (!g_ui.hwndParent || !IsWindow(g_ui.hwndParent)) return;
  g_ui.chromeAnim.Stop();

  int pxW = DipToPx(kWinWidthDip, g_ui.dpi);
  int pxH = DipToPx(kWinHeightDip, g_ui.dpi);
  if (g_ui.chromeSnapFromBytes.empty() || g_ui.chromeSnapW != pxW || g_ui.chromeSnapH != pxH) {
    g_ui.chromeSnapFromBytes.clear();
    InvalidateParentSafe();
    return;
  }

  DibSurface toSurf{};
  if (!toSurf.Ensure(pxW, pxH)) {
    g_ui.chromeSnapFromBytes.clear();
    InvalidateParentSafe();
    return;
  }
  RenderParentToSurface(toSurf);
  std::vector<uint8_t> toBytes;
  int toW = 0, toH = 0;
  bool copied = toSurf.CopyPixelsTo(toBytes, toW, toH);
  toSurf.Destroy();
  if (!copied) {
    g_ui.chromeSnapFromBytes.clear();
    InvalidateParentSafe();
    return;
  }

  g_ui.chromeAnim.bmpFrom = g_ui.d2d.CreateSnapshotBitmap(
      g_ui.chromeSnapFromBytes, g_ui.chromeSnapW, g_ui.chromeSnapH, g_ui.dpi);
  g_ui.chromeAnim.bmpTo = g_ui.d2d.CreateSnapshotBitmap(toBytes, toW, toH, g_ui.dpi);
  g_ui.chromeSnapFromBytes.clear();

  if (!g_ui.chromeAnim.bmpFrom || !g_ui.chromeAnim.bmpTo) {
    g_ui.chromeAnim.Stop();
    InvalidateParentSafe();
    return;
  }

  double now = NowMs();
  g_ui.chromeAnim.active = true;
  g_ui.chromeAnim.dir = 0;
  g_ui.chromeAnim.startMs = now;
  g_ui.chromeAnim.curMs = now;
  g_ui.chromeAnim.durationMs = durationMs;
  EnsureMasterTimer();
}

void BeginUiTransition(int dir) {
  if (!g_ui.initialized) return;
  CaptureStageSnapshot();
  CaptureChromeSnapshot();
  // Hide native Edit controls BEFORE batched Setup*Page runs so they cannot flash
  // during live language switching.
  ShowAllEditControls(false);
  g_ui.pendingNavDir = dir;
  g_ui.inBatch = true;
}

void EndUiTransition() {
  if (!g_ui.initialized) return;
  g_ui.inBatch = false;
  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner) && g_ui.innerRedrawSuppressed) {
    SendMessageW(g_ui.hwndInner, WM_SETREDRAW, TRUE, 0);
    g_ui.innerRedrawSuppressed = false;
  }
  LayoutOuterChrome();
  int dir = g_ui.pendingNavDir;
  g_ui.pendingNavDir = 0;
  double dur = (dir == 0) ? 175.0 : 240.0;
  StartStageTransition(dir, dur);
  StartChromeCrossfade(175.0);
  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    RedrawWindow(g_ui.hwndInner, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }
  if (g_ui.hwndParent && IsWindow(g_ui.hwndParent)) {
    RedrawWindow(g_ui.hwndParent, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }
}

void LayoutOuterChrome() {
  if (!g_ui.hwndParent || !IsWindow(g_ui.hwndParent)) return;

  const UINT d = g_ui.dpi;
  const int pxW = DipToPx(kWinWidthDip, d);
  const int pxTopH = DipToPx(kTopBarDip, d);
  const int pxStageH = DipToPx(kStageHeightDip, d);

  const int legacyIds[] = {1028, 1256, 1034, 1035, 1036, 1037, 1038, 1039, 1045, 1046};
  for (int id : legacyIds) {
    if (HWND ctrl = GetDlgItem(g_ui.hwndParent, id)) ShowWindow(ctrl, SW_HIDE);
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

  if (HWND h1018 = GetDlgItem(g_ui.hwndParent, 1018)) {
    MoveWindow(h1018, 0, pxTopH, pxW, pxStageH, FALSE);
  }
  if (HWND h1044 = GetDlgItem(g_ui.hwndParent, 1044)) {
    MoveWindow(h1044, 0, pxTopH, pxW, pxStageH, FALSE);
  }
  if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
    SetWindowPos(g_ui.hwndInner, nullptr, 0, pxTopH, pxW, pxStageH,
                 SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);
  }

  HWND btnNext   = GetDlgItem(g_ui.hwndParent, 1);
  HWND btnCancel = GetDlgItem(g_ui.hwndParent, 2);
  HWND btnBack   = GetDlgItem(g_ui.hwndParent, 3);

  auto hasVisStyle = [](HWND h) -> bool {
    return h && IsWindow(h) && ((GetWindowLongPtrW(h, GWL_STYLE) & WS_VISIBLE) != 0);
  };

  auto findPrev = [&](int id) -> CanvasWidget {
    for (const auto& old : g_ui.footerWidgets) {
      if (old.id == id) return old;
    }
    return CanvasWidget{};
  };

  std::vector<CanvasWidget> nextFooter;
  const float footY = kWinHeightDip - kFooterBarDip;
  const float btnH = 30.0f;
  const float btnY = footY + (kFooterBarDip - btnH) * 0.5f;
  const float gap = 8.0f;

  auto measureTextBtnW = [&](const std::wstring& txt, bool primary) -> float {
    IDWriteTextFormat* fmt = primary ? g_ui.d2d.fmtBodyMedium : g_ui.d2d.fmtBody;
    float tw = g_ui.d2d.MeasureTextWidth(txt, fmt);
    float minW = primary ? 82.0f : 72.0f;
    return (std::max)(minW, std::ceil(tw) + 32.0f);
  };

  float rightX = kWinWidthDip - kPadXDip;
  if (btnNext && IsWindow(btnNext)) {
    ParkNativeOffscreen(btnNext);
    AttachStateObserver(btnNext, true);
    if (hasVisStyle(btnNext)) {
      float w = measureTextBtnW(ReadCleanButtonText(btnNext, true), true);
      rightX -= w;
      CanvasWidget cw = findPrev(1);
      cw.id = 1;
      cw.kind = WidgetKind::ButtonPrimary;
      cw.nativeHwnd = btnNext;
      cw.title.clear();
      cw.rect = D2D1::RectF(rightX, btnY, rightX + w, btnY + btnH);
      cw.visible = true;
      nextFooter.push_back(std::move(cw));
      rightX -= gap;
    }
  }

  if (btnCancel && IsWindow(btnCancel)) {
    ParkNativeOffscreen(btnCancel);
    AttachStateObserver(btnCancel, true);
    bool hideCancel = (g_ui.page == PageKind::Finish && !IsWindowEnabled(btnCancel));
    if (!hideCancel && hasVisStyle(btnCancel)) {
      float w = measureTextBtnW(ReadCleanButtonText(btnCancel, true), false);
      rightX -= w;
      CanvasWidget cw = findPrev(2);
      cw.id = 2;
      cw.kind = WidgetKind::ButtonSecondary;
      cw.nativeHwnd = btnCancel;
      cw.title.clear();
      cw.rect = D2D1::RectF(rightX, btnY, rightX + w, btnY + btnH);
      cw.visible = true;
      nextFooter.push_back(std::move(cw));
    }
  }

  // Left-aligned Back button: either native btnBack, OR synthetic Back on UnConfirm
  // when entered from the installer's Maintenance/Reinstall page.
  if (g_ui.backCallbackAddr > 0 && g_ui.page == PageKind::UnConfirm) {
    if (btnBack && IsWindow(btnBack)) ParkNativeOffscreen(btnBack);
    std::wstring backLbl = (g_ui.langId == 2052) ? L"上一步" : L"Back";
    float w = measureTextBtnW(backLbl, false);
    CanvasWidget cw = findPrev(3);
    cw.id = 3;
    cw.kind = WidgetKind::ButtonSecondary;
    cw.nativeHwnd = nullptr;  // Always enabled synthetic Back button
    cw.title = backLbl;
    cw.rect = D2D1::RectF(kPadXDip, btnY, kPadXDip + w, btnY + btnH);
    cw.visible = true;
    nextFooter.push_back(std::move(cw));
  } else if (btnBack && IsWindow(btnBack)) {
    ParkNativeOffscreen(btnBack);
    AttachStateObserver(btnBack, true);
    bool hideBack = (!IsWindowEnabled(btnBack)) &&
                    (g_ui.page == PageKind::Welcome || g_ui.page == PageKind::Finish ||
                     g_ui.page == PageKind::UnConfirm ||
                     g_ui.page == PageKind::InstFiles || g_ui.page == PageKind::UnInstFiles);
    if (!hideBack && hasVisStyle(btnBack)) {
      float w = measureTextBtnW(ReadCleanButtonText(btnBack, true), false);
      CanvasWidget cw = findPrev(3);
      cw.id = 3;
      cw.kind = WidgetKind::ButtonSecondary;
      cw.nativeHwnd = btnBack;
      cw.title.clear();
      cw.rect = D2D1::RectF(kPadXDip, btnY, kPadXDip + w, btnY + btnH);
      cw.visible = true;
      nextFooter.push_back(std::move(cw));
    }
  }

  g_ui.footerWidgets = std::move(nextFooter);

  const float winBtnW = 34.0f;
  const float winBtnH = 26.0f;
  const float winBtnY = (kTopBarDip - winBtnH) * 0.5f;
  const float rightPad = 5.0f;
  g_ui.rcCloseBtn = D2D1::RectF(kWinWidthDip - rightPad - winBtnW, winBtnY,
                                kWinWidthDip - rightPad, winBtnY + winBtnH);
  g_ui.rcMinBtn   = D2D1::RectF(g_ui.rcCloseBtn.left - winBtnW, winBtnY,
                                g_ui.rcCloseBtn.left, winBtnY + winBtnH);

  float langTextW = g_ui.d2d.MeasureTextWidth(g_ui.langBtnText, g_ui.d2d.fmtMicro);
  float langW = (std::max)(44.0f, std::ceil(langTextW) + 18.0f);
  float langH = 24.0f;
  float langY = (kTopBarDip - langH) * 0.5f;
  g_ui.rcLangBtn = D2D1::RectF(g_ui.rcMinBtn.left - 4.0f - langW, langY,
                               g_ui.rcMinBtn.left - 4.0f, langY + langH);

  InvalidateParentSafe();
}

}  // namespace rk

// --- NSIS Plugin Exports ------------------------------------------------------------

NSIS_EXPORT GetSystemLang(HWND, int string_size, WCHAR* variables,
                          stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  nsis::PushString(rk::DetectSystemChinese() ? L"zh" : L"en");
}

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

  if (!rk::g_ui.d2d.Init(rk::g_ui.hModule)) return;

  rk::g_ui.hwndParent = hwndParent;
  rk::g_ui.isUninstaller = (isUninst != 0);
  rk::g_ui.versionLine = verLine;
  rk::g_ui.langBtnText = langBtn;
  rk::g_ui.langCallbackAddr = langCb;
  rk::g_ui.langId = nsis::GetLangId();
  rk::g_ui.dpi = rk::GetWindowDpiSafe(hwndParent);
  rk::g_ui.pal = rk::MakePalette(rk::DetectDarkMode());
  rk::g_ui.RebuildNativeResources();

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

  int w = rk::DipToPx(rk::kWinWidthDip, rk::g_ui.dpi);
  int h = rk::DipToPx(rk::kWinHeightDip, rk::g_ui.dpi);

  // If uninstaller was launched seamlessly from the installer's Maintenance page,
  // adopt the exact screen coordinates and outgoing frame snapshot for a 240ms slide-in!
  bool positionedByHandoff = false;
  if (rk::g_ui.isUninstaller) {
    rk::HandoffHeader hdr{};
    std::vector<uint8_t> stBytes, chBytes;
    if (rk::ReadAndDeleteHandoffFile(rk::kMagicForward, hdr, stBytes, chBytes) &&
        hdr.dpi == rk::g_ui.dpi) {
      rk::g_ui.fromInstaller = true;
      rk::g_ui.handoffParentHwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(hdr.parentHwnd32));
      rk::g_ui.stageSnapFromBytes = std::move(stBytes);
      rk::g_ui.stageSnapW = hdr.stageW;
      rk::g_ui.stageSnapH = hdr.stageH;
      rk::g_ui.chromeSnapFromBytes = std::move(chBytes);
      rk::g_ui.chromeSnapW = hdr.chromeW;
      rk::g_ui.chromeSnapH = hdr.chromeH;
      rk::g_ui.pendingNavDir = +1;
      rk::g_ui.holdingSnapshot = true;
      SetWindowPos(hwndParent, HWND_TOP, hdr.winX, hdr.winY, w, h, SWP_FRAMECHANGED);
      positionedByHandoff = true;
    }
  }
  if (!positionedByHandoff) {
    rk::CenterWindowOnMonitor(hwndParent, w, h);
  }

  if (HWND h1037 = GetDlgItem(hwndParent, 1037)) {
    SetWindowSubclass(h1037, rk::HeaderMirrorProc, 9, 0);
  }
  if (HWND h1038 = GetDlgItem(hwndParent, 1038)) {
    SetWindowSubclass(h1038, rk::HeaderMirrorProc, 9, 0);
  }

  rk::g_ui.initialized = true;
  rk::LayoutOuterChrome();
}

// SetBackCallback(funcAddr) — enables synthetic Back button on UnConfirm when launched from installer
NSIS_EXPORT SetBackCallback(HWND, int string_size, WCHAR* variables,
                            stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  int cb = nsis::PopInt();
  if (!rk::g_ui.initialized) return;
  rk::g_ui.backCallbackAddr = cb;
}

// RunSilentExec(cmdLine) -> pushes numeric exit code ("0", "1", ... or "-1" if spawn failed)
// Keeps the parent window alive and message-pumped (zero Not-Responding, zero legacy popup).
NSIS_EXPORT RunSilentExec(HWND, int string_size, WCHAR* variables,
                          stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  WCHAR cmd[2048] = {};
  nsis::PopString(cmd, 2048);

  STARTUPINFOW si{sizeof(si)};
  PROCESS_INFORMATION pi{};
  if (!CreateProcessW(nullptr, cmd, nullptr, nullptr, FALSE, 0, nullptr, nullptr, &si, &pi)) {
    nsis::PushString(L"-1");
    return;
  }

  HCURSOR prevCur = SetCursor(LoadCursorW(nullptr, IDC_WAIT));
  DWORD exitCode = rk::WaitProcessPumpingMessages(pi.hProcess);
  SetCursor(prevCur);

  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);

  WCHAR buf[32] = {};
  swprintf_s(buf, L"%lu", exitCode);
  nsis::PushString(buf);
}

// RunUninstallerHandoff(uninstallExeQuoted, installDir, langTag)
// Launches uninstall.exe seamlessly at exact (x, y) with animated slide handoff.
// Pushes: "back_zh" | "back_en" | "done" | "cancel" | "error"
NSIS_EXPORT RunUninstallerHandoff(HWND, int string_size, WCHAR* variables,
                                  stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  WCHAR uninstStr[1024] = {}, instDir[1024] = {}, langTag[16] = {};
  nsis::PopString(uninstStr, 1024);
  nsis::PopString(instDir, 1024);
  nsis::PopString(langTag, 16);

  if (rk::g_ui.initialized) {
    if (rk::g_ui.stageSnapFromBytes.empty()) rk::CaptureStageSnapshot();
    if (rk::g_ui.chromeSnapFromBytes.empty()) rk::CaptureChromeSnapshot();
    rk::WriteHandoffFile(rk::kMagicForward);
  }

  std::wstring cmd = uninstStr;
  cmd += L" /FROM_INSTALLER /LANG=";
  cmd += (langTag[0] ? langTag : L"zh");
  cmd += L" _?=";
  cmd += instDir;

  std::vector<WCHAR> cmdBuf(cmd.begin(), cmd.end());
  cmdBuf.push_back(L'\0');

  STARTUPINFOW si{sizeof(si)};
  PROCESS_INFORMATION pi{};
  if (!CreateProcessW(nullptr, cmdBuf.data(), nullptr, nullptr, FALSE, 0,
                      nullptr, nullptr, &si, &pi)) {
    DeleteFileW(rk::GetHandoffPath().c_str());
    nsis::PushString(L"error");
    return;
  }

  DWORD exitCode = rk::WaitProcessPumpingMessages(pi.hProcess);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);

  // Check if user clicked our synthetic Back button on UnConfirm!
  rk::HandoffHeader hdr{};
  std::vector<uint8_t> stBytes, chBytes;
  if (rk::g_ui.initialized &&
      rk::ReadAndDeleteHandoffFile(rk::kMagicBack, hdr, stBytes, chBytes)) {
    rk::g_ui.stageSnapFromBytes = std::move(stBytes);
    rk::g_ui.stageSnapW = hdr.stageW;
    rk::g_ui.stageSnapH = hdr.stageH;
    rk::g_ui.chromeSnapFromBytes = std::move(chBytes);
    rk::g_ui.chromeSnapW = hdr.chromeW;
    rk::g_ui.chromeSnapH = hdr.chromeH;
    rk::g_ui.pendingNavDir = -1;
    rk::g_ui.holdingSnapshot = true;

    int w = rk::DipToPx(rk::kWinWidthDip, rk::g_ui.dpi);
    int h = rk::DipToPx(rk::kWinHeightDip, rk::g_ui.dpi);
    SetWindowPos(rk::g_ui.hwndParent, HWND_TOP, hdr.winX, hdr.winY, w, h, SWP_NOACTIVATE);

    bool langChanged = (hdr.langId != 0 && hdr.langId != rk::g_ui.langId);
    if (!langChanged) {
      // Same language -> start the reverse slide right here immediately!
      rk::StartStageTransition(-1, 240.0);
      rk::StartChromeCrossfade(175.0);
      ShowWindow(rk::g_ui.hwndParent, SW_SHOW);
      SetForegroundWindow(rk::g_ui.hwndParent);
      if (rk::g_ui.hwndInner && IsWindow(rk::g_ui.hwndInner)) {
        RedrawWindow(rk::g_ui.hwndInner, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
      }
      rk::g_ui.holdingSnapshot = false;
      RedrawWindow(rk::g_ui.hwndParent, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
      nsis::PushString(L"back");
    } else {
      // Language toggled while inside UnConfirm -> let NSIS re-apply Reinstall UI in the new
      // language, which will then launch the reverse slide via EndTransition!
      rk::g_ui.inBatch = true;
      ShowWindow(rk::g_ui.hwndParent, SW_SHOW);
      SetForegroundWindow(rk::g_ui.hwndParent);
      nsis::PushString((hdr.langId == 2052) ? L"back_zh" : L"back_en");
    }
    return;
  }

  // Clean up any unconsumed forward snapshot
  DeleteFileW(rk::GetHandoffPath().c_str());

  if (exitCode == 0) {
    nsis::PushString(L"done");
  } else if (exitCode == 1 || exitCode == 2) {
    nsis::PushString(L"cancel");
  } else {
    if (rk::g_ui.hwndParent && IsWindow(rk::g_ui.hwndParent)) {
      rk::g_ui.holdingSnapshot = false;
      ShowWindow(rk::g_ui.hwndParent, SW_SHOW);
      SetForegroundWindow(rk::g_ui.hwndParent);
    }
    nsis::PushString(L"error");
  }
}

NSIS_EXPORT BeginTransition(HWND, int string_size, WCHAR* variables,
                            stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  WCHAR mode[32] = {};
  nsis::PopString(mode, 32);
  int dir = 0;
  if (lstrcmpiW(mode, L"next") == 0) dir = +1;
  else if (lstrcmpiW(mode, L"back") == 0) dir = -1;
  rk::BeginUiTransition(dir);
}

NSIS_EXPORT EndTransition(HWND, int string_size, WCHAR* variables,
                          stack_t** stacktop, extra_parameters* extra) {
  nsis::InitCall(string_size, variables, stacktop, extra);
  rk::EndUiTransition();
}

NSIS_EXPORT UpdateChrome(HWND, int string_size, WCHAR* variables,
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
  if (!rk::g_ui.inBatch) {
    rk::LayoutOuterChrome();
    if (rk::g_ui.hwndInner && IsWindow(rk::g_ui.hwndInner)) {
      InvalidateRect(rk::g_ui.hwndInner, nullptr, FALSE);
    }
  }
}

NSIS_EXPORT SetHeader(HWND, int string_size, WCHAR* variables,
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
  if (!rk::g_ui.inBatch) {
    if (rk::g_ui.hwndInner && IsWindow(rk::g_ui.hwndInner)) {
      InvalidateRect(rk::g_ui.hwndInner, nullptr, FALSE);
    }
    rk::InvalidateParentSafe();
  }
}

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
