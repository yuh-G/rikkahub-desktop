export function planImageUpload(files: File[], previews: File[], keep: boolean) {
  const uploads = previews.slice();
  const originals = new Map<number, number>();
  if (keep) {
    files.forEach((file, i) => {
      if (file === previews[i] || !/^image\/(png|jpeg|webp|avif|bmp)$/i.test(file.type)) return;
      originals.set(i, uploads.length);
      uploads.push(file);
    });
  }
  return { uploads, originals };
}

export function originalImageUrl(value: unknown) {
  return typeof value === "string" && /^\/api\/files\/[1-9]\d*\/content$/.test(value) ? value : undefined;
}
