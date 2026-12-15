"use client";

import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { useTheme } from "../theme-provider";

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      toastOptions={{
        classNames: {
          toast:
            "group toast pointer-events-auto bg-popover text-popover-foreground border-border shadow-elevated rounded-xl",
          description: "group-[.toast]:text-muted-foreground",
          actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
          // 域6-3:severity 色彩区分——只给图标信号色(错误追加红色左边条),不启用
          // richColors 整套填充(保持现有 popover 卡片风格,信号色是状态语言而非装饰)。
          // success/warning 走 --ds-success/--ds-warning 语义 token(域13-5 已收编)。
          icon: "group-data-[type=error]:text-destructive group-data-[type=success]:text-success group-data-[type=warning]:text-warning",
          error: "border-l-4 !border-l-destructive",
        },
      }}
      style={
        {
          fontFamily: "var(--rikkahub-ui-font, var(--font-sans))",
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
