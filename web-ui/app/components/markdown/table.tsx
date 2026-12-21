// markdown/table.tsx — 表格覆盖组件(issue #58 治本)
//
// Streamdown 内置表格的复制走 navigator.clipboard.write(text/plain + text/html 富表格),
// 非安全上下文(Docker 裸 IP http://<host>:8080)该 API 是 undefined,复制按钮点了没反应、
// success 态永久卡住;其 toolbar 绝对定位在表格无 <pre> 包裹时漂移(「按钮文字错位」)。
// 这里整体覆盖 components.table(内置 toolbar 随之一并不渲染),复制改走 copyTextToClipboard
// (自动回退 execCommand),粘贴形态取纯文本 TSV——Excel/Sheets/聊天框直接成表,且在非安全
// 上下文也能复制。thead/tbody/tr/th/td 不覆盖,沿用 markdown.css 的元素选择器样式。
//
// 从渲染后的 DOM 提文本(而非原始 markdown):DOM 是 markdown 解析/消毒/rehype 后的唯一真值,
// 流式中的残缺表格也按当前所见复制,无需重解析。

import * as React from "react";
import { Check, Copy, Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import { IconSwap } from "~/components/ui/motion";
import { useClickActivatedScroll } from "~/hooks/use-click-activated-scroll";
import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";

/** 提取表格二维单元格矩阵(压平单元格内连续空白)。 */
function extractTableMatrix(table: HTMLTableElement): string[][] {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll("tr"))) {
    const cells = Array.from(tr.querySelectorAll("th, td")).map((cell) =>
      (cell.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

/** 把 <table> 元素序列化成 TSV(单元格 \t 连、行 \n 连)。 */
export function tableToTsv(table: HTMLTableElement): string {
  return extractTableMatrix(table)
    .map((cells) => cells.join("\t"))
    .join("\n");
}

/** 把二维单元格矩阵或 <table> 序列化成 RFC-4180 CSV(含引号转义)。 */
export function matrixToCsv(matrix: string[][]): string {
  return matrix
    .map((cells) =>
      cells
        .map((cell) =>
          /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell,
        )
        .join(","),
    )
    .join("\r\n");
}

export function tableToCsv(table: HTMLTableElement): string {
  return matrixToCsv(extractTableMatrix(table));
}

type MarkdownTableProps = React.ComponentProps<"table">;

const MarkdownTableCopyButton = React.memo(function MarkdownTableCopyButton({
  tableRef,
}: {
  tableRef: React.RefObject<HTMLTableElement | null>;
}) {
  const { t } = useTranslation("markdown");
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleCopy = React.useCallback(async () => {
    const table = tableRef.current;
    if (!table || isCopied) return;
    try {
      await copyTextToClipboard(tableToTsv(table));
      setIsCopied(true);
      timeoutRef.current = window.setTimeout(() => setIsCopied(false), COPY_FEEDBACK_MS);
    } catch {
      toast.error(t("code_block.clipboard_not_available"));
    }
  }, [isCopied, t, tableRef]);

  React.useEffect(() => () => window.clearTimeout(timeoutRef.current), []);

  return (
    <Button
      aria-label={t("table.copy")}
      title={t("table.copy")}
      className="code-block-icon-button"
      onClick={handleCopy}
      size="icon-xs"
      type="button"
      variant="ghost"
    >
      <IconSwap activeKey={isCopied ? "done" : "idle"}>
        {isCopied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </IconSwap>
    </Button>
  );
});

const MarkdownTableDownloadCsvButton = React.memo(function MarkdownTableDownloadCsvButton({
  tableRef,
}: {
  tableRef: React.RefObject<HTMLTableElement | null>;
}) {
  const { t } = useTranslation("markdown");

  const handleDownload = React.useCallback(() => {
    const table = tableRef.current;
    if (!table || typeof document === "undefined") return;
    const csv = `\uFEFF${tableToCsv(table)}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `table-${Date.now()}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [tableRef]);

  return (
    <Button
      aria-label={t("table.download_csv")}
      title={t("table.download_csv")}
      className="code-block-icon-button"
      onClick={handleDownload}
      size="icon-xs"
      type="button"
      variant="ghost"
    >
      <Download className="size-3.5" />
    </Button>
  );
});

export const MarkdownTable = React.memo(function MarkdownTable({
  children,
  className,
  ...props
}: MarkdownTableProps) {
  const tableRef = React.useRef<HTMLTableElement | null>(null);
  const { scrollActive, containerProps, bodyActivateProps } = useClickActivatedScroll();

  return (
    <div {...containerProps} className="rk-markdown-table-wrap group/table relative my-4">
      <div
        data-scroll-gate-ignore="true"
        data-export-ignore="true"
        className="pointer-events-none absolute top-1 right-1 z-10 flex items-center gap-0.5 rounded-full bg-[var(--ds-surface-elevated)]/95 p-0.5 opacity-0 shadow-[var(--ds-elevation-100)] backdrop-blur-xs transition-opacity duration-(--ds-duration-fast) group-focus-within/table:pointer-events-auto group-focus-within/table:opacity-100 group-hover/table:pointer-events-auto group-hover/table:opacity-100"
      >
        <MarkdownTableCopyButton tableRef={tableRef} />
        <MarkdownTableDownloadCsvButton tableRef={tableRef} />
      </div>
      <div
        {...bodyActivateProps}
        className={cn(
          "max-h-[420px] w-full max-w-full [scrollbar-gutter:stable] [contain:content]",
          scrollActive ? "styled-scrollbar overflow-auto overscroll-contain" : "overflow-hidden",
        )}
      >
        <table ref={tableRef} className={cn("!my-0", className)} {...props}>
          {children}
        </table>
      </div>
    </div>
  );
});
