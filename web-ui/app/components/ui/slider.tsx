import * as React from "react"
import { Slider as SliderPrimitive } from "radix-ui"

import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip"
import { cn } from "~/lib/utils"

export interface SliderProps extends React.ComponentProps<typeof SliderPrimitive.Root> {
  /** 拖拽拇指时在 Portal 悬浮气泡中实时显示当前格式化读数(不被轨道 overflow-hidden 裁切)。 */
  formatValue?: (value: number) => string
}

// 参考项目 DsSlider 形态:16px 高胶囊轨道,22×12 白色拇指嵌在轨道内(四周留 2px),拖拽时弹簧微放大。
function Slider({
  className,
  formatValue,
  onPointerDown,
  ...props
}: SliderProps) {
  const [dragging, setDragging] = React.useState(false)

  React.useEffect(() => {
    if (!dragging) return
    const stop = () => setDragging(false)
    window.addEventListener("pointerup", stop, { once: true })
    window.addEventListener("pointercancel", stop, { once: true })
    return () => {
      window.removeEventListener("pointerup", stop)
      window.removeEventListener("pointercancel", stop)
    }
  }, [dragging])

  const currentVal = props.value?.[0] ?? props.defaultValue?.[0]
  const liveLabel =
    formatValue && typeof currentVal === "number" && Number.isFinite(currentVal)
      ? formatValue(currentVal)
      : null

  const thumb = (
    <SliderPrimitive.Thumb
      data-slot="slider-thumb"
      data-dragging={dragging || undefined}
      className="relative block h-4 w-[26px] cursor-grab outline-none active:cursor-grabbing data-[disabled]:pointer-events-none before:absolute before:inset-y-0 before:right-0 before:w-[200vw] before:rounded-r-full before:bg-[var(--ds-brand-primary)] after:absolute after:inset-[2px] after:rounded-full after:bg-[var(--ds-switch-thumb-on)] after:shadow-[0_0_0_0.5px_rgba(0,0,0,0.14),0_1px_2px_rgba(0,0,0,0.12)] after:transition-[transform,box-shadow] after:duration-(--ds-duration-fast) after:ease-(--ds-ease-spring) hover:after:scale-[1.04] active:after:scale-x-[1.08] active:after:scale-y-[1.14] active:after:shadow-[var(--ds-elevation-200)] data-[dragging=true]:after:scale-x-[1.08] data-[dragging=true]:after:scale-y-[1.14] focus-visible:after:shadow-[0_0_0_2px_var(--ring)]"
    />
  )

  return (
    <SliderPrimitive.Root
      data-slot="slider"
      onPointerDown={(event) => {
        setDragging(true)
        onPointerDown?.(event)
      }}
      className={cn(
        "relative flex h-4 w-full touch-none items-center overflow-hidden rounded-full bg-[var(--ds-on-surface)] select-none data-[disabled]:opacity-40",
        className
      )}
      {...props}
    >
      <SliderPrimitive.Track data-slot="slider-track" className="relative h-full grow">
        <SliderPrimitive.Range data-slot="slider-range" className="absolute h-full" />
      </SliderPrimitive.Track>
      {liveLabel !== null ? (
        <Tooltip open={dragging}>
          <TooltipTrigger asChild>{thumb}</TooltipTrigger>
          <TooltipContent side="top" sideOffset={8} className="px-2 py-1 text-mini tabular-nums">
            {liveLabel}
          </TooltipContent>
        </Tooltip>
      ) : (
        thumb
      )}
    </SliderPrimitive.Root>
  )
}

export { Slider }
