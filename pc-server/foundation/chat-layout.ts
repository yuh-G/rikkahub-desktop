// foundation/chat-layout.ts — 对话主列宽度与宽布局左右边距的纯计算与校验单源。
//
// 纪律:零 I/O、零 bun:/node: 依赖(web-ui 经 @server/foundation/chat-layout 直接运行时引用,
// 受 web-ui/app/tests/conventions-guard.test.ts 传递闭包门禁保护)。

/** 默认模式(舒适阅读)下对话主列最大宽度:48rem(= tailwind max-w-3xl,16px 根字号下 768px)。 */
export const DEFAULT_CHAT_COLUMN_MAX_REM = 48;

/** MessageRow / ChatInput 等主列容器两侧内边距之和:px-4 = 16px * 2 = 32px。 */
export const CHAT_COLUMN_INLINE_PADDING_PX = 32;

/** 右侧轮次快速跳转轨(ConversationQuickJump -right-5 = 20px + 6px 滚动条余量)所需的最小单侧外边距。 */
export const QUICK_JUMP_MIN_OUTER_GUTTER_PX = 28;

/** 宽布局模式默认单侧左右边距(占会话窗格宽度的百分比:两侧各 8%,主列占 84%,窄窗自动以 48rem 兜底)。 */
export const DEFAULT_WIDE_LAYOUT_MARGIN = "8%";

/** 开发调参接口允许的最大像素单侧边距(px)。 */
export const MAX_WIDE_LAYOUT_MARGIN_PX = 600;

/** 开发调参接口允许的最大百分比单侧边距(%)。 */
export const MAX_WIDE_LAYOUT_MARGIN_PERCENT = 35;

export type ParsedWideLayoutMargin =
  | { readonly unit: "px"; readonly value: number; readonly css: string }
  | { readonly unit: "percent"; readonly value: number; readonly css: string };

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 解析并校验宽布局单侧水平边距:
 * - 数字 `0..600` 或字符串 `"120"` / `"120px"` → `{ unit: "px", value, css: "120px" }`
 * - 百分比字符串 `"0%".."35%"` → `{ unit: "percent", value, css: "8%" }`
 * 非法输入返回 `null`(供开发接口返回 400 或持久化加载回退默认值)。
 */
export function parseWideLayoutMargin(input: unknown): ParsedWideLayoutMargin | null {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0 || input > MAX_WIDE_LAYOUT_MARGIN_PX) {
      return null;
    }
    const value = roundTwoDecimals(input);
    return { unit: "px", value, css: `${value}px` };
  }

  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const percentMatch = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
  if (percentMatch) {
    const raw = Number(percentMatch[1]);
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_WIDE_LAYOUT_MARGIN_PERCENT) {
      return null;
    }
    const value = roundTwoDecimals(raw);
    return { unit: "percent", value, css: `${value}%` };
  }

  const pxMatch = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(trimmed);
  if (pxMatch) {
    const raw = Number(pxMatch[1]);
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_WIDE_LAYOUT_MARGIN_PX) {
      return null;
    }
    const value = roundTwoDecimals(raw);
    return { unit: "px", value, css: `${value}px` };
  }

  return null;
}

/** 规范化为合法 CSS 边距串;缺省或非法时回退 `DEFAULT_WIDE_LAYOUT_MARGIN`。 */
export function normalizeWideLayoutMarginOrDefault(input: unknown): string {
  return parseWideLayoutMargin(input)?.css ?? DEFAULT_WIDE_LAYOUT_MARGIN;
}

/**
 * 生成写入 `--rk-chat-max-width` 的 CSS `max-width` 表达式:
 * - 关闭宽布局: `"48rem"`
 * - 开启宽布局: `"max(48rem, calc(100% - <2*margin>))"`(以 `48rem` 托底,保证窄窗或双栏分屏下绝不比默认模式更窄)。
 */
export function resolveChatColumnCssMaxWidth(
  wideLayout: boolean | undefined,
  wideLayoutMargin?: unknown,
): string {
  if (!wideLayout) return `${DEFAULT_CHAT_COLUMN_MAX_REM}rem`;
  const parsed =
    parseWideLayoutMargin(wideLayoutMargin) ??
    parseWideLayoutMargin(DEFAULT_WIDE_LAYOUT_MARGIN)!;
  if (parsed.value <= 0) return "100%";
  const totalHorizontalMargin = roundTwoDecimals(parsed.value * 2);
  const unitSuffix = parsed.unit === "percent" ? "%" : "px";
  return `max(${DEFAULT_CHAT_COLUMN_MAX_REM}rem, calc(100% - ${totalHorizontalMargin}${unitSuffix}))`;
}

export interface ChatColumnWidthOptions {
  readonly wideLayout?: boolean;
  readonly wideLayoutMargin?: unknown;
  readonly rootFontSizePx?: number;
}

/**
 * 计算给定容器像素宽度下 `.rk-chat-column` 的实际盒宽(含两侧 `px-4`),
 * 与上方 CSS `min(100%, resolveChatColumnCssMaxWidth(...))` 严格同构,供虚拟列表高度估算与分桶共享。
 */
export function resolveChatColumnBoxWidthPx(
  containerWidthPx: number,
  options?: ChatColumnWidthOptions,
): number {
  const rootFontPx =
    options?.rootFontSizePx && Number.isFinite(options.rootFontSizePx) && options.rootFontSizePx > 0
      ? options.rootFontSizePx
      : 16;
  const baseMaxPx = DEFAULT_CHAT_COLUMN_MAX_REM * rootFontPx;
  if (!(containerWidthPx > 0)) return baseMaxPx;
  if (!options?.wideLayout) {
    return Math.min(containerWidthPx, baseMaxPx);
  }
  const parsed =
    parseWideLayoutMargin(options.wideLayoutMargin) ??
    parseWideLayoutMargin(DEFAULT_WIDE_LAYOUT_MARGIN)!;
  const sideMarginPx =
    parsed.unit === "px" ? parsed.value : (containerWidthPx * parsed.value) / 100;
  const wideMaxPx = Math.max(baseMaxPx, containerWidthPx - 2 * sideMarginPx);
  return Math.min(containerWidthPx, wideMaxPx);
}

/** 计算给定容器像素宽度下主列单侧剩余外边距(供右侧快速跳转轨安全让位判定)。 */
export function resolveChatColumnOuterGutterPx(
  containerWidthPx: number,
  options?: ChatColumnWidthOptions,
): number {
  if (!(containerWidthPx > 0)) return 0;
  const boxWidth = resolveChatColumnBoxWidthPx(containerWidthPx, options);
  return Math.max(0, (containerWidthPx - boxWidth) / 2);
}
