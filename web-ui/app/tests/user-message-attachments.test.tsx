import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import "~/i18n";

import {
  AttachmentChip,
  extractFilenameFromUrl,
  resolveAttachmentExtLabel,
  resolveAttachmentTitle,
} from "~/components/input/attachment-chip";
import { ChatMessage } from "~/components/message/chat-message";
import {
  partitionUserMessageParts,
  UserMessageAttachments,
} from "~/components/message/user-message-attachments";
import { TooltipProvider } from "~/components/ui/tooltip";
import { resolveFileUrl, resolveThumbnailFileUrl } from "~/lib/files";
import {
  estimateTimelineMessageHeight,
  quantizeTimelineColumnWidth,
} from "~/lib/timeline-height-estimates";
import type { MessageDto, MessageNodeDto, UIMessagePart } from "~/types";

function makeUserNode(parts: UIMessagePart[]): { node: MessageNodeDto; message: MessageDto } {
  const message: MessageDto = {
    id: "msg-user-1",
    role: "USER",
    parts,
    annotations: [],
    createdAt: "2026-12-24T12:00:00.000Z",
    finishedAt: "2026-12-24T12:00:00.000Z",
    modelId: null,
    usage: null,
    translation: null,
  };
  const node: MessageNodeDto = {
    id: "node-user-1",
    selectIndex: 0,
    messages: [message],
  };
  return { node, message };
}

describe("用户消息紧凑附件胶囊条与图文气泡解耦契约", () => {
  test("extractFilenameFromUrl / resolveAttachmentTitle / resolveAttachmentExtLabel 正确识别元数据、URL 文件名与 data URI 格式", () => {
    expect(extractFilenameFromUrl("/api/files/42/content")).toBeNull();
    expect(extractFilenameFromUrl("data:image/webp;base64,AAAA")).toBeNull();
    expect(extractFilenameFromUrl("https://cdn.example.com/shots/ui-compare%20v2.png?sig=1")).toBe(
      "ui-compare v2.png",
    );

    const urlImg: UIMessagePart = {
      type: "image",
      url: "https://cdn.example.com/shots/diagram.webp?x=1",
    };
    expect(resolveAttachmentTitle(urlImg, "图片")).toBe("diagram.webp");
    expect(resolveAttachmentExtLabel(urlImg)).toBe("WEBP");

    const dataUriImg: UIMessagePart = {
      type: "image",
      url: "data:image/jpeg;base64,/9j/4AAQ",
    };
    expect(resolveAttachmentTitle(dataUriImg, "图片")).toBe("图片");
    expect(resolveAttachmentExtLabel(dataUriImg)).toBe("JPG");
  });

  test("partitionUserMessageParts 将图片与文档抽离为顶部胶囊，保留正文进气泡", () => {
    const parts: UIMessagePart[] = [
      { type: "image", url: "/api/files/1/content", metadata: { fileName: "shot-a.png", fileSize: 102_400 } },
      { type: "image", url: "/api/files/2/content", metadata: { fileName: "shot-b.png", fileSize: 204_800 } },
      {
        type: "document",
        url: "/api/files/3/content",
        fileName: "spec.pdf",
        mime: "application/pdf",
        metadata: { fileSize: 51_200 },
      },
      { type: "text", text: "请对比这两张截图与规范文档的差异" },
    ];

    const partitioned = partitionUserMessageParts(parts);
    expect(partitioned.chipAttachments).toHaveLength(3);
    expect(partitioned.standaloneMedia).toHaveLength(0);
    expect(partitioned.bubbleParts).toEqual([{ type: "text", text: "请对比这两张截图与规范文档的差异" }]);
  });

  test("ChatMessage 用户消息：多图与文档胶囊独立排在文字气泡上方；无名历史多图自动编号区分", () => {
    const { node, message } = makeUserNode([
      { type: "image", url: "/api/files/10/content" },
      { type: "image", url: "/api/files/11/content" },
      {
        type: "image",
        url: "/api/files/12/content",
        metadata: { fileName: "named-shot.png", fileSize: 245_760 },
      },
      {
        type: "document",
        url: "/api/files/13/content",
        fileName: "pasted_text.txt",
        mime: "text/plain",
        metadata: { isPastedText: true, fileSize: 8192 },
      },
      { type: "text", text: "看看这几张图" },
    ]);

    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ChatMessage, { node, message }),
      ),
    );

    const attachIdx = html.indexOf("data-user-attachments");
    const bubbleIdx = html.indexOf("data-message-bubble");
    expect(attachIdx).toBeGreaterThan(-1);
    expect(bubbleIdx).toBeGreaterThan(attachIdx);
    expect(html).toContain("named-shot.png");
    expect(html).toContain("240 KB · PNG");
    expect(html).toContain("8 KB ·");
    expect(html).toContain("看看这几张图");

    // 2 张无文件名的历史图片自动带 1 / 2 编号，避免三个一模一样的“图片”胶囊难以区分
    const chipsHtml = renderToStaticMarkup(
      React.createElement(UserMessageAttachments, {
        parts: [
          { type: "image", url: "/api/files/10/content" },
          { type: "image", url: "/api/files/11/content" },
        ],
      }),
    );
    expect(chipsHtml).toContain("1<");
    expect(chipsHtml).toContain("2<");
  });

  test("ChatMessage 纯图片/文档用户消息：不渲染空的暖色文字气泡底框", () => {
    const { node, message } = makeUserNode([
      {
        type: "image",
        url: "/api/files/21/content",
        metadata: { fileName: "only-image.png", fileSize: 65_536 },
      },
      { type: "text", text: "   " },
    ]);

    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ChatMessage, { node, message }),
      ),
    );

    expect(html).toContain("data-user-attachments");
    expect(html).toContain("only-image.png");
    expect(html).not.toContain("data-message-bubble");
  });

  test("estimateTimelineMessageHeight 与 44px 紧凑横向胶囊条同步，4 张用户截图不再被虚高估算成 800px+", () => {
    const { effectiveColWidth } = quantizeTimelineColumnWidth(1516);
    const multiImageUserMsg = {
      id: "u-multi",
      role: "USER",
      parts: [
        { type: "image", url: "/api/files/1/content" },
        { type: "image", url: "/api/files/2/content" },
        { type: "image", url: "/api/files/3/content" },
        { type: "image", url: "/api/files/4/content" },
        { type: "text", text: "帮我对比这四张截图" },
      ],
    } as Parameters<typeof estimateTimelineMessageHeight>[0];

    const est = estimateTimelineMessageHeight(multiImageUserMsg, effectiveColWidth);
    expect(est).toBeGreaterThanOrEqual(140);
    expect(est).toBeLessThan(260);
  });

  test("32x32 紧凑图片胶囊统一走 ?thumb=1 物理缩略图旁车，原图解析保持无参直连，草稿图片胶囊支持点击放大", () => {
    expect(resolveThumbnailFileUrl("/api/files/88/content")).toContain(
      "/api/files/88/content?thumb=1",
    );
    expect(resolveThumbnailFileUrl("api/files/88/content")).toContain(
      "/api/files/88/content?thumb=1",
    );
    expect(resolveFileUrl("/api/files/88/content")).not.toContain("thumb=1");
    expect(resolveThumbnailFileUrl("https://cdn.example.com/full.png")).toBe(
      "https://cdn.example.com/full.png",
    );

    const userChipsHtml = renderToStaticMarkup(
      React.createElement(UserMessageAttachments, {
        parts: [
          {
            type: "image",
            url: "/api/files/88/content",
            metadata: { fileName: "huge-4k.png", fileSize: 10_485_760 },
          },
        ],
      }),
    );
    expect(userChipsHtml).toContain("/api/files/88/content?thumb=1");

    const draftChipHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AttachmentChip, {
          part: {
            type: "image",
            url: "/api/files/99/content",
            metadata: { fileName: "draft-shot.png", fileSize: 6_291_456 },
          },
          fallbackLabel: "图片",
          onRemove: () => {},
          onPreviewImage: () => {},
        }),
      ),
    );
    expect(draftChipHtml).toContain("/api/files/99/content?thumb=1");
    expect(draftChipHtml).toContain("cursor-zoom-in");
    expect(draftChipHtml).toContain('role="button"');
  });
});
