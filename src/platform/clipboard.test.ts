import { describe, expect, it } from 'vitest';
import { clipboardFiles } from './clipboard';

describe('clipboardFiles', () => {
  it('extracts screenshot images exposed only via clipboardData.items', () => {
    const screenshot = new File(['png-bytes'], 'image.png', { type: 'image/png' });
    const data = {
      files: [],
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => screenshot },
      ],
    } as unknown as DataTransfer;

    expect(clipboardFiles(data)).toEqual([screenshot]);
    expect(clipboardFiles(data, { imagesOnly: true })).toEqual([screenshot]);
  });

  it('deduplicates files appearing in both .files and .items and honors imagesOnly', () => {
    const img = new File(['png-bytes'], 'shot.png', { type: 'image/png' });
    const pdf = new File(['pdf-bytes'], 'paper.pdf', { type: 'application/pdf' });
    const data = {
      files: [img, pdf],
      items: [
        { kind: 'file', type: 'image/png', getAsFile: () => img },
        { kind: 'file', type: 'application/pdf', getAsFile: () => pdf },
      ],
    } as unknown as DataTransfer;

    expect(clipboardFiles(data)).toEqual([img, pdf]);
    expect(clipboardFiles(data, { imagesOnly: true })).toEqual([img]);
  });
});
