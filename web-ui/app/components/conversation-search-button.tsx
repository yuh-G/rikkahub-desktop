import * as React from "react";

import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { OpticalSearchIcon } from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "~/components/ui/dialog";
import { PresenceSurface } from "~/components/ui/motion";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Skeleton } from "~/components/ui/skeleton";
import { MOTION_DURATION_MS } from "~/lib/motion";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { onHotkeyAction } from "~/lib/hotkey-events";
import { formatRelativeTime } from "~/lib/relative-time";
import { conversationTitleOrEmpty } from "~/lib/display";
import { warmConversationStream } from "~/stores/conversation-stream";
import type { MessageSearchResultDto } from "~/types";

export interface ConversationSearchButtonProps {
  onSelect: (id: string, messageId?: string) => void;
}

function SnippetText({ snippet }: { snippet: string }) {
  const parts: React.ReactNode[] = [];
  let index = 0;
  let keyIdx = 0;
  while (index < snippet.length) {
    const start = snippet.indexOf("[", index);
    if (start === -1) {
      parts.push(snippet.substring(index));
      break;
    }
    if (start > index) {
      parts.push(snippet.substring(index, start));
    }
    const end = snippet.indexOf("]", start + 1);
    if (end === -1) {
      parts.push(snippet.substring(start));
      break;
    }
    const matched = snippet.substring(start + 1, end);
    parts.push(
      <mark key={keyIdx++} className="bg-transparent font-medium text-foreground not-italic">
        {matched}
      </mark>,
    );
    index = end + 1;
  }
  return <>{parts}</>;
}

export function ConversationSearchButton({ onSelect }: ConversationSearchButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  // 响应 Ctrl+Shift+F 快捷键(useHotkeys 匹配后派发事件)。仅在按钮渲染(会话侧边栏挂载)时生效。
  React.useEffect(() => {
    return onHotkeyAction("searchConversations", () => setOpen(true));
  }, []);
  const [query, setQuery] = React.useState("");
  const [searching, setSearching] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [results, setResults] = React.useState<MessageSearchResultDto[]>([]);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const requestIdRef = React.useRef(0);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const itemRefs = React.useRef<(HTMLButtonElement | null)[]>([]);

  React.useEffect(() => {
    if (!open) {
      // 立即作废所有在途搜索请求,防止慢响应在 resetTimer 之后把旧结果写回已关闭的弹窗。
      requestIdRef.current += 1;
      // 等 Dialog 180ms 退场动效播完再清内容,避免关闭途中画面瞬间闪白。
      const resetTimer = window.setTimeout(() => {
        setQuery("");
        setResults([]);
        setError(null);
        setSearching(false);
        setActiveIndex(0);
      }, MOTION_DURATION_MS.fast + 20);
      return () => window.clearTimeout(resetTimer);
    }

    const keyword = query.trim();
    if (!keyword) {
      requestIdRef.current += 1;
      setResults([]);
      setError(null);
      setSearching(false);
      setActiveIndex(0);
      return;
    }

    const requestId = ++requestIdRef.current;
    const timer = window.setTimeout(() => {
      setSearching(true);
      setError(null);

      api
        .get<MessageSearchResultDto[]>("conversations/search", {
          searchParams: { query: keyword },
        })
        .then((data) => {
          if (requestId !== requestIdRef.current) return;
          setResults(data);
          setActiveIndex(0);
        })
        .catch((searchError) => {
          if (requestId !== requestIdRef.current) return;
          if (searchError instanceof Error) {
            setError(searchError.message);
          } else {
            setError(t("conversation_search.search_failed"));
          }
        })
        .finally(() => {
          if (requestId !== requestIdRef.current) return;
          setSearching(false);
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
    };
  }, [open, query, t]);

  React.useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const selectResult = (item: MessageSearchResultDto) => {
    onSelect(item.conversationId, item.messageId);
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="group/search-btn h-8.5 w-full justify-start gap-2.5 rounded-[var(--ds-radius-sm)] px-2 font-medium text-compact text-[var(--ds-text-primary)]"
          type="button"
        >
          <OpticalSearchIcon className="size-[17px] text-[var(--ds-icon)] transition-colors group-hover/search-btn:text-[var(--ds-text-primary)]" />
          <span className="flex-1 truncate text-left">
            {t("conversation_search.search_conversations")}
          </span>
          <kbd className="pointer-events-none hidden font-sans text-micro text-[var(--ds-text-tertiary)] opacity-0 transition-opacity group-hover/search-btn:opacity-75 md:inline">
            Ctrl+Shift+F
          </kbd>
        </Button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="max-h-[80svh] max-w-xl gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">
          {t("conversation_search.search_conversations")}
        </DialogTitle>

        <div className="flex items-center gap-2 border-b px-4 py-3">
          <OpticalSearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" && results.length > 0) {
                event.preventDefault();
                setActiveIndex((idx) => (idx + 1) % results.length);
              } else if (event.key === "ArrowUp" && results.length > 0) {
                event.preventDefault();
                setActiveIndex((idx) => (idx - 1 + results.length) % results.length);
              } else if (event.key === "Enter" && !searching && results[activeIndex]) {
                event.preventDefault();
                selectResult(results[activeIndex]!);
              }
            }}
            placeholder={t("conversation_search.input_placeholder")}
            autoFocus
          />
          <PresenceSurface show={query.length > 0} preset="scale">
            <button
              type="button"
              aria-label={t("conversation_search.clear")}
              title={t("conversation_search.clear")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[var(--ds-on-surface)] hover:text-foreground active:opacity-70 active:duration-0"
            >
              <X className="size-3.5" />
            </button>
          </PresenceSurface>
        </div>

        <ScrollArea className="h-[420px]">
          <div className="p-2">
            {searching ? (
              <div className="space-y-2 p-2">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="space-y-1.5 rounded-md px-2 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <Skeleton className="h-4 w-40" />
                      <Skeleton className="h-3 w-12" />
                    </div>
                    <Skeleton className="h-3.5 w-full" />
                  </div>
                ))}
              </div>
            ) : null}

            {!searching && error ? (
              <div className="rikkahub-animate-fade-in px-2 py-6 text-center text-sm text-destructive">{error}</div>
            ) : null}

            {!searching && !error && query.trim().length === 0 ? (
              <div className="px-2 py-6 text-center text-sm text-muted-foreground">
                {t("conversation_search.type_to_start")}
              </div>
            ) : null}

            {!searching && !error && query.trim().length > 0 && results.length === 0 ? (
              <div className="rikkahub-animate-fade-in px-2 py-6 text-center text-sm text-muted-foreground">
                {t("conversation_search.no_results")}
              </div>
            ) : null}

            {!searching && !error && results.length > 0 ? (
              <div className="rikkahub-animate-fade-in">
                {results.map((item, idx) => {
                  const highlighted = idx === activeIndex;
                  return (
                    <button
                      key={`${item.conversationId}-${item.messageId}`}
                      ref={(node) => {
                        itemRefs.current[idx] = node;
                      }}
                      type="button"
                      className={cn(
                        "flex w-full items-start gap-3 rounded-md px-2.5 py-2 text-left transition-colors active:bg-[var(--ds-on-surface-active)] active:duration-0",
                        highlighted ? "bg-[var(--ds-on-surface)]" : "hover:bg-[var(--ds-on-surface)]",
                      )}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onPointerDown={(event) => {
                        if (event.button === 0) warmConversationStream(item.conversationId);
                      }}
                      onClick={() => selectResult(item)}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium">
                            {conversationTitleOrEmpty(item.title) || t("conversation_search.unnamed_conversation")}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {formatRelativeTime(item.updateAt, t)}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                          <SnippetText snippet={item.snippet} />
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
