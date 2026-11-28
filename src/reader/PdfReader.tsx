import { t, translateError } from '../i18n';
import { Button, Input } from '../components/primitives';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Highlighter,
  Maximize,
  MessageSquare,
  NotebookPen,
  ZoomIn,
  ZoomOut,
  Rows3,
  PanelTop,
} from 'lucide-react';
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import type { PdfBackend } from '../platform/research';
import type { WorkContext } from '../domain/context';
import { PdfPageSurface, type PageSelection } from './PdfPageSurface';
import type { PaperAnnotation, PaperRecord } from '../platform/library';
import { newAnnotation } from './annotations';
import { AnnotationList, AnnotationPopover, SelectionToolbar } from './ReaderAnnotations';
import { destinationOffset, ReaderLinkService, type PdfLinkTarget } from './pdf-links';
import { errorMessage } from '../domain/errors';
import { dismissToast, toast, toastUndo } from '../components/feedback';
import { takeResumeHint } from './resume';
import { listenZoom } from '../platform/zoom-gestures';
import { listenPdfSpot, takePdfSpot, type PdfSpot } from './pdf-sync';
import './reader.css';
import { PdfOutlinePanel } from './PdfOutlinePanel';
import { storageKeys } from '../domain/storage-keys';

GlobalWorkerOptions.workerSrc = workerUrl;
type ReadingMode = 'paged' | 'continuous';
// top is the offset inside the current page, not the whole continuous document.
type ReadingPosition = { page: number; zoom: number; top: number; left: number; mode: ReadingMode };
const readingPositions = new WeakMap<PdfBackend, Map<string, ReadingPosition>>();
/** Where a paper's highlights are kept: its record in the literature folder. */
export type RecordStore = {
  load(): Promise<PaperRecord | null>;
  save(record: PaperRecord): Promise<PaperRecord>;
  /** Another reader of the same record changed it (the paper and its translation share one). */
  subscribe?(listener: (record: PaperRecord) => void): () => void;
};
/** The other version of this paper (its translation, or the original), and how to show a
 *  place in it. */
export type Counterpart = { label: string; locate(spot: PdfSpot): void };
export default function PdfReader({
  assetId,
  title,
  projectId,
  paperId,
  backend,
  onContext,
  onTool,
  compact = false,
  record,
  readOnly = false,
  onQuote,
  counterpart,
  version,
}: {
  assetId: string;
  title: string;
  projectId: string;
  paperId: string;
  backend: PdfBackend;
  onContext: (context: WorkContext) => void;
  onTool: (tool: 'assistant' | 'notes') => void;
  compact?: boolean;
  /** Highlights and notes are made only where they can be kept. */
  record?: RecordStore;
  readOnly?: boolean;
  /** Adds a passage to the paper's note. */
  onQuote?: (text: string, page: number) => void;
  /** Selected text or Ctrl + click (⌘ on a Mac) shows the same place in the other version. */
  counterpart?: Counterpart;
  /** Which version of the paper this is, when its translation shares its highlights: each
   *  shows the other's highlights on the same sentences. */
  version?: 'original' | 'translation';
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);
  const onContextRef = useRef(onContext);
  onContextRef.current = onContext;
  const positionKey = JSON.stringify([projectId, assetId]);
  // The page a first open returns to, to say so once the paper is shown.
  const resumedAt = useRef(0);
  const [initial] = useState<ReadingPosition>(() => {
    const cached = readingPositions.get(backend)?.get(positionKey);
    let page = cached?.page ?? 1,
      mode: ReadingMode = cached?.mode ?? 'paged';
    try {
      page = Math.max(
        1,
        Math.trunc(Number(localStorage.getItem(storageKeys.readerPage(assetId))) || page),
      );
      if (!cached && localStorage.getItem(storageKeys.readerMode) === 'continuous')
        mode = 'continuous';
    } catch {
      /* Optional reading preferences. */
    }
    resumedAt.current = !cached && page > 1 ? page : 0;
    return {
      page,
      zoom: cached?.zoom ?? 1,
      top: cached?.page === page ? cached.top : 0,
      left: cached?.page === page ? cached.left : 0,
      mode,
    };
  });
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(initial.page),
    [mode, setMode] = useState(initial.mode);
  const [width, setWidth] = useState(600),
    [zoom, setZoom] = useState(initial.zoom);
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(true),
    [selection, setSelection] = useState(''),
    [selectionPage, setSelectionPage] = useState(initial.page);
  const [visible, setVisible] = useState<Set<number>>(new Set([initial.page]));
  const [annotations, setAnnotations] = useState<PaperAnnotation[]>([]);
  const annotationsNow = useRef(annotations);
  annotationsNow.current = annotations;
  const saved = useRef<PaperRecord>({});
  const saving = useRef(Promise.resolve());
  const [picked, setPicked] = useState<
    ({ page: number; text: string } & PageSelection & { box: DOMRect }) | null
  >(null);
  const [opened, setOpened] = useState<{ id: string; at: DOMRect; edit: boolean } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const canAnnotate = !!record && !readOnly;
  useEffect(() => {
    let live = true;
    void record
      ?.load()
      .then((value) => {
        if (!live) return;
        saved.current = value ?? {};
        setAnnotations(value?.annotations ?? []);
      })
      .catch((reason) => live && setError(errorMessage(reason)));
    // The same record open in another reader: its changes show here too.
    const stop = record?.subscribe?.((value) => {
      saved.current = value;
      annotationsNow.current = value.annotations ?? [];
      setAnnotations(value.annotations ?? []);
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [record]);
  /** Shows the change at once and saves in order, the newest list last. */
  function commit(next: PaperAnnotation[]) {
    annotationsNow.current = next;
    setAnnotations(next);
    if (!record) return;
    saving.current = saving.current
      .then(() => record.save({ ...saved.current, version: 1, annotations: next }))
      .then((value) => {
        saved.current = value;
      })
      .catch((reason) => setError(errorMessage(reason)));
  }
  function annotate(kind: PaperAnnotation['kind'], color: string, edit = false) {
    if (!picked?.rects.length) return;
    const anchor = version && picked.anchor ? { ...picked.anchor, from: version } : undefined;
    const made = newAnnotation(kind, picked.page - 1, picked.rects, picked.text, color, anchor);
    commit([...annotations, made]);
    window.getSelection()?.removeAllRanges();
    setPicked(null);
    if (edit) setOpened({ id: made.id, at: picked.box, edit: true });
  }
  /** Takes a highlight or note off at once, with an offer to put it back where it was. */
  function remove(id: string) {
    const removed = annotations.find((a) => a.id === id);
    if (!removed) return;
    const index = annotations.indexOf(removed);
    commit(annotations.filter((a) => a !== removed));
    if (opened?.id === id) setOpened(null);
    toastUndo(t('已删除批注'), () => {
      const current = annotationsNow.current;
      if (current.some((a) => a.id === removed.id)) return;
      commit([...current.slice(0, index), removed, ...current.slice(index)]);
    });
  }
  const [pageText, setPageText] = useState('');
  const texts = useRef(new Map<number, string>());
  const position = useRef(initial),
    pendingScroll = useRef<ReadingPosition | null>(initial);
  const navigationTicket = useRef(0);
  const current = useRef({ page, mode });
  current.current = { page, mode };
  position.current = { ...position.current, page, zoom, mode };
  const pageOffset = useCallback((number: number) => {
    if (current.current.mode === 'paged') return 0;
    return (
      scroll.current?.querySelector<HTMLElement>(`[data-pdf-page="${number}"]`)?.offsetTop ?? 0
    );
  }, []);
  const restore = useCallback(
    (complete: boolean) => {
      const target = pendingScroll.current,
        host = scroll.current;
      if (!target || !host) return;
      host.scrollTop = pageOffset(target.page) + target.top;
      host.scrollLeft = target.left;
      if (complete) pendingScroll.current = null;
    },
    [pageOffset],
  );
  const readingTop = useCallback(() => position.current.top, []);
  useLayoutEffect(() => {
    // Apply the zoom anchor with the preview geometry, without waiting for
    // PDF.js to finish rasterizing the new resolution.
    restore(texts.current.has(current.current.page));
  }, [zoom, width, restore]);
  function navigate(number: number) {
    ++navigationTicket.current;
    if (!document || number < 1 || number > document.numPages || !Number.isInteger(number)) return;
    pendingScroll.current = { ...position.current, page: number, top: 0, left: 0 };
    position.current = { ...pendingScroll.current };
    setPage(number);
    requestAnimationFrame(() => restore(true));
  }
  async function followLink({ pageNumber, destArray }: PdfLinkTarget) {
    const ticket = ++navigationTicket.current;
    if (
      !document ||
      !Number.isInteger(pageNumber) ||
      pageNumber < 1 ||
      pageNumber > document.numPages
    )
      return;
    try {
      const pdfPage = await document.getPage(pageNumber);
      if (ticket !== navigationTicket.current) return;
      const original = pdfPage.getViewport({ scale: 1 });
      const scale = Math.max(0.25, Math.min(3, width / original.width)) * zoom;
      const offset = destinationOffset(pdfPage.getViewport({ scale }), destArray);
      pendingScroll.current = { ...position.current, page: pageNumber, ...offset };
      position.current = { ...pendingScroll.current };
      setPage(pageNumber);
      requestAnimationFrame(() => restore(texts.current.has(pageNumber)));
    } catch (reason) {
      if (ticket === navigationTicket.current) setError(errorMessage(reason));
    }
  }
  // A paper opened on a saved page says so once, and offers the first page instead.
  const resumeToast = useRef<number | null>(null);
  useEffect(() => {
    if (!document || !resumedAt.current) return;
    const at = Math.min(resumedAt.current, document.numPages);
    resumedAt.current = 0;
    if (at < 2 || !takeResumeHint(assetId)) return;
    resumeToast.current = toast(t('已回到上次读到的第 {page} 页', { page: at }), {
      action: { label: t('从头开始'), run: () => navigate(1) },
    });
  }, [document]);
  useEffect(
    () => () => {
      if (resumeToast.current !== null) dismissToast(resumeToast.current);
    },
    [],
  );
  const linkCallbacks = useRef({ followLink });
  linkCallbacks.current = { followLink };
  const linkService = useMemo(
    () =>
      document
        ? new ReaderLinkService(document, {
            page: () => current.current.page,
            navigate: (target) => void linkCallbacks.current.followLink(target),
            error: setError,
          })
        : null,
    [document],
  );
  useEffect(() => () => linkService?.setDocument(null), [linkService]);
  function toggleMode() {
    ++navigationTicket.current;
    const next: ReadingMode = mode === 'paged' ? 'continuous' : 'paged';
    pendingScroll.current = { ...position.current, mode: next };
    setMode(next);
    try {
      localStorage.setItem(storageKeys.readerMode, next);
    } catch {
      /* Optional preference. */
    }
  }
  const changeZoom = useCallback((value: number, anchor = { x: 0, y: 0 }) => {
    const source = pendingScroll.current ?? position.current;
    const next = Math.round(Math.max(0.5, Math.min(2, value)) * 1000) / 1000;
    if (next === source.zoom) return;
    ++navigationTicket.current;
    const ratio = next / source.zoom;
    pendingScroll.current = {
      ...source,
      zoom: next,
      top: Math.max(0, (source.top + anchor.y) * ratio - anchor.y),
      left: Math.max(0, (source.left + anchor.x) * ratio - anchor.x),
    };
    position.current = { ...pendingScroll.current };
    setZoom(next);
  }, []);
  useEffect(() => {
    const host = scroll.current;
    if (!host) return;
    return listenZoom(host, (factor, at) => {
      if (document) changeZoom(position.current.zoom * factor, at);
    });
  }, [changeZoom, document]);
  useEffect(
    () => () => {
      let cache = readingPositions.get(backend);
      if (!cache) {
        cache = new Map();
        readingPositions.set(backend, cache);
      }
      cache.set(positionKey, { ...position.current });
    },
    [backend, positionKey],
  );
  useEffect(() => {
    const handler = (event: Event) => {
      const target = (event as CustomEvent<{ paperId: string; page: number }>).detail;
      if (target?.paperId === paperId) navigate(target.page);
    };
    window.addEventListener('capsio-pdf-page', handler);
    return () => window.removeEventListener('capsio-pdf-page', handler);
  }, [paperId, document]);
  // A place asked for from the other version: scroll to it and mark it for a moment.
  const [spot, setSpot] = useState<(PdfSpot & { at: number }) | null>(null);
  useEffect(() => {
    if (!document) return;
    const show = ({ page: number, point }: PdfSpot) => {
      if (!Number.isInteger(number) || number < 1 || number > document.numPages) return;
      // A little above the place, so it does not sit on the top edge.
      void linkCallbacks.current.followLink({
        pageNumber: number,
        destArray: [null, { name: 'XYZ' }, null, point[1] + 60],
      });
      setSpot({ page: number, point, at: Date.now() });
    };
    const waiting = takePdfSpot(assetId);
    if (waiting) show(waiting);
    return listenPdfSpot(assetId, show);
  }, [assetId, document]);
  useEffect(() => {
    if (!spot) return;
    const timer = window.setTimeout(() => setSpot(null), 1800);
    return () => window.clearTimeout(timer);
  }, [spot]);
  const widthRef = useRef(width);
  widthRef.current = width;
  // While the panel is being resized the drawn pages are only scaled as one layer on the GPU,
  // around the top of the view so the reading position holds. Pages are laid out and drawn
  // again once, at the final width, when the resizing stops.
  const resizing = useRef(false);
  useEffect(() => {
    const host = scroll.current;
    if (!host) return;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const commit = (next: number) => {
      const column = pages.current;
      if (column) {
        column.style.transform = '';
        column.style.transformOrigin = '';
        column.style.willChange = '';
      }
      resizing.current = false;
      setWidth((previous) => {
        if (previous !== next) {
          const ratio = next / previous;
          const at = pendingScroll.current ?? position.current;
          pendingScroll.current = { ...at, top: at.top * ratio, left: at.left * ratio };
        }
        return next;
      });
    };
    const observer = new ResizeObserver((entries) => {
      // ResizeObserver reports the content box, already excluding padding
      // and the scrollbar gutter. Subtracting them again shrinks the page.
      const next = Math.max(1, Math.floor(entries[0].contentRect.width));
      const column = pages.current;
      clearTimeout(settle);
      if (!column?.querySelector('.pdf-page-frame')) {
        commit(next);
        return;
      }
      if (!resizing.current) {
        resizing.current = true;
        column.style.willChange = 'transform';
        column.style.transformOrigin = `0 ${Math.max(0, host.scrollTop - column.offsetTop)}px`;
      }
      // Pages are centred, or flush left once wider than the column; the scaled page lands
      // where the page laid out at the new width will be.
      const ratio = next / widthRef.current;
      const room = column.clientWidth;
      const page = column.querySelector<HTMLElement>('.pdf-page')?.offsetWidth ?? room;
      const shift = Math.max(0, (room - page * ratio) / 2) - Math.max(0, (room - page) / 2) * ratio;
      column.style.transform =
        ratio === 1 ? '' : `translateX(${shift.toFixed(1)}px) scale(${ratio})`;
      settle = setTimeout(() => commit(next), 160);
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      clearTimeout(settle);
    };
  }, []);
  useEffect(() => {
    let stale = false;
    let task: ReturnType<typeof getDocument> | undefined;
    setLoading(true);
    setError('');
    setDocument(null);
    texts.current.clear();
    void backend
      .readPdf(assetId)
      .then((bytes) => {
        if (stale) return;
        const base = import.meta.env.BASE_URL + 'pdfjs/';
        task = getDocument({
          data: bytes,
          useSystemFonts: true,
          cMapUrl: base + 'cmaps/',
          cMapPacked: true,
          standardFontDataUrl: base + 'standard_fonts/',
          wasmUrl: base + 'wasm/',
          iccUrl: base + 'iccs/',
        });
        return task.promise;
      })
      .then((pdf) => {
        if (!pdf || stale) return;
        const firstPage = Math.min(position.current.page, pdf.numPages);
        if (pendingScroll.current) pendingScroll.current.page = firstPage;
        setDocument(pdf);
        setPage(firstPage);
        setLoading(false);
      })
      .catch((error) => {
        if (!stale) {
          setError(errorMessage(error));
          setLoading(false);
        }
      });
    return () => {
      stale = true;
      ++navigationTicket.current;
      void task?.destroy();
    };
  }, [assetId, backend]);
  useEffect(() => {
    setSelection('');
    const text = texts.current.get(page) ?? '';
    setPageText(text);
    onContextRef.current({
      projectId,
      workspace: 'literature',
      title,
      resourceId: paperId,
      page,
      text: text || undefined,
    });
    try {
      localStorage.setItem(storageKeys.readerPage(assetId), String(page));
    } catch {
      /* Optional location. */
    }
  }, [page, projectId, paperId, title, assetId]);
  useEffect(() => {
    if (!document) return;
    restore(texts.current.has(current.current.page));
    if (mode !== 'continuous' || !scroll.current) return;
    // One observer for all placeholders; canvas memory is limited to nearby pages.
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const number = Number((entry.target as HTMLElement).dataset.pdfPage);
            if (entry.isIntersecting) next.add(number);
            else next.delete(number);
          }
          return next;
        });
      },
      { root: scroll.current, rootMargin: '700px 0px' },
    );
    scroll.current.querySelectorAll('[data-pdf-page]').forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [document, mode, restore]);
  function ready(number: number, text: string) {
    texts.current.set(number, text);
    if (number !== current.current.page) return;
    setPageText(text);
    restore(true);
    onContextRef.current({
      projectId,
      workspace: 'literature',
      title,
      resourceId: paperId,
      page: number,
      text,
    });
  }
  const controls = (
    <div className="toolbar" aria-label={t('PDF 阅读工具')}>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('上一页')}
        disabled={page <= 1 || !document}
        onClick={() => navigate(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <label className="pdf-page-input">
        <Input
          aria-label={t('页码')}
          type="number"
          min={1}
          max={document?.numPages ?? 1}
          value={page}
          onChange={(e) => navigate(Number(e.target.value))}
        />
        <span>/ {document?.numPages ?? '—'}</span>
      </label>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('下一页')}
        disabled={!document || page >= document.numPages}
        onClick={() => navigate(page + 1)}
      >
        <ChevronRight />
      </Button>
      <span className="toolbar-separator" />
      <Button
        variant="ghost"
        className="pdf-mode-toggle"
        aria-pressed={mode === 'continuous'}
        aria-label={mode === 'paged' ? t('切换为连续滚动') : t('切换为分页阅览')}
        onClick={toggleMode}
      >
        {mode === 'continuous' ? <Rows3 /> : <PanelTop />}
        <span className="pdf-mode-label">
          {mode === 'continuous' ? t('连续滚动') : t('分页阅览')}
        </span>
      </Button>
      <span className="toolbar-separator" />
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('缩小 PDF')}
        onClick={() => {
          changeZoom(Math.max(0.5, zoom - 0.15));
        }}
      >
        <ZoomOut />
      </Button>
      <span className="muted">{Math.round(zoom * 100)}%</span>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('放大 PDF')}
        onClick={() => {
          changeZoom(Math.min(2, zoom + 0.15));
        }}
      >
        <ZoomIn />
      </Button>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('适应宽度')}
        onClick={() => {
          changeZoom(1);
        }}
      >
        <Maximize />
      </Button>
      {record ? (
        <Button
          variant="ghost"
          aria-label={t('批注列表')}
          aria-pressed={listOpen}
          className="pdf-annotations-toggle"
          onClick={() => setListOpen((open) => !open)}
        >
          <Highlighter />
          {annotations.length ? <span>{annotations.length}</span> : null}
        </Button>
      ) : null}
      {!compact && (
        <>
          <span className="spacer" />
          <Button variant="ghost" onClick={() => onTool('assistant')}>
            <MessageSquare />
            {t('提问')}
          </Button>
          <Button variant="ghost" onClick={() => onTool('notes')}>
            <NotebookPen />
            {t('记笔记')}
          </Button>
        </>
      )}
    </div>
  );
  return (
    <div className={`panel-stack pdf-reader${compact ? ' pdf-reader-compact' : ''}`}>
      {error && (
        <div role="alert" className="inline-error">
          {translateError(error)}
        </div>
      )}
      <div className="pdf-reader-body">
        {document ? (
          <PdfOutlinePanel
            pdf={document}
            page={page}
            scroll={scroll}
            scrollTop={readingTop}
            width={width}
            zoom={zoom}
            selection={selection}
            selectionPage={selectionPage}
            onNavigate={(entry) =>
              void followLink({ pageNumber: entry.page, destArray: entry.destination })
            }
          />
        ) : null}
        <div
          className={`pdf-scroll${mode === 'continuous' ? ' pdf-continuous' : ''}`}
          ref={scroll}
          aria-label={t('PDF 阅读区域')}
          onScroll={(event) => {
            setPicked(null);
            if (pendingScroll.current || resizing.current) return;
            const host = event.currentTarget;
            let number = current.current.page;
            if (current.current.mode === 'continuous') {
              const line = host.scrollTop + Math.min(host.clientHeight * 0.3, 180);
              for (const node of host.querySelectorAll<HTMLElement>('[data-pdf-page]')) {
                if (node.offsetTop > line) break;
                number = Number(node.dataset.pdfPage);
              }
              setPage(number);
            }
            position.current = {
              ...position.current,
              page: number,
              top: Math.max(0, host.scrollTop - pageOffset(number)),
              left: host.scrollLeft,
            };
          }}
        >
          {loading && (
            <div className="pdf-loading" role="status">
              {t('正在读取 PDF…')}
            </div>
          )}
          <div className="pdf-pages" ref={pages}>
            {document &&
              (mode === 'paged'
                ? [page]
                : Array.from({ length: document.numPages }, (_, i) => i + 1)
              ).map((number) => (
                <PdfPageSurface
                  key={number}
                  document={document}
                  page={number}
                  width={width}
                  zoom={zoom}
                  title={title}
                  linkService={linkService!}
                  visible={mode === 'paged' || visible.has(number) || number === page}
                  onReady={ready}
                  onError={setError}
                  annotations={annotations.filter((a) => a.page === number - 1)}
                  activeAnnotation={opened?.id ?? null}
                  onAnnotation={(id, at) => {
                    setPicked(null);
                    setOpened({ id, at, edit: false });
                  }}
                  onLocate={
                    counterpart
                      ? (number, point) => counterpart.locate({ page: number, point })
                      : undefined
                  }
                  spot={spot?.page === number ? spot : null}
                  version={version}
                  onSelection={(page, text, value, where) => {
                    setSelection(value);
                    setSelectionPage(page);
                    setPicked(
                      value && where?.box && where.rects.length
                        ? {
                            page,
                            text: value,
                            rects: where.rects,
                            box: where.box,
                            anchor: where.anchor,
                          }
                        : null,
                    );
                    onContextRef.current({
                      projectId,
                      workspace: 'literature',
                      title,
                      resourceId: paperId,
                      page,
                      text,
                      selection: value || undefined,
                    });
                  }}
                />
              ))}
          </div>
        </div>
        {listOpen && record ? (
          <AnnotationList
            annotations={annotations}
            active={opened?.id ?? null}
            onOpen={(annotation) => {
              navigate(annotation.page + 1);
              // A page far away is still being drawn: wait for its mark, up to a few seconds.
              const started = performance.now();
              const show = () => {
                const mark = scroll.current?.querySelector(
                  `[data-annotation="${CSS.escape(annotation.id)}"]`,
                );
                if (!mark) {
                  if (performance.now() - started < 3000) requestAnimationFrame(show);
                  return;
                }
                mark.scrollIntoView({ block: 'center' });
                setOpened({ id: annotation.id, at: mark.getBoundingClientRect(), edit: false });
              };
              requestAnimationFrame(show);
            }}
            onDelete={canAnnotate ? (annotation) => remove(annotation.id) : undefined}
          />
        ) : null}
      </div>
      {picked ? (
        <SelectionToolbar
          box={picked.box}
          canAnnotate={canAnnotate}
          onHighlight={(color) => annotate('highlight', color)}
          onUnderline={() => annotate('underline', '#ff6666')}
          onComment={() => annotate('highlight', '#ffd400', true)}
          onCopy={() => {
            void navigator.clipboard?.writeText(picked.text);
            setPicked(null);
          }}
          onAsk={() => {
            const quote = picked.text
              .split('\n')
              .map((line) => `> ${line}`)
              .join('\n');
            window.dispatchEvent(
              new CustomEvent('capsio-assistant-ask', {
                detail: {
                  scope: projectId,
                  draft: `${quote}\n> —— ${title}，${t('第 {page} 页', { page: picked.page })}\n\n`,
                },
              }),
            );
            setPicked(null);
          }}
          onQuote={
            onQuote && !readOnly
              ? () => {
                  onQuote(picked.text, picked.page);
                  setPicked(null);
                }
              : undefined
          }
          locate={
            counterpart && picked.rects.length
              ? {
                  label: counterpart.label,
                  run: () => {
                    const [x1, y1, x2, y2] = picked.rects[0];
                    counterpart.locate({
                      page: picked.page,
                      point: [Math.min(x1, x2), Math.max(y1, y2)],
                    });
                    setPicked(null);
                  },
                }
              : undefined
          }
          onClose={() => setPicked(null)}
        />
      ) : null}
      {opened && annotations.some((a) => a.id === opened.id) ? (
        <AnnotationPopover
          key={opened.id}
          annotation={annotations.find((a) => a.id === opened.id)!}
          at={opened.at}
          readOnly={!canAnnotate}
          focusComment={opened.edit}
          onChange={(next) => commit(annotations.map((a) => (a.id === next.id ? next : a)))}
          onDelete={() => remove(opened.id)}
          onClose={() => setOpened(null)}
        />
      ) : null}
      {controls}
      <div className="pdf-status">
        {selection
          ? t('已选 {count} 字', { count: selection.length })
          : loading || pageText
            ? ''
            : t('本页没有可提取的文字')}
      </div>
    </div>
  );
}
