/**
 * Extracts pasted files from a clipboard event, inspecting both `clipboardData.files`
 * and `clipboardData.items` (`kind === 'file'`). On Windows WebView2, screenshot tools
 * such as WeChat or Snipaste can expose bitmap images via `.items` even when `.files`
 * is empty.
 */
export function clipboardFiles(
  data: DataTransfer | null | undefined,
  options?: { imagesOnly?: boolean },
): File[] {
  if (!data) return [];
  const files: File[] = [];
  const seen = new Set<string>();
  const accept = (file: File | null) => {
    if (!file) return;
    if (options?.imagesOnly && !file.type.startsWith('image/')) return;
    const key = `${file.name}:${file.size}:${file.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };
  for (const file of Array.from(data.files ?? [])) accept(file);
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file') accept(item.getAsFile());
  }
  return files;
}
