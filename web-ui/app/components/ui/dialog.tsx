import * as React from "react"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { cn } from "~/lib/utils"
import { Button } from "~/components/ui/button"

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  style,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-[var(--ds-overlay)] duration-(--ds-duration-base) ease-(--ds-ease-soft) data-[state=closed]:duration-(--ds-duration-fast) data-[state=closed]:ease-(--ds-ease-exit)",
        className
      )}
      style={style}
      {...props}
    />
  )
}

function isSonnerToastTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("[data-sonner-toast], [data-sonner-toaster]"))
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  overlayClassName,
  overlayProps,
  onPointerDownOutside,
  onInteractOutside,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  overlayClassName?: string
  /** 透传给遮罩的属性(如 data-* 标记、事件处理器)。 */
  overlayProps?: React.HTMLAttributes<HTMLDivElement>
}) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay className={overlayClassName} {...overlayProps} />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        onPointerDownOutside={(event) => {
          if (isSonnerToastTarget(event.detail.originalEvent.target) || isSonnerToastTarget(event.target)) {
            event.preventDefault()
            return
          }
          onPointerDownOutside?.(event)
        }}
        onInteractOutside={(event) => {
          const origTarget = "originalEvent" in event.detail ? event.detail.originalEvent.target : null
          if (isSonnerToastTarget(origTarget) || isSonnerToastTarget(event.target)) {
            event.preventDefault()
            return
          }
          onInteractOutside?.(event)
        }}
        className={cn(
          // 对齐 DsDialog:surface-200 暖画布 + elevation-300 多层投影 + 0.5px 白内衬微环,无硬边框,默认 420px 宽。
          // 居中采用 CSS Positioned Layout 盒级居中(fixed inset-0 m-auto h-fit)替代 top-1/2 left-1/2 + translate(-50%,-50%):
          //   1. 彻底根除 Windows 125%/150% 分数缩放及自适应奇数高度下百分比 translate 落入 0.5 物理像素导致的文字/1px 分隔线发糊;
          //   2. 不再产生 transform 包含块副作用(内部子级 fixed 浮层不再被困在面板局部坐标系内);
          //   3. 零额外包装 DOM,调用方传入 h-[90vh] / max-h-[85vh] / sm:inset-auto 等均可由 twMerge 直接覆盖。
          // 用 w-[calc(100%-2rem)] + 无断点前缀 max-w-[420px] 确保调用方传入 max-w-lg / max-w-2xl / max-w-[92vw] 时
          // twMerge 可直接覆盖默认上限且保留视口双侧留白;grid-cols-[minmax(0,1fr)] 锁死隐式列轨防超长无空格文件名撑爆。
          "ds-inset-overlay bg-[var(--ds-surface-200)] text-[var(--ds-text-primary)] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-[0.985] data-[state=open]:zoom-in-[0.985] fixed inset-0 z-50 m-auto grid h-fit w-[calc(100%-2rem)] max-w-[420px] grid-cols-[minmax(0,1fr)] gap-4 rounded-[var(--ds-radius-lg)] px-6 pt-[18px] pb-6 shadow-[var(--ds-elevation-300)] duration-150 ease-out data-[state=closed]:duration-(--ds-duration-fast) data-[state=closed]:ease-(--ds-ease-exit) outline-none",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="ring-offset-background focus-visible:ring-ring absolute top-3.5 right-3.5 inline-flex size-8 items-center justify-center rounded-full text-[var(--ds-icon)] transition-[color,background-color,opacity] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] active:opacity-70 active:duration-0 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex min-w-0 flex-col gap-1.5 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="secondary">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      // Issue #53/#70:确认框 title/description 会内嵌无空格的超长文件名(如 backup_20260916_224956_1759552245123.zip)。
      // overflow-wrap:anywhere 配合外层 minmax(0,1fr) + min-w-0 降低 min-content 固有宽度;UI 字重封顶 500(font-medium)。
      className={cn(
        "pr-7 text-[1.125rem] leading-snug font-medium tracking-[-0.02em] text-[var(--ds-text-primary)] [overflow-wrap:anywhere]",
        className
      )}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-compact leading-relaxed text-[var(--ds-text-secondary)] [overflow-wrap:anywhere]",
        className
      )}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
