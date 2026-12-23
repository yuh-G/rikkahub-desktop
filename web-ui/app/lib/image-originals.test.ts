import { expect, test } from "bun:test";
import { originalImageUrl, planImageUpload } from "./image-originals";

test("originals follow previews without changing attachment indices", () => {
  const png = new File(["png"], "a.png", { type: "image/png" });
  const gif = new File(["gif"], "b.gif", { type: "image/gif" });
  const jpg = new File(["jpg"], "a.jpg", { type: "image/jpeg" });
  const files = [gif, png, jpg];
  const previews = [gif, jpg, jpg];
  expect(planImageUpload(files, previews, false).uploads).toEqual(previews);
  const plan = planImageUpload(files, previews, true);
  expect(plan.uploads).toHaveLength(4);
  expect(plan.uploads[3]).toBe(png);
  expect([...plan.originals]).toEqual([[1, 3]]);
  expect(originalImageUrl("/api/files/12/content")).toBe("/api/files/12/content");
  expect(originalImageUrl("https://example.org/p.png")).toBeUndefined();
  expect(originalImageUrl("/api/files/../content")).toBeUndefined();
});
