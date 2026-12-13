#!/usr/bin/env python3
"""
Build ultra-compact TrueType (.ttf) UI font subsets from RikkaHub's bundled OFL fonts
(Inter Variable for Latin/digits + Noto Sans SC Variable for Simplified Chinese).

Produces 3 true-weight static TTF files under unified family "RikkaUI":
  - rikka_ui_400.ttf (Regular,  usWeightClass=400)
  - rikka_ui_500.ttf (Medium,   usWeightClass=500)
  - rikka_ui_600.ttf (SemiBold, usWeightClass=600)

Mixed strings like "更新 RikkaHub 2.0.0-preview-v7" render Latin/digits with Inter
and Chinese with Noto Sans SC in one unified font family — matching the main app 1:1.
"""

from __future__ import annotations

import sys
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.subset import Subsetter, Options
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.merge import Merger

SCRIPT_DIR = Path(__file__).resolve().parent
NSIS_DIR = SCRIPT_DIR.parent
REPO_ROOT = NSIS_DIR.parent.parent.parent
WEB_FONTS_DIR = REPO_ROOT / "web-ui" / "public" / "fonts"
OUT_DIR = SCRIPT_DIR / "generated"


def collect_needed_chars() -> tuple[set[int], set[int]]:
    latin: set[int] = set(range(0x20, 0x7F))
    latin.update(ord(c) for c in "·…→←—×©“”‘’•")

    cjk: set[int] = set()
    scan_files = [
        NSIS_DIR / "i18n.nsh",
        NSIS_DIR / "ui-glue.nsh",
        NSIS_DIR / "installer-hooks.nsh",
        NSIS_DIR / "installer.template.nsi",
        SCRIPT_DIR / "theme.h",
        SCRIPT_DIR / "controls.cpp",
        SCRIPT_DIR / "pages.cpp",
        SCRIPT_DIR / "payload_unpacker.cpp",
        SCRIPT_DIR / "rikkahub_ui.cpp",
    ]
    for path in scan_files:
        if not path.exists():
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for ch in text:
            cp = ord(ch)
            if cp >= 0x2E80:
                cjk.add(cp)

    extra_cjk = (
        "所需空间可用空间已完成正在安装卸载创建文件夹输出目录解压缩跳过忽略删除"
        "快捷方式卸载程序错误警告提示确定取消重试中止是无字节兆千吉版本号更新升级"
        "浏览目标位置路径目录数据配置设置启动完成继续返回上一步下一步关闭详情详细信息"
        "推荐保留清理移除修复电脑系统盘分区中文英文语言切换选择方式请稍候准备就绪"
        "应用程序文件本体对话记录本地缓存清除更低更高旧新直接桌面端"
        "（），。：；、！？「」『』《》【】—"
    )
    for ch in extra_cjk:
        cp = ord(ch)
        if cp >= 0x2E80:
            cjk.add(cp)
        else:
            latin.add(cp)

    return latin, cjk


def normalize_upm_and_metrics(font: TTFont, target_upm: int = 1000) -> None:
    """Scale glyph coordinates & metrics cleanly to target_upm so Inter (2048) & Noto (1000) merge identically."""
    cur_upm = font["head"].unitsPerEm
    if cur_upm == target_upm:
        return
    from fontTools.ttLib.scaleUpem import scale_upem
    scale_upem(font, target_upm)


def set_metadata(font: TTFont, family: str, subfam: str, weight: int) -> None:
    if "OS/2" in font:
        font["OS/2"].usWeightClass = weight
        # Clear bold/italic fsSelection bits; set REGULAR only for 400
        font["OS/2"].fsSelection &= ~(0x01 | 0x20 | 0x40)
        if weight == 400:
            font["OS/2"].fsSelection |= 0x40
    if "head" in font:
        font["head"].macStyle &= ~0x03

    ps_name = f"{family.replace(' ', '')}-{subfam.replace(' ', '')}"
    full_name = f"{family} {subfam}" if subfam != "Regular" else family
    name_map = {
        1: family,
        2: subfam,
        4: full_name,
        6: ps_name,
        16: family,
        17: subfam,
    }
    name_table = font["name"]
    # Keep Windows Unicode BMP records clean so DirectWrite maps weights accurately
    for nid, val in name_map.items():
        name_table.setName(val, nid, 3, 1, 0x0409)
    # Remove any conflicting non-matching records for those IDs
    for rec in list(name_table.names):
        if rec.nameID in name_map and not (rec.platformID == 3 and rec.platEncID == 1 and rec.langID == 0x0409):
            name_table.names.remove(rec)


def subset_static(src_path: Path, unicodes: set[int], weight: int, out_path: Path, is_inter: bool) -> bool:
    font = TTFont(str(src_path))
    cmap = font.getBestCmap() or {}
    hit = unicodes.intersection(cmap.keys())
    if not hit:
        font.close()
        return False

    # Instantiate full static font (pin wght + any secondary axes like opsz to clean UI defaults)
    if "fvar" in font:
        axis_loc = {}
        for ax in font["fvar"].axes:
            if ax.axisTag == "wght":
                axis_loc["wght"] = float(weight)
            elif ax.axisTag == "opsz":
                axis_loc["opsz"] = 14.0
            else:
                axis_loc[ax.axisTag] = float(ax.defaultValue)
        font = instantiateVariableFont(font, axis_loc, inplace=True)

    opts = Options()
    if is_inter:
        opts.layout_features = ["kern", "tnum"]
        opts.drop_tables = [
            "DSIG", "STAT", "BASE",
            "MVAR", "HVAR", "VVAR", "fvar", "gvar", "avar",
            "vhea", "vmtx", "prep", "fpgm", "cvt ",
        ]
    else:
        opts.layout_features = []
        opts.drop_tables = [
            "DSIG", "GPOS", "GSUB", "GDEF", "STAT", "BASE",
            "MVAR", "HVAR", "VVAR", "fvar", "gvar", "avar",
            "vhea", "vmtx", "prep", "fpgm", "cvt ",
        ]
    opts.hinting = False
    subsetter = Subsetter(options=opts)
    subsetter.populate(unicodes=hit)
    subsetter.subset(font)

    normalize_upm_and_metrics(font, 1000)
    font.flavor = None
    font.save(str(out_path))
    font.close()
    return True


def build_weight(weight: int, subfam: str, latin_cps: set[int], cjk_cps: set[int]) -> Path:
    inter_matches = sorted(WEB_FONTS_DIR.glob("inter-latin-wght-normal-*.woff2"))
    if not inter_matches:
        raise FileNotFoundError(f"Inter woff2 not found in {WEB_FONTS_DIR}")
    noto_slices = sorted(WEB_FONTS_DIR.glob("noto-sans-sc-*.woff2"))
    if not noto_slices:
        raise FileNotFoundError(f"Noto Sans SC woff2 not found in {WEB_FONTS_DIR}")

    parts: list[Path] = []
    inter_tmp = OUT_DIR / f"_tmp_inter_{weight}.ttf"
    if subset_static(inter_matches[0], latin_cps, weight, inter_tmp, is_inter=True):
        parts.append(inter_tmp)

    remaining = set(cjk_cps)
    for idx, sl in enumerate(noto_slices):
        if not remaining:
            break
        tmp = OUT_DIR / f"_tmp_noto_{weight}_{idx}.ttf"
        if subset_static(sl, remaining, weight, tmp, is_inter=False):
            f = TTFont(str(tmp))
            covered = set((f.getBestCmap() or {}).keys())
            f.close()
            remaining -= covered
            parts.append(tmp)

    merger = Merger()
    merged = merger.merge([str(p) for p in parts])

    # Unify vertical line metrics to clean Inter/Noto proportions
    merged["hhea"].ascent = 968
    merged["hhea"].descent = -251
    merged["hhea"].lineGap = 0
    if "OS/2" in merged:
        merged["OS/2"].sTypoAscender = 968
        merged["OS/2"].sTypoDescender = -251
        merged["OS/2"].sTypoLineGap = 0
        merged["OS/2"].usWinAscent = 968
        merged["OS/2"].usWinDescent = 251
        merged["OS/2"].fsSelection |= 0x80  # USE_TYPO_METRICS

    set_metadata(merged, "RikkaUI", subfam, weight)
    # Pin deterministic TTF timestamps so repeated builds with identical glyphs produce
    # byte-identical output and never dirty git status.
    if "head" in merged:
        merged["head"].created = 3786825600   # 2024-01-01T00:00:00Z (Mac epoch)
        merged["head"].modified = 3786825600
    merged.recalcTimestamp = False
    out_path = OUT_DIR / f"rikka_ui_{weight}.ttf"
    merged.save(str(out_path))
    merged.close()

    for p in parts:
        p.unlink(missing_ok=True)
    return out_path


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    latin_cps, cjk_cps = collect_needed_chars()
    weights = [(400, "Regular"), (500, "Medium"), (600, "SemiBold")]
    total_bytes = 0
    for w, name in weights:
        out = build_weight(w, name, latin_cps, cjk_cps)
        sz = out.stat().st_size
        total_bytes += sz
        print(f"  {out.name}: {sz:,} B ({name}, wght={w})")
    print(f"Total subset fonts: {total_bytes:,} B ({len(latin_cps)} Latin + {len(cjk_cps)} CJK glyphs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
