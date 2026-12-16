import {
  aspectRatioNumericValue,
  normalizeImageAspectRatio,
  type ImageAspectRatio,
} from "@server/media/image-capabilities";
import { cn } from "~/lib/utils";

/**
 * 按真实宽高比等比缩放的 16×16 几何线框徽标（auto 采用虚线自由画框）。
 */
export function AspectRatioGlyph({
  ratio,
  className,
}: {
  ratio?: string | ImageAspectRatio;
  className?: string;
}) {
  const normalized = normalizeImageAspectRatio(ratio);
  const isAuto = normalized === "auto";
  const numeric = aspectRatioNumericValue(normalized);
  const maxSpan = 13.5;

  let rectW = maxSpan;
  let rectH = maxSpan;
  if (numeric > 1) {
    rectH = Math.max(6, maxSpan / numeric);
  } else if (numeric < 1) {
    rectW = Math.max(6, maxSpan * numeric);
  }
  const x = (18 - rectW) / 2;
  const y = (18 - rectH) / 2;

  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", className)}
    >
      <rect
        x={x.toFixed(2)}
        y={y.toFixed(2)}
        width={rectW.toFixed(2)}
        height={rectH.toFixed(2)}
        rx="2.1"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeDasharray={isAuto ? "2.2 1.8" : undefined}
      />
    </svg>
  );
}
