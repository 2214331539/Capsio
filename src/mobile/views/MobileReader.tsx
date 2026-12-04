import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Columns2,
  ListTree,
  RefreshCw,
  Save,
  Sparkles,
  StickyNote,
  SunMoon,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobilePaper } from '../../platform/mobile';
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

/**
 * Single virtualized PDF canvas page. Renders only when within `visiblePage ± 1`
 * and caps `devicePixelRatio` at 2 to prevent Android WebView canvas OOM.
 */
function VirtualPdfPage({
  doc,
  pageNumber,
  viewportWidth,
  zoom,
  active,
  aspectRatio,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  viewportWidth: number;
  zoom: number;
  active: boolean;
  aspectRatio: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const displayWidth = Math.max(240, Math.round(viewportWidth * zoom));
  const displayHeight = Math.round(displayWidth * aspectRatio);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let renderTask: { cancel(): void; promise: Promise<unknown> } | null = null;

    void doc
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const base = page.getViewport({ scale: 1 });
        const scale = displayWidth / base.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: scale * dpr });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        if (!context) return;
        renderTask = page.render({ canvasContext: context, viewport, canvas });
        return renderTask.promise;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // Ignore cancellation race.
      }
    };
  }, [active, displayWidth, doc, pageNumber]);

  return (
    <div
      className="cm-pdf-page"
      data-page={pageNumber}
      style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
    >
      {active ? (
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
      ) : (
        <div className="cm-pdf-placeholder">{pageNumber}</div>
      )}
    </div>
  );
}

/**
 * Scrollable virtualized PDF document pane used for both single-pane mobile reading
 * and each half of tablet side-by-side Original + Translation split reading.
 */
function PdfDocumentPane({
  doc,
  zoom,
  tint,
  targetPage,
  onPageChange,
  onToggleChrome,
}: {
  doc: PDFDocumentProxy;
  zoom: number;
  tint: ReaderTint;
  targetPage: number;
  onPageChange(page: number, ratio: number): void;
  onToggleChrome(): void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState(360);
  const [aspectRatio, setAspectRatio] = useState(1.414);
  const [visiblePage, setVisiblePage] = useState(targetPage);
  const programmaticRef = useRef(false);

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

  return (
    <div
      ref={scrollerRef}
      className={`cm-pdf-scroller cm-tint-${tint}`}
      onScroll={handleScroll}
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
        out.push({ title: item.title || 'Untitled', page, depth });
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
  const { backend, refreshProjectContent, refreshCacheStats } = useMobileApp();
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

  const [sheet, setSheet] = useState<'none' | 'outline' | 'note' | 'ai'>('none');
  const [noteContent, setNoteContent] = useState('');
  const [noteLoaded, setNoteLoaded] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState('');

  const needOriginal = mode === 'original' || mode === 'split';
  const needTranslation = (mode === 'translation' || mode === 'split') && paper.hasTranslation;

  const origTaskRef = useRef<{ destroy(): Promise<void> } | null>(null);
  const transTaskRef = useRef<{ destroy(): Promise<void> } | null>(null);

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

  async function openNoteSheet() {
    setSheet('note');
    if (noteLoaded) return;
    setNoteError('');
    try {
      const loaded = await backend.readNote(paper.projectId, paper.path);
      setNoteContent(loaded.content);
      setNoteLoaded(true);
    } catch (reason) {
      setNoteError(errorMessage(reason));
    }
  }

  async function saveNote(contentToSave = noteContent) {
    setNoteSaving(true);
    setNoteError('');
    try {
      await backend.saveNote(paper.projectId, paper.path, contentToSave);
      setNoteContent(contentToSave);
      setNoteLoaded(true);
      await refreshProjectContent(paper.projectId);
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

      <div className="cm-reader-stage">
        {mode === 'translation' && !paper.hasTranslation ? (
          <div className="cm-empty">
            <h3>{t('等待 PC 端自动全文翻译')}</h3>
            <p>
              {t(
                '该论文尚未同步全文译文 PDF。PC 端开机后会自动完成排版翻译并同步回手机；现在你可以直接用 AI 伴读解读重点。',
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
              onPageChange={(nextPage, nextRatio) => {
                setPage(nextPage);
                setRatio(nextRatio);
              }}
              onToggleChrome={() => setChromeVisible((v) => !v)}
            />
            <div className="cm-split-divider" aria-hidden="true" />
            <PdfDocumentPane
              doc={transDoc}
              zoom={zoom}
              tint={tint}
              targetPage={page}
              onPageChange={(nextPage, nextRatio) => {
                setPage(nextPage);
                setRatio(nextRatio);
              }}
              onToggleChrome={() => setChromeVisible((v) => !v)}
            />
          </div>
        ) : activeDoc ? (
          <PdfDocumentPane
            doc={activeDoc}
            zoom={zoom}
            tint={tint}
            targetPage={page}
            onPageChange={(nextPage, nextRatio) => {
              setPage(nextPage);
              setRatio(nextRatio);
            }}
            onToggleChrome={() => setChromeVisible((v) => !v)}
          />
        ) : null}
      </div>

      <footer className={`cm-reader-footer${chromeVisible ? '' : ' is-hidden'}`}>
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
          <button type="button" className="cm-reader-action" onClick={() => void openNoteSheet()}>
            <StickyNote size={18} />
            <span>{t('笔记')}</span>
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
        title={t('论文笔记')}
        subtitle={paper.title}
        onClose={() => setSheet('none')}
      >
        <div className="cm-note-sheet">
          {noteError ? (
            <div className="cm-inline-alert" role="alert">
              {noteError}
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
        </div>
      </BottomSheet>

      <BottomSheet
        open={sheet === 'ai'}
        title={t('AI 伴读')}
        subtitle={paper.title}
        onClose={() => setSheet('none')}
      >
        <MobileAssistant paper={paper} embedded onSaveToNote={appendAiReplyToNote} />
      </BottomSheet>
    </div>
  );
}
