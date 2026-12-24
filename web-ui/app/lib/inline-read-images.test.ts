import { expect, test } from "bun:test";
import { inlineReadImages } from "./inline-read-images";
import type { UIMessagePart } from "~/types";

const url = "data:image/png;base64,AA==";
const read = (path: string): UIMessagePart => ({
  type: "tool", toolName: "read", toolCallId: "id", input: JSON.stringify({ path }),
  output: [{ type: "image", url }], approvalState: { type: "auto" },
});
const text = (text: string): UIMessagePart => ({ type: "text", text });

test("workspace inline images require an earlier unambiguous read", () => {
  const a = read("/a/pic.png");
  const ref = text("before\n![test](pic.png)\nafter");
  expect(inlineReadImages([a, ref], 1)?.map((part) => part.type)).toEqual(["text", "image", "text"]);
  expect(inlineReadImages([ref, a], 0)).toBeNull();
  expect(inlineReadImages([a, read("/b/pic.png"), ref], 2)).toBeNull();
  for (const value of ["~~~\n![](pic.png)\n~~~", "![](../pic.png)", "![](https://host/pic.png)"]) {
    expect(inlineReadImages([a, text(value)], 1)).toBeNull();
  }
});

test("relative Windows references ignore case without folding POSIX paths or guessing", () => {
  const ref = text("![](Pic.PNG)");
  const win = read("C:/Work/Pic.PNG");
  expect(inlineReadImages([win, ref], 1)?.[0].type).toBe("image");
  expect(inlineReadImages([read("/work/pic.png"), ref], 1)).toBeNull();
  expect(inlineReadImages([win, read("D:/other/pic.png"), ref], 2)).toBeNull();
});
