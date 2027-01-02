// backup/android-codec/workspace-tool-adapter.ts — 工作区动作历史的 PC→APP 导出适配层（方案 §9.1B）
// PC 工具层使用 pi（read/write/edit/bash + pi 输出形状），安卓端注册的是
// workspace_read_file/workspace_write_file/workspace_edit_file/workspace_shell 且按
// 自有 JSON 契约渲染（WorkspaceToolUIs.kt）。本层在导出边界做单向纯函数映射，换来安卓原生
// diff view / 终端卡渲染；不改写 PC 内部数据，APP→PC 方向不经此层（PC 渲染器直接认安卓名）。

import { isRecord } from "../../foundation/utils";

const PI_TO_ANDROID_TOOL_NAME: Readonly<Record<string, string>> = {
  read: "workspace_read_file",
  write: "workspace_write_file",
  edit: "workspace_edit_file",
  bash: "workspace_shell",
};

function parseInput(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function joinedText(output: unknown[]): string {
  return output
    .filter(
      (entry): entry is { type: "text"; text: string } =>
        isRecord(entry) && entry.type === "text" && typeof entry.text === "string",
    )
    .map((entry) => entry.text)
    .join("\n");
}

function firstErrorText(output: unknown[]): string | null {
  for (const entry of output) {
    if (isRecord(entry) && typeof entry.error === "string") return entry.error;
  }
  return null;
}

function workspaceDetails(output: unknown[]): Record<string, unknown> | null {
  for (const entry of output) {
    if (!isRecord(entry) || !isRecord(entry.metadata)) continue;
    const workspace = (entry.metadata as { workspace?: unknown }).workspace;
    if (isRecord(workspace) && isRecord(workspace.details)) {
      return workspace.details as Record<string, unknown>;
    }
  }
  return null;
}

function textEntry(
  json: Record<string, unknown>,
  metadata?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "text",
    text: JSON.stringify(json),
    ...(metadata ? { metadata } : {}),
  };
}

function parseBashFailure(message: string): { exitCode?: number; timedOut: boolean } {
  const exitMatch = message.match(/Command exited with code (\d+)\s*$/);
  return {
    ...(exitMatch ? { exitCode: Number(exitMatch[1]) } : {}),
    timedOut: /Command timed out after \d+(?:\.\d+)? seconds\s*$/.test(message),
  };
}

export function adaptWorkspaceToolPartForAndroid(
  part: Record<string, unknown>,
): Record<string, unknown> {
  const piName = String(part.toolName ?? "");
  const androidName = PI_TO_ANDROID_TOOL_NAME[piName];
  if (!androidName || part.type !== "tool") return part;

  const args = parseInput(part.input);
  const output = Array.isArray(part.output) ? part.output : [];
  const adapted: Record<string, unknown> = { ...part, toolName: androidName };
  const error = firstErrorText(output);
  const executed = output.length > 0;

  if (piName === "read") {
    if (executed && error === null) {
      adapted.output = [textEntry({ path: String(args.path ?? ""), text: joinedText(output) })];
    }
    return adapted;
  }

  if (piName === "write") {
    const { content, ...rest } = args;
    adapted.input = JSON.stringify({ ...rest, text: String(content ?? "") });
    if (executed && error === null) {
      adapted.output = [textEntry({ path: String(args.path ?? "") })];
    }
    return adapted;
  }

  if (piName === "edit") {
    const edits = Array.isArray(args.edits) ? args.edits.filter(isRecord) : [];
    const single = edits.length === 1 ? edits[0] : null;
    adapted.input = JSON.stringify({
      path: String(args.path ?? ""),
      ...(single && typeof single.oldText === "string" && typeof single.newText === "string"
        ? { old_text: single.oldText, new_text: single.newText }
        : {}),
    });
    const diff = workspaceDetails(output)?.diff;
    if (executed && error === null) {
      adapted.output = [
        textEntry(
          { path: String(args.path ?? ""), replacements: edits.length },
          typeof diff === "string" && diff ? { diff } : undefined,
        ),
      ];
    }
    return adapted;
  }

  if (executed) {
    if (error === null) {
      const details = workspaceDetails(output);
      const exitCode = typeof details?.exitCode === "number" ? details.exitCode : 0;
      adapted.output = [
        textEntry({ exitCode, stdout: joinedText(output), stderr: "", timedOut: false }),
      ];
    } else {
      const failure = parseBashFailure(error);
      adapted.output = [
        textEntry({
          ...(failure.exitCode !== undefined ? { exitCode: failure.exitCode } : {}),
          stdout: "",
          stderr: error,
          timedOut: failure.timedOut,
        }),
      ];
    }
  }
  return adapted;
}
