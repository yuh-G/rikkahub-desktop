import * as React from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "~/components/ui/drawer";
import { useIsMobile } from "~/hooks/use-mobile";

// "详情抽屉"统一容器:工具调用详情、技能内容等"点卡片看详情"的场景共用同一交互
// 契约,各处只填标题与内容,不再各自拼装 Drawer。桌面端避让 32px 顶带并以无框圆角浮卡呈现,
// 顶栏自带显式关闭钮。
export function DetailDrawer({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  return (
    <Drawer direction={isMobile ? "bottom" : "right"} open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-detail-drawer>
        <DrawerHeader className="relative border-b border-[var(--ds-on-surface)] px-4 pt-3.5 pb-3 pr-11">
          <DrawerTitle className="break-words">{title}</DrawerTitle>
          {description ? <DrawerDescription>{description}</DrawerDescription> : null}
          <DrawerClose
            aria-label={t("workbench.close_panel")}
            className="absolute top-3 right-3 inline-flex size-7 items-center justify-center rounded-full text-[var(--ds-icon)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] focus-visible:outline-none"
          >
            <X className="size-4" />
          </DrawerClose>
        </DrawerHeader>
        <div
          className="flex-1 min-h-0 select-text overflow-y-auto px-4 py-3.5"
          onPointerDown={(event) => event.stopPropagation()}
        >
          {children}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
