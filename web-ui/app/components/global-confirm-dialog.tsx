// 7-4:confirmDialog() 的渲染端,root.tsx 挂载一次。见 stores/confirm-store.ts。
import * as React from "react";
import { useTranslation } from "react-i18next";

import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { useConfirmStore } from "../stores/confirm-store";

export function GlobalConfirmDialog() {
  const { t } = useTranslation("common");
  const pending = useConfirmStore((s) => s.pending);
  const settle = useConfirmStore((s) => s.settle);
  // 关闭时 pending 立刻变空,但对话框还要播 fast 档的离场;沿用上一份内容,
  // 标题和按钮不在淡出途中先消失、对话框缩成一条。
  const lastRef = React.useRef(pending);
  if (pending) lastRef.current = pending;
  const shown = pending ?? lastRef.current;
  const confirmLabel =
    shown?.confirmLabel ??
    (shown?.action ? t(`confirm_dialog.action_${shown.action}`) : t("confirm_dialog.confirm"));

  return (
    <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) settle(null); }}>
      <DialogContent key={shown?.requestId} className="sm:max-w-[400px]" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="pr-0 text-[1rem]">{shown?.title}</DialogTitle>
          {shown?.description ? <DialogDescription>{shown.description}</DialogDescription> : null}
        </DialogHeader>
        <DialogFooter className="pt-1">
          <Button variant="secondary" autoFocus={Boolean(shown?.danger)} onClick={() => settle(false)}>
            {shown?.cancelLabel ?? t("confirm_dialog.cancel")}
          </Button>
          <Button
            variant={shown?.danger ? "destructive" : "default"}
            autoFocus={!shown?.danger}
            onClick={() => settle(true)}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
