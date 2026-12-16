import * as React from "react";

import { ExternalLink } from "lucide-react";

import { SiteFavicon } from "~/components/ui/site-favicon";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import type { UIMessageAnnotation, UrlCitationAnnotation } from "~/types";

function getCitationHostname(url: string): string {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, "");
    if (hostname.length > 0) return hostname;
  } catch {
    /* ignore invalid URL */
  }
  return "";
}

function getCitationLabel(annotation: UrlCitationAnnotation): string {
  if (annotation.title.trim().length > 0) {
    return annotation.title;
  }
  return getCitationHostname(annotation.url) || annotation.url;
}

export function ChatMessageAnnotationsRow({
  annotations,
  alignRight,
}: {
  annotations?: UIMessageAnnotation[];
  alignRight: boolean;
}) {
  const citations = React.useMemo(
    () =>
      (annotations ?? []).filter(
        (annotation): annotation is UrlCitationAnnotation => annotation.type === "url_citation",
      ),
    [annotations],
  );

  if (citations.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "flex w-full flex-wrap items-center gap-1.5 px-1",
        alignRight ? "justify-end" : "justify-start",
      )}
    >
      {citations.map((annotation, index) => {
        const label = getCitationLabel(annotation);
        const hostname = getCitationHostname(annotation.url);

        return (
          <Tooltip key={`${annotation.url}-${index}`}>
            <TooltipTrigger asChild>
              <a
                href={annotation.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-[var(--ds-on-surface)] px-2.5 py-1 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
              >
                <SiteFavicon urlOrDomain={annotation.url} className="size-3.5" />
                <span className="max-w-[220px] truncate">{label}</span>
                <ExternalLink className="size-2.5 shrink-0 opacity-60" />
              </a>
            </TooltipTrigger>
            <TooltipContent side="top" align="start" className="max-w-[280px] space-y-1 text-left">
              {hostname ? (
                <div className="flex items-center gap-1.5 text-mini font-normal text-[var(--ds-text-tertiary)]">
                  <SiteFavicon urlOrDomain={annotation.url} className="size-3.5" />
                  <span className="truncate">{hostname}</span>
                </div>
              ) : null}
              <div className="line-clamp-2 text-xs font-medium text-[var(--ds-text-primary)]">{label}</div>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
