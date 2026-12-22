import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { BookmarkPlus, Check, RefreshCw, Sparkles } from 'lucide-react';
import {
  TextLayer,
  type PageViewport,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { t } from '../../i18n';
import type { PaperAnnotation } from '../../platform/library';
import { toBox } from '../../reader/annotations';
import { sanitizePdfHeading, sanitizePdfText } from '../../reader/pdf-text';
import { blocksOf, rectsFor, type Block, type TextAnchor } from '../../reader/text-anchor';
import { BottomSheet } from '../components/BottomSheet';

export type ReaderTint = 'default' | 'sepia' | 'dark';

export type OutlineItem = {
  title: string;
  page: number;
  depth: number;
};

export type PageMeta = {
  unit: PageViewport;
  blocks: Block[];
  version: TextAnchor['from'];
};

export function parseAnnotations(record: Record<string, unknown>): PaperAnnotation[] {
  const raw = record.annotations;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is PaperAnnotation =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as PaperAnnotation).id === 'string' &&
      typeof (item as PaperAnnotation).page === 'number' &&
      Array.isArray((item as PaperAnnotation).rects),
  );
}

/**
 * Single virtualized PDF page with canvas, selectable pdf.js TextLayer, and PC-compatible
 * highlight overlays. Renders only within `visiblePage ± 1` and caps DPR at 2 to prevent OOM.
 */
function VirtualPdfPage({
  doc,
  pageNumber,
  viewportWidth,
  zoom,
  active,
  aspectRatio,
  version,
  annotations,
  activeAnnotationId,
  onSelectAnnotation,
  onRegisterPageMeta,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  viewportWidth: number;
  zoom: number;
  active: boolean;
  aspectRatio: number;
  version: TextAnchor['from'];
  annotations: PaperAnnotation[];
  activeAnnotationId: string | null;
  onSelectAnnotation(annotation: PaperAnnotation): void;
  onRegisterPageMeta(key: string, meta: PageMeta | null): void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [unit, setUnit] = useState<PageViewport | null>(null);
  const [blocks, setBlocks] = useState<Block[]>([]);
  const displayWidth = Math.max(240, Math.round(viewportWidth * zoom));
  const displayHeight = Math.round(displayWidth * aspectRatio);
  const metaKey = `${version}:${pageNumber}`;

  useEffect(() => {
    if (!active) {
      onRegisterPageMeta(metaKey, null);
      return;
    }
    let cancelled = false;
    let renderTask: { cancel(): void; promise: Promise<unknown> } | null = null;
    let textLayer: TextLayer | null = null;
    const canvas = canvasRef.current;

    void doc
      .getPage(pageNumber)
      .then(async (page) => {
        if (cancelled) return;
        const currentCanvas = canvasRef.current;
        const textNode = textLayerRef.current;
        if (!currentCanvas) return;
        const base = page.getViewport({ scale: 1 });
        const scale = displayWidth / base.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: scale * dpr });
        const cssViewport = page.getViewport({ scale });
        currentCanvas.width = Math.ceil(viewport.width);
        currentCanvas.height = Math.ceil(viewport.height);
        const context = currentCanvas.getContext('2d');
        if (!context) return;

        setUnit(base);
        renderTask = page.render({ canvasContext: context, viewport, canvas: currentCanvas });
        await renderTask.promise;
        if (cancelled) return;

        const rawContent = await page.getTextContent();
        if (cancelled) return;
        const content = {
          ...rawContent,
          items: rawContent.items.map((item) =>
            'str' in item ? { ...item, str: sanitizePdfText(item.str) } : item,
          ),
        };
        const pageBlocks = blocksOf(content.items);
        setBlocks(pageBlocks);
        onRegisterPageMeta(metaKey, { unit: base, blocks: pageBlocks, version });

        if (textNode) {
          textNode.replaceChildren();
          textNode.style.setProperty('--scale-factor', String(scale));
          textLayer = new TextLayer({
            textContentSource: content,
            container: textNode,
            viewport: cssViewport,
          });
          await textLayer.render().catch(() => {});
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // Ignore cancellation race.
      }
      try {
        textLayer?.cancel();
      } catch {
        // Ignore text layer cancellation race.
      }
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      onRegisterPageMeta(metaKey, null);
    };
  }, [active, displayWidth, doc, metaKey, onRegisterPageMeta, pageNumber, version]);

  const scale = unit ? displayWidth / unit.width : 1;
  const pageAnnotations = useMemo(() => {
    if (!unit || annotations.length === 0) return [];
    return annotations.map((ann) => {
      const resolvedRects =
        ann.anchor && ann.anchor.from !== version
          ? (rectsFor(ann.anchor, blocks) ?? ann.rects)
          : ann.rects;
      return {
        annotation: ann,
        boxes: resolvedRects.map((rect) => toBox(rect, unit, scale)),
      };
    });
  }, [annotations, blocks, scale, unit, version]);

  return (
    <div
      className="cm-pdf-page"
      data-page={pageNumber}
      data-version={version}
      style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
    >
      {active ? (
        <>
          <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
          {pageAnnotations.length > 0 ? (
            <div className="cm-pdf-highlights" aria-hidden="true">
              {pageAnnotations.map(({ annotation, boxes }) =>
                boxes.map((box, index) => (
                  <button
                    key={`${annotation.id}-${index}`}
                    type="button"
                    className={`cm-pdf-highlight${activeAnnotationId === annotation.id ? ' is-active' : ''}`}
                    style={{
                      left: `${box.left}px`,
                      top: `${box.top}px`,
                      width: `${Math.max(4, box.width)}px`,
                      height: `${Math.max(4, box.height)}px`,
                      backgroundColor: annotation.color,
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectAnnotation(annotation);
                    }}
                  />
                )),
              )}
            </div>
          ) : null}
          <div ref={textLayerRef} className="cm-pdf-text-layer textLayer" />
        </>
      ) : (
        <div className="cm-pdf-placeholder">{pageNumber}</div>
      )}
    </div>
  );
}

/**
 * Scrollable virtualized PDF document pane with pinch-to-zoom, selectable text layer,
 * and synced highlight overlays.
 */
export function PdfDocumentPane({
  doc,
  zoom,
  tint,
  targetPage,
  version,
  annotations,
  activeAnnotationId,
  onZoomChange,
  onPageChange,
  onToggleChrome,
  onSelectAnnotation,
  onRegisterPageMeta,
}: {
  doc: PDFDocumentProxy;
  zoom: number;
  tint: ReaderTint;
  targetPage: number;
  version: TextAnchor['from'];
  annotations: PaperAnnotation[];
  activeAnnotationId: string | null;
  onZoomChange(nextZoom: number): void;
  onPageChange(page: number, ratio: number): void;
  onToggleChrome(): void;
  onSelectAnnotation(annotation: PaperAnnotation): void;
  onRegisterPageMeta(key: string, meta: PageMeta | null): void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState(360);
  const [aspectRatio, setAspectRatio] = useState(1.414);
  const [visiblePage, setVisiblePage] = useState(targetPage);
  const programmaticRef = useRef(false);
  const pinchRef = useRef<{ dist: number; startZoom: number } | null>(null);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = () => setPaneWidth(Math.max(260, el.clientWidth - 20));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let alive = true;
    void doc
      .getPage(1)
      .then((page) => {
        if (!alive) return;
        const vp = page.getViewport({ scale: 1 });
        if (vp.width > 0) setAspectRatio(vp.height / vp.width);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [doc]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const clamped = Math.max(1, Math.min(doc.numPages, targetPage));
    if (Math.abs(clamped - visiblePage) < 1) return;
    const node = el.querySelector<HTMLElement>(`[data-page="${clamped}"]`);
    if (node) {
      programmaticRef.current = true;
      el.scrollTop = Math.max(0, node.offsetTop - 12);
      setVisiblePage(clamped);
      requestAnimationFrame(() => {
        programmaticRef.current = false;
      });
    }
  }, [doc.numPages, targetPage, visiblePage]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || programmaticRef.current) return;
    const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
    const ratio = el.scrollTop / maxScroll;
    const pages = el.querySelectorAll<HTMLElement>('[data-page]');
    const mid = el.scrollTop + el.clientHeight * 0.35;
    let found = 1;
    for (const node of pages) {
      if (node.offsetTop <= mid) found = Number(node.dataset.page) || 1;
      else break;
    }
    setVisiblePage(found);
    onPageChange(found, ratio);
  }, [onPageChange]);

  const pageNumbers = useMemo(
    () => Array.from({ length: doc.numPages }, (_, index) => index + 1),
    [doc.numPages],
  );

  const byPage = useMemo(() => {
    const map = new Map<number, PaperAnnotation[]>();
    for (const ann of annotations) {
      const pageNum = ann.page + 1;
      const list = map.get(pageNum) ?? [];
      list.push(ann);
      map.set(pageNum, list);
    }
    return map;
  }, [annotations]);

  return (
    <div
      ref={scrollerRef}
      className={`cm-pdf-scroller cm-tint-${tint}`}
      onScroll={handleScroll}
      onTouchStart={(event) => {
        if (event.touches.length === 2) {
          const [a, b] = [event.touches[0], event.touches[1]];
          pinchRef.current = {
            dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
            startZoom: zoom,
          };
        }
      }}
      onTouchMove={(event) => {
        if (event.touches.length === 2 && pinchRef.current) {
          const [a, b] = [event.touches[0], event.touches[1]];
          const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
          const ratio = dist / Math.max(20, pinchRef.current.dist);
          const next = Math.max(
            0.75,
            Math.min(2.2, Math.round(pinchRef.current.startZoom * ratio * 20) / 20),
          );
          onZoomChange(next);
        }
      }}
      onTouchEnd={() => {
        pinchRef.current = null;
      }}
      onClick={(event) => {
        if (window.getSelection()?.toString().trim()) return;
        if ((event.target as HTMLElement).closest('button, input, a')) return;
        onToggleChrome();
      }}
    >
      <div className="cm-pdf-stack">
        {pageNumbers.map((num) => (
          <VirtualPdfPage
            key={num}
            doc={doc}
            pageNumber={num}
            viewportWidth={paneWidth}
            zoom={zoom}
            aspectRatio={aspectRatio}
            active={Math.abs(num - visiblePage) <= 1}
            version={version}
            annotations={byPage.get(num) ?? []}
            activeAnnotationId={activeAnnotationId}
            onSelectAnnotation={onSelectAnnotation}
            onRegisterPageMeta={onRegisterPageMeta}
          />
        ))}
      </div>
    </div>
  );
}

export function MobileTranslateSheet({
  open,
  title,
  source,
  result,
  loading,
  error,
  saved,
  onClose,
  onSave,
  onAskAi,
}: {
  open: boolean;
  title: string;
  source: string;
  result: string;
  loading: boolean;
  error: string | null;
  saved: boolean;
  onClose(): void;
  onSave(): void;
  onAskAi(): void;
}) {
  return (
    <BottomSheet open={open} title={t('划词快译')} subtitle={title} onClose={onClose}>
      <div className="cm-translate-sheet">
        <blockquote className="cm-translate-source">{source}</blockquote>
        {error ? (
          <div className="cm-inline-alert" role="alert">
            {error}
          </div>
        ) : loading ? (
          <div className="cm-translate-loading">
            <RefreshCw size={16} className="cm-spin" />
            <span>{t('正在翻译选段…')}</span>
          </div>
        ) : result ? (
          <>
            <div className="cm-translate-result">
              <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>
                {result}
              </ReactMarkdown>
            </div>
            <div className="cm-button-pair">
              <button type="button" className="cm-btn-secondary" disabled={saved} onClick={onSave}>
                {saved ? <Check size={14} /> : <BookmarkPlus size={14} />}
                <span>{saved ? t('已存入笔记') : t('存入笔记')}</span>
              </button>
              <button type="button" className="cm-btn-primary" onClick={onAskAi}>
                <Sparkles size={14} />
                <span>{t('深入问 AI')}</span>
              </button>
            </div>
          </>
        ) : null}
      </div>
    </BottomSheet>
  );
}

export async function flattenOutline(doc: PDFDocumentProxy): Promise<OutlineItem[]> {
  try {
    const raw = await doc.getOutline();
    if (!raw?.length) return [];
    const out: OutlineItem[] = [];
    const walk = async (items: typeof raw, depth: number) => {
      for (const item of items) {
        let page = 1;
        try {
          const dest =
            typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
          if (Array.isArray(dest) && dest[0]) {
            const idx = await doc.getPageIndex(dest[0] as never);
            page = idx + 1;
          }
        } catch {
          page = 1;
        }
        out.push({ title: sanitizePdfHeading(item.title || '') || 'Untitled', page, depth });
        if (item.items?.length) await walk(item.items, Math.min(3, depth + 1));
      }
    };
    await walk(raw, 0);
    return out;
  } catch {
    return [];
  }
}

/** Extracts text from opening pages (abstract/intro) + active page for grounded Mobile AI Q&A. */
export async function extractPdfContextText(
  doc: PDFDocumentProxy,
  currentPage: number,
  maxChars = 6500,
): Promise<string> {
  const numPages = doc.numPages;
  if (!numPages) return '';
  const targets: number[] = [];
  for (const p of [1, 2, currentPage]) {
    if (p >= 1 && p <= numPages && !targets.includes(p)) targets.push(p);
  }
  const sections: string[] = [];
  let budget = maxChars;
  for (const p of targets) {
    if (budget <= 200) break;
    try {
      const pdfPage = await doc.getPage(p);
      const tc = await pdfPage.getTextContent();
      const raw = tc.items
        .map((item) => ('str' in item ? sanitizePdfText(item.str) : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!raw) continue;
      const slice = raw.slice(0, Math.min(budget, p === currentPage ? 3500 : 2200));
      sections.push(`[第 ${p} 页]\n${slice}`);
      budget -= slice.length;
    } catch {
      // Best-effort text extraction: keep remaining pages.
    }
  }
  return sections.join('\n\n');
}
