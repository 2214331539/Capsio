import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from 'zustand';
import { X } from 'lucide-react';
import { useSidebarSlot } from '../../components/layout/SidebarSlot';
import { toast } from '../../components/feedback';
import { Button } from '../../components/primitives';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { t, translateError } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import type { Project } from '../../domain/workspace';
import { browserLayout, hideBrowsers } from '../../platform/browser-pane';
import { canEditProject, requestProjectSync } from '../../platform/collaboration';
import { on } from '../../platform/events';
import { writeStorage } from '../../platform/storage';
import {
  nativeLibrary,
  noteFiles,
  type LibraryBackend,
  type LibraryOperation,
  type LibraryScan,
  type PaperReference,
} from '../../platform/library';
import type { PdfBackend, ResearchBackend } from '../../platform/research';
import { beginFileOperation, getFileRuntime } from '../../editor/sessions';
import { showPdfSpot, type PdfSpot } from '../../reader/pdf-sync';
import { skipResumeHint } from '../../reader/resume';
import { sharedRecord } from '../../reader/shared-record';
import { useWorkspaceStore } from '../../stores/context';
import { isTranslationTab, paperOfTab, useTranslationStatus } from '../translation';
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
  LibraryDragGhost,
  LiteratureMenus,
  type LiteratureDialog,
  type LiteratureMenuState,
  type LiteratureTabMenu,
  type MoveMenuState,
} from './LiteratureMenus';
import {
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
import { useLibrarySessionActions } from './useLibrarySessionActions';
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
  const openTranslationRef = useRef<(paperId: string) => void>(() => {});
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
      openTranslation: (paperId) => openTranslationRef.current(paperId),
      setScan,
      setSession,
      setSelected,
      setSelectedPaths,
      setClipboard,
      setImportProgress,
    });
  const {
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
  } = useLibrarySessionActions({
    projectId: project.id,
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
    searchRef: search,
    active,
    paperId: paper?.id,
  });
  openTranslationRef.current = openTranslation;
  newBrowserRef.current = { onNewBrowserHandled, openWebTab };
  recommendationsRef.current = {
    recommendationFocus,
    onRecommendationsHandled,
    openRecommendations,
  };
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
      onKeyDown={handleKeyDown}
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
      <LibraryDragGhost drag={pointerDrag} root={scan.root} />
    </div>
  );
}
