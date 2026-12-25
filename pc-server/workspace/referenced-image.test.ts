import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { message } from "../foundation/utils";
import { referencedImage } from "./referenced-image";
import { imageReferences } from "./image-references";

test("only trusted, selected assistant references can preview local images", async () => {
  const root = mkdtempSync(join(tmpdir(), "rkh-preview-"));
  try {
    const path = join(root, "example.png");
    const tick = String.fromCharCode(96);
    const text = tick + path + tick;
    expect(imageReferences("~~~\n" + text + "\n~~~")).toEqual([]);
    expect(imageReferences("![](local.png)\n" + text + "\n" + text)).toEqual([path]);
    const msg = message("ASSISTANT", [{ type: "text", text }]);
    const conv = { workspaceId: "w", messages: [{ id: "n", messages: [msg], selectIndex: 0 }] };
    const ws = { id: "w", root, trustedAt: 1, permissionPreset: "confirm_each" as const };
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    writeFileSync(path, Buffer.from(data, "base64"));
    expect(await referencedImage(conv, ws, msg.id, path)).toBe("data:image/png;base64," + data);
    expect(await referencedImage(conv, ws, "other", path)).toBeNull();
    expect(await referencedImage(conv, { ...ws, trustedAt: null }, msg.id, path)).toBeNull();
    expect(await referencedImage(conv, ws, msg.id, path + ".png")).toBeNull();
    expect(await referencedImage(conv, { ...ws, id: "different" }, msg.id, path)).toBeNull();
    const user = message("USER", [{ type: "text", text }]);
    const switched = { ...conv, messages: [{ id: "n", messages: [msg, user], selectIndex: 1 }] };
    expect(await referencedImage(switched, ws, msg.id, path)).toBeNull();
    expect(await referencedImage(switched, ws, user.id, path)).toBeNull();
    const other = { ...ws, root: join(root, "sub") };
    await expect(referencedImage(conv, other, msg.id, path)).rejects.toThrow();
    expect(await referencedImage(conv, { ...other, permissionPreset: "full_access" }, msg.id, path)).toBeTruthy();
    writeFileSync(path, "text");
    expect(await referencedImage(conv, ws, msg.id, path)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
