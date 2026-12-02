import { cn } from "~/lib/utils";

function TypingIndicator({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      role="status"
      aria-label="Typing"
      className={cn("flex items-center gap-1", className)}
      {...props}
    >
      <span className="size-1.5 rk-typing-dot rounded-full bg-muted-foreground/60" />
      <span className="size-1.5 rk-typing-dot rounded-full bg-muted-foreground/60 [animation-delay:200ms]" />
      <span className="size-1.5 rk-typing-dot rounded-full bg-muted-foreground/60 [animation-delay:400ms]" />
    </div>
  );
}

export { TypingIndicator };
