import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  AnnotationLayer,
  AnnotationType,
  TextLayer,
  type PageViewport,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pdfLinkLabel, type ReaderLinkService } from './pdf-links';
import { t } from '../i18n';
import '../platform/stream-iteration';
import { reportError } from '../platform/error-reports';
import type { PaperAnnotation } from '../platform/library';
import { annotationAt, toBox, toPdfRects, type PdfRect } from './annotations';
import { sanitizePdfText } from './pdf-text';
import { anchorFor, blocksOf, rectsFor, type Block, type TextAnchor } from './text-anchor';
import { easing, motion, reducedMotion } from '../platform/motion';

/** A selection on one page: its text, where it is in PDF points and on screen. */
export type PageSelection = {
  rects: PdfRect[];
  box: DOMRect | null;
  /** Where it is by its words, so the other version can mark the same sentences. */
  anchor?: Omit<TextAnchor, 'from'> | null;
};

/** Keep geometry while releasing canvases and text layers far from the viewport. */
export function PdfPageSurface({
  document,
  page,
  width,
  zoom,
  visible,
  title,
  linkService,
  onReady,
  onError,
  onSelection,
  annotations: saved,
  activeAnnotation,
  onAnnotation,
  onLocate,
  spot,
  version,
}: {
  document: PDFDocumentProxy;
  page: number;
  width: number;
  zoom: number;
  visible: boolean;
  title: string;
  linkService: ReaderLinkService;
  onReady(page: number, text: string): void;
  onError(message: string): void;
  onSelection(page: number, text: string, selection: string, where?: PageSelection): void;
  /** This page's highlights and notes. */
  annotations?: PaperAnnotation[];
  activeAnnotation?: string | null;
  /** A highlight or note on this page was clicked. */
  onAnnotation?(id: string, at: DOMRect): void;
  /** Ctrl (⌘ on a Mac) + click: this point, in PDF points, is wanted in the other version. */
  onLocate?(page: number, point: [number, number]): void;
  /** A place shown here a moment ago, in PDF points, and when it was asked for. */
  spot?: { point: [number, number]; at: number } | null;
  /** Which version of the paper this is, when its translation shares its highlights. */
  version?: TextAnchor['from'];
}) {
  const surface = useRef<HTMLDivElement>(null);
  const [base, setBase] = useState({ width: 600, height: 800 });
  const [loading, setLoading] = useState(true);
  // The page at scale 1: PDF points to CSS pixels and back, rotation included.
  const [unit, setUnit] = useState<PageViewport | null>(null);
  const unitRef = useRef<PageViewport | null>(null);
  // The page's paragraphs, read once its text is in: where a highlight's words are.
  const [blocks, setBlocks] = useState<Block[]>([]);
  const blocksRef = useRef<Block[]>([]);
  // A highlight made on the other version shows on the same sentences here, not the same place.
  const annotations = useMemo(
    () =>
      saved?.map((annotation) =>
        annotation.anchor && version && annotation.anchor.from !== version
          ? { ...annotation, rects: rectsFor(annotation.anchor, blocks) ?? annotation.rects }
          : annotation,
      ),
    [saved, blocks, version],
  );
  useEffect(() => {
    // A drag may end anywhere; the page stops covering itself when it does.
    const stop = () =>
      surface.current?.querySelector('.textLayer.selecting')?.classList.remove('selecting');
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, []);
  const callbacks = useRef({ onReady, onError, onSelection });
  callbacks.current = { onReady, onError, onSelection };
  const text = useRef('');
  const painted = useRef<{ node: HTMLDivElement; scale: number; dispose(): void } | null>(null);
  // The frame fading out under a sharper one: a zoom during the fade rescales it too, or its
  // canvas would show for a moment at the old size.
  const retiring = useRef<{ node: HTMLDivElement; scale: number; dispose(): void } | null>(null);
  const scale = Math.max(0.25, Math.min(3, width / base.width)) * zoom;
  const titleRef = useRef(title);
  titleRef.current = title;
  useLayoutEffect(() => {
    const host = surface.current;
    return () => {
      painted.current?.dispose();
      painted.current = null;
      retiring.current = null;
      host?.replaceChildren();
    };
  }, [document, page, visible]);
  useLayoutEffect(() => {
    // Resize the complete painted frame before the next paint, including its
    // selection and link hit areas. A sharper replacement is prepared below.
    for (const frame of [painted.current, retiring.current])
      if (frame) frame.node.style.transform = `scale(${scale / frame.scale})`;
  }, [scale]);
  useEffect(() => {
    const host = surface.current;
    if (!visible || !host) return;
    // A render owns its nodes. A cancelled render must never clear or write
    // into the nodes created by a later zoom, resize or page switch.
    const dom = host.ownerDocument;
    const frame = dom.createElement('div');
    frame.className = 'pdf-page-frame';
    const node = dom.createElement('canvas');
    node.setAttribute('aria-label', t('{title} 第 {page} 页', { title: titleRef.current, page }));
    const textNode = dom.createElement('div');
    textNode.className = 'textLayer';
    textNode.tabIndex = -1;
    const annotationNode = dom.createElement('div');
    annotationNode.className = 'annotationLayer';
    frame.append(node, textNode, annotationNode);
    let stale = false;
    let renderTask:
      ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | undefined;
    let layer: TextLayer | undefined;
    let links: AnnotationLayer | undefined;
    const disposeLinks = () => {
      const current = links;
      links = undefined;
      try {
        current?.destroy();
      } catch (error) {
        console.warn('PDF annotation layer cleanup failed:', error);
      }
    };
    setLoading(!painted.current);
    // Coalesce wheel/resize bursts without ever removing the visible frame.
    let rendering: Promise<void> | undefined;
    const timer = setTimeout(
      () => {
        rendering = document
          .getPage(page)
          .then(async (pdfPage) => {
            if (stale) return;
            const original = pdfPage.getViewport({ scale: 1 });
            setBase({ width: original.width, height: original.height });
            unitRef.current = original;
            setUnit(original);
            const scale = Math.max(0.25, Math.min(3, width / original.width)) * zoom;
            const viewport = pdfPage.getViewport({ scale });
            frame.style.width = `${viewport.width}px`;
            frame.style.height = `${viewport.height}px`;
            frame.style.setProperty('--scale-factor', String(scale));
            frame.style.setProperty('--total-scale-factor', String(scale));
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            node.width = Math.floor(viewport.width * dpr);
            node.height = Math.floor(viewport.height * dpr);
            node.style.width = `${viewport.width}px`;
            node.style.height = `${viewport.height}px`;
            renderTask = pdfPage.render({
              canvas: node,
              viewport,
              transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
            });
            // Text and annotations improve the page but must not prevent its
            // canvas from appearing if one of those PDF.js layers fails.
            const textTask = pdfPage.getTextContent().then(
              (value) => ({ value, error: null }),
              (error: unknown) => ({ value: null, error }),
            );
            const annotationTask = pdfPage.getAnnotations({ intent: 'display' }).then(
              (value) => ({ value, error: null }),
              (error: unknown) => ({ value: null, error }),
            );
            await renderTask.promise;
            if (stale) return;
            // The sharper page fades in over the scaled one, so the swap never flashes.
            const previous = painted.current;
            for (const child of [...host.children]) if (child !== previous?.node) child.remove();
            host.append(frame);
            painted.current = { node: frame, scale, dispose: disposeLinks };
            retiring.current = previous;
            const retire = () => {
              previous?.dispose();
              previous?.node.remove();
              if (retiring.current === previous) retiring.current = null;
            };
            if (previous && typeof frame.animate === 'function' && !reducedMotion())
              void frame
                .animate([{ opacity: 0 }, { opacity: 1 }], {
                  duration: motion.overlayFade,
                  easing: easing.enter,
                })
                .finished.then(retire, retire);
            else retire();
            setLoading(false);

            const [textResult, annotationResult] = await Promise.all([textTask, annotationTask]);
            if (stale) return;
            // Without text the page cannot be selected or translated; report it, since
            // nothing on screen says why.
            if (textResult.error) {
              console.warn('PDF text content failed:', textResult.error);
              reportError(textResult.error, 'pdf-text');
            }
            if (annotationResult.error)
              console.warn('PDF annotations failed:', annotationResult.error);
            const rawContent = textResult.value;
            const content = rawContent
              ? {
                  ...rawContent,
                  items: rawContent.items.map((item) =>
                    'str' in item ? { ...item, str: sanitizePdfText(item.str) } : item,
                  ),
                }
              : null;
            blocksRef.current = blocksOf(content?.items ?? []);
            setBlocks(blocksRef.current);
            const annotations = annotationResult.value ?? [];
            const pageText = (content?.items ?? [])
              .map((item) => ('str' in item ? item.str : ''))
              .join(' ')
              .slice(0, 24000);
            if (content) {
              layer = new TextLayer({
                textContentSource: content,
                container: textNode,
                viewport,
              });
              try {
                await layer.render();
              } catch (error) {
                console.warn('PDF text layer failed:', error);
                reportError(error, 'pdf-text-layer');
              }
              // As pdf.js's own viewer does: while a drag is selecting, this block covers
              // the page, so leaving a column does not select the rest of the page.
              const end = dom.createElement('div');
              end.className = 'endOfContent';
              textNode.append(end);
              textNode.addEventListener('mousedown', () => textNode.classList.add('selecting'));
            }
            if (annotations.length) {
              const linkViewport = viewport.clone({ dontFlip: true });
              links = new AnnotationLayer({
                div: annotationNode,
                page: pdfPage,
                viewport: linkViewport,
                linkService,
                accessibilityManager: null,
                annotationCanvasMap: null,
                annotationEditorUIManager: null,
                structTreeLayer: null,
                commentManager: null,
                annotationStorage: null,
              });
              try {
                await links.render({
                  viewport: linkViewport,
                  div: annotationNode,
                  page: pdfPage,
                  linkService,
                  annotations: annotations
                    .filter(
                      (annotation) =>
                        annotation.annotationType === AnnotationType.LINK &&
                        (annotation.url ||
                          annotation.dest ||
                          ['NextPage', 'PrevPage', 'FirstPage', 'LastPage'].includes(
                            annotation.action,
                          )),
                    )
                    .map((annotation) => ({
                      ...annotation,
                      borderColor: null,
                      borderStyle: annotation.borderStyle
                        ? { ...annotation.borderStyle, width: 0 }
                        : annotation.borderStyle,
                    })),
                  renderForms: false,
                  enableScripting: false,
                });
              } catch (error) {
                console.warn('PDF annotation layer failed:', error);
                disposeLinks();
              }
            }
            if (!stale) {
              for (const link of annotationNode.querySelectorAll('a'))
                link.setAttribute('aria-label', pdfLinkLabel(link));
              text.current = pageText;
              callbacks.current.onReady(page, text.current);
              linkService.eventBus.dispatch('textlayerrendered', {
                pageNumber: page,
                source: {
                  textLayer: {
                    div: { focus: () => textNode.focus({ preventScroll: true }) },
                  },
                },
              });
            }
          })
          .catch((error) => {
            if (!stale && error?.name !== 'RenderingCancelledException') {
              console.error('PDF page render failed:', error);
              setLoading(false);
              callbacks.current.onError(t('PDF 页面渲染失败，请尝试重新打开该文献。'));
            }
          });
      },
      painted.current ? 100 : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
      renderTask?.cancel();
      layer?.cancel();
      // AnnotationLayer has no cancel API. Destroy it after its async work
      // settles. This also releases layers created after the canvas was shown.
      void rendering?.finally(() => {
        layer?.cancel();
        disposeLinks();
      });
    };
  }, [document, page, width, zoom, visible, linkService]);
  function select() {
    const selected = window.getSelection();
    const layer = surface.current?.querySelector<HTMLElement>('.textLayer');
    if (!selected || !layer?.contains(selected.anchorNode)) return;
    const value = selected.toString().trim().slice(0, 16000);
    const where: PageSelection = { rects: [], box: null };
    if (value && selected.rangeCount && unitRef.current) {
      const range = selected.getRangeAt(0);
      const bounds = layer.getBoundingClientRect();
      // Only this page's part of a selection that runs across pages, and not the
      // text layer's own end-of-content block.
      const parts = [...range.getClientRects()].filter(
        (r) =>
          r.height < bounds.height * 0.2 &&
          r.top + r.height / 2 > bounds.top &&
          r.top + r.height / 2 < bounds.bottom,
      );
      where.rects = toPdfRects(parts, bounds, unitRef.current);
      where.anchor = anchorFor(blocksRef.current, where.rects);
      where.box = range.getBoundingClientRect();
    }
    callbacks.current.onSelection(page, text.current, value, where);
  }
  /** The point under the pointer, in PDF points. */
  function pointAt(event: ReactMouseEvent<HTMLDivElement>): [number, number] | undefined {
    const layer = surface.current?.querySelector<HTMLElement>('.textLayer') ?? surface.current;
    if (!unitRef.current || !layer) return undefined;
    const bounds = layer.getBoundingClientRect();
    const scaleNow = bounds.width / unitRef.current.width;
    const [x, y] = unitRef.current.convertToPdfPoint(
      (event.clientX - bounds.left) / scaleNow,
      (event.clientY - bounds.top) / scaleNow,
    );
    return [x, y];
  }
  /** The highlight or underline under the pointer, if any. */
  function hitAt(event: ReactMouseEvent<HTMLDivElement>) {
    if (!onAnnotation || !annotations?.length) return undefined;
    const point = pointAt(event);
    return point ? annotationAt(annotations, page - 1, point[0], point[1]) : undefined;
  }
  function open(event: ReactMouseEvent<HTMLDivElement>) {
    if ((event.ctrlKey || event.metaKey) && onLocate) {
      const point = pointAt(event);
      if (point) onLocate(page, point);
      return;
    }
    if (window.getSelection()?.toString().trim()) return;
    const hit = hitAt(event);
    if (hit) onAnnotation?.(hit.id, new DOMRect(event.clientX, event.clientY, 0, 0));
  }
  // The pointer over a highlight says it can be clicked open.
  function hover(event: ReactMouseEvent<HTMLDivElement>) {
    event.currentTarget.classList.toggle('is-over-annotation', !!hitAt(event));
  }
  return (
    <div
      className="pdf-page"
      data-pdf-page={page}
      style={
        {
          width: base.width * scale,
          height: base.height * scale,
          '--scale-factor': scale,
          '--total-scale-factor': scale,
        } as CSSProperties
      }
    >
      {visible && (
        <>
          {loading && (
            // Faint text lines at the page's own size until it is drawn.
            <div className="pdf-page-skeleton" role="status" aria-label={t('正在读取 PDF…')}>
              {Array.from({ length: 10 }, (_, index) => (
                <span key={index} />
              ))}
            </div>
          )}
          <div
            className="pdf-page-surface"
            ref={surface}
            onMouseUp={select}
            onKeyUp={select}
            onClick={open}
            onMouseMove={hover}
          />
          {unit && spot ? (
            <span
              key={spot.at}
              className="pdf-spot"
              aria-hidden="true"
              style={{ top: unit.convertToViewportPoint(spot.point[0], spot.point[1])[1] * scale }}
            />
          ) : null}
          {unit && annotations?.length ? (
            <div className="pdf-highlights">
              {annotations.map((annotation) =>
                annotation.kind === 'note' ? (
                  <button
                    key={annotation.id}
                    type="button"
                    className={`pdf-note-pin${annotation.id === activeAnnotation ? ' is-active' : ''}`}
                    aria-label={t('便签：{text}', { text: annotation.comment || annotation.text })}
                    style={
                      {
                        ...toBox(annotation.rects[0] ?? [0, 0, 0, 0], unit, scale),
                        '--highlight': annotation.color,
                      } as CSSProperties
                    }
                    onClick={(event) =>
                      onAnnotation?.(annotation.id, event.currentTarget.getBoundingClientRect())
                    }
                  />
                ) : (
                  // One group per highlight: its line boxes blend as one, so where
                  // they touch the color does not darken.
                  <span
                    key={annotation.id}
                    className={`pdf-highlight-group is-${annotation.kind}${
                      annotation.id === activeAnnotation ? ' is-active' : ''
                    }`}
                    style={{ '--highlight': annotation.color } as CSSProperties}
                  >
                    {annotation.rects.map((rect, index) => (
                      <span
                        key={index}
                        className="pdf-highlight"
                        data-annotation={index === 0 ? annotation.id : undefined}
                        style={toBox(rect, unit, scale)}
                      />
                    ))}
                  </span>
                ),
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
