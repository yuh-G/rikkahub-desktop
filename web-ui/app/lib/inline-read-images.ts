import type { UIMessagePart } from "~/types";

function imagePath(value: unknown) {
  if (typeof value !== "string") return null;
  const path = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(path)) return null;
  if (/[\x00-\x1f:?#%]/.test(path.replace(/^[a-z]:\//i, ""))) return null;
  if (path.split("/").some((part) => part === "." || part === "..")) return null;
  return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
}

// Only reuse images returned by earlier read calls. Never fetch paths from model text.
export function inlineReadImages(parts: UIMessagePart[], index: number): UIMessagePart[] | null {
  const part = parts[index];
  if (part?.type !== "text" || !part.text.includes("![")) return null;
  const images = new Map<string, string>();
  for (const tool of parts.slice(0, index)) {
    if (tool.type !== "tool" || tool.toolName !== "read") continue;
    const image = tool.output.find((item) => item.type === "image");
    if (!image || !/^data:image\/(png|jpeg|gif|webp|avif);base64,/i.test(image.url)) continue;
    try {
      const input = JSON.parse(tool.input);
      const path = imagePath(input.path ?? input.file_path);
      if (path) images.set(path, image.url);
    } catch {
      // Partial or malformed tool input has no reliable path.
    }
  }
  if (!images.size) return null;

  const result: UIMessagePart[] = [];
  let offset = 0;
  let fence = "";
  for (const line of part.text.matchAll(/^ {0,3}(?:(\x60{3,}|~{3,})(.*)|!\[([^\]\r\n]*)\]\(([^\r\n]+)\)[ \t]*\r?)$/gm)) {
    const [, marker, rest, alt, target] = line;
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !rest.trim()) fence = "";
      continue;
    }
    if (fence) continue;
    const path = imagePath(target);
    if (!path) continue;
    const relative = !/^(?:[a-z]:)?\//i.test(path);
    const hits = [...images.keys()].filter((key) => {
      if (key === path) return true;
      const suffix = /^[a-z]:\//i.test(key) ? path.toLowerCase() : path;
      return relative && key.endsWith("/" + suffix);
    });
    if (hits.length !== 1) continue;
    const before = part.text.slice(offset, line.index);
    if (before.trim()) result.push({ ...part, text: before });
    result.push({ type: "image", url: images.get(hits[0])!, metadata: { fileName: alt || path } });
    offset = line.index + line[0].length;
  }
  if (!result.length) return null;
  const tail = part.text.slice(offset);
  if (tail.trim()) result.push({ ...part, text: tail });
  return result;
}
