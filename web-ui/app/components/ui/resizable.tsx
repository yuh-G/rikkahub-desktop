import { GripVerticalIcon } from "lucide-react"
import * as ResizablePrimitive from "react-resizable-panels"

import { cn } from "~/lib/utils"

function ResizablePanelGroup({
  className,
  ...props
}: ResizablePrimitive.GroupProps) {
  return (
    <ResizablePrimitive.Group
      data-slot="resizable-panel-group"
      className={cn(
        "flex h-full w-full aria-[orientation=vertical]:flex-col",
        className
      )}
      {...props}
    />
  )
}

function ResizablePanel({ ...props }: ResizablePrimitive.PanelProps) {
  return <ResizablePrimitive.Panel data-slot="resizable-panel" {...props} />
}

function ResizableHandle({
  withHandle,
  variant = "line",
  className,
  ...props
}: ResizablePrimitive.SeparatorProps & {
  withHandle?: boolean
  /** "seam": 无静态 1px 线与 6 点灰块的隐形叠层拖拽缝,仅悬停/拖拽时浮现柔和胶囊指示条。 */
  variant?: "line" | "seam"
}) {
  if (variant === "seam") {
    return (
      <ResizablePrimitive.Separator
        data-slot="resizable-handle"
        data-variant="seam"
        className={cn(
          "group/seam relative z-[3] flex w-2 -mx-1 shrink-0 cursor-col-resize items-center justify-center bg-transparent outline-hidden select-none",
          className
        )}
        {...props}
      >
        <div className="pointer-events-none h-9 w-1 rounded-full bg-transparent transition-colors duration-150 group-hover/seam:bg-[var(--ds-text-tertiary)]/35 group-data-[resize-handle-active]/seam:bg-[var(--ds-brand-primary)]/65" />
      </ResizablePrimitive.Separator>
    )
  }

  return (
    <ResizablePrimitive.Separator
      data-slot="resizable-handle"
      className={cn(
        "bg-[var(--ds-on-surface)] focus-visible:ring-ring relative flex w-px items-center justify-center transition-colors after:absolute after:inset-y-0 after:left-1/2 after:w-2 after:-translate-x-1/2 after:transition-colors hover:bg-[var(--ds-brand-primary)]/40 data-[resize-handle-active]:bg-[var(--ds-brand-primary)] data-[resize-handle-active]:duration-0 focus-visible:ring-1 focus-visible:ring-offset-1 focus-visible:outline-hidden aria-[orientation=horizontal]:h-px aria-[orientation=horizontal]:w-full aria-[orientation=horizontal]:after:left-0 aria-[orientation=horizontal]:after:h-2 aria-[orientation=horizontal]:after:w-full aria-[orientation=horizontal]:after:translate-x-0 aria-[orientation=horizontal]:after:-translate-y-1/2 [&[aria-orientation=horizontal]>div]:rotate-90",
        className
      )}
      {...props}
    >
      {withHandle && (
        <div className="z-10 flex h-6 w-1.5 items-center justify-center rounded-full bg-[var(--ds-on-surface-active)]" />
      )}
    </ResizablePrimitive.Separator>
  )
}

export { ResizableHandle, ResizablePanel, ResizablePanelGroup }
