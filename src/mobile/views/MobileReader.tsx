import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  ArrowLeft,
  BookmarkPlus,
  Check,
  Columns2,
  Highlighter,
  Languages,
  ListTree,
  RefreshCw,
  Save,
  Sparkles,
  StickyNote,
  SunMoon,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
  type PageViewport,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { PaperAnnotation } from '../../platform/library';
import type { MobilePaper } from '../../platform/mobile';
import {
  HIGHLIGHT_COLORS,
  newAnnotation,
  readingOrder,
  toBox,
  toPdfRects,
  type PdfRect,
} from '../../reader/annotations';
import { sanitizePdfHeading, sanitizePdfText } from '../../reader/pdf-text';
import {
  anchorFor,
  blocksOf,
  rectsFor,
  type Block,
  type TextAnchor,
} from '../../reader/text-anchor';
import { BottomSheet } from '../components/BottomSheet';
import type { ViewportMode } from '../hooks/useViewportMode';
import { useMobileApp } from '../state/MobileContext';
import { MobileAssistant } from './MobileAssistant';

GlobalWorkerOptions.workerSrc = workerUrl;

type ReaderMode = 'original' | 'translation' | 'split';
type ReaderTint = 'default' | 'sepia' | 'dark';

type OutlineItem = {
  title: string;
  page: number;
  depth: number;
};

type PageMeta = {
  unit: PageViewport;
  blocks: Block[];
  version: TextAnchor['from'];
};

type SelectionDraft = {
  page: number; // 1-based page number
  text: string;
  rects: PdfRect[];
  anchor?: TextAnchor;
};

function parseAnnotations(record: Record<string, unknown>): PaperAnnotation[] {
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

    void doc
      .getPage(pageNumber)
      .then(async (page) => {
        if (cancelled) return;
        const canvas = canvasRef.current;
        const textNode = textLayerRef.current;
        if (!canvas) return;
        const base = page.getViewport({ scale: 1 });
        const scale = displayWidth / base.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: scale * dpr });
        const cssViewport = page.getViewport({ scale });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        if (!context) return;

        setUnit(base);
        renderTask = page.render({ canvasContext: context, viewport, canvas });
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
function PdfDocumentPane({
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

async function flattenOutline(doc: PDFDocumentProxy): Promise<OutlineItem[]> {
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

export function MobileReader({
  paper,
  viewport,
  initialMode = 'original',
  onClose,
}: {
  paper: MobilePaper;
  viewport: ViewportMode;
  initialMode?: 'original' | 'translation';
  onClose(): void;
}) {
  const { backend, models, ensureModels, refreshProjectContent, refreshCacheStats, refreshOutbox } =
    useMobileApp();
  const [mode, setMode] = useState<ReaderMode>(() =>
    viewport === 'tablet' && paper.hasTranslation ? 'split' : initialMode,
  );
  const [chromeVisible, setChromeVisible] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [tint, setTint] = useState<ReaderTint>('default');
  const [page, setPage] = useState(paper.progress?.page ?? 1);
  const [ratio, setRatio] = useState(paper.progress?.ratio ?? 0);

  const [origDoc, setOrigDoc] = useState<PDFDocumentProxy | null>(null);
  const [transDoc, setTransDoc] = useState<PDFDocumentProxy | null>(null);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [loadingPdf, setLoadingPdf] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Paper record (highlights synced with PC `.scientify/papers/<fp>.json`)
  const [record, setRecord] = useState<Record<string, unknown>>({ version: 1, annotations: [] });
  const annotations = useMemo(() => parseAnnotations(record), [record]);
  const [activeAnnotation, setActiveAnnotation] = useState<PaperAnnotation | null>(null);
  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [readerToast, setReaderToast] = useState('');
  const pageMetaRef = useRef<Map<string, PageMeta>>(new Map());

  // Sheets & quick translate state
  const [sheet, setSheet] = useState<'none' | 'outline' | 'note' | 'ai' | 'translate'>('none');
  const [noteTab, setNoteTab] = useState<'note' | 'highlights'>('note');
  const [noteContent, setNoteContent] = useState('');
  const [noteLoaded, setNoteLoaded] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteSyncState, setNoteSyncState] = useState<string>('synced');
  const [noteError, setNoteError] = useState('');

  const [translateSource, setTranslateSource] = useState('');
  const [translateResult, setTranslateResult] = useState('');
  const [translateLoading, setTranslateLoading] = useState(false);
  const [translateError, setTranslateError] = useState('');
  const [translateSaved, setTranslateSaved] = useState(false);
  const [aiPrompt, setAiPrompt] = useState<{ id: number; text: string; autoSend?: boolean } | null>(
    null,
  );

  const needOriginal = mode === 'original' || mode === 'split';
  const needTranslation = (mode === 'translation' || mode === 'split') && paper.hasTranslation;

  const origTaskRef = useRef<{ destroy(): Promise<void> } | null>(null);
  const transTaskRef = useRef<{ destroy(): Promise<void> } | null>(null);

  const flashToast = useCallback((message: string) => {
    setReaderToast(message);
  }, []);

  useEffect(() => {
    if (!readerToast) return;
    const timer = setTimeout(() => setReaderToast(''), 2600);
    return () => clearTimeout(timer);
  }, [readerToast]);

  const registerPageMeta = useCallback((key: string, meta: PageMeta | null) => {
    if (meta) pageMetaRef.current.set(key, meta);
    else pageMetaRef.current.delete(key);
  }, []);

  // Load saved highlights record from cloud / local cache / outbox.
  useEffect(() => {
    if (!paper.fingerprint || paper.fingerprint.length !== 64) return;
    let alive = true;
    void backend
      .readRecord(paper.projectId, paper.fingerprint)
      .then((loaded) => {
        if (alive && loaded && typeof loaded === 'object') {
          setRecord(loaded);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [backend, paper.fingerprint, paper.projectId]);

  // Listen to native text selection changes on Android WebView / desktop preview.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const inspectSelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelection(null);
        return;
      }
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (!text) {
        setSelection(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const anchorEl =
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? (range.commonAncestorContainer as HTMLElement)
          : range.commonAncestorContainer.parentElement;
      const pageEl = anchorEl?.closest<HTMLElement>('.cm-pdf-page[data-page]');
      if (!pageEl) return;
      const pageNum = Number(pageEl.dataset.page) || page;
      const ver = (
        pageEl.dataset.version === 'translation' ? 'translation' : 'original'
      ) as TextAnchor['from'];
      const meta = pageMetaRef.current.get(`${ver}:${pageNum}`);
      let rects: PdfRect[] = [];
      let anchor: TextAnchor | undefined;
      if (meta) {
        const pageBox = pageEl.getBoundingClientRect();
        rects = toPdfRects(range.getClientRects(), pageBox, meta.unit);
        const computed = rects.length ? anchorFor(meta.blocks, rects) : null;
        if (computed) anchor = { ...computed, from: ver };
      }
      setActiveAnnotation(null);
      setSelection({ page: pageNum, text: text.slice(0, 1200), rects, anchor });
    };

    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(inspectSelection, 140);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [page]);

  // Load original PDF on demand when needed.
  useEffect(() => {
    if (!needOriginal || origDoc) return;
    let alive = true;
    setLoadingPdf(true);
    setLoadError('');
    void backend
      .pdf(paper.projectId, paper.path, false)
      .then((bytes) => {
        const task = getDocument({
          data: bytes,
          cMapUrl: '/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdfjs/standard_fonts/',
        });
        origTaskRef.current = task;
        return task.promise;
      })
      .then(async (doc) => {
        if (!alive) {
          void origTaskRef.current?.destroy();
          return;
        }
        setOrigDoc(doc);
        setOutline(await flattenOutline(doc));
        void refreshCacheStats();
        void refreshProjectContent(paper.projectId);
      })
      .catch((reason) => {
        if (alive) setLoadError(errorMessage(reason));
      })
      .finally(() => {
        if (alive) setLoadingPdf(false);
      });
    return () => {
      alive = false;
    };
  }, [
    backend,
    needOriginal,
    origDoc,
    paper.path,
    paper.projectId,
    refreshCacheStats,
    refreshProjectContent,
  ]);

  // Load PC-translated PDF on demand when switched to translation or split mode.
  useEffect(() => {
    if (!needTranslation || transDoc) return;
    let alive = true;
    setLoadingPdf(true);
    setLoadError('');
    void backend
      .pdf(paper.projectId, paper.path, true)
      .then((bytes) => {
        const task = getDocument({
          data: bytes,
          cMapUrl: '/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdfjs/standard_fonts/',
        });
        transTaskRef.current = task;
        return task.promise;
      })
      .then((doc) => {
        if (!alive) {
          void transTaskRef.current?.destroy();
          return;
        }
        setTransDoc(doc);
        void refreshCacheStats();
        void refreshProjectContent(paper.projectId);
      })
      .catch((reason) => {
        if (alive) setLoadError(errorMessage(reason));
      })
      .finally(() => {
        if (alive) setLoadingPdf(false);
      });
    return () => {
      alive = false;
    };
  }, [
    backend,
    needTranslation,
    paper.path,
    paper.projectId,
    refreshCacheStats,
    refreshProjectContent,
    transDoc,
  ]);

  useEffect(
    () => () => {
      void origTaskRef.current?.destroy();
      void transTaskRef.current?.destroy();
    },
    [],
  );

  // Debounced persistence of reading position back into SQLite.
  useEffect(() => {
    const timer = setTimeout(() => {
      const persistedMode = mode === 'translation' ? 'translation' : 'original';
      void backend
        .saveProgress(paper.projectId, paper.path, page, ratio, persistedMode)
        .catch(() => {});
    }, 600);
    return () => clearTimeout(timer);
  }, [backend, mode, page, paper.path, paper.projectId, ratio]);

  async function persistAnnotations(nextList: PaperAnnotation[], successMessage: string) {
    const nextRecord = { ...record, version: Number(record.version) || 1, annotations: nextList };
    setRecord(nextRecord);
    if (!paper.fingerprint || paper.fingerprint.length !== 64) return;
    try {
      const saved = await backend.saveRecord(paper.projectId, paper.fingerprint, nextRecord);
      if (saved && typeof saved === 'object') setRecord(saved);
      void refreshProjectContent(paper.projectId);
      void refreshOutbox();
      flashToast(successMessage);
    } catch (reason) {
      flashToast(errorMessage(reason));
    }
  }

  async function applyHighlight(color: string) {
    if (!selection) return;
    const rects: PdfRect[] = selection.rects.length > 0 ? selection.rects : [[72, 700, 520, 718]];
    const created = newAnnotation(
      'highlight',
      Math.max(0, selection.page - 1),
      rects,
      selection.text,
      color,
      selection.anchor,
    );
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    await persistAnnotations([...annotations, created], t('已高亮并同步'));
  }

  async function updateHighlightColor(target: PaperAnnotation, color: string) {
    const next = annotations.map((item) => (item.id === target.id ? { ...item, color } : item));
    setActiveAnnotation({ ...target, color });
    await persistAnnotations(next, t('已更新高亮颜色'));
  }

  async function removeHighlight(id: string) {
    const next = annotations.filter((item) => item.id !== id);
    if (activeAnnotation?.id === id) setActiveAnnotation(null);
    await persistAnnotations(next, t('已删除高亮'));
  }

  async function runQuickTranslate(sourceText: string) {
    const snippet = sourceText.trim();
    if (!snippet) return;
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    setTranslateSource(snippet);
    setTranslateResult('');
    setTranslateError('');
    setTranslateSaved(false);
    setSheet('translate');
    setTranslateLoading(true);
    try {
      const catalog = models ?? (await ensureModels());
      const available = catalog?.models.filter((m) => m.available) ?? [];
      const model =
        available.find((m) => m.id === catalog?.defaultModel)?.id ?? available[0]?.id ?? '';
      if (!model) {
        setTranslateError(t('尚未获取到可用模型，请确认已登录并联网。'));
        return;
      }
      const reply = await backend.askAI(
        model,
        [
          {
            role: 'system',
            content:
              '你是 Capsio 学术划词翻译助手。请将用户选中的英文或学术片段准确流畅地翻译为简体中文，保留专业术语与 LaTeX 公式；如含关键术语或核心公式，末尾附 1-2 句极简解释。',
          },
          {
            role: 'user',
            content: `论文：《${paper.title}》\n\n选段：\n${snippet}`,
          },
        ],
        800,
      );
      setTranslateResult(reply.content);
    } catch (reason) {
      setTranslateError(errorMessage(reason));
    } finally {
      setTranslateLoading(false);
    }
  }

  function askAiAboutSelection(sourceText: string, pageNum: number) {
    const snippet = sourceText.trim();
    if (!snippet) return;
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    setAiPrompt({
      id: Date.now(),
      text: `请结合论文上下文，通俗清晰地解读第 ${pageNum} 页这段内容的核心含义：\n\n> ${snippet}`,
      autoSend: true,
    });
    setSheet('ai');
  }

  async function openNoteSheet(tab: 'note' | 'highlights' = 'note') {
    setNoteTab(tab);
    setSheet('note');
    if (noteLoaded) return;
    setNoteError('');
    try {
      const loaded = await backend.readNote(paper.projectId, paper.path);
      setNoteContent(loaded.content);
      setNoteSyncState(loaded.syncState ?? 'synced');
      setNoteLoaded(true);
    } catch (reason) {
      setNoteError(errorMessage(reason));
    }
  }

  async function saveNote(contentToSave = noteContent) {
    setNoteSaving(true);
    setNoteError('');
    try {
      const saved = await backend.saveNote(paper.projectId, paper.path, contentToSave);
      setNoteContent(contentToSave);
      setNoteSyncState(saved.syncState ?? 'synced');
      setNoteLoaded(true);
      await refreshProjectContent(paper.projectId);
      await refreshOutbox();
      if (saved.syncState === 'pending') {
        flashToast(t('离线已暂存，联网后自动同步'));
      } else if (saved.syncState === 'conflict') {
        flashToast(t('检测到笔记冲突，请在「我的」页处理'));
      }
    } catch (reason) {
      setNoteError(errorMessage(reason));
    } finally {
      setNoteSaving(false);
    }
  }

  async function appendAiReplyToNote(markdown: string) {
    let base = noteContent;
    if (!noteLoaded) {
      const loaded = await backend.readNote(paper.projectId, paper.path);
      base = loaded.content;
    }
    const next = `${base.trimEnd()}${base.trim() ? '\n\n---\n\n' : ''}${markdown.trim()}\n`;
    await saveNote(next);
  }

  const activeDoc = mode === 'translation' ? transDoc : origDoc;
  const totalPages = activeDoc?.numPages ?? origDoc?.numPages ?? transDoc?.numPages ?? 1;
  const orderedAnnotations = useMemo(() => readingOrder(annotations), [annotations]);

  function cycleTint() {
    setTint((prev) => (prev === 'default' ? 'sepia' : prev === 'sepia' ? 'dark' : 'default'));
  }

  return (
    <div className="cm-reader-screen">
      <header className={`cm-reader-topbar${chromeVisible ? '' : ' is-hidden'}`}>
        <button
          type="button"
          className="cm-icon-btn"
          aria-label={t('返回文献列表')}
          onClick={onClose}
        >
          <ArrowLeft size={20} />
        </button>

        <div className="cm-reader-mode-pill" role="tablist" aria-label={t('阅读视图')}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'original'}
            className={mode === 'original' ? 'is-active' : undefined}
            onClick={() => setMode('original')}
          >
            {t('原文')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'translation'}
            className={mode === 'translation' ? 'is-active' : undefined}
            onClick={() => setMode('translation')}
          >
            {t('译文')}
          </button>
          {viewport === 'tablet' && paper.hasTranslation ? (
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'split'}
              className={mode === 'split' ? 'is-active' : undefined}
              onClick={() => setMode('split')}
            >
              <Columns2 size={14} aria-hidden="true" />
              <span>{t('双栏')}</span>
            </button>
          ) : null}
        </div>

        <button
          type="button"
          className="cm-icon-btn"
          aria-label={t('切换护眼色调')}
          onClick={cycleTint}
        >
          <SunMoon size={18} />
        </button>
      </header>

      {readerToast ? (
        <div className="cm-reader-toast" role="status">
          {readerToast}
        </div>
      ) : null}

      <div className="cm-reader-stage">
        {mode === 'translation' && !paper.hasTranslation ? (
          <div className="cm-empty">
            <h3>{t('等待 PC 端自动全文翻译')}</h3>
            <p>
              {t(
                '该论文尚未同步全文译文 PDF。PC 端开机后会自动完成排版翻译并同步回手机；现在你可以在原文中长按划词快译，或用 AI 伴读解读重点。',
              )}
            </p>
            <div className="cm-button-pair">
              <button
                type="button"
                className="cm-btn-secondary"
                onClick={() => setMode('original')}
              >
                {t('查看原文')}
              </button>
              <button type="button" className="cm-btn-primary" onClick={() => setSheet('ai')}>
                {t('打开 AI 伴读')}
              </button>
            </div>
          </div>
        ) : loadError ? (
          <div className="cm-empty">
            <h3>{t('加载论文失败')}</h3>
            <p>{loadError}</p>
          </div>
        ) : loadingPdf && !activeDoc ? (
          <div className="cm-empty">
            <RefreshCw size={24} className="cm-spin" />
            <p>{t('正在按需加载云端 PDF…')}</p>
          </div>
        ) : mode === 'split' && origDoc && transDoc ? (
          <div className="cm-reader-split">
            <PdfDocumentPane
              doc={origDoc}
              zoom={zoom}
              tint={tint}
              targetPage={page}
              version="original"
              annotations={annotations}
              activeAnnotationId={activeAnnotation?.id ?? null}
              onZoomChange={setZoom}
              onPageChange={(nextPage, nextRatio) => {
                setPage(nextPage);
                setRatio(nextRatio);
              }}
              onToggleChrome={() => {
                setActiveAnnotation(null);
                setChromeVisible((v) => !v);
              }}
              onSelectAnnotation={setActiveAnnotation}
              onRegisterPageMeta={registerPageMeta}
            />
            <div className="cm-split-divider" aria-hidden="true" />
            <PdfDocumentPane
              doc={transDoc}
              zoom={zoom}
              tint={tint}
              targetPage={page}
              version="translation"
              annotations={annotations}
              activeAnnotationId={activeAnnotation?.id ?? null}
              onZoomChange={setZoom}
              onPageChange={(nextPage, nextRatio) => {
                setPage(nextPage);
                setRatio(nextRatio);
              }}
              onToggleChrome={() => {
                setActiveAnnotation(null);
                setChromeVisible((v) => !v);
              }}
              onSelectAnnotation={setActiveAnnotation}
              onRegisterPageMeta={registerPageMeta}
            />
          </div>
        ) : activeDoc ? (
          <PdfDocumentPane
            doc={activeDoc}
            zoom={zoom}
            tint={tint}
            targetPage={page}
            version={mode === 'translation' ? 'translation' : 'original'}
            annotations={annotations}
            activeAnnotationId={activeAnnotation?.id ?? null}
            onZoomChange={setZoom}
            onPageChange={(nextPage, nextRatio) => {
              setPage(nextPage);
              setRatio(nextRatio);
            }}
            onToggleChrome={() => {
              setActiveAnnotation(null);
              setChromeVisible((v) => !v);
            }}
            onSelectAnnotation={setActiveAnnotation}
            onRegisterPageMeta={registerPageMeta}
          />
        ) : null}
      </div>

      {/* Floating selection action dock (positioned at bottom to avoid Android native copy bar) */}
      {selection ? (
        <div className="cm-selection-dock" role="toolbar" aria-label={t('划词操作')}>
          <div className="cm-selection-preview">
            <span className="truncate">{selection.text}</span>
            <button
              type="button"
              className="cm-clear-btn"
              aria-label={t('取消选中')}
              onClick={() => {
                window.getSelection()?.removeAllRanges();
                setSelection(null);
              }}
            >
              <X size={15} />
            </button>
          </div>
          <div className="cm-selection-controls">
            <div className="cm-color-dots" role="group" aria-label={t('高亮着色')}>
              {HIGHLIGHT_COLORS.map((swatch) => (
                <button
                  key={swatch.color}
                  type="button"
                  className="cm-color-dot"
                  aria-label={t('用{name}高亮', { name: t(swatch.name) })}
                  style={{ backgroundColor: swatch.color }}
                  onClick={() => void applyHighlight(swatch.color)}
                />
              ))}
            </div>
            <div className="cm-selection-btns">
              <button
                type="button"
                className="cm-btn-secondary cm-btn-compact"
                onClick={() => void runQuickTranslate(selection.text)}
              >
                <Languages size={14} />
                <span>{t('快译')}</span>
              </button>
              <button
                type="button"
                className="cm-btn-primary cm-btn-compact"
                onClick={() => askAiAboutSelection(selection.text, selection.page)}
              >
                <Sparkles size={14} />
                <span>{t('问 AI')}</span>
              </button>
            </div>
          </div>
        </div>
      ) : activeAnnotation ? (
        <div className="cm-selection-dock" role="toolbar" aria-label={t('管理高亮')}>
          <div className="cm-selection-preview">
            <span className="truncate">{activeAnnotation.text || t('已选中高亮')}</span>
            <button
              type="button"
              className="cm-clear-btn"
              aria-label={t('关闭')}
              onClick={() => setActiveAnnotation(null)}
            >
              <X size={15} />
            </button>
          </div>
          <div className="cm-selection-controls">
            <div className="cm-color-dots" role="group" aria-label={t('更换高亮颜色')}>
              {HIGHLIGHT_COLORS.map((swatch) => (
                <button
                  key={swatch.color}
                  type="button"
                  className={`cm-color-dot${activeAnnotation.color === swatch.color ? ' is-selected' : ''}`}
                  aria-label={t('更换为{name}', { name: t(swatch.name) })}
                  style={{ backgroundColor: swatch.color }}
                  onClick={() => void updateHighlightColor(activeAnnotation, swatch.color)}
                />
              ))}
            </div>
            <div className="cm-selection-btns">
              {activeAnnotation.text ? (
                <button
                  type="button"
                  className="cm-btn-secondary cm-btn-compact"
                  onClick={() => {
                    const text = activeAnnotation.text;
                    setActiveAnnotation(null);
                    void runQuickTranslate(text);
                  }}
                >
                  <Languages size={14} />
                  <span>{t('快译')}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="cm-btn-secondary cm-btn-compact"
                onClick={() => void removeHighlight(activeAnnotation.id)}
              >
                <Trash2 size={14} />
                <span>{t('删除')}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <footer className={`cm-reader-footer${chromeVisible && !selection ? '' : ' is-hidden'}`}>
        <div className="cm-reader-scrubber">
          <span className="cm-page-counter">
            {page} / {totalPages}
          </span>
          <input
            type="range"
            min={1}
            max={Math.max(1, totalPages)}
            value={Math.min(page, totalPages)}
            aria-label={t('跳转页码')}
            onChange={(e) => setPage(Number(e.target.value))}
          />
        </div>

        <div className="cm-reader-actions">
          <button type="button" className="cm-reader-action" onClick={() => setSheet('outline')}>
            <ListTree size={18} />
            <span>{t('目录')}</span>
          </button>
          <button
            type="button"
            className="cm-reader-action"
            onClick={() => setZoom((z) => Math.max(0.75, Math.round((z - 0.15) * 100) / 100))}
          >
            <ZoomOut size={18} />
            <span>{t('缩小')}</span>
          </button>
          <button
            type="button"
            className="cm-reader-action"
            onClick={() => setZoom((z) => Math.min(2.2, Math.round((z + 0.15) * 100) / 100))}
          >
            <ZoomIn size={18} />
            <span>{t('放大')}</span>
          </button>
          <button
            type="button"
            className="cm-reader-action"
            onClick={() => void openNoteSheet('note')}
          >
            <StickyNote size={18} />
            <span>
              {annotations.length > 0 ? `${t('批注')} (${annotations.length})` : t('笔记')}
            </span>
          </button>
          <button
            type="button"
            className="cm-reader-action is-accent"
            onClick={() => setSheet('ai')}
          >
            <Sparkles size={18} />
            <span>{t('AI 伴读')}</span>
          </button>
        </div>
      </footer>

      <BottomSheet
        open={sheet === 'outline'}
        title={t('论文目录')}
        subtitle={paper.title}
        onClose={() => setSheet('none')}
      >
        {outline.length === 0 ? (
          <p className="cm-muted-line">{t('该 PDF 未包含书签目录，可使用底部进度条快速翻页。')}</p>
        ) : (
          <div className="cm-outline-list">
            {outline.map((item, idx) => (
              <button
                key={`${item.title}-${idx}`}
                type="button"
                className="cm-outline-item"
                style={{ paddingLeft: `${12 + item.depth * 14}px` }}
                onClick={() => {
                  setPage(item.page);
                  setSheet('none');
                }}
              >
                <span className="truncate">{item.title}</span>
                <small>{item.page}</small>
              </button>
            ))}
          </div>
        )}
      </BottomSheet>

      <BottomSheet
        open={sheet === 'note'}
        title={noteTab === 'highlights' ? t('高亮与批注') : t('论文笔记')}
        subtitle={paper.title}
        onClose={() => setSheet('none')}
      >
        <div className="cm-note-sheet">
          <div className="cm-segment-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={noteTab === 'note'}
              className={noteTab === 'note' ? 'is-active' : undefined}
              onClick={() => setNoteTab('note')}
            >
              <StickyNote size={14} />
              <span>{t('论文笔记')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={noteTab === 'highlights'}
              className={noteTab === 'highlights' ? 'is-active' : undefined}
              onClick={() => setNoteTab('highlights')}
            >
              <Highlighter size={14} />
              <span>
                {t('高亮')} ({orderedAnnotations.length})
              </span>
            </button>
          </div>

          {noteTab === 'note' ? (
            <>
              {noteError ? (
                <div className="cm-inline-alert" role="alert">
                  {noteError}
                </div>
              ) : null}
              {noteSyncState === 'pending' ? (
                <p className="cm-muted-line">{t('当前笔记包含离线修改，联网后将自动同步。')}</p>
              ) : noteSyncState === 'conflict' ? (
                <div className="cm-inline-alert" role="alert">
                  {t('云端笔记有更新，请前往「我的」页解决同步冲突。')}
                </div>
              ) : null}
              <textarea
                className="cm-note-textarea"
                aria-label={t('论文笔记正文')}
                placeholder={t('记录阅读心得、公式推导或待查问题，保存后与 PC 端同步…')}
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
              />
              <button
                type="button"
                className="cm-btn-primary"
                disabled={noteSaving}
                onClick={() => void saveNote()}
              >
                <Save size={15} />
                <span>{noteSaving ? t('正在同步笔记…') : t('保存并同步到云端')}</span>
              </button>
            </>
          ) : orderedAnnotations.length === 0 ? (
            <p className="cm-muted-line">
              {t(
                '在论文页面中长按选中任意段落，即可快速高亮着色、划词快译或向 AI 提问，并与 PC 端双向同步。',
              )}
            </p>
          ) : (
            <div className="cm-highlight-list">
              {orderedAnnotations.map((ann) => (
                <div key={ann.id} className="cm-highlight-card">
                  <button
                    type="button"
                    className="cm-highlight-body"
                    onClick={() => {
                      setPage(ann.page + 1);
                      setSheet('none');
                    }}
                  >
                    <span
                      className="cm-highlight-bar"
                      style={{ backgroundColor: ann.color }}
                      aria-hidden="true"
                    />
                    <div className="cm-highlight-text">
                      <small>{t('第 {page} 页', { page: ann.page + 1 })}</small>
                      <p>{ann.text || t('高亮选区')}</p>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="cm-icon-btn"
                    aria-label={t('删除高亮')}
                    onClick={() => void removeHighlight(ann.id)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </BottomSheet>

      <BottomSheet
        open={sheet === 'translate'}
        title={t('划词快译')}
        subtitle={paper.title}
        onClose={() => setSheet('none')}
      >
        <div className="cm-translate-sheet">
          <blockquote className="cm-translate-source">{translateSource}</blockquote>
          {translateError ? (
            <div className="cm-inline-alert" role="alert">
              {translateError}
            </div>
          ) : translateLoading ? (
            <div className="cm-translate-loading">
              <RefreshCw size={16} className="cm-spin" />
              <span>{t('正在翻译选段…')}</span>
            </div>
          ) : translateResult ? (
            <>
              <div className="cm-translate-result">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={[rehypeKatex]}
                >
                  {translateResult}
                </ReactMarkdown>
              </div>
              <div className="cm-button-pair">
                <button
                  type="button"
                  className="cm-btn-secondary"
                  disabled={translateSaved}
                  onClick={() => {
                    void appendAiReplyToNote(`> ${translateSource}\n\n${translateResult}`).then(
                      () => setTranslateSaved(true),
                    );
                  }}
                >
                  {translateSaved ? <Check size={14} /> : <BookmarkPlus size={14} />}
                  <span>{translateSaved ? t('已存入笔记') : t('存入笔记')}</span>
                </button>
                <button
                  type="button"
                  className="cm-btn-primary"
                  onClick={() => askAiAboutSelection(translateSource, page)}
                >
                  <Sparkles size={14} />
                  <span>{t('深入问 AI')}</span>
                </button>
              </div>
            </>
          ) : null}
        </div>
      </BottomSheet>

      <BottomSheet
        open={sheet === 'ai'}
        title={t('AI 伴读')}
        subtitle={paper.title}
        onClose={() => setSheet('none')}
      >
        <MobileAssistant
          paper={paper}
          embedded
          initialPrompt={aiPrompt}
          onSaveToNote={appendAiReplyToNote}
        />
      </BottomSheet>
    </div>
  );
}
