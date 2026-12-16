// assets/icons.ts — AI 品牌图标服务(在盘品牌矢量图标 + 包豪斯全出血角色兜底 SVG)

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { executableDir, rootDir } from "../foundation/paths";
import { mime } from "../api/request";
import { type AIIconRole, iconForName } from "./icon-rules";

export { type AIIconRole, iconForName } from "./icon-rules";

export function fallbackRoleSvg(role: AIIconRole = "model"): string {
  const paper1 = "#F3F0E8";
  const paper2 = "#E7E2D6";
  const ink = "#1C1F1D";
  const accent = "#295941";
  const rim = "rgba(27,35,31,0.11)";

  if (role === "provider") {
    // 几何云 A: 双色暖纸底 + 右上信号太阳圆 + 底部全出血深墨双拱几何云
    return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 48 48" fill="none"><defs><clipPath id="rk-prv-c"><circle cx="24" cy="24" r="24"/></clipPath></defs><g clip-path="url(#rk-prv-c)"><rect width="24" height="48" fill="${paper1}"/><rect x="24" width="24" height="48" fill="${paper2}"/><circle cx="34.5" cy="14.8" r="5.4" fill="${accent}"/><circle cx="18.2" cy="34" r="13.8" fill="${ink}"/><circle cx="32.5" cy="36.8" r="11.2" fill="${ink}"/><rect x="0" y="34" width="48" height="15" fill="${ink}"/></g><circle cx="24" cy="24" r="23.625" stroke="${rim}" stroke-width="0.75"/></svg>`;
  }

  if (role === "search") {
    // 星轨 C · 一笔掠影: 统一暖纸底 + 左下全出血深墨星球 + 横掠球面的单道锥度星轨
    return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 48 48" fill="none"><defs><clipPath id="rk-sch-c"><circle cx="24" cy="24" r="24"/></clipPath><mask id="rk-sch-m"><rect width="48" height="48" fill="white"/><path d="M-2 36.2 Q23.5 31.2 49 14.5 Q25.5 36.2 -2 40.5 Z" fill="black" stroke="black" stroke-width="3.2"/></mask></defs><g clip-path="url(#rk-sch-c)"><rect width="48" height="48" fill="${paper1}"/><circle cx="21" cy="33.5" r="16.5" fill="${ink}" mask="url(#rk-sch-m)"/><path d="M-2 36.5 Q23.5 31.5 49 14.8 L49 18.2 Q25 35.8 -2 40.2 Z" fill="${accent}"/></g><circle cx="24" cy="24" r="23.625" stroke="${rim}" stroke-width="0.75"/></svg>`;
  }

  // 模型默认: 棱镜 C · 一线流光 (统一暖纸底 + 左侧微透入射窄束 + 底部全出血深墨棱镜 + 右侧平行折射束)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 48 48" fill="none"><defs><clipPath id="rk-mdl-c"><circle cx="24" cy="24" r="24"/></clipPath></defs><g clip-path="url(#rk-mdl-c)"><rect width="48" height="48" fill="${paper1}"/><path d="M-1 31.5 L15.5 26.5 L15.5 29.3 L-1 34.3 Z" fill="${ink}" fill-opacity="0.38"/><path d="M29.2 23.2 L49 16.2 L49 22.8 L32.2 29.2 Z" fill="${accent}"/><path d="M6 49 L23.5 14.5 L41 49 Z" fill="${ink}"/></g><circle cx="24" cy="24" r="23.625" stroke="${rim}" stroke-width="0.75"/></svg>`;
}

export function resolveBundledIconPath(iconFile: string): string | null {
  const candidates = [
    resolve(executableDir, "icons", iconFile),
    resolve(rootDir, "icons", iconFile),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export async function serveAIIcon(name: string, role: AIIconRole = "model") {
  const iconName = iconForName(name);
  if (iconName) {
    const target = resolveBundledIconPath(iconName);
    if (target) {
      return new Response(Bun.file(target), {
        headers: { "Content-Type": mime(target), "Cache-Control": "public, max-age=86400" },
      });
    }
  }
  return new Response(fallbackRoleSvg(role), {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" },
  });
}
