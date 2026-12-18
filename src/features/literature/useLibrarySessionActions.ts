import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { t } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import { browserCommand, type BrowserTab } from '../../platform/browser-pane';
import { emit } from '../../platform/events';
import type { LibraryBackend, LibraryOperation, LibraryScan } from '../../platform/library';
import type { Recommendation } from '../../platform/radar';
import { writeStorage } from '../../platform/storage';
import { skipResumeHint } from '../../reader/resume';
import { isTranslationTab, translationTab } from '../translation';
import { filename, join, parent } from './library-paths';
import type { LibraryDraft } from './LibrarySidebar';
import type { LiteratureDialog, LiteratureMenuState, LiteratureTabMenu } from './LiteratureMenus';
import {
  closeLocalNote,
  closeLocalTab,
  closeOtherLocalTabs,
  closeRightLocalTabs,
  openLocalPdf,
  openLocalText,
  paperNote,
  type LocalSession,
  type LocalTab,
} from './local-session';

export function useLibrarySessionActions({
  projectId,
  library,
  scan,
  session,
  currentSession,
  closedTabs,
  alive,
  readOnly,
  busy,
  target,
  draft,
  selectedBundle,
  run,
  mutate,
  onContext,
  showMenu,
  setSession,
  setClosedCount,
  setMenu,
  setDialog,
  setDraft,
  setCollapsed,
  setSelected,
  setSelectedPaths,
  setError,
  setSearchOpen,
  searchRef,
  active,
  paperId,
}: {
  projectId: string;
  library: LibraryBackend;
  scan: LibraryScan;
  session: LocalSession;
  currentSession: MutableRefObject<LocalSession>;
  closedTabs: MutableRefObject<LocalTab[]>;
  alive: MutableRefObject<boolean>;
  readOnly: boolean;
  busy: boolean;
  target: string;
  draft: LibraryDraft | null;
  selectedBundle(path: string): string[];
  run(work: () => Promise<void>): Promise<unknown>;
  mutate(operation: LibraryOperation): Promise<boolean>;
  onContext(context: WorkContext): void;
  showMenu(path: string, x: number, y: number, tab?: LiteratureTabMenu): Promise<void>;
  setSession: Dispatch<SetStateAction<LocalSession>>;
  setClosedCount: Dispatch<SetStateAction<number>>;
  setMenu: Dispatch<SetStateAction<LiteratureMenuState>>;
  setDialog: Dispatch<SetStateAction<LiteratureDialog>>;
  setDraft: Dispatch<SetStateAction<LibraryDraft | null>>;
  setCollapsed: Dispatch<SetStateAction<Set<string>>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSelectedPaths: Dispatch<SetStateAction<Set<string>>>;
  setError: Dispatch<SetStateAction<string>>;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  searchRef: RefObject<HTMLInputElement | null>;
  active: LocalTab | undefined;
  paperId: string | undefined;
}) {
  async function openWebTab() {
    const tab = await browserCommand<BrowserTab>({ op: 'open', project_id: projectId });
    setSession((s) => ({
      ...s,
      tabs: [
        ...s.tabs.filter((existing) => existing.id !== tab.id),
        { id: tab.id, title: t('浏览器新页'), kind: 'web' },
      ],
      active: tab.id,
    }));
  }

  async function newWeb() {
    await run(openWebTab);
  }

  function rememberClosed(tabs: LocalTab[]) {
    const restorable = tabs.filter((tab) => tab.kind !== 'web');
    if (!restorable.length) return;
    closedTabs.current = [...closedTabs.current, ...restorable].slice(-15);
    setClosedCount(closedTabs.current.length);
  }

  async function closeTab(id: string) {
    const tab = currentSession.current.tabs.find((item) => item.id === id);
    if (!tab) return;
    if (tab.kind === 'web') await browserCommand({ op: 'close', id });
    else rememberClosed([tab]);
    setSession((s) => closeLocalTab(s, id));
  }

  async function closeOtherTabs(keepId: string | null) {
    const removed = currentSession.current.tabs.filter((item) => item.id !== keepId);
    for (const tab of removed)
      if (tab.kind === 'web') await browserCommand({ op: 'close', id: tab.id });
    rememberClosed(removed);
    setSession((s) => closeOtherLocalTabs(s, keepId));
  }

  async function closeRightTabs(id: string | null) {
    const tabs = currentSession.current.tabs;
    const index = id ? tabs.findIndex((item) => item.id === id) : -1;
    const removed = id ? (index >= 0 ? tabs.slice(index + 1) : []) : tabs;
    for (const tab of removed)
      if (tab.kind === 'web') await browserCommand({ op: 'close', id: tab.id });
    rememberClosed(removed);
    setSession((s) => closeRightLocalTabs(s, id));
  }

  /** Shows the project's recommended papers, in their one tab. */
  function openRecommendations() {
    setSession((s) => {
      const existing = s.tabs.find((tab) => tab.kind === 'recommendations');
      if (existing) return { ...s, active: existing.id };
      const tab = { id: 'recommendations', kind: 'recommendations' as const, title: t('推荐') };
      return { ...s, tabs: [...s.tabs, tab], active: tab.id };
    });
  }

  function reopenClosedTab() {
    while (closedTabs.current.length > 0) {
      const next = closedTabs.current.pop()!;
      setClosedCount(closedTabs.current.length);
      if (next.kind === 'pdf' && next.paperId) {
        const bound = scan.papers.find((p) => p.id === next.paperId);
        if (!bound) continue;
        setSession((s) => openLocalPdf(s, bound.id, filename(bound.path)));
        return;
      }
      if (next.kind === 'text' && next.path) {
        if (!scan.entries.some((e) => e.path === next.path)) continue;
        setSession((s) => openLocalText(s, next.path!, next.title));
        return;
      }
      if (next.kind === 'recommendations') {
        openRecommendations();
        return;
      }
    }
  }

  /** Opens a paper the recommendations just added, rescanning if it is not listed yet. */
  async function openAddedPaper(id: string) {
    const listed = scan.papers.find((item) => item.id === id);
    const papers = listed ? scan.papers : (await library.command(projectId, { op: 'scan' })).papers;
    const bound = papers.find((item) => item.id === id);
    if (bound) setSession((s) => openLocalPdf(s, id, filename(bound.path)));
  }

  /** Hands a recommended paper to the assistant as what the user is looking at. */
  function askAbout(item: Recommendation) {
    onContext({
      projectId,
      workspace: 'literature',
      title: item.originalTitle,
      text: [item.originalTitle, item.authors.join(', '), item.summary, item.url]
        .filter(Boolean)
        .join('\n'),
    });
    emit('capsio-open-project', { projectId });
  }

  /** Shows a page of a paper, from a page link in its note or translation. */
  function openPaperPage(id: string, page: number) {
    const bound = scan.papers.find((p) => p.id === id);
    if (!bound) return;
    // The reader opens on this page by request, not as a return to where it was left.
    skipResumeHint(id);
    writeStorage(storageKeys.readerPage(id), String(page));
    setSession((s) => openLocalPdf(s, id, filename(bound.path)));
    requestAnimationFrame(() => emit('capsio-pdf-page', { paperId: id, page }));
  }

  /** Opens a paper's full-text translation beside it, as its note opens. */
  function openTranslation(paperId: string) {
    const id = translationTab(paperId);
    setSession((s) => ({
      ...s,
      notes: s.notes.includes(id) ? s.notes : [...s.notes, id],
      activeNote: id,
      showNotes: true,
    }));
  }

  async function saveNoteIfNeeded(id: string) {
    if (isTranslationTab(id)) return true;
    const note = paperNote(library, projectId, id);
    if (note.getSnapshot().phase === 'saving' || note.getSnapshot().phase === 'loading')
      return false;
    if (note.getSnapshot().dirty && !(await note.save())) {
      setError(note.getSnapshot().error ?? t('保存失败，请重试。'));
      return false;
    }
    return !(note.getSnapshot().dirty || note.getSnapshot().phase === 'saving');
  }

  async function closeNote(id: string) {
    // A translation saves as it goes; only notes have edits to keep.
    if (!(await saveNoteIfNeeded(id))) return;
    setSession((s) => closeLocalNote(s, id));
  }

  async function closeNotesBatch(ids: string[]) {
    const closable: string[] = [];
    for (const id of ids) {
      if (await saveNoteIfNeeded(id)) closable.push(id);
    }
    if (!closable.length) return;
    setSession((s) => closable.reduce((acc, id) => closeLocalNote(acc, id), s));
  }

  function showTabMenu(id: string, x: number, y: number) {
    const pinned = id === '__library__';
    const index = session.tabs.findIndex((item) => item.id === id);
    const tab = index >= 0 ? session.tabs[index] : undefined;
    const path = tab?.paperId
      ? (scan.papers.find((p) => p.id === tab.paperId)?.path ?? '')
      : (tab?.path ?? '');
    void showMenu(path, x, y, {
      pane: 'main',
      id,
      pinned,
      hasOthers: pinned ? session.tabs.length > 0 : session.tabs.length > 1,
      hasRight: pinned ? session.tabs.length > 0 : index >= 0 && index < session.tabs.length - 1,
    });
  }

  function showNoteTabMenu(id: string, x: number, y: number) {
    const index = session.notes.indexOf(id);
    void showMenu('', x, y, {
      pane: 'note',
      id,
      pinned: false,
      hasOthers: session.notes.length > 1,
      hasRight: index >= 0 && index < session.notes.length - 1,
    });
  }

  function openMoveDialog(path = target) {
    setMenu(null);
    const paths = selectedBundle(path);
    if (!paths.length) return;
    setError('');
    setDialog({ kind: 'move', paths });
  }

  /** Names an existing row where it stands in the tree; Enter keeps the name, Esc drops it. */
  function startRename(path = target) {
    setMenu(null);
    const entry = scan.entries.find((e) => e.path === path);
    if (!entry || readOnly || busy) return;
    setCollapsed((current) => {
      const next = new Set(current);
      for (let folder = parent(path); folder; folder = parent(folder)) next.delete(folder);
      return next;
    });
    setDraft({
      id: path,
      kind: entry.directory ? 'folder' : 'file',
      parent: parent(path),
      value: entry.name,
    });
  }

  function startFolder(folder: string) {
    setMenu(null);
    if (readOnly || !scan.root || busy) return;
    if (folder)
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(folder);
        return next;
      });
    setDraft({ parent: folder, value: '' });
  }

  function commitDraft() {
    if (!draft) return;
    const name = draft.value.trim();
    if (!name) {
      setDraft(null);
      return;
    }
    if (/[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
      setDraft({ ...draft, error: t('名称不能包含 \\ / : * ? " < > |') });
      return;
    }
    const path = join(draft.parent, name);
    if (draft.id && name === filename(draft.id)) {
      setDraft(null);
      return;
    }
    // Renaming only the letter case keeps the same place, so it does not collide with itself.
    if (
      path.toLowerCase() !== draft.id?.toLowerCase() &&
      scan.entries.some((entry) => entry.path.toLowerCase() === path.toLowerCase())
    ) {
      setDraft({ ...draft, error: t('此位置已存在文件或文件夹“{name}”。', { name }) });
      return;
    }
    setDraft(null);
    if (draft.id) {
      void mutate({ op: 'transfer', path: draft.id, destination: path, copy: false });
      return;
    }
    void mutate({ op: 'mkdir', path }).then((success) => {
      if (success && alive.current) {
        setSelected(path);
        setSelectedPaths(new Set([path]));
      }
    });
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    const eventTarget = e.target as Element | null;
    if (key === 'f') {
      if (e.shiftKey) {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      if (eventTarget?.closest('.pdf-reader, .local-note-body')) return;
      if (
        paperId &&
        active?.kind === 'pdf' &&
        !eventTarget?.closest('.literature-sidebar, .library-table')
      ) {
        e.preventDefault();
        emit('capsio-pdf-find', { assetId: paperId });
        return;
      }
      e.preventDefault();
      setSearchOpen(true);
      requestAnimationFrame(() => searchRef.current?.focus());
      return;
    }
    if (eventTarget?.closest('[role="dialog"]')) return;
    if (key === 'w' && !e.shiftKey) {
      if (eventTarget?.closest('.local-note-group') && session.activeNote) {
        e.preventDefault();
        void closeNote(session.activeNote);
      } else if (active) {
        e.preventDefault();
        void closeTab(active.id).catch((err) => setError(errorMessage(err)));
      }
    } else if (key === 't' && e.shiftKey && closedTabs.current.length > 0) {
      e.preventDefault();
      reopenClosedTab();
    }
  }

  return {
    openWebTab,
    newWeb,
    closeTab,
    closeOtherTabs,
    closeRightTabs,
    reopenClosedTab,
    openRecommendations,
    openAddedPaper,
    askAbout,
    openPaperPage,
    openTranslation,
    closeNote,
    closeNotesBatch,
    showTabMenu,
    showNoteTabMenu,
    openMoveDialog,
    startRename,
    startFolder,
    commitDraft,
    handleKeyDown,
  };
}
