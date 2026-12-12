import * as React from "react";
import { Check, ChevronDown, Copy, RefreshCw, Settings2, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { SettingsLink } from "~/components/settings/settings-link";
import { Collapse } from "~/components/ui/collapse";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import { IconSwap } from "~/components/ui/motion";
import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";
import type { UIMessageAnnotation } from "~/types";

// 域1-3/13-3(对齐 Android ErrorCard):模型调用失败的呈现唯一入口。错误详情只来自
// model_call_error 注解的 message 字段(正文零污染),卡片持久挂在失败消息下方——
// 桌面端不照抄 APP 的 5 秒浮动卡,但信息要素等价:标题 + 完整错误 + 复制 + 设置跳转。

/** 错误详情超过该长度时折叠为预览,点击展开全文。 */
const ERROR_PREVIEW_LENGTH = 200;

export function ModelCallErrorCard({
  annotations,
  settingsSearch,
  onRetry,
}: {
  annotations: UIMessageAnnotation[] | undefined;
  /** 设置深链查询串(定位到出错模型所属的供应商)。 */
  settingsSearch: string;
  /** 最常见的下一步就是重试(限流、断网);只在最后一条消息上提供。 */
  onRetry?: () => void;
}) {
  const { t } = useTranslation("message");
  const errorMessage =
    (annotations ?? []).find((annotation) => annotation.type === "model_call_error")?.message ??
    null;
  const [expanded, setExpanded] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<number | null>(null);

  React.useEffect(
    () => () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  if (!errorMessage) return null;

  const collapsible = errorMessage.length > ERROR_PREVIEW_LENGTH;
  const previewText = collapsible ? errorMessage.slice(0, ERROR_PREVIEW_LENGTH) : errorMessage;
  const overflowText = collapsible ? errorMessage.slice(ERROR_PREVIEW_LENGTH) : "";

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(errorMessage);
      setCopied(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    } catch {
      toast.error(t("chat_message.copy_failed"));
    }
  };

  return (
    <div className="rikkahub-animate-fade-in-up mx-1 max-w-2xl rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-destructive">
      <div className="flex items-center gap-2">
        <TriangleAlert className="size-4 shrink-0" />
        <span className="text-sm font-medium">{t("chat_message.generation_failed")}</span>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-5 text-destructive/90">
        {previewText}
        {collapsible && !expanded ? "…" : null}
      </p>
      {collapsible ? (
        <>
          <Collapse open={expanded}>
            <p className="whitespace-pre-wrap break-words text-xs leading-5 text-destructive/90">
              {overflowText}
            </p>
          </Collapse>
          <button
            className="mt-1 inline-flex items-center gap-1 text-xs text-destructive/80 underline-offset-2 transition-colors hover:text-destructive hover:underline active:opacity-70 active:duration-0"
            type="button"
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform ease-(--ds-ease-soft)",
                expanded
                  ? "rotate-180 duration-(--ds-duration-base)"
                  : "duration-(--ds-duration-fast)",
              )}
            />
            {expanded ? t("chat_message.collapse_error") : t("chat_message.expand_error")}
          </button>
        </>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {onRetry ? (
          <button
            className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-card/60 px-2 py-1 text-xs transition-[color,background-color,opacity] hover:bg-accent active:opacity-70 active:duration-0"
            type="button"
            onClick={onRetry}
          >
            <RefreshCw className="size-3" />
            {t("chat_message.retry")}
          </button>
        ) : null}
        <button
          className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-card/60 px-2 py-1 text-xs transition-[color,background-color,opacity] hover:bg-accent active:opacity-70 active:duration-0"
          type="button"
          onClick={() => void handleCopy()}
        >
          <IconSwap activeKey={copied ? "done" : "idle"}>
            {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
          </IconSwap>
          {copied ? t("chat_message.copied") : t("chat_message.copy_error")}
        </button>
        <SettingsLink
          className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-card/60 px-2 py-1 text-xs transition-[color,background-color,opacity] hover:bg-accent active:opacity-70 active:duration-0"
          search={settingsSearch}
        >
          <Settings2 className="size-3" />
          {t("chat_message.open_model_settings")}
        </SettingsLink>
      </div>
    </div>
  );
}
