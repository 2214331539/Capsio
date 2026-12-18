import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from 'zustand';
import { FileText, X } from 'lucide-react';
import { useSidebarSlot } from '../../components/layout/SidebarSlot';
import { toast } from '../../components/feedback';
import { Button } from '../../components/primitives';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { t, translateError } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import type { Project } from '../../domain/workspace';
import {
  browserCommand,
  browserLayout,
  hideBrowsers,
  type BrowserTab,
} from '../../platform/browser-pane';
import { canEditProject, requestProjectSync } from '../../platform/collaboration';
import { emit, on } from '../../platform/events';
import {
  nativeLibrary,
  noteFiles,
  type LibraryBackend,
  type LibraryOperation,
  type LibraryScan,
  type PaperReference,
} from '../../platform/library';
import type { Recommendation } from '../../platform/radar';
import type { PdfBackend, ResearchBackend } from '../../platform/research';
import { writeStorage } from '../../platform/storage';
import { beginFileOperation, getFileRuntime } from '../../editor/sessions';
import { showPdfSpot, type PdfSpot } from '../../reader/pdf-sync';
import { skipResumeHint } from '../../reader/resume';
import { sharedRecord } from '../../reader/shared-record';
import { useWorkspaceStore } from '../../stores/context';
import { isTranslationTab, paperOfTab, translationTab, useTranslationStatus } from '../translation';
import { BatchBar } from './BatchBar';
import { ImportLibrary } from './ImportLibrary';
import {
  buildLibraryTree,
  filename,
  isTextEntry,
  join,
  listBatchFolders,
  parent,
  resolveTransferPaths,
} from './library-paths';
import { createLibraryFileEvents, LibrarySidebar, type LibraryDraft } from './LibrarySidebar';
import { LiteratureCenter } from './LiteratureCenter';
import {
  LiteratureMenus,
  type LiteratureDialog,
  type LiteratureMenuState,
  type LiteratureTabMenu,
  type MoveMenuState,
} from './LiteratureMenus';
import {
  closeLocalNote,
  closeLocalTab,
  closeOtherLocalTabs,
  closeRightLocalTabs,
  emptyLocalSession,
  notesDirty,
  notesPending,
  openLocalPdf,
  openLocalText,
  paperNote,
  readLocalSession,
  saveLocalSession,
  type LocalTab,
} from './local-session';
import { useBrowserTabs } from './useBrowserTabs';
import { useLibraryMutations } from './useLibraryMutations';
import { useLibraryPointerDrag } from './useLibraryPointerDrag';
import '../../components/workspace/files.css';
import './local-literature.css';

type RecordStore = import('../../reader/PdfReader').RecordStore;
/** The narrowest the paper may get beside its note (the AI panel leaves 320 to the center). */
const MIN_NOTE_WIDTH = 240;

export function LocalLiterature({
  project,
  backend,
  library = nativeLibrary,
  width,
  resize,
  onContext,
  requestedPaper,
  requestedBrowser,
  requestedNewBrowser,
  onNewBrowserHandled,
  requestedRecommendations,
  recommendationFocus,
  onRecommendationsHandled,
}: {
  project: Project;
  backend: ResearchBackend;
  library?: LibraryBackend;
  width: number;
  resize?: ReactNode;
  onContext: (context: WorkContext) => void;
  requestedPaper?: string | null;
  requestedBrowser?: string;
  /** The title bar asked for a new browser tab; open one and report it handled. */
  requestedNewBrowser?: boolean;
  onNewBrowserHandled?: () => void;
  /** A brief's notice asked for the recommendations; show them and report it handled. */
  requestedRecommendations?: boolean;
  /** The recommendation the notice was about, shown first. */
  recommendationFocus?: string;
  onRecommendationsHandled?: () => void;
}) {
  const store = useWorkspaceStore();
  const readOnly = !canEditProject(project, 'library');
  const viewActive = useActiveView();
  // Inside a project the folder tree lives in the app sidebar while this module is showing.
  const slot = useSidebarSlot();
  const workspaceBusy = useStore(store, (s) => s.busy);
  const shortcuts = useStore(store, (s) => s.data?.settings.shortcuts);
  const [scan, setScan] = useState<LibraryScan>({
    root: null,
    entries: [],
    papers: [],
    warnings: [],
  });
  const [session, setSession] = useState(() => readLocalSession(project.id));
  const [importOpen, setImportOpen] = useState(false);
  // Title, authors and year of papers that came from a reference manager, by fingerprint.
  const [references, setReferences] = useState<Record<string, PaperReference>>({});
  const browserRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      requestedBrowser &&
      browserRequest.current !== requestedBrowser &&
      session.tabs.some((tab) => tab.id === requestedBrowser)
    ) {
      browserRequest.current = requestedBrowser;
      setSession((current) => ({ ...current, active: requestedBrowser }));
    }
  }, [requestedBrowser, session.tabs]);
  const newBrowserRef = useRef<{
    onNewBrowserHandled?: () => void;
    openWebTab: () => Promise<void>;
  }>({ onNewBrowserHandled, openWebTab: async () => {} });
  useEffect(() => {
    if (!requestedNewBrowser) return;
    newBrowserRef.current.onNewBrowserHandled?.();
    void newBrowserRef.current.openWebTab().catch((e) => setError(errorMessage(e)));
  }, [requestedNewBrowser]);
  const [recommendationShown, setRecommendationShown] = useState<string | null>(null);
  const recommendationsRef = useRef<{
    recommendationFocus?: string;
    onRecommendationsHandled?: () => void;
    openRecommendations: () => void;
  }>({ recommendationFocus, onRecommendationsHandled, openRecommendations: () => {} });
  useEffect(() => {
    if (!requestedRecommendations) return;
    setRecommendationShown(recommendationsRef.current.recommendationFocus ?? null);
    recommendationsRef.current.onRecommendationsHandled?.();
    recommendationsRef.current.openRecommendations();
  }, [requestedRecommendations]);
  const [query, setQuery] = useState(''),
    [searchOpen, setSearchOpen] = useState(false),
    [matchIndex, setMatchIndex] = useState(0),
    [showNotes, setShowNotes] = useState(false),
    [collapsed, setCollapsed] = useState(new Set<string>());
  const [selected, setSelected] = useState(''),
    [selectedPaths, setSelectedPaths] = useState(new Set<string>()),
    [clipboard, setClipboard] = useState<{ paths: string[]; copy: boolean } | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [dropCopy, setDropCopy] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  // Files are being dragged over the page from outside.
  const [pageDrag, setPageDrag] = useState(false);
  const [menu, setMenu] = useState<LiteratureMenuState>(null);
  const closedTabs = useRef<LocalTab[]>([]);
  const [closedCount, setClosedCount] = useState(0);
  // Where the batch bar's folder list opens.
  const [moveMenu, setMoveMenu] = useState<MoveMenuState>(null);
  // A folder or file being named in place in the tree (VS Code style), not a dialog; `id` is
  // set when an existing row is renamed.
  const [draft, setDraft] = useState<LibraryDraft | null>(null);
  const [dialog, setDialog] = useState<LiteratureDialog>(null);
  const search = useRef<HTMLInputElement>(null),
    treeRef = useRef<HTMLDivElement>(null),
    host = useRef<HTMLDivElement>(null),
    alive = useRef(true),
    generation = useRef(0),
    drag = useRef<string[]>([]);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const [hostWidth, setHostWidth] = useState(0);
  useEffect(() => {
    const element = host.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setHostWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The area the paper and its note share, and whether this drag already closed one.
  const splitArea = useRef<HTMLDivElement>(null);
  const splitClosed = useRef(false);
  const [splitWidth, setSplitWidth] = useState(0);
  useEffect(() => {
    const element = splitArea.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setSplitWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const currentSession = useRef(session);
  currentSession.current = session;
  const actionPending = useRef(false);
  useEffect(() => {
    if (!viewActive) return;
    const preventFileNavigation = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    const endPageDrag = () => setPageDrag(false);
    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    window.addEventListener('drop', endPageDrag);
    window.addEventListener('dragend', endPageDrag);
    return () => {
      window.removeEventListener('dragover', preventFileNavigation);
      window.removeEventListener('drop', preventFileNavigation);
      window.removeEventListener('drop', endPageDrag);
      window.removeEventListener('dragend', endPageDrag);
      setPageDrag(false);
    };
  }, [viewActive]);
  const changed = useRef(onContext);
  changed.current = viewActive ? onContext : () => {};
  const panelId = useId(),
    notePanel = useId();
  const active = session.tabs.find((tab) => tab.id === session.active),
    paper = scan.papers.find((p) => p.id === active?.paperId);
  // Translation tabs show how far their translation has got; the open paper offers its
  // translation's place once there is one.
  const translationStatus = useTranslationStatus(
    project.id,
    [
      ...session.notes.filter(isTranslationTab).map((id) => paperOfTab(id)),
      ...(paper ? [paper.id] : []),
    ]
      .filter((id, index, all) => all.indexOf(id) === index)
      .flatMap((id) => {
        const bound = scan.papers.find((p) => p.id === id);
        return bound ? [{ id: bound.id, fingerprint: bound.fingerprint }] : [];
      }),
  );
  const [selection, setSelection] = useState<WorkContext>();
  // A paper's highlights live in its record, which follows the PDF. The paper and its
  // translation share one, so a highlight made in either shows in both.
  const recordsCache = useRef<{
    library: LibraryBackend;
    projectId: string;
    map: Map<string, RecordStore>;
  } | null>(null);
  if (
    !recordsCache.current ||
    recordsCache.current.library !== library ||
    recordsCache.current.projectId !== project.id
  ) {
    recordsCache.current = { library, projectId: project.id, map: new Map() };
  }
  const records = recordsCache.current.map;
  function recordFor(id: string | undefined) {
    if (!id || !library.record || !library.saveRecord) return undefined;
    let store = records.get(id);
    if (!store) {
      store = sharedRecord({
        load: () => library.record!(project.id, id),
        save: async (record) => {
          const saved = await library.saveRecord!(project.id, id, record);
          requestProjectSync(project.id);
          return saved;
        },
      });
      records.set(id, store);
    }
    return store;
  }
  const recordStore = recordFor(paper?.id);
  /** Shows a place of a paper in its own reader, opening it there if need be. */
  function locateOriginal(id: string, spot: PdfSpot) {
    const bound = scan.papers.find((p) => p.id === id);
    if (!bound) return;
    skipResumeHint(id);
    writeStorage(storageKeys.readerPage(id), String(spot.page));
    setSession((s) => openLocalPdf(s, id, filename(bound.path)));
    showPdfSpot(id, spot);
  }
  /** Adds a passage to the end of the paper's note and shows the note. */
  async function quote(id: string, text: string, page: number) {
    try {
      const note = paperNote(library, project.id, id);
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
      if (!detail || detail.projectId !== project.id) return;
      const targetId = detail.paperId || paper?.id;
      if (!targetId) return;
      void (async () => {
        try {
          const note = paperNote(library, project.id, targetId);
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
  }, [library, paper?.id, project.id, readOnly]);
  const requestedPath = scan.papers.find((p) => p.id === requestedPaper)?.path;
  const openPathRef = useRef<(path: string) => Promise<void>>(async () => {});
  useEffect(() => {
    if (requestedPath) void openPathRef.current(requestedPath);
  }, [requestedPath, requestedPaper]);
  const selectedEntry = scan.entries.find((e) => e.path === selected);
  const directory = selectedEntry?.directory ? selected : parent(selected);
  const protect = () => {
    if (readOnly) throw new Error(t('当前角色只允许阅读文献。'));
    if (workspaceBusy) throw new Error(t('请等待当前保存完成。'));
    if (notesDirty(library) || notesPending(library))
      throw new Error(t('请先保存论文笔记，再操作文件。'));
  };
  const refresh = useCallback(async () => {
    const ticket = ++generation.current;
    try {
      const next = await library.command(project.id, { op: 'scan' });
      if (alive.current && ticket === generation.current) {
        setScan(next);
        setError('');
        setSession((previous) =>
          previous.root && next.root && previous.root !== next.root
            ? { ...emptyLocalSession(), root: next.root }
            : { ...previous, root: next.root },
        );
      }
    } catch (e) {
      if (alive.current && ticket === generation.current) setError(errorMessage(e));
    }
  }, [project.id, library]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    const events = library.changed((id, eventError) => {
      if (id === project.id) {
        if (eventError) setError(eventError);
        else void refresh();
        for (const note of getFileRuntime(noteFiles(library)).sessions.values())
          if (
            note.projectId === id &&
            !note.getSnapshot().dirty &&
            note.getSnapshot().phase === 'ready'
          )
            void note.reloadDiscardingEdits();
      }
    });
    return () => {
      alive.current = false;
      void events.then((stop) => stop());
      void browserLayout({ op: 'hideAll' }).catch(() => {});
    };
  }, [project.id, library, refresh]);
  useEffect(() => {
    saveLocalSession(project.id, session);
  }, [project.id, session]);
  useEffect(() => {
    if (!scan.root || !library.references) return;
    let live = true;
    library
      .references(project.id)
      .then((next) => {
        if (live) setReferences(next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [library, project.id, scan]);
  useEffect(() => {
    if (!viewActive) return;
    if (active?.kind !== 'web') void browserLayout({ op: 'hideAll' }).catch(() => {});
    setSelection(undefined);
    changed.current({
      projectId: project.id,
      workspace: 'literature',
      title: active?.title || t('文献'),
      resourceId: active?.paperId ?? active?.path,
      ...(active?.kind === 'text' && active.path ? { path: active.path } : {}),
      ...(active?.kind === 'web' ? { browser: { tabId: active.id, url: active.url ?? '' } } : {}),
    });
  }, [
    active?.id,
    active?.kind,
    active?.title,
    active?.url,
    active?.paperId,
    active?.path,
    project.id,
    viewActive,
  ]);
  useBrowserTabs({
    projectId: project.id,
    currentSession,
    setSession,
    onError: setError,
  });

  async function run(action: () => Promise<void>) {
    if (actionPending.current) return false;
    actionPending.current = true;
    setBusy(true);
    setError('');
    const finish = beginFileOperation(backend);
    try {
      await action();
      return true;
    } catch (e) {
      if (alive.current) setError(errorMessage(e));
      return false;
    } finally {
      finish();
      actionPending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const selectPdf = async (path: string) => {
    const binding = await library.open(project.id, path);
    if (!alive.current) return;
    setScan((s) => ({ ...s, papers: [...s.papers.filter((p) => p.id !== binding.id), binding] }));
    setSession((s) => openLocalPdf(s, binding.id, filename(binding.path)));
    setSelected(path);
  };
  async function open(path: string) {
    const entry = scan.entries.find((e) => e.path === path);
    if (!entry) return;
    await run(async () => {
      if (entry.pdf) await selectPdf(path);
      else if (isTextEntry(entry) && library.readFile) {
        setSession((s) => openLocalText(s, path, entry.name));
        setSelected(path);
      } else await library.external(project.id, path, true);
    });
  }
  openPathRef.current = open;
  async function openWebTab() {
    const tab = await browserCommand<BrowserTab>({ op: 'open', project_id: project.id });
    setSession((s) => ({
      ...s,
      tabs: [
        ...s.tabs.filter((existing) => existing.id !== tab.id),
        { id: tab.id, title: t('浏览器新页'), kind: 'web' },
      ],
      active: tab.id,
    }));
  }
  newBrowserRef.current = { onNewBrowserHandled, openWebTab };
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
    const tab = currentSession.current.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (tab.kind === 'web') await browserCommand({ op: 'close', id });
    else rememberClosed([tab]);
    setSession((s) => closeLocalTab(s, id));
  }
  async function closeOtherTabs(keepId: string | null) {
    const removed = currentSession.current.tabs.filter((t) => t.id !== keepId);
    for (const tab of removed)
      if (tab.kind === 'web') await browserCommand({ op: 'close', id: tab.id });
    rememberClosed(removed);
    setSession((s) => closeOtherLocalTabs(s, keepId));
  }
  async function closeRightTabs(id: string | null) {
    const tabs = currentSession.current.tabs;
    const index = id ? tabs.findIndex((t) => t.id === id) : -1;
    const removed = id ? (index >= 0 ? tabs.slice(index + 1) : []) : tabs;
    for (const tab of removed)
      if (tab.kind === 'web') await browserCommand({ op: 'close', id: tab.id });
    rememberClosed(removed);
    setSession((s) => closeRightLocalTabs(s, id));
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
  /** Shows the project's recommended papers, in their one tab. */
  function openRecommendations() {
    setSession((s) => {
      const existing = s.tabs.find((tab) => tab.kind === 'recommendations');
      if (existing) return { ...s, active: existing.id };
      const tab = { id: 'recommendations', kind: 'recommendations' as const, title: t('推荐') };
      return { ...s, tabs: [...s.tabs, tab], active: tab.id };
    });
  }
  recommendationsRef.current = {
    recommendationFocus,
    onRecommendationsHandled,
    openRecommendations,
  };
  /** Opens a paper the recommendations just added, rescanning if it is not listed yet. */
  async function openAddedPaper(id: string) {
    const listed = scan.papers.find((paper) => paper.id === id);
    const papers = listed
      ? scan.papers
      : (await library.command(project.id, { op: 'scan' })).papers;
    const bound = papers.find((paper) => paper.id === id);
    if (bound) setSession((s) => openLocalPdf(s, id, filename(bound.path)));
  }
  /** Hands a recommended paper to the assistant as what the user is looking at. */
  function askAbout(paper: Recommendation) {
    onContext({
      projectId: project.id,
      workspace: 'literature',
      title: paper.originalTitle,
      text: [paper.originalTitle, paper.authors.join(', '), paper.summary, paper.url]
        .filter(Boolean)
        .join('\n'),
    });
    emit('capsio-open-project', { projectId: project.id });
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
  const { mutate, choose, detach, importFiles, transferMany, trashBatch, translateBatch } =
    useLibraryMutations({
      projectId: project.id,
      library,
      scan,
      session,
      currentSession,
      alive,
      readOnly,
      run,
      protect,
      refresh,
      openTranslation,
      setScan,
      setSession,
      setSelected,
      setSelectedPaths,
      setClipboard,
      setImportProgress,
    });
  async function saveNoteIfNeeded(id: string) {
    if (isTranslationTab(id)) return true;
    const note = paperNote(library, project.id, id);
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
  const reader = useMemo<PdfBackend>(
    () => ({ readPdf: (id) => library.pdf(project.id, id) }),
    [library, project.id],
  );
  const { tree, collator, matchedPaths, matchedSet, matchAncestors } = useMemo(
    () => buildLibraryTree(scan, showNotes, query, readOnly, references),
    [scan, showNotes, query, readOnly, references],
  );
  const matchAncestorsKey = [...matchAncestors].sort().join('\0');
  useEffect(() => {
    setMatchIndex(0);
  }, [query]);
  useEffect(() => {
    if (!query.trim() || !matchAncestorsKey) return;
    const ancestors = matchAncestorsKey.split('\0').filter(Boolean);
    setCollapsed((current) => {
      let changed = false;
      const next = new Set(current);
      for (const ancestor of ancestors) {
        if (next.delete(ancestor)) changed = true;
      }
      return changed ? next : current;
    });
  }, [query, matchAncestorsKey]);
  const safeMatchIndex = matchedPaths.length ? matchIndex % matchedPaths.length : 0;
  const activeMatchPath = matchedPaths.length ? matchedPaths[safeMatchIndex] : null;
  function stepMatch(delta: 1 | -1) {
    if (!matchedPaths.length) return;
    setMatchIndex((current) => (current + delta + matchedPaths.length) % matchedPaths.length);
  }
  const target = menu?.path ?? selected;
  const targetEntry = scan.entries.find((e) => e.path === target);
  const targetFolder = targetEntry?.directory ? target : parent(target);
  const selectedBundle = (path: string) =>
    resolveTransferPaths(scan, selectedPaths.has(path) ? selectedPaths : [path]);
  const binding = scan.papers.find((p) => p.path === target || p.notePath === target);
  async function showMenu(path: string, x: number, y: number, tab?: LiteratureTabMenu) {
    await hideBrowsers();
    if (path) {
      setSelected(path);
      if (!selectedPaths.has(path)) setSelectedPaths(new Set([path]));
    }
    setMenu({
      path,
      x: Math.min(x, window.innerWidth - 215),
      y: Math.min(y, window.innerHeight - 360),
      tab,
    });
  }
  function showTabMenu(id: string, x: number, y: number) {
    const pinned = id === '__library__';
    const index = session.tabs.findIndex((t) => t.id === id);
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
    // The row has to be showing: open the folders above it.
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
  const { pointerDrag, onPointerDown } = useLibraryPointerDrag({
    busy,
    readOnly,
    scan,
    selectedPaths,
    collapsed,
    treeRef,
    selectedBundle,
    setSelectedPaths,
    setDropTarget,
    setDropCopy,
    onExpandFolder: (folder) =>
      setCollapsed((current) => {
        if (!current.has(folder)) return current;
        const next = new Set(current);
        next.delete(folder);
        return next;
      }),
    transferMany: async (paths, folder, copy) => {
      await transferMany(paths, folder, copy);
    },
  });
  const fileEvents = createLibraryFileEvents({
    busy,
    readOnly,
    scan,
    selected,
    selectedPaths,
    clipboard,
    drag,
    selectedBundle,
    setSelectedPaths,
    setDropTarget,
    setDropCopy,
    setClipboard,
    showMenu,
    transferMany: async (paths, folder, copy) => {
      await transferMany(paths, folder, copy);
    },
    importFiles,
    startRename,
    onPointerDown,
  });
  const resources = (
    <LibrarySidebar
      docked={!!slot}
      width={width}
      scan={scan}
      tree={tree}
      treeRef={treeRef}
      searchOpen={searchOpen}
      query={query}
      matchedSet={matchedSet}
      activeMatchPath={activeMatchPath}
      matchIndex={safeMatchIndex}
      matchCount={matchedPaths.length}
      searchRef={search}
      searchTriggerRef={searchTrigger}
      activeIsRecommendations={active?.kind === 'recommendations'}
      busy={busy}
      readOnly={readOnly}
      directory={directory}
      draft={draft}
      selected={selected}
      selectedPaths={selectedPaths}
      dropTarget={dropTarget}
      dropCopy={dropCopy}
      collapsed={collapsed}
      fileEvents={fileEvents}
      onSetSearchOpen={setSearchOpen}
      onSetQuery={setQuery}
      onStepMatch={stepMatch}
      onClearQuery={() => {
        setQuery('');
        setMatchIndex(0);
      }}
      onChoose={() => void choose()}
      onOpenRecommendations={openRecommendations}
      onShowMenu={(path, x, y) => void showMenu(path, x, y)}
      onStartFolder={startFolder}
      onClearSelection={() => {
        setSelected('');
        setSelectedPaths(new Set());
      }}
      onDraftChange={(value) =>
        setDraft((current) => (current ? { ...current, value, error: undefined } : null))
      }
      onCommitDraft={commitDraft}
      onCancelDraft={() => setDraft(null)}
      onSelectionChange={(paths, activePath) => {
        setSelectedPaths(paths);
        setSelected(activePath);
      }}
      onToggleCollapse={(id) => {
        setSelected(id);
        setCollapsed((s) => {
          const n = new Set(s);
          if (n.has(id)) n.delete(id);
          else n.add(id);
          return n;
        });
      }}
      onOpen={(path) => void open(path)}
      onRelinkPaper={(id, path) => setDialog({ kind: 'relink', path: id, value: path })}
      onPruneMissing={(id) => void mutate({ op: 'pruneMissing', id })}
    />
  );
  // The paper and its note share the area: either may take up to 80% of it. Compressing
  // the left side never auto-closes the open document tab; dragging the right pane past 15%
  // still hides the note pane without closing its tabs.
  const area = splitWidth || hostWidth;
  const noteMax = Math.max(MIN_NOTE_WIDTH, Math.round(area * 0.8));
  const noteMin = Math.min(noteMax, Math.max(MIN_NOTE_WIDTH, Math.round(area * 0.2)));
  function resizeNotes(next: number) {
    if (splitClosed.current || !area) return;
    if (next < area * 0.15) {
      splitClosed.current = true;
      setSession((s) => ({ ...s, showNotes: false }));
      return;
    }
    setSession((s) => ({
      ...s,
      noteWidth: Math.round(Math.min(noteMax, Math.max(noteMin, next))),
    }));
  }
  // Several files selected at once: a folder carries what is in it, a paper its note. The bar
  // keeps the last numbers while it fades out.
  const batch = resolveTransferPaths(scan, selectedPaths);
  const batchPdfs = batch.filter((path) => scan.entries.some((e) => e.path === path && e.pdf));
  const batchShown = useRef({ count: 0, pdfs: 0 });
  if (batch.length > 1) batchShown.current = { count: batch.length, pdfs: batchPdfs.length };
  const batchFolders = listBatchFolders(scan, batch, collator);
  const moveDialogFolders = listBatchFolders(
    scan,
    dialog?.kind === 'move' ? dialog.paths : [],
    collator,
  );
  /** The paper behind a PDF or its note file, opened into the library when it is not yet. */
  async function paperAt(path: string) {
    return (
      scan.papers.find((p) => p.path === path || p.notePath === path) ??
      (await library.open(project.id, path))
    );
  }
  function showNote(path: string) {
    void run(async () => {
      const bound = await paperAt(path);
      setSession((s) => ({
        ...s,
        notes: s.notes.includes(bound.id) ? s.notes : [...s.notes, bound.id],
        activeNote: bound.id,
        showNotes: true,
      }));
      await refresh();
    });
  }
  function showTranslation(path: string) {
    void run(async () => {
      openTranslation((await paperAt(path)).id);
      await refresh();
    });
  }
  const droppingInto = (dropTarget ?? directory) || filename(scan.root ?? t('文献库'));
  return (
    <div
      className="literature-studio local-library"
      ref={host}
      onKeyDown={(e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        const key = e.key.toLowerCase();
        const eventTarget = e.target as Element | null;
        if (key === 'f') {
          if (e.shiftKey) {
            e.preventDefault();
            setSearchOpen(true);
            requestAnimationFrame(() => search.current?.focus());
            return;
          }
          // Let PDF reader or note pane handle in-document Ctrl+F; only open library search
          // when focus is in the sidebar/library table or no PDF is currently open.
          if (eventTarget?.closest('.pdf-reader, .local-note-body')) return;
          if (
            paper &&
            active?.kind === 'pdf' &&
            !eventTarget?.closest('.literature-sidebar, .library-table')
          ) {
            e.preventDefault();
            emit('capsio-pdf-find', { assetId: paper.id });
            return;
          }
          e.preventDefault();
          setSearchOpen(true);
          requestAnimationFrame(() => search.current?.focus());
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
      }}
      onDragOver={(e) => {
        if (!readOnly && scan.root && e.dataTransfer.types.includes('Files')) setPageDrag(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPageDrag(false);
      }}
      onDrop={(e) => {
        setPageDrag(false);
        // The tree and the table took their own drops; this one landed elsewhere on the page.
        if (e.defaultPrevented || readOnly || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        const hasDirectory = Array.from(e.dataTransfer.items ?? []).some(
          (item) => item.webkitGetAsEntry?.()?.isDirectory,
        );
        void importFiles(Array.from(e.dataTransfer.files), directory, hasDirectory);
      }}
    >
      {slot ? (viewActive ? createPortal(resources, slot) : null) : resources}
      {importOpen ? (
        <ImportLibrary
          projectId={project.id}
          onClose={() => setImportOpen(false)}
          onDone={() => {
            requestProjectSync(project.id);
            void refresh();
          }}
        />
      ) : null}
      {slot ? null : resize}
      <div className="local-library-center">
        {(error || scan.warnings.length > 0) && (
          <div className="inline-error" role="alert">
            {error ? translateError(error) : scan.warnings.map(translateError).join('\n')}
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('关闭提示')}
              onClick={() => {
                setError('');
                setScan((s) => ({ ...s, warnings: [] }));
              }}
            >
              <X />
            </Button>
          </div>
        )}
        <LiteratureCenter
          project={project}
          library={library}
          reader={reader}
          scan={scan}
          session={session}
          setSession={setSession}
          active={active}
          paper={paper}
          recordStore={recordStore}
          recordFor={recordFor}
          translationStatus={translationStatus}
          shortcuts={shortcuts}
          recommendationShown={recommendationShown}
          selection={selection}
          directory={directory}
          query={query}
          selected={selected}
          selectedPaths={selectedPaths}
          busy={busy}
          readOnly={readOnly}
          importProgress={importProgress}
          references={references}
          fileEvents={fileEvents}
          splitAreaRef={splitArea}
          splitClosedRef={splitClosed}
          panelId={panelId}
          notePanel={notePanel}
          area={area}
          noteMax={noteMax}
          onShowMenu={(path, x, y) => void showMenu(path, x, y)}
          onShowTabMenu={showTabMenu}
          onShowNoteTabMenu={showNoteTabMenu}
          onCloseTab={(id) => void closeTab(id).catch((e) => setError(errorMessage(e)))}
          onNewWeb={() => void newWeb()}
          onOpenAddedPaper={(id) => void openAddedPaper(id).catch((e) => setError(errorMessage(e)))}
          onAskAbout={askAbout}
          onContextUpdate={(value) => {
            setSelection(value);
            changed.current(value);
          }}
          onQuote={(id, text, page) => void quote(id, text, page)}
          onOpenTranslation={openTranslation}
          onSelectSingle={(path) => {
            setSelected(path);
            setSelectedPaths(new Set([path]));
          }}
          onSelectMany={(paths, activePath) => {
            setSelectedPaths(paths);
            setSelected(activePath);
          }}
          onOpenPath={(path) => void open(path)}
          onShowNote={showNote}
          onShowTranslation={showTranslation}
          onChoose={() => void choose()}
          onImportFiles={(files) => void importFiles(files, directory)}
          onOpenImportLibrary={readOnly ? undefined : () => setImportOpen(true)}
          onResizeNotes={resizeNotes}
          onCloseNote={(id) => void closeNote(id)}
          onLocateOriginal={locateOriginal}
          onOpenPaperPage={openPaperPage}
        />
        <BatchBar
          open={batch.length > 1}
          count={batchShown.current.count}
          translatable={batchShown.current.pdfs}
          busy={busy}
          readOnly={readOnly}
          moving={!!moveMenu}
          onMove={(trigger) => {
            const box = trigger.getBoundingClientRect();
            void browserLayout({ op: 'hideAll' }).catch(() => {});
            setMoveMenu({ x: box.left, y: box.top - 6, trigger });
          }}
          onTranslate={() => void translateBatch(batchPdfs)}
          onTrash={() => void trashBatch(batch)}
          onClear={() => {
            setSelectedPaths(new Set(selected ? [selected] : []));
          }}
        />
      </div>
      <LiteratureMenus
        hostRef={host}
        scan={scan}
        readOnly={readOnly}
        busy={busy}
        error={error}
        showNotes={showNotes}
        clipboard={clipboard}
        batchFolders={batchFolders}
        moveDialogFolders={moveDialogFolders}
        moveMenu={moveMenu}
        menu={menu}
        target={target}
        targetEntry={targetEntry}
        targetFolder={targetFolder}
        binding={binding}
        dialog={dialog}
        pageDrag={pageDrag}
        droppingInto={droppingInto}
        canReopenTab={closedCount > 0}
        onCloseMoveMenu={() => setMoveMenu(null)}
        onMoveBatchTo={(folder) => void transferMany(batch, folder, false)}
        onMoveDialogTo={(paths, folder) => {
          void transferMany(paths, folder, false).then((success) => {
            if (success && alive.current) setDialog(null);
          });
        }}
        onCreateFolderInMove={async (parentFolder, name) => {
          const path = join(parentFolder, name);
          if (scan.entries.some((entry) => entry.path.toLowerCase() === path.toLowerCase())) {
            setError(t('此位置已存在文件或文件夹“{name}”。', { name }));
            return null;
          }
          const ok = await mutate({ op: 'mkdir', path });
          return ok ? path : null;
        }}
        onCloseMenu={() => setMenu(null)}
        onTabClose={(tab) => {
          if (tab.pane === 'note') void closeNote(tab.id);
          else if (!tab.pinned) void closeTab(tab.id).catch((e) => setError(errorMessage(e)));
        }}
        onTabCloseOthers={(tab) => {
          if (tab.pane === 'note') {
            void closeNotesBatch(session.notes.filter((n) => n !== tab.id));
          } else {
            void closeOtherTabs(tab.pinned ? null : tab.id).catch((e) => setError(errorMessage(e)));
          }
        }}
        onTabCloseRight={(tab) => {
          if (tab.pane === 'note') {
            const idx = session.notes.indexOf(tab.id);
            if (idx >= 0) void closeNotesBatch(session.notes.slice(idx + 1));
          } else {
            void closeRightTabs(tab.pinned ? null : tab.id).catch((e) => setError(errorMessage(e)));
          }
        }}
        onReopenClosedTab={reopenClosedTab}
        onStartFolder={startFolder}
        onStartRename={() => startRename()}
        onCutTarget={() => {
          setClipboard({ paths: selectedBundle(target), copy: false });
          setMenu(null);
        }}
        onCopyTarget={() => {
          setClipboard({ paths: selectedBundle(target), copy: true });
          setMenu(null);
        }}
        onCommandMove={() => openMoveDialog()}
        onPaste={() => {
          if (clipboard) void transferMany(clipboard.paths, targetFolder, clipboard.copy);
          setMenu(null);
        }}
        onShowNote={showNote}
        onShowTranslation={showTranslation}
        onRevealExternal={(path) =>
          void library.external(project.id, path, false).catch((e) => setError(errorMessage(e)))
        }
        onDeleteTarget={(path) => void mutate({ op: 'delete', path })}
        onToggleShowNotes={() => setShowNotes((value) => !value)}
        onDetach={() => void detach()}
        onDialogChange={(value) =>
          setDialog((current) => (current?.kind === 'relink' ? { ...current, value } : current))
        }
        onCloseDialog={() => setDialog(null)}
        onSubmitDialog={() => {
          if (dialog?.kind !== 'relink') return;
          const operation: LibraryOperation = {
            op: 'relink',
            id: dialog.path,
            path: dialog.value,
          };
          void mutate(operation).then((success) => {
            if (success && alive.current) setDialog(null);
          });
        }}
      />
      {pointerDrag
        ? createPortal(
            <div
              className="library-drag-ghost"
              aria-hidden="true"
              style={{
                transform: `translate3d(${pointerDrag.x + 14}px, ${pointerDrag.y + 12}px, 0)`,
              }}
            >
              <FileText size={13} />
              <span className="library-drag-ghost-name">
                {pointerDrag.paths.length > 1
                  ? t('已选 {count} 项', { count: pointerDrag.paths.length })
                  : filename(pointerDrag.paths[0])}
              </span>
              {pointerDrag.target !== null ? (
                <span className="library-drag-ghost-dest">
                  {t(pointerDrag.copy ? '复制到 {folder}' : '移动到 {folder}', {
                    folder: pointerDrag.target || filename(scan.root ?? t('文献库')),
                  })}
                </span>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
