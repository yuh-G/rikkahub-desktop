// 全面审查 5-1(P0)单元回归:恢复时新文件 id 的安全下界,绝不回到已被占用的 id 空间。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultState } from "../app-config/defaults";
import {
  collectAllPcFileRefs,
  nextFileIdSafeFloor,
  remapGeneratedImagesLedger,
  remapPcFileRefsInJson,
} from "./index";
import { setState, state } from "../persistence/json-store";
import type { GeneratedImage, State } from "../foundation/types";

const priorState = state;
afterAll(() => setState(priorState ?? (defaultState() as unknown as State)));

describe("nextFileIdSafeFloor", () => {
  test("取内存 nextFileId、files 账本、磁盘文件名三者最大", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-fileid-"));
    writeFileSync(join(dir, "12.png"), "x");
    writeFileSync(join(dir, "30"), "x"); // 无扩展名的落盘文件也要认
    writeFileSync(join(dir, "notes.txt"), "x"); // 非数字名忽略
    writeFileSync(join(dir, "restored-999-7.png"), "x"); // 恢复批次文件不算 id 空间
    setState({ nextFileId: 5, files: [{ id: 9 }] } as unknown as State);

    expect(nextFileIdSafeFloor(dir)).toBe(31); // 磁盘 30 号最大 → 31
  });

  test("内存账本比磁盘大时以账本为准", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-fileid2-"));
    writeFileSync(join(dir, "3.png"), "x");
    setState({ nextFileId: 100, files: [] } as unknown as State);
    expect(nextFileIdSafeFloor(dir)).toBe(100);
  });

  test("目录不存在/state 为空时回退 1(全新安装)", () => {
    setState(undefined as unknown as State);
    expect(nextFileIdSafeFloor(join(tmpdir(), "rkh-不存在的目录"))).toBe(1);
  });
});

describe("单源 fileId 重映射与 metadata.fileId 同级 URL 作用域守卫", () => {
  test("单遍同步改写本地附件 URL、匹配 metadata.fileId 与画室账本，绝不误伤外部 URL 或编号不匹配的第三方载荷", () => {
    const idMap = new Map<number, number>([
      [1, 2],
      [2, 3],
    ]);

    const settings = {
      displaySetting: { userAvatar: { type: "url", url: "/api/files/1/content" } },
    };
    const remappedSettings = remapPcFileRefsInJson(settings, idMap);
    expect(remappedSettings.displaySetting.userAvatar.url).toBe("/api/files/2/content");

    const ledger = remapGeneratedImagesLedger(
      [
        {
          id: "10",
          url: "/api/files/1/content",
          fileId: 1,
          maskFileId: 2,
          sourceFileIds: [1, 2, 7],
          sourcePaths: "1,2,7",
        } as unknown as GeneratedImage,
      ],
      idMap,
    );
    expect(ledger[0]).toMatchObject({
      url: "/api/files/2/content",
      fileId: 2,
      maskFileId: 3,
      sourceFileIds: [2, 3, 7],
      sourcePaths: "2,3,7",
    });

    // 本地消息附件（url 与 metadata.fileId 同号）及无 url 纯附件载体均同步更新
    const localParts = [
      { type: "document", url: "/api/files/1/content", metadata: { fileId: 1 } },
      { type: "attachment_draft", metadata: { fileId: 2 } },
    ];
    expect(remapPcFileRefsInJson(localParts, idMap)).toEqual([
      { type: "document", url: "/api/files/2/content", metadata: { fileId: 2 } },
      { type: "attachment_draft", metadata: { fileId: 3 } },
    ]);

    // 外部链接或指向不同文件编号的无关对象：metadata.fileId 与顶层无关 fileId 均严禁误改，也不进入引用收集集
    const unrelated = [
      { url: "https://example.org/doc", metadata: { fileId: 1 }, fileId: 1 },
      { url: "/api/files/7/content", metadata: { fileId: 1 }, fileId: 1 },
    ];
    expect(remapPcFileRefsInJson(unrelated, idMap)).toEqual(unrelated);
    expect([...collectAllPcFileRefs(unrelated)]).toEqual([7]);
  });
});
