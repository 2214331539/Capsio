import type { PDFDocumentProxy } from 'pdfjs-dist';
import '../platform/stream-iteration';

import type { PdfHeading, PdfOutline } from '../domain/pdf-outline';
import { hasGarbledPdfText, sanitizePdfHeading, sanitizePdfText } from './pdf-text';
export type { PdfHeading, PdfOutline } from '../domain/pdf-outline';

interface TextLine {
  title: string;
  x: number;
  y: number;
  size: number;
  /** All capitals. pdf.js text items carry no font weight, so bold is not visible here. */
  emphasis: boolean;
  page: number;
  height: number;
}

const MAX_TITLE = 300;
const MAX_LEVEL = 5;
const MAX_ENTRIES = 10000;

/** Keep every stored outline inside the limits the app data layer accepts. */
export function normalizeOutline(outline: PdfOutline): PdfOutline {
  const entries: PdfHeading[] = [];
  for (const entry of outline.entries) {
    const title = sanitizePdfHeading(entry.title).slice(0, MAX_TITLE);
    if (!title) continue;
    entries.push({
      ...entry,
      id: entry.id.length <= 256 ? entry.id : `entry-${entries.length}`,
      title,
      level: Math.min(MAX_LEVEL, Math.max(0, Math.trunc(entry.level) || 0)),
      page: Math.max(1, Math.trunc(entry.page) || 1),
    });
    if (entries.length === MAX_ENTRIES) break;
  }
  return { ...outline, entries };
}

/**
 * True when an automatically extracted outline contains unmapped PDF control/PUA
 * glyphs (such as `\u0001` from translated CJK fonts) that also interfered with
 * numbered-heading detection and warrants a one-time re-extraction.
 */
export function hasGarbledOutline(outline: PdfOutline): boolean {
  return !outline.customized && outline.entries.some((entry) => hasGarbledPdfText(entry.title));
}

function allCapitals(text: string) {
  const letters = text.replace(/[^\p{L}]/gu, '');
  const cased = letters.replace(/[^\p{Lu}\p{Ll}]/gu, '');
  // CJK characters are caseless \p{L}: a Chinese sentence with an acronym like "GT"
  // must not be mistaken for an English ALL-CAPS heading.
  return cased.length >= 3 && cased.length === letters.length && cased === cased.toUpperCase();
}

const numbered = /^(\d{1,2}(?:\.\d{1,2}){0,4})[.)]?\s+[\p{L}\p{N}「“"'([（【]/u;
const appendixNumbered =
  /^([A-Z](?:\.\d{1,2}){1,3}|[A-Z][.)])\s+[\p{L}\p{N}「“"'([（【]|^([A-Z])\s+\p{Script=Han}/u;
const sectionReference = /^\d{1,2}(?:\.\d{1,2}){0,4}\s*节(?:所述|所示|中|讨论|探讨|介绍)/;
const named =
  /^(?:abstract|introduction|background|related work|method(?:s|ology)?|experiments?|results?|discussion|conclusions?|limitations?|acknowledg(?:e)?ments?|references|bibliography|appendix(?:\s+[A-Z])?|摘要|引言|绪论|相关工作|方法|实验|结果|讨论|结论|参考文献|附录)(?:\s*[:：.]?\s*)$/i;
const caption = /^(?:fig(?:ure)?\.?|table|algorithm|图|表|算法)\s*\d/i;
/** The arXiv identifier printed down the first page's margin. */
const stamp = /^arxiv:\s*\d{4}\.\d{4,5}/i;

/** Keep coordinates in PDF space; zoom and rotation are applied only when navigating. */
export function detectHeadings(lines: TextLine[], pageCount: number): PdfHeading[] {
  const sizes = new Map<number, number>();
  const margins = new Map<string, Set<number>>();
  for (const line of lines) {
    const size = Math.round(line.size * 2) / 2;
    sizes.set(size, (sizes.get(size) ?? 0) + line.title.length);
    if (line.y < line.height * 0.09 || line.y > line.height * 0.93) {
      const key = line.title.toLowerCase().replace(/\d+/g, '#');
      const pages = margins.get(key) ?? new Set<number>();
      pages.add(line.page);
      margins.set(key, pages);
    }
  }
  const bodySize = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;
  const candidates = lines.filter((line) => {
    const text = line.title;
    if (
      text.length < 2 ||
      text.length > 160 ||
      caption.test(text) ||
      stamp.test(text) ||
      /^[^\p{L}\p{N}]*\d+[^\p{L}\p{N}]*$/u.test(text)
    )
      return false;
    if (
      (line.y < line.height * 0.09 || line.y > line.height * 0.93) &&
      (margins.get(text.toLowerCase().replace(/\d+/g, '#'))?.size ?? 0) >=
        Math.max(2, pageCount * 0.35)
    )
      return false;
    if (line.page === 1 && line.y > line.height * 0.8 && line.size > bodySize * 1.5) return false;
    if (sectionReference.test(text)) return false;
    if (named.test(text)) return true;
    const numberedTitle =
      numbered.test(text) ||
      appendixNumbered.test(text) ||
      /^(?:[IVX]{1,5}[.)]|第[一二三四五六七八九十百\d]+[章节])\s*\S/.test(text);
    if (numberedTitle) return line.emphasis || line.size >= bodySize * 1.08;
    return (
      line.size >= bodySize * 1.18 &&
      (line.emphasis || line.size >= bodySize * 1.35) &&
      text.length <= 100 &&
      !/[。；;!?]$/.test(text)
    );
  });
  const headingSizes = [...new Set(candidates.map((line) => Math.round(line.size * 2) / 2))].sort(
    (a, b) => b - a,
  );
  return candidates.map((line, index) => {
    const numbering = line.title.match(numbered);
    const appendix = !numbering ? line.title.match(appendixNumbered) : null;
    const appendixPrefix = appendix ? (appendix[1] ?? appendix[2] ?? '').replace(/[.)]$/, '') : '';
    const level = numbering
      ? numbering[1].split('.').length - 1
      : appendixPrefix
        ? appendixPrefix.split('.').length - 1
        : named.test(line.title)
          ? 0
          : Math.min(2, headingSizes.indexOf(Math.round(line.size * 2) / 2));
    return {
      id: `text-${line.page}-${index}`,
      title: line.title,
      level,
      page: line.page,
      destination: [
        line.page - 1,
        { name: 'XYZ' },
        Math.max(0, line.x - 8),
        line.y + line.size * 1.5,
        null,
      ],
    };
  });
}

/**
 * Bookmarks naming only the paper itself (one entry in a longer document), as
 * in Vinci2; the headings are then read from the text. Also tells a saved
 * outline from before this rule that should be read again.
 */
export function titleOnlyBookmarks(outline: PdfOutline, pageCount: number) {
  return (
    outline.source === 'bookmarks' &&
    !outline.customized &&
    outline.entries.length === 1 &&
    pageCount > 3
  );
}

export async function readPdfOutline(
  pdf: PDFDocumentProxy,
  signal: AbortSignal,
  progress: (page: number) => void,
): Promise<PdfOutline> {
  // A damaged outline falls back to reading the headings from the text.
  const bookmarks = await pdf.getOutline().catch(() => null);
  signal.throwIfAborted();
  // Bookmarks that name only the paper (Vinci2's single title entry) are no outline.
  let titleOnly: PdfOutline | null = null;
  if (bookmarks?.length) {
    const entries: PdfHeading[] = [];
    async function visit(items: NonNullable<typeof bookmarks>, level: number, prefix: string) {
      for (const [index, item] of items.entries()) {
        signal.throwIfAborted();
        const id = `${prefix}-${index}`;
        try {
          const destination =
            typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
          if (destination?.length) {
            const pageIndex =
              typeof destination[0] === 'number'
                ? destination[0]
                : await pdf.getPageIndex(destination[0]);
            if (pageIndex >= 0 && pageIndex < pdf.numPages)
              entries.push({ id, title: item.title, level, page: pageIndex + 1, destination });
          }
        } catch {
          // One broken bookmark must not hide the rest of the outline.
        }
        if (item.items?.length) await visit(item.items, level + 1, id);
      }
    }
    await visit(bookmarks, 0, 'bookmark');
    signal.throwIfAborted();
    const outline = normalizeOutline({
      version: 1,
      source: 'bookmarks',
      customized: false,
      entries,
    });
    if (!titleOnlyBookmarks(outline, pdf.numPages)) {
      if (outline.entries.length) return outline;
    } else titleOnly = outline;
  }
  const lines: TextLine[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    signal.throwIfAborted();
    const page = await pdf.getPage(number);
    const content = await page.getTextContent();
    signal.throwIfAborted();
    const segments = content.items
      .flatMap((item) => {
        if (!('str' in item)) return [];
        const raw = sanitizePdfText(item.str);
        const title = sanitizePdfHeading(raw);
        if (!title) return [];
        return [
          {
            title,
            leadingSpace: /^\s/.test(raw),
            trailingSpace: /\s$/.test(raw),
            x: item.transform[4] as number,
            y: item.transform[5] as number,
            size: Math.hypot(item.transform[2], item.transform[3]) || item.height,
            width: item.width,
          },
        ];
      })
      .sort((a, b) => (Math.abs(a.y - b.y) > 2 ? b.y - a.y : a.x - b.x));
    const pageLines: (TextLine & { end: number; trailingSpace: boolean })[] = [];
    let previous: (TextLine & { end: number; trailingSpace: boolean }) | undefined;
    for (const segment of segments) {
      if (
        previous &&
        Math.abs(previous.y - segment.y) <= 2 &&
        segment.x >= previous.x &&
        segment.x - previous.end < Math.max(12, segment.size * 2) &&
        Math.abs(previous.size - segment.size) < 1
      ) {
        const needsSpace =
          previous.trailingSpace ||
          segment.leadingSpace ||
          segment.x - previous.end > segment.size * 0.15;
        previous.title += (needsSpace ? ' ' : '') + segment.title;
        previous.trailingSpace = segment.trailingSpace;
        previous.end = segment.x + segment.width;
      } else {
        previous = {
          title: segment.title,
          x: segment.x,
          y: segment.y,
          size: segment.size,
          emphasis: false,
          page: number,
          height: page.view[3] - page.view[1],
          end: segment.x + segment.width,
          trailingSpace: segment.trailingSpace,
        };
        pageLines.push(previous);
      }
    }
    for (const line of pageLines) line.emphasis = allCapitals(line.title);
    const mid = (page.view[0] + page.view[2]) / 2;
    const columns =
      pageLines.filter((line) => line.x < mid && line.end < mid + 8).length >= 5 &&
      pageLines.filter((line) => line.x > mid).length >= 5;
    if (columns) {
      // A spanning heading starts a new band. Within a band read the left
      // column before the right, rather than interleaving equal-height lines.
      let band: typeof pageLines = [];
      const flush = () => {
        lines.push(...band.sort((a, b) => Number(a.x > mid) - Number(b.x > mid) || b.y - a.y));
        band = [];
      };
      for (const line of pageLines) {
        if (line.x < mid && line.end > mid + 24) {
          flush();
          lines.push(line);
        } else band.push(line);
      }
      flush();
    } else lines.push(...pageLines);
    progress(number);
    // Yield between pages so scanning never occupies a long synchronous render task.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  signal.throwIfAborted();
  const detected = normalizeOutline({
    version: 1,
    source: 'detected',
    customized: false,
    entries: detectHeadings(lines, pdf.numPages),
  });
  return detected.entries.length || !titleOnly ? detected : titleOnly;
}

export function visibleHeadings(entries: PdfHeading[], collapsed: Set<string>, query: string) {
  const text = query.trim().toLocaleLowerCase();
  let foldedLevel = Infinity;
  return entries.filter((entry) => {
    if (entry.hidden) return false;
    if (text) return entry.title.toLocaleLowerCase().includes(text);
    if (entry.level <= foldedLevel) foldedLevel = Infinity;
    if (entry.level > foldedLevel) return false;
    if (collapsed.has(entry.id)) foldedLevel = entry.level;
    return true;
  });
}

/** A chapter moves as a subtree, so correcting its depth never strands its children. */
export function changeHeadingLevel(entries: PdfHeading[], id: string, delta: number) {
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0) return entries;
  const level = entries[index].level;
  if (delta > 0 && (index === 0 || entries[index - 1].level < level)) return entries;
  let end = index + 1;
  while (end < entries.length && entries[end].level > level) end++;
  if (level + delta < 0 || entries.slice(index, end).some((entry) => entry.level + delta > 5))
    return entries;
  return entries.map((entry, i) =>
    i >= index && i < end ? { ...entry, level: entry.level + delta } : entry,
  );
}
