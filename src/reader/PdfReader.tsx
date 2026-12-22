import { t, translateError } from '../i18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import {
  listenPdfScroll,
  listenPdfSpot,
  publishPdfScroll,
  takePdfSpot,
  type PdfSpot,
} from './pdf-sync';
import { PdfFindBar } from './PdfFindBar';
import { PdfCaptureBar, type CapturedShot } from './PdfCaptureBar';
import { PdfRegionCapture } from './PdfRegionCapture';
import { QuickTranslatePopover } from './QuickTranslatePopover';
import { useJumpHistory, type JumpSpot } from './useJumpHistory';
import { usePdfFind } from './usePdfFind';
import {
  PdfQuickTools,
  PdfToolbar,
  TINT_ORDER,
  type ReadingMode,
  type ReadingTint,
} from './PdfToolbar';
import './reader.css';
import { PdfOutlinePanel } from './PdfOutlinePanel';
import { storageKeys } from '../domain/storage-keys';
import { emit, on } from '../platform/events';
import { readStorage, writeStorage } from '../platform/storage';

GlobalWorkerOptions.workerSrc = workerUrl;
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
  active = true,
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
  /** False while kept alive in the background behind another open tab. */
  active?: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const onContextRef = useRef(onContext);
  onContextRef.current = onContext;
  const positionKey = JSON.stringify([projectId, assetId]);
  // The page a first open returns to, to say so once the paper is shown.
  const resumedAt = useRef(0);
  const [initial] = useState<ReadingPosition>(() => {
    const cached = readingPositions.get(backend)?.get(positionKey);
    let page = cached?.page ?? 1,
      mode: ReadingMode = cached?.mode ?? 'paged';
    page = Math.max(1, Math.trunc(Number(readStorage(storageKeys.readerPage(assetId))) || page));
    if (!cached && readStorage(storageKeys.readerMode) === 'continuous') mode = 'continuous';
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
  const [tint, setTint] = useState<ReadingTint>(() => {
    const savedTint = readStorage(storageKeys.readerTint);
    return savedTint === 'sepia' || savedTint === 'dark' ? savedTint : 'default';
  });
  const [capturing, setCapturing] = useState(false);
  const [capturedShot, setCapturedShot] = useState<CapturedShot | null>(null);
  const [quickTranslate, setQuickTranslate] = useState<{
    text: string;
    page: number;
    box: DOMRect;
  } | null>(null);
  const [barQuiet, setBarQuiet] = useState(false);
  const history = useJumpHistory();
  const suppressSyncUntil = useRef(0);
  const syncFrame = useRef<number | null>(null);
  const readerRoot = useRef<HTMLDivElement>(null);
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
  function jumpToSpot(spot: JumpSpot) {
    ++navigationTicket.current;
    if (!document) return;
    const clamped = Math.max(1, Math.min(document.numPages, spot.page));
    pendingScroll.current = { ...position.current, page: clamped, top: spot.top, left: spot.left };
    position.current = { ...pendingScroll.current };
    setPage(clamped);
    requestAnimationFrame(() => restore(texts.current.has(clamped)));
  }
  function goBack() {
    const target = history.stepBack({
      page: position.current.page,
      top: position.current.top,
      left: position.current.left,
    });
    if (target) jumpToSpot(target);
  }
  function goForward() {
    const target = history.stepForward({
      page: position.current.page,
      top: position.current.top,
      left: position.current.left,
    });
    if (target) jumpToSpot(target);
  }
  function navigate(number: number, recordHistory = true) {
    ++navigationTicket.current;
    if (!document || number < 1 || number > document.numPages || !Number.isInteger(number)) return;
    if (recordHistory)
      history.record(
        { page: position.current.page, top: position.current.top, left: position.current.left },
        number,
      );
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
    history.record(
      { page: position.current.page, top: position.current.top, left: position.current.left },
      pageNumber,
    );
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
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  // A paper opened on a saved page says so once, and offers the first page instead.
  const resumeToast = useRef<number | null>(null);
  useEffect(() => {
    if (!document || !resumedAt.current) return;
    const at = Math.min(resumedAt.current, document.numPages);
    resumedAt.current = 0;
    if (at < 2 || !takeResumeHint(assetId)) return;
    resumeToast.current = toast(t('已回到上次读到的第 {page} 页', { page: at }), {
      action: { label: t('从头开始'), run: () => navigateRef.current(1) },
    });
  }, [document, assetId]);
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
    writeStorage(storageKeys.readerMode, next);
  }
  const changeZoom = useCallback((value: number, anchor = { x: 0, y: 0 }) => {
    const source = pendingScroll.current ?? position.current;
    const next = Math.round(Math.max(0.5, Math.min(3.5, value)) * 1000) / 1000;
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
  useEffect(
    () =>
      on('capsio-pdf-page', (target) => {
        if (target?.paperId === paperId) navigateRef.current(target.page);
      }),
    [paperId],
  );
  const findNavigate = useCallback((target: number) => navigateRef.current(target), []);
  const find = usePdfFind({
    document,
    pagesRef: pages,
    textsRef: texts,
    currentPageRef: current,
    page,
    visible,
    navigate: findNavigate,
  });
  const setFindOpen = find.setOpen;
  useEffect(
    () =>
      on('capsio-pdf-find', (target) => {
        if (!activeRef.current || !document || target?.assetId !== assetId) return;
        setBarQuiet(false);
        setFindOpen(true);
      }),
    [assetId, document, setFindOpen],
  );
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
  // Synchronized scrolling with the paper's other version (original <-> translation).
  useEffect(() => {
    if (!document || !counterpart) return;
    return listenPdfScroll(paperId, assetId, ({ page: targetPage, ratio }) => {
      const host = scroll.current;
      if (!host || resizing.current) return;
      const clampedPage = Math.max(1, Math.min(document.numPages, targetPage));
      suppressSyncUntil.current = performance.now() + 260;
      const pageNode = host.querySelector<HTMLElement>(`[data-pdf-page="${clampedPage}"]`);
      const pageHeight = pageNode?.offsetHeight ?? 0;
      const top = Math.max(0, Math.round(ratio * pageHeight));
      if (current.current.mode === 'continuous') {
        const nextTop = (pageNode ? pageNode.offsetTop : pageOffset(clampedPage)) + top;
        if (Math.abs(host.scrollTop - nextTop) > 2) host.scrollTop = nextTop;
        if (current.current.page !== clampedPage) setPage(clampedPage);
        position.current = { ...position.current, page: clampedPage, top };
      } else {
        pendingScroll.current = { ...position.current, page: clampedPage, top };
        position.current = { ...pendingScroll.current };
        if (current.current.page !== clampedPage) setPage(clampedPage);
        else requestAnimationFrame(() => restore(true));
      }
    });
  }, [assetId, counterpart, document, pageOffset, paperId, restore]);
  useEffect(
    () => () => {
      if (syncFrame.current !== null) cancelAnimationFrame(syncFrame.current);
    },
    [],
  );
  function cycleTint() {
    const next = TINT_ORDER[(TINT_ORDER.indexOf(tint) + 1) % TINT_ORDER.length];
    setTint(next);
    writeStorage(storageKeys.readerTint, next);
  }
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
      // Ignore hidden/collapsed measurements (e.g. kept-alive inactive tabs).
      const rawWidth = Math.floor(entries[0].contentRect.width);
      if (rawWidth < 32) return;
      const next = rawWidth;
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
    ++navigationTicket.current;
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
      void task?.destroy();
    };
  }, [assetId, backend]);
  useEffect(
    () => () => {
      ++navigationTicket.current;
    },
    [],
  );
  const publishContext = useCallback(
    (pageNumber: number, text?: string, selectedText?: string) => {
      onContextRef.current({
        projectId,
        workspace: 'literature',
        title,
        resourceId: paperId,
        page: pageNumber,
        text: text || undefined,
        selection: selectedText || undefined,
      });
    },
    [paperId, projectId, title],
  );
  const askSelection = useCallback(
    (prompt?: string) => {
      if (!picked) return;
      const quote = picked.text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      const tail = prompt ? `${prompt}` : '';
      emit('capsio-assistant-ask', {
        scope: projectId,
        draft: `${quote}\n> —— ${title}，${t('第 {page} 页', { page: picked.page })}\n\n${tail}`,
      });
      setPicked(null);
    },
    [picked, projectId, title],
  );
  // Restore scroll offset & refresh AI context immediately when a kept-alive tab becomes active again.
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    if (active && !wasActive.current) {
      pendingScroll.current = { ...position.current };
      restore(true);
      publishContext(current.current.page, texts.current.get(current.current.page) ?? '');
    }
    wasActive.current = active;
  }, [active, publishContext, restore]);
  useEffect(() => {
    setSelection('');
    const text = texts.current.get(page) ?? '';
    setPageText(text);
    if (activeRef.current) publishContext(page, text);
    writeStorage(storageKeys.readerPage(assetId), String(page));
  }, [page, assetId, publishContext]);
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
    if (find.open && find.query.trim()) requestAnimationFrame(find.applyHighlights);
    if (number !== current.current.page) return;
    setPageText(text);
    restore(true);
    if (activeRef.current) publishContext(number, text);
  }
  const controls = (
    <PdfToolbar
      page={page}
      numPages={document?.numPages ?? null}
      hasDocument={!!document}
      mode={mode}
      zoom={zoom}
      compact={compact}
      hasRecord={!!record}
      listOpen={listOpen}
      annotationCount={annotations.length}
      canGoBack={history.canGoBack}
      canGoForward={history.canGoForward}
      onGoBack={goBack}
      onGoForward={goForward}
      onNavigate={navigate}
      onToggleMode={toggleMode}
      onChangeZoom={changeZoom}
      onToggleAnnotations={() => setListOpen((open) => !open)}
      onTool={onTool}
    />
  );
  return (
    <div
      ref={readerRoot}
      className={`panel-stack pdf-reader${compact ? ' pdf-reader-compact' : ''}`}
      data-tint={tint === 'default' ? undefined : tint}
      data-toolbar-quiet={compact && barQuiet && !find.open && !capturing ? 'true' : undefined}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
          if (!document) return;
          event.preventDefault();
          event.stopPropagation();
          setBarQuiet(false);
          find.setOpen(true);
        } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft') {
          if (!history.canGoBack) return;
          event.preventDefault();
          goBack();
        } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowRight') {
          if (!history.canGoForward) return;
          event.preventDefault();
          goForward();
        }
      }}
      onPointerMove={
        compact
          ? (event) => {
              if (!barQuiet) return;
              const rect = event.currentTarget.getBoundingClientRect();
              if (rect.bottom - event.clientY <= 84) setBarQuiet(false);
            }
          : undefined
      }
    >
      {error && (
        <div role="alert" className="inline-error">
          {translateError(error)}
        </div>
      )}
      <div className="pdf-reader-body">
        {!find.open && !capturing && document ? (
          <PdfQuickTools
            tint={tint}
            onOpenFind={() => {
              setBarQuiet(false);
              find.setOpen(true);
            }}
            onStartCapture={() => {
              setBarQuiet(false);
              setPicked(null);
              setCapturing(true);
            }}
            onCycleTint={cycleTint}
          />
        ) : null}
        {find.open ? (
          <PdfFindBar
            query={find.query}
            total={find.matches.length}
            index={find.index}
            searching={find.searching}
            onQueryChange={find.setQuery}
            onPrev={() => find.step(-1)}
            onNext={() => find.step(1)}
            onClose={find.close}
          />
        ) : null}
        {capturing ? (
          <PdfRegionCapture
            scrollRef={scroll}
            onCancel={() => setCapturing(false)}
            onCapture={(shot) => {
              setCapturing(false);
              setCapturedShot(shot);
            }}
          />
        ) : null}
        {capturedShot ? (
          <PdfCaptureBar
            shot={capturedShot}
            projectId={projectId}
            paperId={paperId}
            title={title}
            readOnly={readOnly}
            onClose={() => setCapturedShot(null)}
          />
        ) : null}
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
          tabIndex={-1}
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
            const top = Math.max(0, host.scrollTop - pageOffset(number));
            position.current = {
              ...position.current,
              page: number,
              top,
              left: host.scrollLeft,
            };
            if (compact && host.scrollTop > 12) setBarQuiet(true);
            if (counterpart && performance.now() >= suppressSyncUntil.current) {
              const pageNode = host.querySelector<HTMLElement>(`[data-pdf-page="${number}"]`);
              const ratio = pageNode?.offsetHeight ? top / pageNode.offsetHeight : 0;
              if (syncFrame.current !== null) cancelAnimationFrame(syncFrame.current);
              syncFrame.current = requestAnimationFrame(() => {
                syncFrame.current = null;
                publishPdfScroll(paperId, assetId, number, ratio);
              });
            }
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
                    publishContext(page, text, value || undefined);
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
            onExportNotes={
              !readOnly
                ? (markdown) => emit('capsio-append-paper-note', { projectId, paperId, markdown })
                : undefined
            }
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
          onTranslate={() => {
            setQuickTranslate({ text: picked.text, page: picked.page, box: picked.box });
            setPicked(null);
          }}
          onAsk={() => askSelection()}
          onExplain={() => askSelection(t('请通俗清晰地解释这段内容的核心思路与公式含义。'))}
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
      {quickTranslate ? (
        <QuickTranslatePopover
          source={quickTranslate.text}
          page={quickTranslate.page}
          box={quickTranslate.box}
          projectId={projectId}
          paperId={paperId}
          title={title}
          readOnly={readOnly}
          onClose={() => setQuickTranslate(null)}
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
