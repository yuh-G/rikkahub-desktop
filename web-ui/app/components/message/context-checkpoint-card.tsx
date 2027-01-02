// components/message/context-checkpoint-card.tsx — 上下文压缩检查点折叠分割卡（对齐 Android ChatMessageContextCheckpoint）
//
// 语义：
//   - 分割线上方的历史消息与图片原样保留供用户翻阅，但发给大模型时由本检查点的摘要代替；
//   - 默认折叠为单行居中分割胶囊，点击平滑展开查看 Markdown 摘要；
//   - 支持卡片内原地编辑摘要（不截断后续对话、不产生多余分支）、从检查点分叉新会话、
//     以及删除检查点一键恢复上方完整历史上下文。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, GitFork, Package, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import Markdown from "~/components/markdown/markdown";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import type { MessageDto } from "~/types";

export interface ContextCheckpointCardProps {
  conversationId?: string;
  message: MessageDto;
  hasEarlierMessages?: boolean;
  loading?: boolean;
  selecting?: boolean;
  onDelete?: (messageId: string) => void | Promise<void>;
  onForkFromCheckpoint?: () => void | Promise<void>;
}

function extractCheckpointText(message: MessageDto): string {
  return message.parts
    .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

export const ContextCheckpointCard = React.memo(function ContextCheckpointCard({
  conversationId,
  message,
  hasEarlierMessages = true,
  loading = false,
  selecting = false,
  onDelete,
  onForkFromCheckpoint,
}: ContextCheckpointCardProps) {
  const { t } = useTranslation("message");
  const [expanded, setExpanded] = React.useState(false);
  const [editing, setEditing] = React.useState(false);
  const summaryText = React.useMemo(() => extractCheckpointText(message), [message]);
  const [draftText, setDraftText] = React.useState(summaryText);
  const [saving, setSaving] = React.useState(false);
  const [busyAction, setBusyAction] = React.useState(false);

  React.useEffect(() => {
    if (!editing) {
      setDraftText(summaryText);
    }
  }, [editing, summaryText]);

  const handleSaveInline = async () => {
    const trimmed = draftText.trim();
    if (!trimmed || !conversationId) return;
    setSaving(true);
    try {
      await api.post(`conversations/${conversationId}/messages/${message.id}/edit`, {
        parts: [{ type: "text", text: trimmed }],
      });
      setEditing(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("chat_message.action_failed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete) return;
    const confirmed = await confirmDialog({
      title: hasEarlierMessages
        ? t("checkpoint.delete_confirm_restore")
        : t("chat_message.delete_confirm"),
      danger: true,
      action: "delete",
    });
    if (!confirmed) return;
    setBusyAction(true);
    try {
      await onDelete(message.id);
    } catch {
      toast.error(t("chat_message.action_failed"));
    } finally {
      setBusyAction(false);
    }
  };

  const handleFork = async () => {
    if (!onForkFromCheckpoint) return;
    setBusyAction(true);
    try {
      await onForkFromCheckpoint();
    } catch {
      toast.error(t("chat_message.action_failed"));
    } finally {
      setBusyAction(false);
    }
  };

  const actionDisabled = loading || saving || busyAction || selecting;

  return (
    <div
      className="flex w-full flex-col gap-2 py-1"
      data-message-role="checkpoint"
      onClick={selecting ? (e) => e.stopPropagation() : undefined}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="group/cp flex w-full items-center gap-3 py-1.5 text-left focus-visible:outline-none"
      >
        <span className="h-px flex-1 bg-[var(--ds-divider)] transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-soft)" />
        <span className="inline-flex items-center gap-1.5 rounded-[var(--ds-radius-pill)] bg-[var(--ds-on-surface)] px-3 py-1 text-xs font-medium text-[var(--ds-text-secondary)] transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-soft) group-hover/cp:bg-[var(--ds-on-surface-hover,var(--ds-on-surface))] group-hover/cp:text-[var(--ds-text-primary)] group-focus-visible/cp:ring-2 group-focus-visible/cp:ring-ring/50">
          <Package className="size-3.5 shrink-0 opacity-80" />
          <span className="select-none">{t("checkpoint.title")}</span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 opacity-75 transition-transform duration-(--ds-duration-base) ease-(--ds-ease-soft)",
              expanded && "rotate-180",
            )}
          />
        </span>
        <span className="h-px flex-1 bg-[var(--ds-divider)] transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-soft)" />
      </button>

      <Collapse open={expanded}>
        <div className="rounded-2xl bg-[var(--ds-surface-elevated)] px-4 py-3 shadow-[var(--ds-elevation-100)]">
          {hasEarlierMessages ? (
            <p className="mb-2.5 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {t("checkpoint.earlier_hint")}
            </p>
          ) : null}

          {editing ? (
            <div className="space-y-2.5">
              <Textarea
                value={draftText}
                onChange={(event) => setDraftText(event.target.value)}
                rows={6}
                disabled={saving}
                className="min-h-28 resize-y text-sm leading-relaxed"
              />
              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setDraftText(summaryText);
                    setEditing(false);
                  }}
                >
                  {t("checkpoint.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={saving || draftText.trim().length === 0}
                  onClick={() => void handleSaveInline()}
                >
                  {t("checkpoint.save")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="text-sm leading-[1.7]">
                <Markdown content={summaryText} className="message-markdown" />
              </div>

              {!selecting ? (
                <div className="mt-3 flex flex-wrap items-center justify-end gap-1 border-t border-[var(--ds-divider)] pt-2">
                  {conversationId ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={actionDisabled}
                      onClick={() => setEditing(true)}
                    >
                      <Pencil className="mr-1 size-3.5" />
                      {t("chat_message.edit")}
                    </Button>
                  ) : null}
                  {onForkFromCheckpoint ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={actionDisabled}
                      onClick={() => void handleFork()}
                    >
                      <GitFork className="mr-1 size-3.5" />
                      {t("chat_message.create_fork_from_checkpoint")}
                    </Button>
                  ) : null}
                  {onDelete ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={actionDisabled}
                      className="text-[var(--ds-danger)] hover:text-[var(--ds-danger)]"
                      onClick={() => void handleDelete()}
                    >
                      <Trash2 className="mr-1 size-3.5" />
                      {t("chat_message.delete")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </Collapse>
    </div>
  );
});
