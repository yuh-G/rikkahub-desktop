import { useId, type ComponentPropsWithRef } from "react";

// N2 双翼交织锋刃几何路径单一真源(严格同源于 brand-assets/N2-duo-blade-swoop/{app-icon,monochrome-glyph}.svg)。
const N2_SQUIRCLE_PATH =
  "M 196.48 28 L 315.52 28 C 375.73 28, 405.83 28, 428.66 40.09 C 447.09 49.84, 462.16 64.91, 471.91 83.34 C 484 106.17, 484 136.27, 484 196.48 L 484 315.52 C 484 375.73, 484 405.83, 471.91 428.66 C 462.16 447.09, 447.09 462.16, 428.66 471.91 C 405.83 484, 375.73 484, 315.52 484 L 196.48 484 C 136.27 484, 106.17 484, 83.34 471.91 C 64.91 462.16, 49.84 447.09, 40.09 428.66 C 28 405.83, 28 375.73, 28 315.52 L 28 196.48 C 28 136.27, 28 106.17, 40.09 83.34 C 49.84 64.91, 64.91 49.84, 83.34 40.09 C 106.17 28, 136.27 28, 196.48 28 Z";

const N2_BLADE_SECONDARY_PATH =
  "M 144 418 C 162 356, 200 302, 246 254 C 266 232, 270 210, 252 184 C 222 142, 184 108, 152 90 C 142 84, 148 70, 164 74 C 214 88, 270 132, 304 188 C 320 214, 314 246, 286 276 C 240 324, 202 368, 178 418 Z";

const N2_BLADE_PRIMARY_PATH =
  "M 102 122 C 94 106, 108 92, 128 98 C 188 118, 252 166, 298 216 C 354 220, 400 248, 410 288 C 418 322, 392 350, 346 352 C 326 353, 322 362, 332 384 C 338 398, 342 410, 338 418 L 302 418 C 296 386, 288 352, 298 332 C 306 316, 326 314, 348 312 C 368 310, 376 298, 370 282 C 360 258, 324 242, 274 240 C 216 198, 146 156, 102 122 Z";

export default function Logo(props: ComponentPropsWithRef<"svg">) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="76 66 360 360"
      width="256"
      height="256"
      fill="currentColor"
      {...props}
    >
      <path fillOpacity={0.48} d={N2_BLADE_SECONDARY_PATH} />
      <path d={N2_BLADE_PRIMARY_PATH} />
    </svg>
  );
}

/**
 * 全彩矢量产品主图标(含黑曜雾钛圆角底板与赤陶/暖瓷双翼锋刃)。
 * 应用内界面(设置 → 关于、链接内联站点图标、消息导出头图)统一直接渲染原生矢量 SVG:
 *   1. 在 Linux WebKitGTK / Windows WebView2 / 任意 HiDPI 分数缩放与页面放大下保持无限分辨率曲线抗锯齿,
 *      彻底消除 512→96 非整数倍位图降采样与 CSS filter 离屏栅格化带来的边缘阶梯锯齿;
 *   2. 随 Vite 内容哈希 JS bundle 原子更新,永不受无哈希静态图片 HTTP 磁盘缓存污染。
 */
export function AppBrandIcon(props: ComponentPropsWithRef<"svg">) {
  const rawId = useId();
  const gradientId = `rkn2-bg-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      fill="none"
      {...props}
    >
      <defs>
        <linearGradient
          id={gradientId}
          x1="100"
          y1="28"
          x2="412"
          y2="484"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#212725" />
          <stop offset="1" stopColor="#101312" />
        </linearGradient>
      </defs>
      <path d={N2_SQUIRCLE_PATH} fill={`url(#${gradientId})`} />
      <path d={N2_BLADE_SECONDARY_PATH} fill="#D97757" />
      <path d={N2_BLADE_PRIMARY_PATH} fill="#FFFDF9" />
    </svg>
  );
}
