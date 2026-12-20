import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMemoryStore, useSettingsStore } from "~/stores";
import { cn } from "~/lib/utils";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "~/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import { PresenceSurface } from "~/components/ui/motion";
import { useStableDialogData } from "~/lib/motion";
import { Brain, Globe, Bot, X, Check, Loader2 } from "lucide-react";
import { Textarea } from "~/components/ui/textarea";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { toast } from "sonner";

/** 待确认记忆徽章 + 确认弹窗。挂载在输入框卡片右上角(/api/events 通道 memory 事件推送的 snapshot)。
 *
 *  交互模型:
 *  - 单条待确认时隐藏批量栏与复选框(不为 1 条记忆堆 6 个按钮),直接编辑与确认
 *  - 多条待确认时展示批量操作区 + 每条复选框;批量与单条均提交用户修改过的草稿 content(不静默丢编辑)
 *  - 处理完最后一条时平滑关闭 Dialog(保留快照直到退场动画播完),不直接卸载截断动效 */
export const MemoryBadge = React.memo(function MemoryBadge() {
  const { t } = useTranslation("message");
  const snapshot = useMemoryStore((s) => s.snapshot);
  const assistants = useSettingsStore((s) => s.settings?.assistants) ?? [];

  const [isOpen, setIsOpen] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const livePending = snapshot?.pending ?? [];
  const hasPending = Boolean(snapshot && snapshot.pendingCount > 0);
  // 弹窗关闭期间保留最后一份非空列表,避免处理完最后一条时 Dialog 退场动画被直接截断闪白。
  const dialogPending = useStableDialogData(livePending.length > 0 ? livePending : null) ?? [];

  // pending 列表变化时清理已不存在的 selected / drafts;最后一条处理完自动关弹窗。
  React.useEffect(() => {
    if (!snapshot) return;
    if (snapshot.pendingCount === 0 && isOpen) {
      setIsOpen(false);
    }
    const ids = new Set(snapshot.pending.map((p) => p.pendingId));
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (ids.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setDrafts((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, string> = {};
      for (const id of keys) {
        if (ids.has(id)) next[id] = prev[id]!;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [snapshot, isOpen]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const showBatch = dialogPending.length > 1;
  const allSelected = livePending.length > 0 && selected.size === livePending.length;
  const selectAll = () => setSelected(new Set(livePending.map((p) => p.pendingId)));
  const clearSelection = () => setSelected(new Set());

  const assistantExists = (assistantId: string) => assistants.some((a) => a.id === assistantId);

  const handleSave = async (
    pendingId: string,
    action: "global" | "assistant" | "discard",
    fallbackContent: string,
  ) => {
    if (action === "discard" && !(await confirmDialog({ title: t("memory.discard_confirm", { n: 1 }), danger: true, action: "discard" }))) return;
    setSaving(pendingId);
    const content = drafts[pendingId] ?? fallbackContent;
    try {
      await api.post(`memory/pending/${encodeURIComponent(pendingId)}`, { action, content });
      toast.success(t("memory.save_success"));
      setSelected((prev) => {
        if (!prev.has(pendingId)) return prev;
        const next = new Set(prev);
        next.delete(pendingId);
        return next;
      });
    } catch (e) {
      console.error("[MemoryBadge] Save failed:", e);
      toast.error(t("memory.save_failed"));
    } finally {
      setSaving(null);
    }
  };

  const handleBatchSave = async (action: "global" | "assistant" | "discard") => {
    if (selected.size === 0) return;
    if (action === "discard" && !(await confirmDialog({ title: t("memory.discard_confirm", { n: selected.size }), danger: true, action: "discard" }))) return;
    setSaving("batch");
    try {
      const items = livePending
        .filter((p) => selected.has(p.pendingId))
        .map((p) => ({ pendingId: p.pendingId, action, content: drafts[p.pendingId] ?? p.content }));
      await api.post("memory/pending/batch", { items });
      toast.success(t("memory.batch_success"));
      setSelected(new Set());
      setIsOpen(false);
    } catch (e) {
      console.error("[MemoryBadge] Batch save failed:", e);
      toast.error(t("memory.batch_failed"));
    } finally {
      setSaving(null);
    }
  };

  const batchDisabled = selected.size === 0 || saving === "batch";
  const renderBatchButton = (
    action: "global" | "assistant" | "discard",
    Icon: typeof Globe,
    label: string,
    variant: "secondary" | "ghost",
  ) => (
    <Button
      variant={variant}
      size="sm"
      className="flex-1"
      disabled={batchDisabled}
      onClick={() => handleBatchSave(action)}
    >
      {saving === "batch" ? (
        <Loader2 className="h-4 w-4 mr-1 animate-spin" />
      ) : (
        <Icon className="h-4 w-4 mr-1" />
      )}
      {label}
    </Button>
  );

  const stablePendingCount =
    useStableDialogData(snapshot && snapshot.pendingCount > 0 ? snapshot.pendingCount : null) ?? 0;

  return (
    <>
      <PresenceSurface show={hasPending} preset="scale">
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge
              variant="default"
              className="h-6 cursor-pointer items-center gap-1 rounded-full border-0 bg-[var(--ds-action-primary)] px-2.5 text-xs font-medium text-[var(--ds-action-primary-text)] shadow-[var(--ds-elevation-200)] transition-[background-color,opacity] hover:opacity-88 active:opacity-72 active:duration-0"
              onClick={() => setIsOpen(true)}
            >
              <Brain className="h-3 w-3 shrink-0" />
              <span className="tabular-nums">{stablePendingCount}</span>
              <span className="h-3 w-px bg-current opacity-25" />
              <span className="whitespace-nowrap font-normal opacity-92">
                {t("memory.pending_inline")}
              </span>
            </Badge>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            {t("memory.pending_tooltip", { n: stablePendingCount })}
          </TooltipContent>
        </Tooltip>
      </PresenceSurface>

      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("memory.pending_title")}</DialogTitle>
            <DialogDescription>
              {t("memory.pending_subtitle", { n: dialogPending.length })}
            </DialogDescription>
          </DialogHeader>

          {showBatch ? (
            <div className="rounded-lg border bg-muted/30 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="text-xs font-medium text-muted-foreground">
                  {t("memory.batch_label")}
                  <span className="ml-1.5 tabular-nums text-primary">
                    ({selected.size}/{dialogPending.length})
                  </span>
                </div>
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto px-1 py-0 text-xs"
                  onClick={allSelected ? clearSelection : selectAll}
                  disabled={livePending.length === 0}
                >
                  {allSelected ? t("memory.clear_selection") : t("memory.select_all")}
                </Button>
              </div>
              <div className="flex gap-2">
                {renderBatchButton("assistant", Bot, t("memory.save_assistant"), "secondary")}
                {renderBatchButton("global", Globe, t("memory.save_global"), "secondary")}
                {renderBatchButton("discard", X, t("memory.discard"), "ghost")}
              </div>
            </div>
          ) : null}

          <div className="max-h-[55vh] overflow-y-auto space-y-3">
            {dialogPending.map((entry) => {
              const isSelected = selected.has(entry.pendingId);
              const assistantGone = !assistantExists(entry.assistantId);
              const draftValue = drafts[entry.pendingId] ?? entry.content;
              return (
                <div
                  key={entry.pendingId}
                  className={cn(
                    "rounded-lg border p-3 space-y-2 transition-colors",
                    showBatch && isSelected ? "border-primary bg-primary/5" : "border-border",
                  )}
                >
                  <div className="flex items-start gap-2">
                    {showBatch ? (
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isSelected}
                        onClick={() => toggle(entry.pendingId)}
                        className={cn(
                          "mt-0.5 size-4 shrink-0 cursor-pointer rounded-[4px] border flex items-center justify-center transition-colors active:opacity-70 active:duration-0",
                          isSelected
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-input hover:border-primary/50",
                        )}
                      >
                        {isSelected && <Check className="rikkahub-icon-in size-3" strokeWidth={3} />}
                      </button>
                    ) : null}
                    <div className="flex-1 min-w-0 space-y-0.5">
                      <div className="text-xs text-muted-foreground">
                        {entry.assistantName} · {new Date(entry.proposedAt).toLocaleString()}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">
                        {t("memory.from_conversation")}:{" "}
                        {entry.conversationTitle || t("memory.untitled_conversation")}
                      </div>
                    </div>
                  </div>
                  <Textarea
                    autoSize
                    value={draftValue}
                    onChange={(event) =>
                      setDrafts((prev) => ({ ...prev, [entry.pendingId]: event.target.value }))
                    }
                    rows={3}
                    className="max-h-48 w-full text-sm resize-none"
                  />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="default"
                      className="flex-1"
                      disabled={saving === entry.pendingId || assistantGone}
                      title={assistantGone ? t("memory.save_assistant_disabled") : undefined}
                      onClick={() => handleSave(entry.pendingId, "assistant", entry.content)}
                    >
                      {saving === entry.pendingId ? (
                        <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      ) : (
                        <Bot className="h-3 w-3 mr-1" />
                      )}
                      {t("memory.save_assistant")}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="flex-1"
                      disabled={saving === entry.pendingId}
                      onClick={() => handleSave(entry.pendingId, "global", entry.content)}
                    >
                      {saving === entry.pendingId ? (
                        <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      ) : (
                        <Globe className="h-3 w-3 mr-1" />
                      )}
                      {t("memory.save_global")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                      disabled={saving === entry.pendingId}
                      onClick={() => handleSave(entry.pendingId, "discard", entry.content)}
                    >
                      {saving === entry.pendingId ? (
                        <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      ) : (
                        <X className="h-3 w-3 mr-1" />
                      )}
                      {t("memory.discard")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
});
