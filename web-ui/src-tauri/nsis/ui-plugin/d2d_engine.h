#pragma once

#include "theme.h"
#include <dwrite_3.h>
#include <vector>

namespace rk {

// Reusable 32-bit BGRA top-down DIB section for flicker-free double buffering
// and zero-copy Direct2D transition snapshots.
struct DibSurface {
  HDC hdc = nullptr;
  HBITMAP bmp = nullptr;
  HGDIOBJ oldBmp = nullptr;
  void* bits = nullptr;
  int pxW = 0;
  int pxH = 0;

  bool Ensure(int w, int h);
  void Destroy();
  void Present(HDC targetDc, int dstX = 0, int dstY = 0) const;
  bool CopyPixelsTo(std::vector<uint8_t>& out, int& outW, int& outH) const;
  void ForceOpaqueRect(RECT rc);
};

class D2DEngine {
 public:
  bool Init(HMODULE hModule);
  void Shutdown();

  // Bind an offscreen DibSurface, set logical DIP scale, and open a Direct2D frame.
  bool BeginFrame(DibSurface& surf, UINT dpi);
  void EndFrame();

  // Create a Direct2D bitmap from captured BGRA DIB bytes for smooth transitions.
  ID2D1Bitmap* CreateSnapshotBitmap(const std::vector<uint8_t>& bgra, int pxW, int pxH, UINT dpi);

  // Accessors
  ID2D1DCRenderTarget* RT() const { return rt_; }
  HFONT MakeControlFont(float dipSize, UINT dpi, int weight = FW_NORMAL) const;

  // Typography formats (DIP-sized, bound to embedded Inter + Noto Sans SC "RikkaUI" + fallback)
  IDWriteTextFormat* fmtHero = nullptr;       // 20.0 DIP SemiBold
  IDWriteTextFormat* fmtPageTitle = nullptr;  // 16.5 DIP SemiBold
  IDWriteTextFormat* fmtRowTitle = nullptr;   // 13.0 DIP Medium
  IDWriteTextFormat* fmtBody = nullptr;       // 12.5 DIP Regular
  IDWriteTextFormat* fmtBodyMedium = nullptr; // 12.5 DIP Medium
  IDWriteTextFormat* fmtCaption = nullptr;    // 11.5 DIP Regular
  IDWriteTextFormat* fmtMicro = nullptr;      // 11.0 DIP Medium

  // Geometry & vector helpers
  void FillRect(D2D1_RECT_F r, D2D1_COLOR_F col);
  void FillRoundRect(D2D1_RECT_F r, float radius, D2D1_COLOR_F col);
  void StrokeRoundRect(D2D1_RECT_F r, float radius, D2D1_COLOR_F col, float strokeDip);
  void DrawLine(float x1, float y1, float x2, float y2, D2D1_COLOR_F col, float strokeDip,
                bool roundCaps = false);
  void FillCircle(float cx, float cy, float r, D2D1_COLOR_F col);
  void StrokeCircle(float cx, float cy, float r, D2D1_COLOR_F col, float strokeDip);
  void FillHorizontalShimmer(D2D1_RECT_F clipRc, float sheenX, float sheenW,
                             float barY, float barH, float centerAlpha);

  // High-craft text helpers (grayscale AA, natural metrics, optical tracking, tnum, ellipsis)
  void DrawText(const std::wstring& text, IDWriteTextFormat* fmt, D2D1_RECT_F rc,
                D2D1_COLOR_F col,
                DWRITE_TEXT_ALIGNMENT hAlign = DWRITE_TEXT_ALIGNMENT_LEADING,
                DWRITE_PARAGRAPH_ALIGNMENT vAlign = DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                float trackingDip = 0.0f, bool tabular = false, bool singleLineEllipsis = false,
                float lineSpacingDip = 0.0f);
  float MeasureTextWidth(const std::wstring& text, IDWriteTextFormat* fmt,
                         float trackingDip = 0.0f, bool tabular = false);
  void ClearTextLayoutCache();

  // Brand mark & icons (cached vector geometries)
  void DrawRikkaLogo(float x, float y, float heightDip, D2D1_COLOR_F col);
  void DrawCheckmark(float cx, float cy, float sizeDip, D2D1_COLOR_F col, float strokeDip);
  void DrawInfoIcon(float cx, float cy, float rDip, D2D1_COLOR_F col);
  void DrawChevronDown(float cx, float cy, float sDip, D2D1_COLOR_F col);

 private:
  struct TextLayoutCacheEntry {
    std::wstring text;
    IDWriteTextFormat* fmt = nullptr;
    int maxWQuant = 0;
    int maxHQuant = 0;
    int trackingQuant = 0;
    int lineSpacingQuant = 0;
    DWRITE_TEXT_ALIGNMENT hAlign = DWRITE_TEXT_ALIGNMENT_LEADING;
    DWRITE_PARAGRAPH_ALIGNMENT vAlign = DWRITE_PARAGRAPH_ALIGNMENT_NEAR;
    bool tabular = false;
    bool noWrap = false;
    bool ellipsis = false;
    float measuredWidth = -1.0f;
    uint64_t lastUsed = 0;
    IDWriteTextLayout* layout = nullptr;
  };

  bool LoadEmbeddedFonts(HMODULE hModule);
  bool BuildTextFormats();
  void BuildLogoGeometry();
  IDWriteTextFormat* CreateFormat(float dipSize, DWRITE_FONT_WEIGHT weight);
  TextLayoutCacheEntry* FindOrCreateTextLayout(const std::wstring& text, IDWriteTextFormat* fmt,
                                               float maxW, float maxH,
                                               DWRITE_TEXT_ALIGNMENT hAlign,
                                               DWRITE_PARAGRAPH_ALIGNMENT vAlign,
                                               float trackingDip, bool tabular,
                                               bool noWrap, bool ellipsis,
                                               float lineSpacingDip);

  ID2D1Factory1* d2dFactory_ = nullptr;
  ID2D1DCRenderTarget* rt_ = nullptr;
  ID2D1SolidColorBrush* brush_ = nullptr;
  ID2D1StrokeStyle* roundStroke_ = nullptr;
  ID2D1GradientStopCollection* shimmerStops_ = nullptr;
  ID2D1LinearGradientBrush* shimmerBrush_ = nullptr;
  float shimmerAlpha_ = -1.0f;

  IDWriteFactory* dwFactory_ = nullptr;
  IDWriteFactory5* dwFactory5_ = nullptr;
  IDWriteInMemoryFontFileLoader* memLoader_ = nullptr;
  IDWriteFontCollection1* fontCollection_ = nullptr;
  IDWriteFontFallback* fontFallback_ = nullptr;
  IDWriteTypography* typoTabular_ = nullptr;
  bool useCustomFonts_ = false;
  std::wstring primaryFamily_ = L"Segoe UI";
  std::vector<TextLayoutCacheEntry> layoutCache_;
  uint64_t layoutCacheClock_ = 0;

  HANDLE gdiFontHandle_ = nullptr;

  ID2D1PathGeometry* logoMainBlade_ = nullptr;
  ID2D1PathGeometry* logoInnerRib_ = nullptr;
  ID2D1PathGeometry* logoRearBlade_ = nullptr;
};

}  // namespace rk
