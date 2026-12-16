import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  AttachmentChip,
  formatAttachmentBytes,
  isPastedTextAttachment,
  resolveAttachmentExtLabel,
  resolveAttachmentTitle,
} from "~/components/input/attachment-chip";
import {
  extractLatestContextUsage,
  formatTokenCount,
  parseEncodedUsage,
} from "~/components/input/conversation-context-pill";
import { TooltipProvider } from "~/components/ui/tooltip";
import type { MessageNodeDto, UIMessagePart } from "~/types";

const APP_CSS = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
const CHAT_INPUT_SRC = readFileSync(
  join(import.meta.dir, "..", "components", "input", "chat-input.tsx"),
  "utf8",
);
const CHAT_MESSAGE_SRC = readFileSync(
  join(import.meta.dir, "..", "components", "message", "chat-message.tsx"),
  "utf8",
);
const CONTEXT_PILL_SRC = readFileSync(
  join(import.meta.dir, "..", "components", "input", "conversation-context-pill.tsx"),
  "utf8",
);

describe("专题六 Composer 工具栏、双行附件卡与上下文水位环契约", () => {
  test("工具栏移除 .toolbar-btn !important 灰底覆盖与重复的底部 WorkspaceFilesButton，保留双击 Esc 防误触", () => {
    const toolbarRule = APP_CSS.match(/\.toolbar-btn\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(toolbarRule).toContain("transparent");
    expect(toolbarRule).not.toContain("!important");
    expect(APP_CSS).toContain(".cpd-action-btn--stop-armed");
    expect(CHAT_INPUT_SRC).not.toContain("WorkspaceFilesButton");
    expect(CHAT_INPUT_SRC).toContain("escStopArmed");
    expect(CHAT_INPUT_SRC).toContain("--ds-ease-spring");
  });

  test("formatAttachmentBytes 与 AttachmentChip 渲染 164px 无框双行信息卡与粘贴长文本识别", () => {
    expect(formatAttachmentBytes(512)).toBe("512 B");
    expect(formatAttachmentBytes(24_576)).toBe("24 KB");
    expect(formatAttachmentBytes(1_572_864)).toBe("1.5 MB");

    const docPart: UIMessagePart = {
      type: "document",
      url: "/api/files/7",
      fileName: "architecture-spec.pdf",
      mime: "application/pdf",
      metadata: { fileSize: 24_576 },
    };
    expect(resolveAttachmentTitle(docPart, "附件")).toBe("architecture-spec.pdf");
    expect(resolveAttachmentExtLabel(docPart)).toBe("PDF");
    expect(isPastedTextAttachment(docPart)).toBe(false);

    const pastedPart: UIMessagePart = {
      type: "document",
      url: "/api/files/8",
      fileName: "pasted_text.txt",
      mime: "text/plain",
      metadata: { isPastedText: true, fileSize: 8192 },
    };
    expect(isPastedTextAttachment(pastedPart)).toBe(true);

    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AttachmentChip, {
          part: docPart,
          fallbackLabel: "附件",
          onRemove: () => {},
        }),
      ),
    );
    expect(html).toContain('data-testid="attachment-chip"');
    expect(html).toContain("w-[164px]");
    expect(html).toContain("architecture-spec.pdf");
    expect(html).toContain("24 KB · PDF");
  });

  test("extractLatestContextUsage 逆序选取当前选中分支的最新有效 Token 用量", () => {
    const nodes: MessageNodeDto[] = [
      {
        id: "n1",
        selectIndex: 0,
        messages: [
          {
            id: "m1",
            role: "ASSISTANT",
            createdAt: "2026-12-14T00:00:00Z",
            parts: [{ type: "text", text: "first" }],
            usage: {
              promptTokens: 1200,
              completionTokens: 300,
              cachedTokens: 400,
              totalTokens: 1500,
              contextLimit: 128000,
            },
          },
        ],
      },
      {
        id: "n2",
        selectIndex: 1,
        messages: [
          {
            id: "m2-a",
            role: "ASSISTANT",
            createdAt: "2026-12-14T00:01:00Z",
            parts: [{ type: "text", text: "branch A" }],
            usage: {
              promptTokens: 5000,
              completionTokens: 500,
              cachedTokens: 0,
              totalTokens: 5500,
              contextLimit: 128000,
            },
          },
          {
            id: "m2-b",
            role: "ASSISTANT",
            createdAt: "2026-12-14T00:02:00Z",
            parts: [{ type: "text", text: "branch B" }],
            usage: {
              promptTokens: 28400,
              completionTokens: 1600,
              cachedTokens: 14200,
              totalTokens: 30000,
              contextLimit: 200000,
            },
          },
        ],
      },
    ];

    const latest = extractLatestContextUsage(nodes);
    expect(latest).toEqual({
      promptTokens: 28400,
      completionTokens: 1600,
      cachedTokens: 14200,
      snapLimit: 200000,
    });

    const parsed = parseEncodedUsage("28400:1600:14200:200000");
    expect(parsed).toEqual(latest);
  });

  test("extractLatestContextUsage 在 /compact 压缩分界消息处截断旧窗口体积，压缩后新轮次恢复实时计量", () => {
    const preCompactNodes: MessageNodeDto[] = [
      {
        id: "summary-1",
        selectIndex: 0,
        messages: [
          {
            id: "m-summary",
            role: "USER",
            createdAt: "2026-12-15T00:00:00Z",
            parts: [{ type: "text", text: "Compacted summary" }],
          },
        ],
      },
      {
        id: "kept-tail",
        selectIndex: 0,
        messages: [
          {
            id: "m-kept",
            role: "ASSISTANT",
            createdAt: "2026-12-15T00:00:01Z",
            parts: [{ type: "text", text: "last message before compact" }],
            annotations: [{ type: "compaction_boundary" }],
            usage: {
              promptTokens: 118000,
              completionTokens: 2000,
              cachedTokens: 0,
              totalTokens: 120000,
              contextLimit: 128000,
            },
          },
        ],
      },
    ];
    expect(extractLatestContextUsage(preCompactNodes)).toBeNull();

    const postCompactTurnNodes: MessageNodeDto[] = [
      ...preCompactNodes,
      {
        id: "post-compact-reply",
        selectIndex: 0,
        messages: [
          {
            id: "m-fresh",
            role: "ASSISTANT",
            createdAt: "2026-12-15T00:01:00Z",
            parts: [{ type: "text", text: "fresh reply after compact" }],
            usage: {
              promptTokens: 6400,
              completionTokens: 420,
              cachedTokens: 3200,
              totalTokens: 6820,
              contextLimit: 128000,
            },
          },
        ],
      },
    ];
    expect(extractLatestContextUsage(postCompactTurnNodes)).toEqual({
      promptTokens: 6400,
      completionTokens: 420,
      cachedTokens: 3200,
      snapLimit: 128000,
    });
  });

  test("上下文水位环统一收口至输入框 ConversationContextPill：消息尾移除冗余 ContextGauge 且 Popover 统一 text-xs 排版", () => {
    expect(formatTokenCount(950)).toBe("950");
    expect(formatTokenCount(2000)).toBe("2k");
    expect(formatTokenCount(24500)).toBe("24.5k");
    expect(formatTokenCount(1_000_000)).toBe("1M");

    expect(CHAT_MESSAGE_SRC).not.toContain("ContextGauge");
    expect(CHAT_MESSAGE_SRC).not.toContain("useCurrentContextLimit");
    expect(CONTEXT_PILL_SRC).not.toContain("~/components/message/chat-message");
    expect(CONTEXT_PILL_SRC).not.toContain("text-mini");
    expect(CONTEXT_PILL_SRC).not.toContain("tabular-nums");
    expect(CONTEXT_PILL_SRC).toContain("context_pill.unknown_limit_hint");
  });
});
