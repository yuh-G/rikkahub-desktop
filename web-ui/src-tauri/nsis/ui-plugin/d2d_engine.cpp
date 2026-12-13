#include "d2d_engine.h"
#include "resource.h"
#include <cstdlib>
#include <cstring>

#pragma comment(lib, "d2d1.lib")
#pragma comment(lib, "dwrite.lib")

namespace rk {

namespace {

template <typename T>
void SafeRelease(T*& ptr) {
  if (ptr) {
    ptr->Release();
    ptr = nullptr;
  }
}

bool ReadSvgFloat(const char*& p, float& out) {
  while (*p == ' ' || *p == ',' || *p == '\t' || *p == '\n' || *p == '\r') ++p;
  if (!*p) return false;
  char* end = nullptr;
  float v = strtof(p, &end);
  if (end == p) return false;
  out = v;
  p = end;
  return true;
}

void PopulateD2DSvgPath(ID2D1GeometrySink* sink, const char* d, D2D1_FILL_MODE fillMode) {
  sink->SetFillMode(fillMode);
  float cx = 0, cy = 0, sx = 0, sy = 0;
  float lastCtrlX = 0, lastCtrlY = 0;
  char prevCmd = 0;
  bool figureOpen = false;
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
      if (figureOpen) {
        sink->EndFigure(D2D1_FIGURE_END_OPEN);
      }
      sink->BeginFigure(D2D1::Point2F(x, y), D2D1_FIGURE_BEGIN_FILLED);
      figureOpen = true;
      cx = sx = x; cy = sy = y;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'L') {
      float x, y;
      if (!ReadSvgFloat(p, x) || !ReadSvgFloat(p, y)) break;
      if (rel) { x += cx; y += cy; }
      sink->AddLine(D2D1::Point2F(x, y));
      cx = x; cy = y;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'H') {
      float x;
      if (!ReadSvgFloat(p, x)) break;
      if (rel) x += cx;
      sink->AddLine(D2D1::Point2F(x, cy));
      cx = x;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'V') {
      float y;
      if (!ReadSvgFloat(p, y)) break;
      if (rel) y += cy;
      sink->AddLine(D2D1::Point2F(cx, y));
      cy = y;
      lastCtrlX = cx; lastCtrlY = cy;
    } else if (ucmd == 'C') {
      float x1, y1, x2, y2, x, y;
      if (!ReadSvgFloat(p, x1) || !ReadSvgFloat(p, y1) ||
          !ReadSvgFloat(p, x2) || !ReadSvgFloat(p, y2) ||
          !ReadSvgFloat(p, x)  || !ReadSvgFloat(p, y)) break;
      if (rel) { x1 += cx; y1 += cy; x2 += cx; y2 += cy; x += cx; y += cy; }
      sink->AddBezier(D2D1::BezierSegment(
          D2D1::Point2F(x1, y1), D2D1::Point2F(x2, y2), D2D1::Point2F(x, y)));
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
      sink->AddBezier(D2D1::BezierSegment(
          D2D1::Point2F(x1, y1), D2D1::Point2F(x2, y2), D2D1::Point2F(x, y)));
      lastCtrlX = x2; lastCtrlY = y2;
      cx = x; cy = y;
    } else if (ucmd == 'Z') {
      if (figureOpen) {
        sink->EndFigure(D2D1_FIGURE_END_CLOSED);
        figureOpen = false;
      }
      cx = sx; cy = sy;
      lastCtrlX = cx; lastCtrlY = cy;
    } else {
      break;
    }
    prevCmd = cmd;
  }
  if (figureOpen) {
    sink->EndFigure(D2D1_FIGURE_END_OPEN);
  }
}

bool LoadResourceBlob(HMODULE hMod, UINT resId, const void*& outPtr, DWORD& outSize) {
  HRSRC hRes = FindResourceW(hMod, MAKEINTRESOURCEW(resId), RT_RCDATA);
  if (!hRes) return false;
  HGLOBAL hGlob = LoadResource(hMod, hRes);
  if (!hGlob) return false;
  outPtr = LockResource(hGlob);
  outSize = SizeofResource(hMod, hRes);
  return outPtr != nullptr && outSize > 0;
}

}  // namespace

// --- DibSurface ---------------------------------------------------------------------

bool DibSurface::Ensure(int w, int h) {
  if (w <= 0 || h <= 0) return false;
  if (hdc && bmp && pxW == w && pxH == h) return true;
  Destroy();

  HDC screen = GetDC(nullptr);
  hdc = CreateCompatibleDC(screen);
  ReleaseDC(nullptr, screen);
  if (!hdc) return false;

  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = w;
  bmi.bmiHeader.biHeight = -h;  // Top-down 32-bit BGRA for direct Direct2D bitmap copies
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;

  bmp = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  if (!bmp || !bits) {
    Destroy();
    return false;
  }
  oldBmp = SelectObject(hdc, bmp);
  pxW = w;
  pxH = h;
  return true;
}

void DibSurface::Destroy() {
  if (hdc && oldBmp) {
    SelectObject(hdc, oldBmp);
    oldBmp = nullptr;
  }
  if (bmp) {
    DeleteObject(bmp);
    bmp = nullptr;
  }
  if (hdc) {
    DeleteDC(hdc);
    hdc = nullptr;
  }
  bits = nullptr;
  pxW = 0;
  pxH = 0;
}

void DibSurface::Present(HDC targetDc, int dstX, int dstY) const {
  if (!hdc || !targetDc || pxW <= 0 || pxH <= 0) return;
  BitBlt(targetDc, dstX, dstY, pxW, pxH, hdc, 0, 0, SRCCOPY);
}

bool DibSurface::CopyPixelsTo(std::vector<uint8_t>& out, int& outW, int& outH) const {
  if (!bits || pxW <= 0 || pxH <= 0) return false;
  size_t bytes = static_cast<size_t>(pxW) * static_cast<size_t>(pxH) * 4u;
  out.resize(bytes);
  std::memcpy(out.data(), bits, bytes);
  outW = pxW;
  outH = pxH;
  return true;
}

void DibSurface::ForceOpaqueRect(RECT rc) {
  if (!bits || pxW <= 0 || pxH <= 0) return;
  int x0 = (std::max)(0, static_cast<int>(rc.left));
  int y0 = (std::max)(0, static_cast<int>(rc.top));
  int x1 = (std::min)(pxW, static_cast<int>(rc.right));
  int y1 = (std::min)(pxH, static_cast<int>(rc.bottom));
  auto* base = static_cast<uint8_t*>(bits);
  for (int y = y0; y < y1; ++y) {
    uint8_t* row = base + static_cast<size_t>(y) * static_cast<size_t>(pxW) * 4u;
    for (int x = x0; x < x1; ++x) {
      row[static_cast<size_t>(x) * 4u + 3u] = 0xFF;
    }
  }
}

// --- D2DEngine ----------------------------------------------------------------------

bool D2DEngine::Init(HMODULE hModule) {
  if (d2dFactory_ && rt_) return true;

  D2D1_FACTORY_OPTIONS opts{};
  if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED,
                               __uuidof(ID2D1Factory1), &opts,
                               reinterpret_cast<void**>(&d2dFactory_)))) {
    return false;
  }

  D2D1_RENDER_TARGET_PROPERTIES rtProps = D2D1::RenderTargetProperties(
      D2D1_RENDER_TARGET_TYPE_DEFAULT,
      D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED),
      96.0f, 96.0f,
      D2D1_RENDER_TARGET_USAGE_NONE,
      D2D1_FEATURE_LEVEL_DEFAULT);

  if (FAILED(d2dFactory_->CreateDCRenderTarget(&rtProps, &rt_))) {
    Shutdown();
    return false;
  }
  // Smooth grayscale antialiasing matches macOS / Chromium typography without RGB fringing
  rt_->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
  rt_->SetAntialiasMode(D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);

  if (FAILED(rt_->CreateSolidColorBrush(D2D1::ColorF(0, 0, 0, 1), &brush_))) {
    Shutdown();
    return false;
  }

  D2D1_STROKE_STYLE_PROPERTIES strokeProps = D2D1::StrokeStyleProperties(
      D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND,
      D2D1_LINE_JOIN_ROUND);
  d2dFactory_->CreateStrokeStyle(strokeProps, nullptr, 0, &roundStroke_);

  if (FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                 reinterpret_cast<IUnknown**>(&dwFactory_)))) {
    Shutdown();
    return false;
  }
  dwFactory_->QueryInterface(__uuidof(IDWriteFactory5), reinterpret_cast<void**>(&dwFactory5_));

  if (SUCCEEDED(dwFactory_->CreateTypography(&typoTabular_))) {
    DWRITE_FONT_FEATURE feat{DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, 1};
    typoTabular_->AddFontFeature(feat);
  }

  LoadEmbeddedFonts(hModule);
  if (!BuildTextFormats()) {
    Shutdown();
    return false;
  }
  BuildLogoGeometry();
  return true;
}

bool D2DEngine::LoadEmbeddedFonts(HMODULE hModule) {
  // Also register Regular weight for GDI native controls (Edit & SysListView32)
  const void* p400 = nullptr;
  DWORD sz400 = 0;
  if (LoadResourceBlob(hModule, IDR_FONT_RIKKA_400, p400, sz400)) {
    DWORD installed = 0;
    gdiFontHandle_ = AddFontMemResourceEx(const_cast<void*>(p400), sz400, nullptr, &installed);
  }

  if (!dwFactory5_) return false;

  if (FAILED(dwFactory5_->CreateInMemoryFontFileLoader(&memLoader_))) return false;
  if (FAILED(dwFactory5_->RegisterFontFileLoader(memLoader_))) {
    SafeRelease(memLoader_);
    return false;
  }

  IDWriteFontSetBuilder1* builder = nullptr;
  if (FAILED(dwFactory5_->CreateFontSetBuilder(&builder))) return false;

  const UINT resIds[] = {IDR_FONT_RIKKA_400, IDR_FONT_RIKKA_500, IDR_FONT_RIKKA_600};
  int added = 0;
  for (UINT id : resIds) {
    const void* data = nullptr;
    DWORD sz = 0;
    if (!LoadResourceBlob(hModule, id, data, sz)) continue;
    IDWriteFontFile* fontFile = nullptr;
    if (SUCCEEDED(memLoader_->CreateInMemoryFontFileReference(
            dwFactory_, data, sz, nullptr, &fontFile))) {
      if (SUCCEEDED(builder->AddFontFile(fontFile))) {
        ++added;
      }
      fontFile->Release();
    }
  }

  IDWriteFontSet* fontSet = nullptr;
  if (added > 0 && SUCCEEDED(builder->CreateFontSet(&fontSet))) {
    if (SUCCEEDED(dwFactory5_->CreateFontCollectionFromFontSet(fontSet, &fontCollection_))) {
      useCustomFonts_ = true;
      primaryFamily_ = L"RikkaUI";
    }
    fontSet->Release();
  }
  builder->Release();

  // Build universal fallback chain: embedded "RikkaUI" (Inter + Noto Sans SC) ->
  // "Microsoft YaHei UI" -> "Segoe UI" -> system default fallback.
  IDWriteFontFallbackBuilder* fbBuilder = nullptr;
  if (useCustomFonts_ && SUCCEEDED(dwFactory5_->CreateFontFallbackBuilder(&fbBuilder))) {
    const DWRITE_UNICODE_RANGE fullRange = {0x0000, 0x10FFFF};
    const WCHAR* rikkaNames[] = {L"RikkaUI"};
    fbBuilder->AddMapping(&fullRange, 1, rikkaNames, 1, fontCollection_, nullptr, nullptr, 1.0f);

    const WCHAR* sysNames[] = {L"Microsoft YaHei UI", L"Segoe UI"};
    fbBuilder->AddMapping(&fullRange, 1, sysNames, 2, nullptr, nullptr, nullptr, 1.0f);

    IDWriteFontFallback* sysFallback = nullptr;
    if (SUCCEEDED(dwFactory5_->GetSystemFontFallback(&sysFallback))) {
      fbBuilder->AddMappings(sysFallback);
      sysFallback->Release();
    }
    fbBuilder->CreateFontFallback(&fontFallback_);
    fbBuilder->Release();
  }

  return useCustomFonts_;
}

IDWriteTextFormat* D2DEngine::CreateFormat(float dipSize, DWRITE_FONT_WEIGHT weight) {
  IDWriteTextFormat* fmt = nullptr;
  IDWriteFontCollection* coll = useCustomFonts_ ? static_cast<IDWriteFontCollection*>(fontCollection_) : nullptr;
  if (FAILED(dwFactory_->CreateTextFormat(
          primaryFamily_.c_str(), coll, weight, DWRITE_FONT_STYLE_NORMAL,
          DWRITE_FONT_STRETCH_NORMAL, dipSize, L"zh-CN", &fmt))) {
    // Graceful fallback to system font if custom lookup fails
    dwFactory_->CreateTextFormat(L"Microsoft YaHei UI", nullptr, weight,
                                 DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                 dipSize, L"zh-CN", &fmt);
  }
  if (fmt && fontFallback_) {
    IDWriteTextFormat1* fmt1 = nullptr;
    if (SUCCEEDED(fmt->QueryInterface(__uuidof(IDWriteTextFormat1), reinterpret_cast<void**>(&fmt1)))) {
      fmt1->SetFontFallback(fontFallback_);
      fmt1->Release();
    }
  }
  return fmt;
}

bool D2DEngine::BuildTextFormats() {
  fmtHero       = CreateFormat(20.0f, DWRITE_FONT_WEIGHT_SEMI_BOLD);
  fmtPageTitle  = CreateFormat(16.5f, DWRITE_FONT_WEIGHT_SEMI_BOLD);
  fmtRowTitle   = CreateFormat(13.0f, DWRITE_FONT_WEIGHT_MEDIUM);
  fmtBody       = CreateFormat(12.5f, DWRITE_FONT_WEIGHT_NORMAL);
  fmtBodyMedium = CreateFormat(12.5f, DWRITE_FONT_WEIGHT_MEDIUM);
  fmtCaption    = CreateFormat(11.5f, DWRITE_FONT_WEIGHT_NORMAL);
  fmtMicro      = CreateFormat(11.0f, DWRITE_FONT_WEIGHT_MEDIUM);
  return fmtHero && fmtPageTitle && fmtRowTitle && fmtBody && fmtBodyMedium && fmtCaption && fmtMicro;
}

void D2DEngine::BuildLogoGeometry() {
  // Exact RikkaHub bunny mark vector geometry from web-ui/public/splash.html
  // viewBox="227 79 680 976"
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

  if (SUCCEEDED(d2dFactory_->CreatePathGeometry(&logoOutline_))) {
    ID2D1GeometrySink* sink = nullptr;
    if (SUCCEEDED(logoOutline_->Open(&sink))) {
      PopulateD2DSvgPath(sink, kPathOutline, D2D1_FILL_MODE_ALTERNATE);
      sink->Close();
      sink->Release();
    }
  }
  if (SUCCEEDED(d2dFactory_->CreatePathGeometry(&logoEyes_))) {
    ID2D1GeometrySink* sink = nullptr;
    if (SUCCEEDED(logoEyes_->Open(&sink))) {
      PopulateD2DSvgPath(sink, kPathEyes, D2D1_FILL_MODE_WINDING);
      sink->Close();
      sink->Release();
    }
  }
}

void D2DEngine::ClearTextLayoutCache() {
  for (auto& entry : layoutCache_) {
    SafeRelease(entry.layout);
  }
  layoutCache_.clear();
  layoutCacheClock_ = 0;
}

void D2DEngine::Shutdown() {
  ClearTextLayoutCache();
  SafeRelease(shimmerBrush_);
  SafeRelease(shimmerStops_);
  shimmerAlpha_ = -1.0f;
  SafeRelease(logoOutline_);
  SafeRelease(logoEyes_);
  SafeRelease(fmtHero);
  SafeRelease(fmtPageTitle);
  SafeRelease(fmtRowTitle);
  SafeRelease(fmtBody);
  SafeRelease(fmtBodyMedium);
  SafeRelease(fmtCaption);
  SafeRelease(fmtMicro);
  SafeRelease(typoTabular_);
  SafeRelease(fontFallback_);
  SafeRelease(fontCollection_);
  if (dwFactory5_ && memLoader_) {
    dwFactory5_->UnregisterFontFileLoader(memLoader_);
  }
  SafeRelease(memLoader_);
  SafeRelease(dwFactory5_);
  SafeRelease(dwFactory_);
  SafeRelease(roundStroke_);
  SafeRelease(brush_);
  SafeRelease(rt_);
  SafeRelease(d2dFactory_);
  if (gdiFontHandle_) {
    RemoveFontMemResourceEx(gdiFontHandle_);
    gdiFontHandle_ = nullptr;
  }
}

bool D2DEngine::BeginFrame(DibSurface& surf, UINT dpi) {
  if (!rt_ || !surf.hdc || surf.pxW <= 0 || surf.pxH <= 0) return false;
  RECT rc{0, 0, surf.pxW, surf.pxH};
  if (FAILED(rt_->BindDC(surf.hdc, &rc))) return false;
  rt_->SetDpi(static_cast<float>(dpi), static_cast<float>(dpi));
  rt_->BeginDraw();
  rt_->SetTransform(D2D1::Matrix3x2F::Identity());
  return true;
}

void D2DEngine::EndFrame() {
  if (rt_) rt_->EndDraw();
}

ID2D1Bitmap* D2DEngine::CreateSnapshotBitmap(const std::vector<uint8_t>& bgra,
                                             int pxW, int pxH, UINT dpi) {
  if (!rt_ || bgra.empty() || pxW <= 0 || pxH <= 0) return nullptr;
  D2D1_BITMAP_PROPERTIES props = D2D1::BitmapProperties(
      D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED),
      static_cast<float>(dpi), static_cast<float>(dpi));
  ID2D1Bitmap* bmp = nullptr;
  if (FAILED(rt_->CreateBitmap(D2D1::SizeU(static_cast<UINT32>(pxW), static_cast<UINT32>(pxH)),
                               bgra.data(), static_cast<UINT32>(pxW * 4), props, &bmp))) {
    return nullptr;
  }
  return bmp;
}

HFONT D2DEngine::MakeControlFont(float dipSize, UINT dpi, int weight) const {
  int px = -DipToPx(dipSize, dpi);
  const WCHAR* face = gdiFontHandle_ ? L"RikkaUI" : L"Microsoft YaHei UI";
  // Use CLEARTYPE_QUALITY so unhinted RikkaUI (Inter + Noto Sans SC) renders with crisp,
  // even stem weights matching DirectWrite; WM_PRINTCLIENT renders the exact same ClearType
  // glyphs into offscreen transition DIBs for a 0-pixel handoff jump.
  return CreateFontW(px, 0, 0, 0, weight, FALSE, FALSE, FALSE,
                     DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                     CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, face);
}

void D2DEngine::FillRect(D2D1_RECT_F r, D2D1_COLOR_F col) {
  brush_->SetColor(col);
  rt_->FillRectangle(r, brush_);
}

void D2DEngine::FillRoundRect(D2D1_RECT_F r, float radius, D2D1_COLOR_F col) {
  brush_->SetColor(col);
  rt_->FillRoundedRectangle(D2D1::RoundedRect(r, radius, radius), brush_);
}

void D2DEngine::StrokeRoundRect(D2D1_RECT_F r, float radius, D2D1_COLOR_F col, float strokeDip) {
  float half = strokeDip * 0.5f;
  D2D1_RECT_F inset = D2D1::RectF(r.left + half, r.top + half, r.right - half, r.bottom - half);
  float innerRad = radius - half;
  if (innerRad < 0.0f) innerRad = 0.0f;
  brush_->SetColor(col);
  rt_->DrawRoundedRectangle(D2D1::RoundedRect(inset, innerRad, innerRad), brush_, strokeDip);
}

void D2DEngine::DrawLine(float x1, float y1, float x2, float y2, D2D1_COLOR_F col,
                         float strokeDip, bool roundCaps) {
  brush_->SetColor(col);
  rt_->DrawLine(D2D1::Point2F(x1, y1), D2D1::Point2F(x2, y2), brush_, strokeDip,
                roundCaps ? roundStroke_ : nullptr);
}

void D2DEngine::FillCircle(float cx, float cy, float r, D2D1_COLOR_F col) {
  brush_->SetColor(col);
  rt_->FillEllipse(D2D1::Ellipse(D2D1::Point2F(cx, cy), r, r), brush_);
}

void D2DEngine::StrokeCircle(float cx, float cy, float r, D2D1_COLOR_F col, float strokeDip) {
  brush_->SetColor(col);
  rt_->DrawEllipse(D2D1::Ellipse(D2D1::Point2F(cx, cy), r, r), brush_, strokeDip);
}

void D2DEngine::FillHorizontalShimmer(D2D1_RECT_F clipRc, float sheenX, float sheenW,
                                      float barY, float barH, float centerAlpha) {
  if (!rt_) return;
  if (!shimmerBrush_ || std::fabs(shimmerAlpha_ - centerAlpha) > 0.001f) {
    SafeRelease(shimmerBrush_);
    SafeRelease(shimmerStops_);
    D2D1_GRADIENT_STOP stops[3] = {
        {0.0f, D2D1::ColorF(1.0f, 1.0f, 1.0f, 0.0f)},
        {0.5f, D2D1::ColorF(1.0f, 1.0f, 1.0f, centerAlpha)},
        {1.0f, D2D1::ColorF(1.0f, 1.0f, 1.0f, 0.0f)},
    };
    if (SUCCEEDED(rt_->CreateGradientStopCollection(stops, 3, &shimmerStops_))) {
      rt_->CreateLinearGradientBrush(
          D2D1::LinearGradientBrushProperties(D2D1::Point2F(0.0f, 0.0f),
                                              D2D1::Point2F(sheenW, 0.0f)),
          shimmerStops_, &shimmerBrush_);
    }
    shimmerAlpha_ = centerAlpha;
  }
  if (!shimmerBrush_) return;

  rt_->PushAxisAlignedClip(clipRc, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
  shimmerBrush_->SetStartPoint(D2D1::Point2F(sheenX, barY));
  shimmerBrush_->SetEndPoint(D2D1::Point2F(sheenX + sheenW, barY));
  rt_->FillRectangle(D2D1::RectF(sheenX, barY, sheenX + sheenW, barY + barH), shimmerBrush_);
  rt_->PopAxisAlignedClip();
}

D2DEngine::TextLayoutCacheEntry* D2DEngine::FindOrCreateTextLayout(
    const std::wstring& text, IDWriteTextFormat* fmt,
    float maxW, float maxH,
    DWRITE_TEXT_ALIGNMENT hAlign,
    DWRITE_PARAGRAPH_ALIGNMENT vAlign,
    float trackingDip, bool tabular,
    bool noWrap, bool ellipsis,
    float lineSpacingDip) {
  if (text.empty() || !fmt || !dwFactory_ || maxW <= 0.5f || maxH <= 0.5f) return nullptr;

  const int wQ = static_cast<int>(std::lround(maxW * 4.0f));
  const int hQ = static_cast<int>(std::lround(maxH * 4.0f));
  const int trkQ = static_cast<int>(std::lround(trackingDip * 100.0f));
  const int lsQ = static_cast<int>(std::lround(lineSpacingDip * 100.0f));

  for (auto& entry : layoutCache_) {
    if (entry.layout &&
        entry.fmt == fmt &&
        entry.maxWQuant == wQ &&
        entry.maxHQuant == hQ &&
        entry.trackingQuant == trkQ &&
        entry.lineSpacingQuant == lsQ &&
        entry.hAlign == hAlign &&
        entry.vAlign == vAlign &&
        entry.tabular == tabular &&
        entry.noWrap == noWrap &&
        entry.ellipsis == ellipsis &&
        entry.text == text) {
      entry.lastUsed = ++layoutCacheClock_;
      return &entry;
    }
  }

  IDWriteTextLayout* layout = nullptr;
  if (FAILED(dwFactory_->CreateTextLayout(
          text.c_str(), static_cast<UINT32>(text.size()), fmt, maxW, maxH, &layout))) {
    return nullptr;
  }

  layout->SetTextAlignment(hAlign);
  layout->SetParagraphAlignment(vAlign);
  layout->SetWordWrapping(noWrap ? DWRITE_WORD_WRAPPING_NO_WRAP : DWRITE_WORD_WRAPPING_WRAP);
  if (ellipsis) {
    DWRITE_TRIMMING trim{DWRITE_TRIMMING_GRANULARITY_CHARACTER, 0, 0};
    IDWriteInlineObject* sign = nullptr;
    dwFactory_->CreateEllipsisTrimmingSign(fmt, &sign);
    layout->SetTrimming(&trim, sign);
    SafeRelease(sign);
  }

  if (lineSpacingDip > 0.0f) {
    layout->SetLineSpacing(DWRITE_LINE_SPACING_METHOD_UNIFORM, lineSpacingDip,
                           lineSpacingDip * 0.80f);
  }

  DWRITE_TEXT_RANGE full{0, static_cast<UINT32>(text.size())};
  if (tabular && typoTabular_) {
    layout->SetTypography(typoTabular_, full);
  }
  if (std::fabs(trackingDip) > 0.001f) {
    IDWriteTextLayout1* layout1 = nullptr;
    if (SUCCEEDED(layout->QueryInterface(__uuidof(IDWriteTextLayout1),
                                         reinterpret_cast<void**>(&layout1)))) {
      layout1->SetCharacterSpacing(0.0f, trackingDip, 0.0f, full);
      layout1->Release();
    }
  }

  constexpr size_t kMaxCachedLayouts = 24;
  size_t slotIdx = 0;
  if (layoutCache_.size() < kMaxCachedLayouts) {
    layoutCache_.emplace_back();
    slotIdx = layoutCache_.size() - 1;
  } else {
    uint64_t oldest = layoutCache_[0].lastUsed;
    for (size_t i = 1; i < layoutCache_.size(); ++i) {
      if (layoutCache_[i].lastUsed < oldest) {
        oldest = layoutCache_[i].lastUsed;
        slotIdx = i;
      }
    }
    SafeRelease(layoutCache_[slotIdx].layout);
  }

  TextLayoutCacheEntry& slot = layoutCache_[slotIdx];
  slot.text = text;
  slot.fmt = fmt;
  slot.maxWQuant = wQ;
  slot.maxHQuant = hQ;
  slot.trackingQuant = trkQ;
  slot.lineSpacingQuant = lsQ;
  slot.hAlign = hAlign;
  slot.vAlign = vAlign;
  slot.tabular = tabular;
  slot.noWrap = noWrap;
  slot.ellipsis = ellipsis;
  slot.measuredWidth = -1.0f;
  slot.lastUsed = ++layoutCacheClock_;
  slot.layout = layout;
  return &slot;
}

void D2DEngine::DrawText(const std::wstring& text, IDWriteTextFormat* fmt, D2D1_RECT_F rc,
                         D2D1_COLOR_F col,
                         DWRITE_TEXT_ALIGNMENT hAlign,
                         DWRITE_PARAGRAPH_ALIGNMENT vAlign,
                         float trackingDip, bool tabular, bool singleLineEllipsis,
                         float lineSpacingDip) {
  TextLayoutCacheEntry* entry = FindOrCreateTextLayout(
      text, fmt, rc.right - rc.left, rc.bottom - rc.top,
      hAlign, vAlign, trackingDip, tabular,
      /*noWrap=*/singleLineEllipsis, /*ellipsis=*/singleLineEllipsis, lineSpacingDip);
  if (!entry || !entry->layout) return;

  brush_->SetColor(col);
  rt_->DrawTextLayout(D2D1::Point2F(rc.left, rc.top), entry->layout, brush_,
                      D2D1_DRAW_TEXT_OPTIONS_CLIP);
}

float D2DEngine::MeasureTextWidth(const std::wstring& text, IDWriteTextFormat* fmt,
                                  float trackingDip, bool tabular) {
  TextLayoutCacheEntry* entry = FindOrCreateTextLayout(
      text, fmt, 2000.0f, 100.0f,
      DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
      trackingDip, tabular, /*noWrap=*/true, /*ellipsis=*/false, 0.0f);
  if (!entry || !entry->layout) return 0.0f;
  if (entry->measuredWidth < 0.0f) {
    DWRITE_TEXT_METRICS m{};
    if (SUCCEEDED(entry->layout->GetMetrics(&m))) {
      entry->measuredWidth = m.widthIncludingTrailingWhitespace;
    } else {
      return 0.0f;
    }
  }
  return entry->measuredWidth;
}

void D2DEngine::DrawRikkaLogo(float x, float y, float heightDip, D2D1_COLOR_F col) {
  if (!logoOutline_ || !logoEyes_) return;
  D2D1_MATRIX_3X2_F prev{};
  rt_->GetTransform(&prev);

  float scale = heightDip / 976.0f;
  D2D1_MATRIX_3X2_F m =
      D2D1::Matrix3x2F::Scale(scale, scale) *
      D2D1::Matrix3x2F::Translation(x - 227.0f * scale, y - 79.0f * scale);
  rt_->SetTransform(m * prev);

  brush_->SetColor(col);
  rt_->FillGeometry(logoOutline_, brush_);
  rt_->DrawGeometry(logoOutline_, brush_, 18.0f, roundStroke_);
  rt_->FillGeometry(logoEyes_, brush_);

  rt_->SetTransform(prev);
}

void D2DEngine::DrawCheckmark(float cx, float cy, float sizeDip, D2D1_COLOR_F col,
                              float strokeDip) {
  ID2D1PathGeometry* path = nullptr;
  if (FAILED(d2dFactory_->CreatePathGeometry(&path))) return;
  ID2D1GeometrySink* sink = nullptr;
  if (SUCCEEDED(path->Open(&sink))) {
    sink->BeginFigure(D2D1::Point2F(cx - sizeDip * 0.34f, cy + sizeDip * 0.02f),
                      D2D1_FIGURE_BEGIN_HOLLOW);
    sink->AddLine(D2D1::Point2F(cx - sizeDip * 0.07f, cy + sizeDip * 0.28f));
    sink->AddLine(D2D1::Point2F(cx + sizeDip * 0.36f, cy - sizeDip * 0.26f));
    sink->EndFigure(D2D1_FIGURE_END_OPEN);
    sink->Close();
    sink->Release();
    brush_->SetColor(col);
    rt_->DrawGeometry(path, brush_, strokeDip, roundStroke_);
  }
  path->Release();
}

void D2DEngine::DrawInfoIcon(float cx, float cy, float rDip, D2D1_COLOR_F col) {
  StrokeCircle(cx, cy, rDip, col, 1.15f);
  FillCircle(cx, cy - rDip * 0.42f, rDip * 0.16f, col);
  DrawLine(cx, cy - rDip * 0.06f, cx, cy + rDip * 0.45f, col, 1.15f, true);
}

void D2DEngine::DrawChevronDown(float cx, float cy, float sDip, D2D1_COLOR_F col) {
  ID2D1PathGeometry* path = nullptr;
  if (FAILED(d2dFactory_->CreatePathGeometry(&path))) return;
  ID2D1GeometrySink* sink = nullptr;
  if (SUCCEEDED(path->Open(&sink))) {
    sink->BeginFigure(D2D1::Point2F(cx - sDip, cy - sDip * 0.45f), D2D1_FIGURE_BEGIN_HOLLOW);
    sink->AddLine(D2D1::Point2F(cx, cy + sDip * 0.50f));
    sink->AddLine(D2D1::Point2F(cx + sDip, cy - sDip * 0.45f));
    sink->EndFigure(D2D1_FIGURE_END_OPEN);
    sink->Close();
    sink->Release();
    brush_->SetColor(col);
    rt_->DrawGeometry(path, brush_, 1.2f, roundStroke_);
  }
  path->Release();
}

}  // namespace rk
