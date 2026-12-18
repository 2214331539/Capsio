import { expect, it, vi } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  changeHeadingLevel,
  detectHeadings,
  hasGarbledOutline,
  normalizeOutline,
  readPdfOutline,
  visibleHeadings,
  type PdfHeading,
} from './pdf-outline';

it('recognizes numbered sections and filters repeating headers and captions', () => {
  const lines = [1, 2, 3].flatMap((page) => [
    {
      title: 'Journal of Research 2026',
      page,
      x: 50,
      y: 770,
      height: 800,
      size: 14,
      emphasis: false,
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      title: 'A sentence in the ordinary body of this research paper.',
      page,
      x: 50,
      y: 620 - i * 14,
      height: 800,
      size: 10,
      emphasis: false,
    })),
  ]);
  lines.push(
    { title: '1 Introduction', page: 1, x: 50, y: 700, height: 800, size: 13, emphasis: false },
    { title: '1.1 Motivation', page: 1, x: 50, y: 650, height: 800, size: 11, emphasis: false },
    {
      title: 'Figure 1. Example diagram',
      page: 2,
      x: 50,
      y: 400,
      height: 800,
      size: 14,
      emphasis: false,
    },
    { title: 'References', page: 3, x: 50, y: 700, height: 800, size: 12, emphasis: false },
  );
  expect(detectHeadings(lines, 3).map((entry) => [entry.title, entry.level])).toEqual([
    ['1 Introduction', 0],
    ['1.1 Motivation', 1],
    ['References', 0],
  ]);
});

it('resolves nested native bookmarks without extracting any page text', async () => {
  const pdf = {
    numPages: 3,
    getOutline: async () => [
      {
        title: 'Methods',
        dest: 'methods',
        items: [{ title: 'Setup', dest: [2, { name: 'FitH' }, 400], items: [] }],
      },
    ],
    getDestination: vi.fn(async () => [{ num: 12, gen: 0 }, { name: 'XYZ' }, 0, 650, null]),
    getPageIndex: vi.fn(async () => 1),
    getPage: vi.fn(),
  };
  const result = await readPdfOutline(
    pdf as unknown as PDFDocumentProxy,
    new AbortController().signal,
    vi.fn(),
  );
  expect(result.source).toBe('bookmarks');
  expect(result.entries.map((entry) => [entry.title, entry.page, entry.level])).toEqual([
    ['Methods', 2, 0],
    ['Setup', 3, 1],
  ]);
  expect(pdf.getPage).not.toHaveBeenCalled();
});

it('skips a broken bookmark and falls back to the text when the outline itself is damaged', async () => {
  const pdf = {
    numPages: 3,
    getOutline: async () => [
      { title: 'Broken', dest: 'missing', items: [{ title: 'Child', dest: [1], items: [] }] },
      { title: '', dest: [2], items: [] },
      { title: 'Results', dest: [2], items: [] },
    ],
    getDestination: vi.fn(async () => {
      throw new Error('Invalid destination');
    }),
    getPageIndex: vi.fn(),
    getPage: vi.fn(),
  };
  const result = await readPdfOutline(
    pdf as unknown as PDFDocumentProxy,
    new AbortController().signal,
    vi.fn(),
  );
  expect(result.entries.map((entry) => [entry.title, entry.page, entry.level])).toEqual([
    ['Child', 2, 1],
    ['Results', 3, 0],
  ]);

  const damaged = {
    numPages: 1,
    getOutline: async () => {
      throw new Error('Bad outline');
    },
    getPage: async () => ({
      view: [0, 0, 600, 800],
      getTextContent: async () => ({ items: [], styles: {} }),
    }),
  };
  await expect(
    readPdfOutline(damaged as unknown as PDFDocumentProxy, new AbortController().signal, vi.fn()),
  ).resolves.toMatchObject({ source: 'detected', entries: [] });
});

it('keeps stored outlines within the limits the data layer accepts', () => {
  const outline = normalizeOutline({
    version: 1,
    source: 'manual',
    customized: true,
    entries: [
      { id: 'a', title: '  ', page: 1, level: 0 },
      { id: 'b', title: 'x'.repeat(5000), page: 0, level: 40 },
    ],
  });
  expect(outline.entries).toHaveLength(1);
  expect(outline.entries[0]).toMatchObject({ id: 'b', page: 1, level: 5 });
  expect(outline.entries[0].title).toHaveLength(300);
});

it('recognizes capitalized numbered headings at body size but not numbered sentences', () => {
  const body = Array.from({ length: 12 }, (_, i) => ({
    title: 'Ordinary body text that explains the method in a sentence.',
    page: 1,
    x: 50,
    y: 600 - i * 14,
    height: 800,
    size: 10,
    emphasis: false,
  }));
  const lines = [
    { title: 'I. INTRODUCTION', page: 1, x: 50, y: 700, height: 800, size: 10, emphasis: true },
    {
      title: '1. We propose a method',
      page: 1,
      x: 50,
      y: 650,
      height: 800,
      size: 10,
      emphasis: false,
    },
    ...body,
  ];
  expect(detectHeadings(lines, 1).map((entry) => entry.title)).toEqual(['I. INTRODUCTION']);
});

it('cancels extraction between pages and never cleans up a page owned by the renderer', async () => {
  const controller = new AbortController();
  const cleanup = vi.fn();
  const getPage = vi.fn(async () => ({
    view: [0, 0, 600, 800],
    cleanup,
    getTextContent: async () => ({ items: [], styles: {} }),
  }));
  const pdf = { numPages: 10, getOutline: async () => null, getPage };
  await expect(
    readPdfOutline(pdf as unknown as PDFDocumentProxy, controller.signal, () => controller.abort()),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(getPage).toHaveBeenCalledTimes(1);
  expect(cleanup).not.toHaveBeenCalled();
});

it('reads the headings from the text when the bookmarks only name the paper', async () => {
  const text = [
    {
      str: '1 Introduction',
      transform: [14, 0, 0, 14, 50, 700],
      width: 96,
      height: 14,
      fontName: 'f2',
    },
    {
      str: 'Body text that runs along the whole line in the usual size of the paper.',
      transform: [10, 0, 0, 10, 50, 680],
      width: 420,
      height: 10,
      fontName: 'f1',
    },
    {
      str: 'arXiv:2607.11523v1 [cs.CV] 13 Jul 2026',
      transform: [14, 0, 0, 14, 20, 400],
      width: 200,
      height: 14,
      fontName: 'f2',
    },
  ];
  const paper = (items: unknown[]) => ({
    numPages: 8,
    // Vinci2 bookmarks its title and nothing else.
    getOutline: async () => [{ title: 'A paper', dest: [0], items: [] }],
    getDestination: vi.fn(),
    getPageIndex: vi.fn(),
    getPage: async (page: number) => ({
      view: [0, 0, 600, 800],
      getTextContent: async () => ({ items: page === 1 ? items : [], styles: {} }),
      cleanup: vi.fn(),
    }),
  });
  const signal = new AbortController().signal;
  const detected = await readPdfOutline(
    paper(text) as unknown as PDFDocumentProxy,
    signal,
    vi.fn(),
  );
  expect(detected.source).toBe('detected');
  expect(detected.entries.map((entry) => entry.title).join('|')).toMatch(/Introduction/);
  expect(detected.entries.some((entry) => /arxiv/i.test(entry.title))).toBe(false);
  // With no headings in the text either, the title bookmark is kept.
  const bare = await readPdfOutline(paper([]) as unknown as PDFDocumentProxy, signal, vi.fn());
  expect(bare).toMatchObject({ source: 'bookmarks', entries: [{ title: 'A paper', page: 1 }] });
});

it('extracts a title split into text fragments and keeps PDF coordinates', async () => {
  const items = [
    { str: '2', transform: [13, 0, 0, 13, 50, 700], width: 7, height: 13, fontName: 'g_d0_f2' },
    {
      str: 'Methods',
      transform: [13, 0, 0, 13, 64, 700],
      width: 55,
      height: 13,
      fontName: 'g_d0_f2',
    },
    ...Array.from({ length: 10 }, (_, i) => ({
      str: 'Ordinary research text explaining the proposed method.',
      transform: [10, 0, 0, 10, 50, 650 - i * 14],
      width: 250,
      height: 10,
      fontName: 'g_d0_f1',
    })),
  ];
  const pdf = {
    numPages: 1,
    getOutline: async () => null,
    getPage: async () => ({
      view: [0, 0, 600, 800],
      getTextContent: async () => ({ items, styles: {} }),
    }),
  };
  const result = await readPdfOutline(
    pdf as unknown as PDFDocumentProxy,
    new AbortController().signal,
    vi.fn(),
  );
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({
    title: '2 Methods',
    page: 1,
    level: 0,
    destination: [0, { name: 'XYZ' }, 42, 719.5, null],
  });
});

it('folds subtrees, searches folded titles, and changes a whole subtree depth', () => {
  const entries: PdfHeading[] = [
    { id: 'a', title: 'Introduction', page: 1, level: 0 },
    { id: 'b', title: 'Motivation', page: 2, level: 1 },
    { id: 'c', title: 'Details', page: 2, level: 2 },
    { id: 'd', title: 'Methods', page: 3, level: 0 },
  ];
  expect(visibleHeadings(entries, new Set(['a']), '').map((entry) => entry.id)).toEqual(['a', 'd']);
  expect(visibleHeadings(entries, new Set(['a']), 'details').map((entry) => entry.id)).toEqual([
    'c',
  ]);
  expect(changeHeadingLevel(entries, 'b', -1).map((entry) => entry.level)).toEqual([0, 0, 1, 0]);
  expect(entries[1].level).toBe(1);
  expect(changeHeadingLevel(entries, 'a', 1)).toBe(entries);
});

it('sanitizes translated-PDF control/PUA glyphs and recovers numbered & appendix sections', async () => {
  const items = [
    { str: '1\u0001引言', transform: [13, 0, 0, 13, 50, 740], width: 60, height: 13 },
    { str: '3.4\u0001标注流水线', transform: [12, 0, 0, 12, 50, 700], width: 95, height: 12 },
    {
      str: '4.2 \u0001节所述，以检索来自\u0001 M',
      transform: [11.5, 0, 0, 11.5, 50, 670],
      width: 140,
      height: 11.5,
    },
    {
      str: 'A.\u0001EgoServe\u0001基准',
      transform: [13, 0, 0, 13, 50, 640],
      width: 120,
      height: 13,
    },
    { str: 'A.1\u0001标注细节', transform: [12, 0, 0, 12, 50, 610], width: 85, height: 12 },
    { str: 'B\u0001方法', transform: [13, 0, 0, 13, 50, 580], width: 55, height: 13 },
    {
      str: '1 = 完全不相关或与\u0001GT\u0001矛盾',
      transform: [12, 0, 0, 12, 50, 550],
      width: 160,
      height: 12,
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      str: '这是一段普通的论文正文内容，用来确定正文字号大小。',
      transform: [10, 0, 0, 10, 50, 500 - i * 14],
      width: 300,
      height: 10,
    })),
  ];
  const pdf = {
    numPages: 1,
    getOutline: async () => null,
    getPage: async () => ({
      view: [0, 0, 600, 800],
      getTextContent: async () => ({ items, styles: {} }),
    }),
  };
  const result = await readPdfOutline(
    pdf as unknown as PDFDocumentProxy,
    new AbortController().signal,
    vi.fn(),
  );
  expect(result.entries.map((entry) => [entry.title, entry.level])).toEqual([
    ['1 引言', 0],
    ['3.4 标注流水线', 1],
    ['A. EgoServe 基准', 0],
    ['A.1 标注细节', 1],
    ['B 方法', 0],
  ]);

  const cachedGarbled = {
    version: 1 as const,
    source: 'detected' as const,
    customized: false,
    entries: [{ id: 'x', title: 'A.1\u0001标注\uE001细节\uFFFD', page: 1, level: 1 }],
  };
  expect(hasGarbledOutline(cachedGarbled)).toBe(true);
  expect(hasGarbledOutline({ ...cachedGarbled, customized: true })).toBe(false);
  expect(normalizeOutline(cachedGarbled).entries[0].title).toBe('A.1 标注 细节');
});
