/**
 * Document image loading: reads images stored in the project's note assets (`images/…`,
 * `attachments/…`) and falls back to locating local/project image files (e.g. charts the AI
 * wrote in the AI workspace or experiment folders) as data URLs so both the editor and Word
 * export can render them under the desktop CSP.
 */
import { isTauri } from '../../platform/native';
import type { NoteImages } from '../../platform/note-images';
import { locateFile, nativeResearch } from '../../platform/research';
import { localImagePath, localPath } from '../../components/markdown/Markdown';

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

function detectMime(bytes: Uint8Array, path: string): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp';
  const ext = path.split('.').at(-1)?.toLowerCase() ?? '';
  return EXT_MIME[ext] ?? '';
}

function bytesToDataUrl(bytes: Uint8Array, mime: string) {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return `data:${mime};base64,${btoa(binary)}`;
}

async function readProjectImage(
  projectId: string,
  path: string,
  locate = locateFile,
  readBinary = nativeResearch.readBinary,
): Promise<string> {
  if (!readBinary) throw new Error('图片不在这台电脑上');
  const located = await locate(projectId, path);
  if (!located) throw new Error('图片不在这台电脑上');
  const bytes = await readBinary(projectId, located.path, located.root);
  const mime = detectMime(bytes, located.path);
  if (!mime) throw new Error('不支持的图片格式');
  return bytesToDataUrl(bytes, mime);
}

export async function readDocImage(
  projectId: string,
  asset: string,
  images: NoteImages,
  options?: {
    locate?: typeof locateFile;
    readBinary?: typeof nativeResearch.readBinary;
    desktop?: boolean;
  },
): Promise<string> {
  const trimmed = asset.trim();
  if (!trimmed) throw new Error('图片路径为空');
  if (/^data:image\//i.test(trimmed)) return trimmed;
  const locate = options?.locate ?? locateFile;
  const readBinary = options?.readBinary ?? nativeResearch.readBinary;
  const desktop = options?.desktop ?? isTauri();
  const absolute = localPath(trimmed);
  if (absolute) {
    if (!desktop) throw new Error('图片不在这台电脑上');
    return readProjectImage(projectId, absolute, locate, readBinary);
  }
  try {
    return await images.read(trimmed);
  } catch (reason) {
    const relative = localImagePath(trimmed);
    if (desktop && relative) return readProjectImage(projectId, relative, locate, readBinary);
    throw reason;
  }
}
