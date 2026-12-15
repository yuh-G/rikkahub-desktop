import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "~/lib/utils"
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip"

// 通用按钮交互语言:胶囊圆角;按压即时变暗(active:duration-0,不等过渡)、松手 micro 回弹;
// 全项目只用这一种按压语言(不用 scale/内阴影)。过渡只列颜色类属性——transition-all 会把
// 尺寸/位移也拖进缓动,主题切换时还会让按钮各自渐变。
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-medium transition-[color,background-color,border-color,opacity,box-shadow] active:opacity-70 active:duration-0 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/40 focus-visible:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-sm hover:opacity-80",
        destructive:
          "bg-destructive text-white shadow-sm hover:opacity-80 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
        outline:
          "border bg-background shadow-xs hover:bg-[var(--ds-on-surface)] hover:border-ring/50 dark:bg-input/30 dark:border-input dark:hover:bg-input/50",
        secondary:
          "bg-[var(--ds-on-surface)] text-secondary-foreground hover:bg-[var(--ds-on-surface-active)]",
        // 设置页次要动作的标准形态:on-surface 浅底 + 品牌色字,可辨但不抢主操作
        tertiary:
          "bg-[var(--ds-on-surface)] text-[var(--ds-brand-primary)] hover:bg-[var(--ds-on-surface-active)]",
        // 破坏性动作的低调形态:6% 危险色浅底 + 危险色字(实底红留给确认对话框)
        danger:
          "bg-[color-mix(in_srgb,var(--ds-danger)_6%,transparent)] text-[var(--ds-danger)] hover:bg-[color-mix(in_srgb,var(--ds-danger)_12%,transparent)] focus-visible:ring-destructive/30",
        ghost:
          "hover:bg-[var(--ds-on-surface)] hover:text-foreground",
        link: "text-primary underline-offset-4 hover:underline active:opacity-100",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 px-3 text-compact has-[>svg]:px-2.5",
        // 设置页行内动作的标准尺寸(与 h-8 输入框并排时略矮一档,不压过控件本身)
        compact: "h-7 gap-1 px-2.5 text-xs has-[>svg]:px-2 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  title,
  disabled,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  const element = (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      disabled={disabled}
      title={disabled ? title : undefined}
      {...props}
    />
  )

  // G7:title 统一升级为 DS Tooltip(替代 Windows 原生黄条,对齐参考项目)。
  // disabled 按钮收不到 hover 事件,保留原生 title 兜底。
  // 防护门禁:当 Button 直接作为 Radix XxxTrigger asChild 的子元素时,Slot 会注入 aria-haspopup
  //   与点击/定位处理器;若外层再包 <Tooltip>(Context Provider,不透传 Slot 属性与 ref),
  //   不仅 TooltipTrigger 会覆盖 data-state="open",还会吞掉触发器点击!此处检测到 aria-haspopup
  //   自动直返裸 element,从根源杜绝 Trigger+Button title 组合引发的静默失效。
  if (!title || disabled || props["aria-haspopup"]) return element

  return (
    <Tooltip>
      <TooltipTrigger asChild>{element}</TooltipTrigger>
      <TooltipContent side="bottom">{title}</TooltipContent>
    </Tooltip>
  )
}

export { Button, buttonVariants }
