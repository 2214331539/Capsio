import { invoke } from '@tauri-apps/api/core';

export interface NoteImages {
  save(file: File): Promise<string>;
  read(path: string): Promise<string>;
}

const MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

/** Whether a picked/pasted/dropped file is a supported note image (even if OS omits MIME type). */
export function isNoteImageFile(file: Pick<File, 'type' | 'name'>) {
  const mime = file.type.toLowerCase();
  if (MIME_TYPES.has(mime)) return true;
  return !mime && IMAGE_EXT.test(file.name);
}

function decodePath(path: string) {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/** Images stay on disk; Markdown contains portable relative references, not base64. */
export function noteImages(projectId: string, paperId?: string): NoteImages {
  return {
    async save(file) {
      if (!isNoteImageFile(file) || file.size > 8 * 1024 * 1024)
        throw new Error('图片需为 PNG、JPEG、WebP 或 GIF，且不超过 8 MiB。');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      return invoke<string>('note_image', {
        projectId,
        paperId: paperId ?? null,
        operation: { op: 'save', data },
      });
    },
    read: async (path) =>
      invoke<string>('note_image', {
        projectId,
        paperId: paperId ?? null,
        operation: { op: 'read', path: decodePath(path) },
      }),
  };
}
