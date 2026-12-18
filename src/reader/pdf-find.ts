import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { sanitizePdfText } from './pdf-text';

export type PdfFindMatch = {
  /** 1-based page number. */
  page: number;
  /** 0-based occurrence index within that page. */
  occurrenceOnPage: number;
};

/** Counts non-overlapping case-insensitive occurrences of `needle` inside `haystack`. */
export function countMatches(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  const lower = haystack.toLowerCase();
  const target = needle.toLowerCase();
  let count = 0;
  let from = 0;
  while (from <= lower.length - target.length) {
    const at = lower.indexOf(target, from);
    if (at === -1) break;
    count += 1;
    from = at + target.length;
  }
  return count;
}

/** Searches all pages in `pdf` (reusing already extracted page text when available). */
export async function findInPdf(
  pdf: PDFDocumentProxy,
  query: string,
  cachedTexts: Map<number, string>,
  signal: AbortSignal,
): Promise<PdfFindMatch[]> {
  const needle = query.trim();
  if (!needle) return [];
  const matches: PdfFindMatch[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    if (signal.aborted) return [];
    let text = cachedTexts.get(pageNumber);
    if (text === undefined) {
      try {
        const pdfPage = await pdf.getPage(pageNumber);
        if (signal.aborted) return [];
        const content = await pdfPage.getTextContent();
        if (signal.aborted) return [];
        text = (content?.items ?? [])
          .map((item) => ('str' in item ? sanitizePdfText(item.str) : ''))
          .join(' ')
          .slice(0, 24000);
        cachedTexts.set(pageNumber, text);
      } catch {
        text = '';
      }
    }
    const count = countMatches(text, needle);
    for (let occurrenceOnPage = 0; occurrenceOnPage < count; occurrenceOnPage += 1)
      matches.push({ page: pageNumber, occurrenceOnPage });
  }
  return matches;
}

/** Removes any highlight `<mark>` wrappers previously inserted by `highlightTextLayer`. */
export function clearTextLayerHighlights(root: ParentNode | null | undefined) {
  if (!root) return;
  const marks = root.querySelectorAll('mark.pdf-find-match');
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(mark.ownerDocument.createTextNode(mark.textContent ?? ''), mark);
    parent.normalize();
  }
}

/**
 * Highlights case-insensitive matches of `query` inside a rendered PDF.js `.textLayer`
 * without altering layout geometry, returning the active `<mark>` element if present on this layer.
 */
export function highlightTextLayer(
  layer: HTMLElement | null | undefined,
  query: string,
  activeOccurrenceOnPage: number | null,
): HTMLElement | null {
  if (!layer) return null;
  clearTextLayerHighlights(layer);
  const needle = query.trim();
  if (!needle) return null;
  const lowerNeedle = needle.toLowerCase();
  const doc = layer.ownerDocument;
  const walker = doc.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    if (current.nodeValue && current.nodeValue.trim().length > 0) nodes.push(current as Text);
    current = walker.nextNode();
  }
  let seen = 0;
  let activeEl: HTMLElement | null = null;
  for (const node of nodes) {
    const text = node.nodeValue ?? '';
    const lower = text.toLowerCase();
    let idx = lower.indexOf(lowerNeedle);
    if (idx === -1) continue;
    const frag = doc.createDocumentFragment();
    let cursor = 0;
    while (idx !== -1) {
      if (idx > cursor) frag.append(doc.createTextNode(text.slice(cursor, idx)));
      const mark = doc.createElement('mark');
      mark.className = 'pdf-find-match';
      if (activeOccurrenceOnPage !== null && seen === activeOccurrenceOnPage) {
        mark.classList.add('is-current');
        activeEl = mark;
      }
      mark.textContent = text.slice(idx, idx + needle.length);
      frag.append(mark);
      seen += 1;
      cursor = idx + needle.length;
      idx = lower.indexOf(lowerNeedle, cursor);
    }
    if (cursor < text.length) frag.append(doc.createTextNode(text.slice(cursor)));
    node.parentNode?.replaceChild(frag, node);
  }
  return activeEl;
}
