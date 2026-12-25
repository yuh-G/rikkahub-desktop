// Shared by the renderer and the API. Keep the wire format to inline-code paths.
export function imageReferences(text: string): string[] {
  const found = new Set<string>();
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    for (const match of line.matchAll(/\x60([^\x60\r\n]+)\x60/g)) {
      const path = match[1];
      if (!/^(?:[a-z]:[\\/]|\/(?!\/)).+\.(png|jpe?g|gif|webp)$/i.test(path)) continue;
      if (/[\x00-\x1f<>:"|?*\u202a-\u202e\u2066-\u2069]/.test(path.replace(/^[a-z]:/i, ""))) continue;
      if (path.split(/[\\/]/).some((entry) => entry === ".." || entry === ".")) continue;
      found.add(path);
    }
  }
  return [...found];
}
