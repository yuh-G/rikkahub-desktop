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
import { resolveClipboardPasteDecision } from "~/components/input/chat-input";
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

  test("extractLatestContextUsage 优先采用单步 lastUsage 并对新插入的 isContextCheckpoint 自动清零旧水位", () => {
    // 1. 多步工具循环消息：usage 是多步累加 (500k)，lastUsage 是最后一步真实上下文窗口占用 (42k)
    const multiStepNodes: MessageNodeDto[] = [
      {
        id: "n-user",
        selectIndex: 0,
        messages: [
          {
            id: "m-u1",
            role: "USER",
            createdAt: "2027-01-02T10:00:00Z",
            parts: [{ type: "text", text: "run 10 tools" }],
            annotations: [],
            finishedAt: null,
            modelId: null,
            usage: null,
            translation: null,
          },
        ],
      },
      {
        id: "n-assistant",
        selectIndex: 0,
        messages: [
          {
            id: "m-a1",
            role: "ASSISTANT",
            createdAt: "2027-01-02T10:00:10Z",
            parts: [{ type: "text", text: "done" }],
            annotations: [],
            finishedAt: "2027-01-02T10:00:20Z",
            modelId: "m1",
            stepCount: 10,
            usage: {
              promptTokens: 500000,
              completionTokens: 12000,
              cachedTokens: 420000,
              totalTokens: 512000,
              contextLimit: 200000,
            },
            lastUsage: {
              promptTokens: 42000,
              completionTokens: 800,
              cachedTokens: 36000,
              totalTokens: 42800,
              contextLimit: 200000,
            },
            translation: null,
          },
        ],
      },
    ];
    expect(extractLatestContextUsage(multiStepNodes)).toEqual({
      promptTokens: 42000,
      completionTokens: 800,
      cachedTokens: 36000,
      snapLimit: 200000,
    });

    // 2. 非破坏性 /compact 在保留节点(m-a1)之前插入一枚 createdAt 更新的 isContextCheckpoint：水位环立即清零
    const rightAfterNonDestructiveCompact: MessageNodeDto[] = [
      multiStepNodes[0]!,
      {
        id: "n-checkpoint",
        selectIndex: 0,
        messages: [
          {
            id: "m-cp",
            role: "USER",
            isContextCheckpoint: true,
            createdAt: "2027-01-02T10:05:00Z", // 晚于 m-a1 (10:00:10Z)
            parts: [{ type: "text", text: "Summary of earlier turns" }],
            annotations: [],
            finishedAt: null,
            modelId: null,
            usage: null,
            translation: null,
          },
        ],
      },
      multiStepNodes[1]!,
    ];
    expect(extractLatestContextUsage(rightAfterNonDestructiveCompact)).toBeNull();

    // 3. 压缩后继续对话产出新回复(10:06:00Z > 10:05:00Z)：立即恢复新窗口水位计量
    const afterNextReply: MessageNodeDto[] = [
      ...rightAfterNonDestructiveCompact,
      {
        id: "n-a2",
        selectIndex: 0,
        messages: [
          {
            id: "m-a2",
            role: "ASSISTANT",
            createdAt: "2027-01-02T10:06:00Z",
            parts: [{ type: "text", text: "post-checkpoint reply" }],
            annotations: [],
            finishedAt: "2027-01-02T10:06:05Z",
            modelId: "m1",
            usage: {
              promptTokens: 3200,
              completionTokens: 150,
              cachedTokens: 1500,
              totalTokens: 3350,
              contextLimit: 200000,
            },
            translation: null,
          },
        ],
      },
    ];
    expect(extractLatestContextUsage(afterNextReply)).toEqual({
      promptTokens: 3200,
      completionTokens: 150,
      cachedTokens: 1500,
      snapLimit: 200000,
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

  test("剪贴板粘贴路由：编辑态保留长文本原位粘贴，同时兼容跨平台真实文件粘贴与富文本伴生位图", () => {
    const longText = "a".repeat(5001);
    const shortText = "hello\tworld";
    const pngFile = new globalThis.File([new Uint8Array([137, 80, 78, 71])], "image.png", {
      type: "image/png",
    });
    const pdfFile = new globalThis.File(["%PDF-1.4"], "spec.pdf", {
      type: "application/pdf",
    });

    // 1. 新消息长文本 -> 转 pasted_text.txt 附件；编辑态长文本 -> 原生原位粘贴替换
    expect(
      resolveClipboardPasteDecision({
        text: longText,
        types: ["text/plain"],
        files: [],
        isEditing: false,
      }),
    ).toEqual({ kind: "long-text-file", text: longText });

    expect(
      resolveClipboardPasteDecision({
        text: longText,
        types: ["text/plain"],
        files: [],
        isEditing: true,
      }),
    ).toEqual({ kind: "native-text" });

    // 2. 纯截图 / 右键复制图片(text/plain 为空或仅含富文本段落空白) -> 两种状态均走文件上传
    for (const isEditing of [false, true]) {
      expect(
        resolveClipboardPasteDecision({
          text: "",
          types: ["Files"],
          files: [pngFile],
          isEditing,
        }),
      ).toEqual({ kind: "upload-files", files: [pngFile] });

      expect(
        resolveClipboardPasteDecision({
          text: "\r\n ",
          types: ["text/plain", "text/html", "Files"],
          files: [pngFile],
          isEditing,
        }),
      ).toEqual({ kind: "upload-files", files: [pngFile] });
    }

    // 3. Linux Nautilus / macOS Finder 复制真实文件(text/plain 含文件名或路径，但无 text/html·text/rtf) -> 两种状态均正常上传文件
    for (const isEditing of [false, true]) {
      expect(
        resolveClipboardPasteDecision({
          text: "/home/user/image.png",
          types: ["text/plain", "text/uri-list", "Files"],
          files: [pngFile],
          isEditing,
        }),
      ).toEqual({ kind: "upload-files", files: [pngFile] });

      expect(
        resolveClipboardPasteDecision({
          text: "spec.pdf",
          types: ["text/plain", "Files"],
          files: [pdfFile],
          isEditing,
        }),
      ).toEqual({ kind: "upload-files", files: [pdfFile] });
    }

    // 4. Word / Excel / WPS 复制文字或表格(同时含 text/plain + text/html + 伴生位图) -> 两种状态统一按文本处理
    expect(
      resolveClipboardPasteDecision({
        text: shortText,
        types: ["text/plain", "text/html", "Files"],
        files: [pngFile],
        isEditing: false,
      }),
    ).toEqual({ kind: "native-text" });

    expect(
      resolveClipboardPasteDecision({
        text: longText,
        types: ["text/plain", "text/html", "Files"],
        files: [pngFile],
        isEditing: false,
      }),
    ).toEqual({ kind: "long-text-file", text: longText });

    expect(
      resolveClipboardPasteDecision({
        text: longText,
        types: ["text/plain", "text/html", "Files"],
        files: [pngFile],
        isEditing: true,
      }),
    ).toEqual({ kind: "native-text" });
  });
});
