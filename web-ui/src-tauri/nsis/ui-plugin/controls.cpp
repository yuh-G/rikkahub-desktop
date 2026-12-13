#include "state.h"
#include <commctrl.h>
#include <uxtheme.h>
#include <algorithm>
#include <cmath>

#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "uxtheme.lib")

namespace rk {

namespace {

std::wstring ExtractValueAfterColon(const WCHAR* raw) {
  if (!raw) return L"";
  std::wstring s(raw);
  size_t pos = s.find(L':');
  if (pos == std::wstring::npos) pos = s.find(L'：');
  if (pos == std::wstring::npos) return s;
  std::wstring val = s.substr(pos + 1);
  while (!val.empty() && val.front() == L' ') val.erase(val.begin());
  while (!val.empty() && val.back() == L' ') val.pop_back();
  return val;
}

std::wstring NormalizeStatusText(const WCHAR* raw) {
  if (!raw) return L"";
  if (g_ui.langId != 2052 && lstrcmpW(raw, L"已完成") == 0) return L"Completed";
  if (g_ui.langId == 2052 && lstrcmpiW(raw, L"Completed") == 0) return L"已完成";
  return std::wstring(raw);
}

LRESULT CALLBACK StateObserverProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                   UINT_PTR /*id*/, DWORD_PTR refData) {
  bool isOuter = (refData != 0);
  if (msg == WM_SETFOCUS || msg == WM_KILLFOCUS) {
    bool foc = (msg == WM_SETFOCUS);
    auto& list = isOuter ? g_ui.footerWidgets : g_ui.stageWidgets;
    for (auto& w : list) {
      if (w.nativeHwnd == hwnd) w.focused = foc;
    }
    if (!g_ui.inBatch) {
      if (isOuter) InvalidateParentSafe();
      else if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    }
  } else if (msg == WM_ENABLE || msg == WM_SETTEXT || msg == BM_SETCHECK || msg == WM_SHOWWINDOW) {
    LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
    if (!g_ui.inBatch) {
      if (isOuter) {
        LayoutOuterChrome();
      } else if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
        InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
      }
    }
    return r;
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, StateObserverProc, 21);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

LRESULT CALLBACK EditObserverProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                  UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  if (msg == WM_SETFOCUS || msg == WM_KILLFOCUS) {
    bool foc = (msg == WM_SETFOCUS);
    for (auto& slot : g_ui.editFrames) {
      if (slot.edit == hwnd) {
        slot.focused = foc;
        if (g_ui.hwndInner && IsWindow(g_ui.hwndInner) && !g_ui.inBatch) {
          InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
        }
        break;
      }
    }
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, EditObserverProc, 22);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

LRESULT CALLBACK SpaceObserverProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                   UINT_PTR /*id*/, DWORD_PTR refData) {
  LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
  if (msg == WM_SETTEXT && lp) {
    std::wstring val = ExtractValueAfterColon(reinterpret_cast<const WCHAR*>(lp));
    if (refData != 0) g_ui.spaceReqVal = val;
    else g_ui.spaceAvailVal = val;
    if (g_ui.hwndInner && IsWindow(g_ui.hwndInner) && !g_ui.inBatch && !g_ui.stageAnim.active) {
      InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    }
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, SpaceObserverProc, 23);
  }
  return r;
}

LRESULT CALLBACK StatusObserverProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                    UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  if (msg == WM_SETTEXT) {
    const WCHAR* raw = lp ? reinterpret_cast<const WCHAR*>(lp) : L"";
    // Short-circuit duplicate cross-thread status updates from NSIS _dodecomp (~99.7% repeats)
    // before entering DefSubclassProc.
    if (g_ui.lastRawStatusInput == raw) {
      return TRUE;
    }
    g_ui.lastRawStatusInput = raw;
    LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
    std::wstring next = NormalizeStatusText(raw);
    if (next != g_ui.statusText) {
      g_ui.statusText = std::move(next);
      // Avoid flooding repaints during rapid extraction: if progress anim is running,
      // the next unified frame tick draws it atomically with zero flicker.
      if (!g_ui.progAnimActive && g_ui.hwndInner && IsWindow(g_ui.hwndInner) && !g_ui.inBatch) {
        InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
      }
    }
    return r;
  }
  if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, StatusObserverProc, 24);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

LRESULT CALLBACK ProgressObserverProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                      UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  LRESULT r = DefSubclassProc(hwnd, msg, wp, lp);
  if (msg == PBM_SETPOS || msg == PBM_DELTAPOS || msg == PBM_STEPIT ||
      msg == PBM_SETRANGE || msg == PBM_SETRANGE32) {
    SyncProgressFromNative();
    g_ui.progAnimActive = true;
    EnsureMasterTimer();
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, ProgressObserverProc, 25);
  }
  return r;
}

LRESULT CALLBACK LogObserverProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                 UINT_PTR /*id*/, DWORD_PTR /*refData*/) {
  if (msg == LVM_INSERTITEMW || msg == LVM_INSERTITEMA ||
      msg == LVM_DELETEITEM || msg == LVM_DELETEALLITEMS) {
    g_ui.lastLogItemIdx = -1;
    g_ui.lastLogItemText.clear();
  } else if (msg == LVM_SETITEMTEXTW && lp != 0) {
    const auto* item = reinterpret_cast<const LVITEMW*>(lp);
    if (item->iSubItem == 0 && item->pszText && item->pszText != LPSTR_TEXTCALLBACKW) {
      const int idx = static_cast<int>(wp);
      if (idx == g_ui.lastLogItemIdx && g_ui.lastLogItemText == item->pszText) {
        return TRUE;
      }
      g_ui.lastLogItemIdx = idx;
      g_ui.lastLogItemText = item->pszText;
    }
  } else if (msg == LVM_SETITEMW && lp != 0) {
    const auto* item = reinterpret_cast<const LVITEMW*>(lp);
    if ((item->mask & LVIF_TEXT) != 0 && item->iSubItem == 0 &&
        item->pszText && item->pszText != LPSTR_TEXTCALLBACKW) {
      if (item->iItem == g_ui.lastLogItemIdx && g_ui.lastLogItemText == item->pszText) {
        return TRUE;
      }
      g_ui.lastLogItemIdx = item->iItem;
      g_ui.lastLogItemText = item->pszText;
    }
  } else if (msg == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, LogObserverProc, 26);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}

}  // namespace

std::wstring ReadCleanButtonText(HWND hwnd, bool syncNavLang) {
  if (!hwnd || !IsWindow(hwnd)) return L"";
  WCHAR buf[256] = {};
  GetWindowTextW(hwnd, buf, 256);
  std::wstring clean(buf);

  if (clean.size() >= 2 && clean[0] == L'<' && clean[1] == L' ') clean.erase(0, 2);
  if (clean.size() >= 2 && clean[clean.size() - 2] == L' ' && clean[clean.size() - 1] == L'>') {
    clean.erase(clean.size() - 2);
  }
  size_t ampPos = clean.find(L"(&");
  if (ampPos != std::wstring::npos && ampPos + 3 < clean.size() && clean[ampPos + 3] == L')') {
    clean.erase(ampPos, 4);
  }
  std::wstring noAmp;
  noAmp.reserve(clean.size());
  for (WCHAR ch : clean) {
    if (ch != L'&') noAmp.push_back(ch);
  }
  while (!noAmp.empty() && noAmp.front() == L' ') noAmp.erase(noAmp.begin());
  while (!noAmp.empty() && noAmp.back() == L' ') noAmp.pop_back();

  if (syncNavLang) {
    // On in-app uninstall completion (PageKind::UnInstFiles inside installer),
    // NSIS re-enables btnNext with "Next"; present it cleanly as "Close" / "关闭".
    if (g_ui.page == PageKind::UnInstFiles &&
        (noAmp == L"下一步" || lstrcmpiW(noAmp.c_str(), L"Next") == 0)) {
      return (g_ui.langId == 2052) ? L"关闭" : L"Close";
    }
    struct NavPair { const WCHAR* zh; const WCHAR* en; };
    static const NavPair kPairs[] = {
        {L"下一步", L"Next"},       {L"上一步", L"Back"},
        {L"取消",   L"Cancel"},     {L"安装",   L"Install"},
        {L"完成",   L"Finish"},     {L"关闭",   L"Close"},
        {L"卸载",   L"Uninstall"},
    };
    for (const auto& pair : kPairs) {
      if (noAmp == pair.zh || lstrcmpiW(noAmp.c_str(), pair.en) == 0) {
        return (g_ui.langId == 2052) ? pair.zh : pair.en;
      }
    }
  }
  return noAmp;
}

void ParkNativeOffscreen(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return;
  // Keep WS_VISIBLE intact so NSIS state queries and Enter/Esc keyboard dispatch work 100%,
  // while keeping the native control outside the client rect so Win32 never paints over Direct2D.
  SetWindowPos(hwnd, nullptr, -4000, -4000, 16, 16,
               SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);
}

void HideNativeMirrorControl(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return;
  // Display-only value mirrors (Static status/space labels & native ProgressBar) never accept
  // focus or keyboard shortcuts; clearing WS_VISIBLE prevents synchronous GDI GetDC/theme painting
  // inside user32 & comctl32 whenever NSIS sends cross-thread WM_SETTEXT or PBM_SETPOS.
  SetWindowPos(hwnd, nullptr, -4000, -4000, 16, 16,
               SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW | SWP_HIDEWINDOW);
}

void AttachStateObserver(HWND hwnd, bool isOuterFooter) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (!GetWindowSubclass(hwnd, StateObserverProc, 21, &existing)) {
    SetWindowSubclass(hwnd, StateObserverProc, 21, isOuterFooter ? 1 : 0);
  }
}

void AttachEditObserver(HWND hwnd, bool readOnly) {
  if (!hwnd || !IsWindow(hwnd)) return;
  DWORD_PTR existing = 0;
  if (!GetWindowSubclass(hwnd, EditObserverProc, 22, &existing)) {
    LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    ex &= ~(WS_EX_CLIENTEDGE | WS_EX_STATICEDGE | WS_EX_WINDOWEDGE);
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex);

    LONG_PTR st = GetWindowLongPtrW(hwnd, GWL_STYLE);
    st &= ~WS_BORDER;
    if (readOnly) st |= ES_READONLY;
    SetWindowLongPtrW(hwnd, GWL_STYLE, st);

    SetWindowPos(hwnd, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    SetWindowTheme(hwnd, L"", L"");
    SetWindowSubclass(hwnd, EditObserverProc, 22, 0);
  }
  if (readOnly) {
    SendMessageW(hwnd, EM_SETREADONLY, TRUE, 0);
  }
  SendMessageW(hwnd, WM_SETFONT, reinterpret_cast<WPARAM>(g_ui.hfontEdit), FALSE);
  SendMessageW(hwnd, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN, MAKELPARAM(0, 0));
}

void AttachSpaceObserver(HWND hwnd, bool isRequired) {
  if (!hwnd || !IsWindow(hwnd)) return;
  WCHAR buf[128] = {};
  GetWindowTextW(hwnd, buf, 128);
  std::wstring val = ExtractValueAfterColon(buf);
  if (isRequired) g_ui.spaceReqVal = val;
  else g_ui.spaceAvailVal = val;
  SetWindowSubclass(hwnd, SpaceObserverProc, 23, isRequired ? 1 : 0);
  HideNativeMirrorControl(hwnd);
}

void AttachStatusObserver(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return;
  WCHAR buf[512] = {};
  GetWindowTextW(hwnd, buf, 512);
  g_ui.lastRawStatusInput = buf;
  g_ui.statusText = NormalizeStatusText(buf);
  SetWindowSubclass(hwnd, StatusObserverProc, 24, 0);
  HideNativeMirrorControl(hwnd);
}

void AttachProgressObserver(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return;
  SetWindowSubclass(hwnd, ProgressObserverProc, 25, 0);
  HideNativeMirrorControl(hwnd);
  SyncProgressFromNative();
}

void AttachLogObserver(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return;
  g_ui.lastLogItemIdx = -1;
  g_ui.lastLogItemText.clear();
  DWORD_PTR existing = 0;
  if (!GetWindowSubclass(hwnd, LogObserverProc, 26, &existing)) {
    SetWindowSubclass(hwnd, LogObserverProc, 26, 0);
  }
}

void SyncProgressFromNative() {
  if (!g_ui.hwndProgress || !IsWindow(g_ui.hwndProgress)) return;
  PBRANGE rng{0, 100};
  SendMessageW(g_ui.hwndProgress, PBM_GETRANGE, FALSE, reinterpret_cast<LPARAM>(&rng));
  int pos = static_cast<int>(SendMessageW(g_ui.hwndProgress, PBM_GETPOS, 0, 0));
  int span = rng.iHigh - rng.iLow;
  if (span <= 0) return;
  float pct = Clamp01(static_cast<float>(pos - rng.iLow) / static_cast<float>(span));
  if (g_ui.page == PageKind::InstFiles && !g_ui.unpackCompleted) {
    // 98% of install work runs inside the single ExtractPayload opcode; cap pre-unpack NSIS opcode
    // progress (WebView2 check & process stop) to <=2% so the bar never jumps to ~26% at t=0ms.
    if (pct > 0.02f) pct = 0.02f;
  }
  if (!g_ui.unpackHalted && pct > g_ui.progTarget) g_ui.progTarget = pct;
}

bool StepWidgetAnimations(std::vector<CanvasWidget>& widgets, float dtSec) {
  bool anyActive = false;
  for (auto& w : widgets) {
    float hTarget = w.hovered ? 1.0f : 0.0f;
    float pTarget = w.pressed ? 1.0f : 0.0f;
    if (StepTowards(w.hoverT, hTarget, dtSec)) anyActive = true;
    if (StepTowards(w.pressT, pTarget, dtSec)) anyActive = true;
  }
  return anyActive;
}

void DrawCanvasWidget(const CanvasWidget& w, COLORREF parentBg) {
  if (!w.visible) return;
  const Palette& p = g_ui.pal;
  D2DEngine& d2d = g_ui.d2d;
  const float px1 = 96.0f / static_cast<float>(g_ui.dpi);

  bool enabled = !w.nativeHwnd || (IsWindowEnabled(w.nativeHwnd) != FALSE);
  bool checked = w.nativeHwnd &&
                 (SendMessageW(w.nativeHwnd, BM_GETCHECK, 0, 0) == BST_CHECKED);
  float hE = enabled ? EaseOutCubic(w.hoverT) : 0.0f;
  float pE = enabled ? EaseOutCubic(w.pressT) : 0.0f;

  std::wstring label = w.title.empty()
      ? ReadCleanButtonText(w.nativeHwnd, w.kind == WidgetKind::ButtonPrimary ||
                                              w.kind == WidgetKind::ButtonSecondary)
      : w.title;

  const D2D1_RECT_F r = w.rect;

  if (w.kind == WidgetKind::ButtonPrimary) {
    COLORREF fill, txt;
    if (!enabled) {
      fill = LerpColor(parentBg, p.ink, 0.22f);
      txt = LerpColor(fill, p.inkText, 0.72f);
    } else {
      fill = LerpColor(p.ink, p.inkHover, hE);
      fill = LerpColor(fill, p.inkPressed, pE);
      txt = p.inkText;
    }
    d2d.FillRoundRect(r, 7.0f, ToD2D(fill));
    if (w.focused && g_ui.keyboardFocusVisible && enabled) {
      D2D1_RECT_F fr = D2D1::RectF(r.left - 2.0f, r.top - 2.0f, r.right + 2.0f, r.bottom + 2.0f);
      d2d.StrokeRoundRect(fr, 9.0f, ToD2D(p.ink, 0.30f), 1.5f);
    }
    D2D1_RECT_F tr = r;
    if (w.pressed && enabled) { tr.top += 0.5f; tr.bottom += 0.5f; }
    d2d.DrawText(label, d2d.fmtBodyMedium, tr, ToD2D(txt),
                 DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, false, true);
    return;
  }

  if (w.kind == WidgetKind::ButtonSecondary) {
    COLORREF fill, border, txt;
    if (!enabled) {
      fill = p.surfaceMuted;
      border = p.divider;
      txt = p.textTertiary;
    } else {
      fill = LerpColor(p.surface, p.hoverBg, hE);
      fill = LerpColor(fill, p.activeBg, pE);
      border = LerpColor(p.border, p.borderHover, hE);
      txt = p.textPrimary;
    }
    d2d.FillRoundRect(r, 7.0f, ToD2D(fill));
    d2d.StrokeRoundRect(r, 7.0f, ToD2D(border), px1);
    if (w.focused && g_ui.keyboardFocusVisible && enabled) {
      D2D1_RECT_F fr = D2D1::RectF(r.left - 2.0f, r.top - 2.0f, r.right + 2.0f, r.bottom + 2.0f);
      d2d.StrokeRoundRect(fr, 9.0f, ToD2D(p.ink, 0.25f), 1.5f);
    }
    D2D1_RECT_F tr = r;
    if (w.pressed && enabled) { tr.top += 0.5f; tr.bottom += 0.5f; }
    d2d.DrawText(label, d2d.fmtBody, tr, ToD2D(txt),
                 DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, false, true);
    return;
  }

  if (w.kind == WidgetKind::TextLink) {
    if (enabled && (hE > 0.01f || pE > 0.01f)) {
      COLORREF bg = LerpColor(parentBg, p.hoverBg, hE);
      bg = LerpColor(bg, p.activeBg, pE);
      d2d.FillRoundRect(r, 5.0f, ToD2D(bg));
    }
    COLORREF txt = enabled ? LerpColor(p.textTertiary, p.textPrimary, hE) : p.textTertiary;
    D2D1_RECT_F tr = D2D1::RectF(r.left + 6.0f, r.top, r.right - 14.0f, r.bottom);
    d2d.DrawText(label, d2d.fmtMicro, tr, ToD2D(txt),
                 DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 0.0f, false, true);
    float tw = d2d.MeasureTextWidth(label, d2d.fmtMicro);
    float cx = r.left + 6.0f + tw + 7.5f;
    float cy = (r.top + r.bottom) * 0.5f + 0.5f;
    d2d.DrawChevronDown(cx, cy, 3.0f, ToD2D(txt));
    return;
  }

  if (w.kind == WidgetKind::RadioRow) {
    // Calm monochrome card: pure white surface & 1.25 DIP obsidian border when selected
    COLORREF baseFill = !enabled ? p.surfaceMuted : (checked ? p.surface : p.canvas);
    COLORREF fill = LerpColor(baseFill, p.hoverBg, hE * (checked ? 0.25f : 0.75f));
    COLORREF borderCol = !enabled ? p.divider
                         : checked ? p.borderSelected
                                   : LerpColor(p.border, p.borderHover, hE);
    float strokeW = checked ? 1.25f : px1;
    d2d.FillRoundRect(r, 9.0f, ToD2D(fill));
    d2d.StrokeRoundRect(r, 9.0f, ToD2D(borderCol), strokeW);

    if (w.focused && g_ui.keyboardFocusVisible && enabled) {
      D2D1_RECT_F fr = D2D1::RectF(r.left - 2.0f, r.top - 2.0f, r.right + 2.0f, r.bottom + 2.0f);
      d2d.StrokeRoundRect(fr, 11.0f, ToD2D(p.ink, 0.22f), 1.5f);
    }

    // Crisp monochrome radio circle
    float cx = r.left + 20.0f;
    float cy = (r.top + r.bottom) * 0.5f;
    float outerR = 7.0f;
    if (checked) {
      d2d.FillCircle(cx, cy, outerR, ToD2D(enabled ? p.ink : p.textTertiary));
      d2d.FillCircle(cx, cy, 2.6f, ToD2D(p.inkText));
    } else {
      d2d.FillCircle(cx, cy, outerR, ToD2D(p.surface));
      d2d.StrokeCircle(cx, cy, outerR - 0.65f,
                       ToD2D(enabled ? p.borderHover : p.divider), 1.25f);
    }

    float textLeft = r.left + 39.0f;
    float textRight = r.right - 14.0f;
    bool hasDesc = !w.desc.empty();
    D2D1_RECT_F rcTitle = hasDesc
        ? D2D1::RectF(textLeft, r.top + 10.5f, textRight, r.top + 29.0f)
        : D2D1::RectF(textLeft, r.top, textRight, r.bottom);

    d2d.DrawText(label, d2d.fmtRowTitle, rcTitle,
                 ToD2D(enabled ? p.textPrimary : p.textTertiary),
                 DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                 -0.1f, false, true);

    if (!w.badge.empty() && enabled) {
      float tw = d2d.MeasureTextWidth(label, d2d.fmtRowTitle, -0.1f);
      float bw = d2d.MeasureTextWidth(w.badge, d2d.fmtMicro) + 12.0f;
      float bh = 17.0f;
      float bx = textLeft + tw + 8.0f;
      float by = (rcTitle.top + rcTitle.bottom - bh) * 0.5f;
      if (bx + bw <= textRight) {
        D2D1_RECT_F br = D2D1::RectF(bx, by, bx + bw, by + bh);
        d2d.FillRoundRect(br, 4.5f, ToD2D(p.badgeBg));
        d2d.DrawText(w.badge, d2d.fmtMicro, br, ToD2D(p.badgeText),
                     DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                     0.0f, false, true);
      }
    }

    if (hasDesc) {
      D2D1_RECT_F rcDesc = D2D1::RectF(textLeft, r.top + 31.0f, textRight, r.bottom - 8.0f);
      d2d.DrawText(w.desc, d2d.fmtCaption, rcDesc,
                   ToD2D(enabled ? p.textSecondary : p.textTertiary),
                   DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                   0.0f, false, true);
    }
    return;
  }

  if (w.kind == WidgetKind::Checkbox) {
    bool hasDesc = !w.desc.empty();
    bool dangerActive = w.dangerWhenChecked && checked;

    if (dangerActive) {
      COLORREF fill = LerpColor(p.dangerSoft, p.hoverBg, hE * 0.12f);
      d2d.FillRoundRect(r, 8.0f, ToD2D(fill));
      d2d.StrokeRoundRect(r, 8.0f, ToD2D(p.dangerBorder), px1);
    } else if (hE > 0.01f) {
      COLORREF fill = LerpColor(parentBg, p.hoverBg, hE);
      d2d.FillRoundRect(r, 7.0f, ToD2D(fill));
    }

    float chkSz = 15.0f;
    float chkX = r.left + (hasDesc ? 10.0f : 8.0f);
    float chkY = hasDesc ? (r.top + 11.5f) : ((r.top + r.bottom - chkSz) * 0.5f);
    D2D1_RECT_F chkRc = D2D1::RectF(chkX, chkY, chkX + chkSz, chkY + chkSz);

    if (checked) {
      COLORREF boxFill = dangerActive ? p.danger : p.ink;
      COLORREF tickCol = dangerActive ? RGB(255, 255, 255) : p.inkText;
      d2d.FillRoundRect(chkRc, 4.0f, ToD2D(boxFill));
      d2d.DrawCheckmark(chkX + chkSz * 0.5f, chkY + chkSz * 0.5f, chkSz * 0.68f,
                        ToD2D(tickCol), 1.65f);
    } else {
      d2d.FillRoundRect(chkRc, 4.0f, ToD2D(p.surface));
      d2d.StrokeRoundRect(chkRc, 4.0f, ToD2D(LerpColor(p.borderHover, p.ink, hE * 0.35f)), 1.15f);
    }

    float textLeft = chkX + chkSz + 10.0f;
    float textRight = r.right - 10.0f;
    if (hasDesc) {
      D2D1_RECT_F rcT = D2D1::RectF(textLeft, r.top + 9.0f, textRight, r.top + 27.5f);
      d2d.DrawText(label, d2d.fmtRowTitle, rcT,
                   ToD2D(dangerActive ? p.danger : p.textPrimary),
                   DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                   0.0f, false, true);
      D2D1_RECT_F rcS = D2D1::RectF(textLeft, r.top + 29.0f, textRight, r.bottom - 7.0f);
      d2d.DrawText(w.desc, d2d.fmtCaption, rcS, ToD2D(p.textSecondary),
                   DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                   0.0f, false, true);
    } else {
      D2D1_RECT_F rcT = D2D1::RectF(textLeft, r.top, textRight, r.bottom);
      d2d.DrawText(label, d2d.fmtBody, rcT, ToD2D(p.textPrimary),
                   DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                   0.0f, false, true);
    }

    if (w.focused && g_ui.keyboardFocusVisible && enabled) {
      d2d.StrokeRoundRect(r, 7.0f, ToD2D(dangerActive ? p.danger : p.ink, 0.25f), 1.25f);
    }
  }
}

void TriggerCanvasWidgetClick(const CanvasWidget& w) {
  if (!w.nativeHwnd || !IsWindow(w.nativeHwnd)) return;
  if (!IsWindowEnabled(w.nativeHwnd)) return;

  HWND parent = GetParent(w.nativeHwnd);
  int ctrlId = GetDlgCtrlID(w.nativeHwnd);

  if (w.kind == WidgetKind::RadioRow) {
    // Update check states cleanly across all radio rows in the stage
    for (const auto& other : g_ui.stageWidgets) {
      if (other.kind == WidgetKind::RadioRow && other.nativeHwnd && IsWindow(other.nativeHwnd)) {
        SendMessageW(other.nativeHwnd, BM_SETCHECK,
                     (other.nativeHwnd == w.nativeHwnd) ? BST_CHECKED : BST_UNCHECKED, 0);
      }
    }
    if (parent) {
      SendMessageW(parent, WM_COMMAND, MAKEWPARAM(ctrlId, BN_CLICKED),
                   reinterpret_cast<LPARAM>(w.nativeHwnd));
    }
    if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    return;
  }

  if (w.kind == WidgetKind::Checkbox) {
    LRESULT cur = SendMessageW(w.nativeHwnd, BM_GETCHECK, 0, 0);
    SendMessageW(w.nativeHwnd, BM_SETCHECK, (cur == BST_CHECKED) ? BST_UNCHECKED : BST_CHECKED, 0);
    if (parent) {
      SendMessageW(parent, WM_COMMAND, MAKEWPARAM(ctrlId, BN_CLICKED),
                   reinterpret_cast<LPARAM>(w.nativeHwnd));
    }
    if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    return;
  }

  // Standard push buttons (Footer Back/Cancel/Next, Browse, Show Details)
  if (parent) {
    SendMessageW(parent, WM_COMMAND, MAKEWPARAM(ctrlId, BN_CLICKED),
                 reinterpret_cast<LPARAM>(w.nativeHwnd));
  }
}

}  // namespace rk
