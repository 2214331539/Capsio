import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { toast } from '../../components/feedback';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import { requestProjectSync } from '../../platform/collaboration';
import { on } from '../../platform/events';
import type { LibraryBackend, LibraryScan } from '../../platform/library';
import { writeStorage } from '../../platform/storage';
import { showPdfSpot, type PdfSpot } from '../../reader/pdf-sync';
import { skipResumeHint } from '../../reader/resume';
import { sharedRecord } from '../../reader/shared-record';
import { filename } from './library-paths';
import { openLocalPdf, paperNote, type LocalSession } from './local-session';

type RecordStore = import('../../reader/PdfReader').RecordStore;

/** Tracks an element's clientWidth with ResizeObserver. */
export function useElementWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Prevents browser file-drop navigation while the literature view is active. */
export function useWindowFileDropGuard(viewActive: boolean, onClearDrag: () => void) {
  useEffect(() => {
    if (!viewActive) return;
    const preventFileNavigation = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    window.addEventListener('drop', onClearDrag);
    window.addEventListener('dragend', onClearDrag);
    return () => {
      window.removeEventListener('dragover', preventFileNavigation);
      window.removeEventListener('drop', preventFileNavigation);
      window.removeEventListener('drop', onClearDrag);
      window.removeEventListener('dragend', onClearDrag);
      onClearDrag();
    };
  }, [viewActive, onClearDrag]);
}

/** Manages per-paper shared highlight stores, quote-to-note, AI append-note events, and locateOriginal. */
export function usePaperNoteBridge({
  projectId,
  library,
  scan,
  activePaperId,
  readOnly,
  setSession,
  setError,
}: {
  projectId: string;
  library: LibraryBackend;
  scan: LibraryScan;
  activePaperId: string | undefined;
  readOnly: boolean;
  setSession: Dispatch<SetStateAction<LocalSession>>;
  setError: (message: string) => void;
}) {
  const recordsCache = useRef<{
    library: LibraryBackend;
    projectId: string;
    map: Map<string, RecordStore>;
  } | null>(null);
  if (
    !recordsCache.current ||
    recordsCache.current.library !== library ||
    recordsCache.current.projectId !== projectId
  ) {
    recordsCache.current = { library, projectId, map: new Map() };
  }
  const records = recordsCache.current.map;

  function recordFor(id: string | undefined) {
    if (!id || !library.record || !library.saveRecord) return undefined;
    let store = records.get(id);
    if (!store) {
      store = sharedRecord({
        load: () => library.record!(projectId, id),
        save: async (record) => {
          const saved = await library.saveRecord!(projectId, id, record);
          requestProjectSync(projectId);
          return saved;
        },
      });
      records.set(id, store);
    }
    return store;
  }

  function locateOriginal(id: string, spot: PdfSpot) {
    const bound = scan.papers.find((p) => p.id === id);
    if (!bound) return;
    skipResumeHint(id);
    writeStorage(storageKeys.readerPage(id), String(spot.page));
    setSession((s) => openLocalPdf(s, id, filename(bound.path)));
    showPdfSpot(id, spot);
  }

  async function quote(id: string, text: string, page: number) {
    try {
      const note = paperNote(library, projectId, id);
      if (note.getSnapshot().phase !== 'ready') await note.load();
      const current = note.getSnapshot().content.trimEnd();
      const passage = text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      note.edit(
        `${current}${current ? '\n\n' : ''}${passage}\n>\n> —— ${t('第 {page} 页', { page })}\n`,
      );
      setSession((s) => ({
        ...s,
        notes: s.notes.includes(id) ? s.notes : [...s.notes, id],
        activeNote: id,
        showNotes: true,
      }));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  useEffect(() => {
    if (readOnly) return;
    return on('capsio-append-paper-note', (detail) => {
      if (!detail || detail.projectId !== projectId) return;
      const targetId = detail.paperId || activePaperId;
      if (!targetId) return;
      void (async () => {
        try {
          const note = paperNote(library, projectId, targetId);
          if (note.getSnapshot().phase !== 'ready') await note.load();
          const current = note.getSnapshot().content.trimEnd();
          note.edit(`${current}${current ? '\n\n' : ''}${detail.markdown.trim()}\n`);
          setSession((s) => ({
            ...s,
            notes: s.notes.includes(targetId) ? s.notes : [...s.notes, targetId],
            activeNote: targetId,
            showNotes: true,
          }));
          toast(t('已存入论文笔记'));
        } catch (reason) {
          setError(errorMessage(reason));
        }
      })();
    });
  }, [library, activePaperId, projectId, readOnly, setSession, setError]);

  return { recordFor, locateOriginal, quote };
}
