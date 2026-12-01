import { expect, it, vi } from 'vitest';
import { readDocImage } from './images';
import type { NoteImages } from '../../platform/note-images';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

it('reads stored note images directly and returns data URLs untouched', async () => {
  const images: NoteImages = {
    save: vi.fn(),
    read: vi.fn(async (path) => `data:image/png;base64,from-${path}`),
  };
  expect(await readDocImage('p1', 'data:image/png;base64,abc', images, { desktop: false })).toBe(
    'data:image/png;base64,abc',
  );
  expect(await readDocImage('p1', 'images/fig.png', images, { desktop: false })).toBe(
    'data:image/png;base64,from-images/fig.png',
  );
});

it('falls back to project files for absolute, file://, and relative paths', async () => {
  const images: NoteImages = {
    save: vi.fn(),
    read: vi.fn(async () => {
      throw new Error('not in note-assets');
    }),
  };
  const locate = vi.fn(async (_projectId: string, path: string) => ({
    root: 'F:/work/ai-p1',
    path: path.includes('curve') ? 'figures/curve.png' : 'plot.svg',
  }));
  const readBinary = vi.fn(async (_projectId: string, path: string) =>
    path.endsWith('.svg') ? new TextEncoder().encode('<svg/>') : PNG_BYTES,
  );

  const abs = await readDocImage('p1', 'file:///F:/work/ai-p1/figures/curve.png', images, {
    desktop: true,
    locate,
    readBinary,
  });
  expect(abs).toMatch(/^data:image\/png;base64,/);
  expect(locate).toHaveBeenCalledWith('p1', 'F:/work/ai-p1/figures/curve.png');

  const rel = await readDocImage('p1', 'plot.svg', images, {
    desktop: true,
    locate,
    readBinary,
  });
  expect(rel).toMatch(/^data:image\/svg\+xml;base64,/);
  expect(locate).toHaveBeenCalledWith('p1', 'plot.svg');
});
