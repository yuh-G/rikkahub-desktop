import type { ComponentPropsWithRef } from "react";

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
      <path
        fillOpacity={0.48}
        d="M 144 418 C 162 356, 200 302, 246 254 C 266 232, 270 210, 252 184 C 222 142, 184 108, 152 90 C 142 84, 148 70, 164 74 C 214 88, 270 132, 304 188 C 320 214, 314 246, 286 276 C 240 324, 202 368, 178 418 Z"
      />
      <path d="M 102 122 C 94 106, 108 92, 128 98 C 188 118, 252 166, 298 216 C 354 220, 400 248, 410 288 C 418 322, 392 350, 346 352 C 326 353, 322 362, 332 384 C 338 398, 342 410, 338 418 L 302 418 C 296 386, 288 352, 298 332 C 306 316, 326 314, 348 312 C 368 310, 376 298, 370 282 C 360 258, 324 242, 274 240 C 216 198, 146 156, 102 122 Z" />
    </svg>
  );
}
