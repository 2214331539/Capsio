import { useCallback, useEffect, useState, type RefObject } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  clearTextLayerHighlights,
  findInPdf,
  highlightTextLayer,
  type PdfFindMatch,
} from './pdf-find';

/** In-document PDF search state, text-layer match highlighting, and match stepping. */
export function usePdfFind({
  document,
  pagesRef,
  textsRef,
  currentPageRef,
  page,
  visible,
  navigate,
}: {
  document: PDFDocumentProxy | null;
  pagesRef: RefObject<HTMLDivElement | null>;
  textsRef: RefObject<Map<number, string>>;
  currentPageRef: RefObject<{ page: number }>;
  page: number;
  visible: Set<number>;
  navigate(page: number): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<PdfFindMatch[]>([]);
  const [index, setIndex] = useState(0);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open || !document) {
      setMatches([]);
      setIndex(0);
      setSearching(false);
      clearTextLayerHighlights(pagesRef.current);
      return;
    }
    const needle = query.trim();
    if (!needle) {
      setMatches([]);
      setIndex(0);
      setSearching(false);
      clearTextLayerHighlights(pagesRef.current);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      void findInPdf(document, needle, textsRef.current, controller.signal).then((found) => {
        if (controller.signal.aborted) return;
        setMatches(found);
        setSearching(false);
        const onCurrent = found.findIndex((m) => m.page >= currentPageRef.current.page);
        const nextIdx = onCurrent >= 0 ? onCurrent : 0;
        setIndex(nextIdx);
        if (found[nextIdx] && found[nextIdx].page !== currentPageRef.current.page) {
          navigate(found[nextIdx].page);
        }
      });
    }, 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [currentPageRef, document, navigate, open, pagesRef, query, textsRef]);

  const applyHighlights = useCallback(() => {
    const host = pagesRef.current;
    if (!host) return;
    if (!open || !query.trim()) {
      clearTextLayerHighlights(host);
      return;
    }
    const active = matches[index];
    let focusedMark: HTMLElement | null = null;
    for (const pageNode of host.querySelectorAll<HTMLElement>('[data-pdf-page]')) {
      const num = Number(pageNode.dataset.pdfPage);
      const layer = pageNode.querySelector<HTMLElement>('.textLayer');
      if (!layer) continue;
      const mark = highlightTextLayer(
        layer,
        query,
        active && active.page === num ? active.occurrenceOnPage : null,
      );
      if (mark) focusedMark = mark;
    }
    focusedMark?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [index, matches, open, pagesRef, query]);

  useEffect(() => {
    applyHighlights();
  }, [applyHighlights, page, visible]);

  const step = useCallback(
    (delta: number) => {
      if (!matches.length) return;
      const nextIdx = (index + delta + matches.length) % matches.length;
      setIndex(nextIdx);
      const target = matches[nextIdx];
      if (target && target.page !== currentPageRef.current.page) navigate(target.page);
    },
    [currentPageRef, index, matches, navigate],
  );

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);

  return {
    open,
    setOpen,
    query,
    setQuery,
    matches,
    index,
    searching,
    step,
    close,
    applyHighlights,
  };
}
