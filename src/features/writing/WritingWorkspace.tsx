import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from 'zustand';
import {
  ChevronDown,
  ChevronRight,
  FileArchive,
  FileText,
  FolderOpen,
  Leaf,
  PenLine,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { Button } from '../../components/primitives';
import { toast } from '../../components/feedback/Toaster';
import type { MenuAnchor } from '../../components/primitives/Menu';
import { WorkspaceFrame } from '../../components/workspace/WorkspaceFrame';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { useSidebarSlot } from '../../components/layout/SidebarSlot';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import type { Project } from '../../domain/workspace';
import { canEditProject } from '../../platform/collaboration';
import { emit, on } from '../../platform/events';
import { isTauri } from '../../platform/native';
import { projectFolders, withWorkspaceRoot, type ResearchBackend } from '../../platform/research';
import { readStorage, writeStorage } from '../../platform/storage';
import { writingApi, type Engine, type Imported, type TexStatus } from '../../platform/writing';
import { t, translateError } from '../../i18n';
import { getFileRuntime, getFileSession } from '../../editor/sessions';
import { useWorkspaceStore } from '../../stores/context';
import { FileWorkspace } from '../files';
import { flashLine } from './flash';
import { missingFiles, networkFailure, outline, parseLog } from './latex';
import {
  adoptManuscripts,
  join,
  manuscriptChoiceKey,
  manuscriptFromImport,
  manuscriptsOf,
  saveManuscript,
} from './manuscripts';
import { backwardSearch, forwardSearch, parseSynctex, type PdfSpot } from './synctex';
import {
  ensureBibtexInManuscript,
  useManuscriptAnalysis,
  useManuscriptFiles,
  useProjectLibraryCitations,
} from './useManuscriptFiles';
import type { LibraryCitationEntry } from './library-bibtex';
import {
  WritingActions,
  WritingMenusAndDialogs,
  WritingStatusBar,
  type WritingDialog,
  type WritingMenu,
} from './WritingMenusAndDialogs';
import {
  WritingPackageNotice,
  WritingPdfPane,
  type WritingBuild,
  type WritingNotice,
} from './WritingPreviewPane';
import { WritingSidebar, type WritingSide } from './WritingSidebar';
import '../../components/workspace/workbench.css';
import './writing.css';

// Builds outlive the page, so coming back to Writing shows the last PDF and log.
const builds = new Map<string, WritingBuild>();
const remembered = (key: string, fallback: string) => readStorage(key) ?? fallback;
const remember = (key: string, value: string) => {
  writeStorage(key, value);
};
const below = (event: React.MouseEvent<HTMLElement>): MenuAnchor => {
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4, trigger: event.currentTarget };
};

/**
 * The writing module as a local Overleaf: a manuscript's files and outline on the left, its
 * LaTeX source and the compiled PDF side by side, the log in place of the PDF when asked.
 */
type WritingProps = {
  project: Project;
  backend: ResearchBackend;
  view: string;
  onView(view: string): void;
  activePath: string | null | undefined;
  onOpen(path: string | null): void;
  onContext(context: WorkContext): void;
};

// Each project's writing folder, once asked.
const writingRoots = new Map<string, string>();

/**
 * Manuscripts live in the project's writing folder, apart from its code: every
 * file the page reads, writes or compiles is there. The browser preview and the
 * tests have no such folder and keep the project's files.
 */
export function WritingWorkspace(props: WritingProps) {
  const id = props.project.id;
  const [root, setRoot] = useState<string | null | undefined>(() =>
    isTauri() ? writingRoots.get(id) : null,
  );
  const [error, setError] = useState('');
  useEffect(() => {
    if (!isTauri() || writingRoots.has(id)) return;
    let current = true;
    void projectFolders(id)
      .then((folders) => {
        writingRoots.set(id, folders.writing);
        if (current) setRoot(folders.writing);
      })
      .catch((reason) => current && setError(translateError(errorMessage(reason))));
    return () => {
      current = false;
    };
  }, [id]);
  const backend = useMemo(
    () => (root ? withWorkspaceRoot(props.backend, root) : props.backend),
    [props.backend, root],
  );
  if (error)
    return (
      <p role="alert" className="error-text">
        {error}
      </p>
    );
  if (root === undefined) return null;
  return <WritingWorkspaceView {...props} backend={backend} writingRoot={root ?? undefined} />;
}

function WritingWorkspaceView({
  project,
  backend,
  activePath,
  onOpen,
  onContext,
  writingRoot,
}: WritingProps & { writingRoot?: string }) {
  const store = useWorkspaceStore();
  const slot = useSidebarSlot();
  const viewActive = useActiveView();
  const readOnly = !canEditProject(project, 'code');
  const live = useStore(store, (state) =>
    state.data?.projects.find((item) => item.id === project.id),
  );
  const manuscripts = manuscriptsOf(live ?? project);
  const choiceKey = manuscriptChoiceKey(project.id);
  const [choice, setChoice] = useState(() => remembered(choiceKey, ''));
  // '' picks the first manuscript; '*' is the plain project files view (Markdown and others).
  const manuscript =
    choice === '*'
      ? null
      : (manuscripts.find((item) => item.id === choice) ?? manuscripts[0] ?? null);
  const choose = (id: string) => {
    setChoice(id);
    remember(choiceKey, id);
  };
  const choiceRef = useRef(choice);
  choiceRef.current = choice;
  // A file of a manuscript opened from the project files view goes to that manuscript,
  // where it compiles and shows the PDF.
  const folders = manuscripts.map((item) => `${item.id}\n${item.folder}`).join('\n');
  const manuscriptPickerRef = useRef({ manuscripts, choose });
  manuscriptPickerRef.current = { manuscripts, choose };
  useEffect(() => {
    if (choice !== '*' || !activePath) return;
    const owner = manuscriptPickerRef.current.manuscripts.find(
      (item) => item.folder && activePath.startsWith(item.folder + '/'),
    );
    if (owner) manuscriptPickerRef.current.choose(owner.id);
  }, [activePath, choice, folders]); // `folders` stands for `manuscripts`
  const [side, setSide] = useState<WritingSide>('files');
  const [layout, setLayoutState] = useState(() => remembered(storageKeys.writingLayout, 'split'));
  const setLayout = (value: string) => {
    setLayoutState(value);
    remember(storageKeys.writingLayout, value);
  };
  const [pane, setPane] = useState<'pdf' | 'log'>('pdf');
  // A log opened because a build failed closes again when a later build makes a PDF.
  const autoLog = useRef(false);
  const [tex, setTex] = useState<TexStatus | null>(null);
  const [draft, setDraft] = useState(false);
  const [stopOnError, setStopOnError] = useState(false);
  const [dialog, setDialog] = useState<WritingDialog>(null);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<WritingNotice | null>(null);
  const [menu, setMenu] = useState<WritingMenu>(null);
  const [error, setError] = useState('');
  const [highlight, setHighlight] = useState<(PdfSpot & { at: number }) | null>(null);
  const [revision, setRevision] = useState(0);
  const [ratio, setRatio] = useState(0.5);
  const cursor = useRef<{ path: string; line: number } | null>(null);
  const key = manuscript ? `${project.id}:${manuscript.id}` : '';
  const keyRef = useRef(key);
  keyRef.current = key;
  const [build, setBuildState] = useState<WritingBuild>(
    () => builds.get(key) ?? { running: false, entries: [] },
  );
  useEffect(() => setBuildState(builds.get(key) ?? { running: false, entries: [] }), [key]);
  const setBuild = (target: string, next: WritingBuild) => {
    builds.set(target, next);
    if (target === keyRef.current) setBuildState(next);
  };
  // The compile button shows how the last build went for a moment, then goes back to its label.
  const [outcome, setOutcome] = useState<'done' | 'failed' | null>(null);
  const wasRunning = useRef(false);
  useEffect(() => {
    wasRunning.current = false;
    setOutcome(null);
  }, [key]);
  const buildOutcomeRef = useRef({ error: build.error, status: build.result?.status });
  buildOutcomeRef.current = { error: build.error, status: build.result?.status };
  useEffect(() => {
    if (build.running) {
      wasRunning.current = true;
      setOutcome(null);
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    const { error: buildError, status } = buildOutcomeRef.current;
    const next =
      buildError || status === 'failed' ? 'failed' : status === 'success' ? 'done' : null;
    if (!next) return;
    setOutcome(next);
    const timer = setTimeout(() => setOutcome(null), 2400);
    return () => clearTimeout(timer);
  }, [build.running, key]);
  const files = useManuscriptFiles(
    backend,
    project.id,
    manuscript?.folder ?? null,
    revision,
    writingRoot,
  );
  const libraryCitations = useProjectLibraryCitations(project.id, !!manuscript);
  // LaTeX folders that appear in the project (written by the AI, copied in) become manuscripts.
  useEffect(() => {
    if (readOnly) return;
    let alive = true;
    let running = false;
    let again = false;
    const look = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          const current = store.getState().data?.projects.find((item) => item.id === project.id);
          const added = current && alive ? await adoptManuscripts(store, backend, current) : [];
          // A paper that just appeared is shown rather than the plain file view.
          if (added.length && alive && choiceRef.current === '*') {
            setChoice(added[0].id);
            remember(manuscriptChoiceKey(project.id), added[0].id);
          }
        } while (again && alive);
      } catch {
        /* Only a convenience: the manuscript menu still adds folders by hand. */
      } finally {
        running = false;
      }
    };
    const focused = () => void look();
    void look();
    const stopFiles = on('capsio-project-files-changed', (projectId) => {
      if (projectId === project.id) void look();
    });
    window.addEventListener('focus', focused);
    return () => {
      alive = false;
      stopFiles();
      window.removeEventListener('focus', focused);
    };
  }, [backend, project.id, readOnly, store]);
  useEffect(() => {
    if (!writingApi.available()) return;
    void writingApi
      .status()
      .then(setTex)
      .catch(() => {});
  }, []);
  const relative = (path: string) =>
    manuscript?.folder && path.startsWith(manuscript.folder + '/')
      ? path.slice(manuscript.folder.length + 1)
      : path;
  const inside = (path: string) =>
    !!manuscript && (!manuscript.folder || path.startsWith(manuscript.folder + '/'));
  const target = manuscript ? { folder: manuscript.folder, main: manuscript.main } : null;

  async function compile(clean = false, engine?: Engine) {
    if (!manuscript || !target) return;
    if (!writingApi.available()) {
      setError(t('编译需要桌面应用。'));
      return;
    }
    const id = `${project.id}:${manuscript.id}`;
    const previous = builds.get(id) ?? { running: false, entries: [] };
    if (previous.running) return;
    setMenu(null);
    setError('');
    setBuild(id, { ...previous, running: true, error: undefined });
    try {
      // Like Overleaf, compile what is on screen: this manuscript's unsaved buffers are saved first.
      for (const session of getFileRuntime(backend).sessions.values())
        if (
          session.projectId === project.id &&
          session.workspaceRoot === writingRoot &&
          inside(session.path) &&
          session.getSnapshot().dirty &&
          !(await session.save())
        )
          throw new Error(t('文件保存失败，请处理冲突后再编译。'));
      const result = await writingApi.compile(project.id, {
        ...target,
        compiler: manuscript.compiler,
        engine: engine ?? manuscript.engine,
        draft,
        stopOnError,
        clean,
        writePdf: manuscript.writePdf,
      });
      const entries = parseLog(result.log, result.output, result.root);
      const pdf = result.pdf
        ? await writingApi.pdf(project.id, target).catch(() => undefined)
        : undefined;
      const sync = result.pdf
        ? await writingApi
            .synctex(project.id, target)
            .then((text) => parseSynctex(text, result.root))
            .catch(() => undefined)
        : undefined;
      setBuild(id, {
        running: false,
        result,
        entries,
        pdf: pdf ?? previous.pdf,
        synctex: sync ?? previous.synctex,
      });
      if (result.status === 'failed' && !pdf) {
        setPane('log');
        autoLog.current = true;
      } else if (pdf && autoLog.current) {
        setPane('pdf');
        autoLog.current = false;
      }
      // The bundled engine downloads missing packages by itself, so it takes over or retries.
      const missing = missingFiles(
        [...entries.map((entry) => entry.message), result.output].join('\n'),
      );
      if (result.status === 'success')
        setNotice((current) => (current?.kind === 'switched' ? current : null));
      else if (result.status === 'failed' && !result.bundled && missing.length) {
        const auto = (engine ?? manuscript.engine) === 'auto' && !!tex?.builtin;
        setNotice({ kind: auto ? 'switched' : 'missing', files: missing });
        if (auto) void compileRef.current(clean, 'builtin');
      } else if (result.status === 'failed' && result.bundled && networkFailure(result.output))
        setNotice({ kind: 'offline', files: missing });
      setRevision((value) => value + 1);
    } catch (reason) {
      setBuild(id, { ...previous, running: false, error: errorMessage(reason) });
    }
  }
  const compileRef = useRef(compile);
  compileRef.current = compile;
  useEffect(() => setNotice(null), [key]);
  // What could not be downloaded is fetched as soon as the computer is back online.
  useEffect(() => {
    if (notice?.kind !== 'offline') return;
    const retry = () => void compileRef.current();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [notice?.kind]);
  // Like Overleaf, a manuscript shows its PDF when opened: the first visit compiles it.
  useEffect(() => {
    if (!key || !viewActive || !tex || builds.has(key) || !writingApi.available()) return;
    if (!manuscript?.autoCompile || (!tex.local && !tex.builtin)) return;
    void compileRef.current();
  }, [key, viewActive, tex, manuscript?.autoCompile]);
  const pendingSave = useRef<number | undefined>(undefined);
  function onSaved(path: string) {
    setRevision((value) => value + 1);
    if (!manuscript?.autoCompile || !inside(path)) return;
    window.clearTimeout(pendingSave.current);
    pendingSave.current = window.setTimeout(() => void compileRef.current(), 250);
  }
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if (!viewActive || document.querySelector('dialog[open]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void compileRef.current();
      }
    }
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [viewActive]);

  async function reveal(path: string, line: number) {
    onOpen(path);
    const session = getFileSession(backend, project.id, path);
    await session.load();
    const lines = session.getSnapshot().content.split('\n');
    const from = lines
      .slice(0, Math.max(0, line - 1))
      .reduce((sum, text) => sum + text.length + 1, 0);
    session.requestEditorCommand({
      type: 'reveal',
      from,
      to: from + (lines[line - 1]?.length ?? 0),
    });
    flashLine(session, from);
  }
  function syncForward() {
    if (!build.synctex) {
      setError(t('先编译一次，才能在 PDF 中定位。'));
      return;
    }
    const at = cursor.current ?? (activePath ? { path: activePath, line: 1 } : null);
    if (!at || !inside(at.path)) return;
    const spot = forwardSearch(build.synctex, relative(at.path), at.line);
    if (!spot) {
      setError(t('这一行在 PDF 里没有对应的位置。'));
      return;
    }
    if (layout === 'source') setLayout('split');
    setPane('pdf');
    setHighlight({ ...spot, at: Date.now() });
  }
  function syncBackward(page: number, x: number, y: number) {
    if (!build.synctex || !manuscript) return;
    const found = backwardSearch(build.synctex, page, x, y);
    if (found) void reveal(join(manuscript.folder, found.file), found.line);
  }
  /** Registers a folder that was just unpacked or cloned and opens its main document. */
  async function adopt(imported: Imported, name: string) {
    emit('capsio-project-files-changed', project.id);
    const next = await manuscriptFromImport(backend, project.id, imported, name);
    await saveManuscript(store, project.id, next);
    choose(next.id);
    setDialog(null);
    onOpen(join(next.folder, next.main));
  }
  async function importZip() {
    setMenu(null);
    setDialog(null);
    setError('');
    if (!writingApi.available()) {
      setError(t('导入需要桌面应用。'));
      return;
    }
    setImporting(true);
    try {
      const imported = await writingApi.importZip(project.id);
      if (imported) await adopt(imported, imported.folder);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setImporting(false);
    }
  }

  async function addLibraryBibtex(entry: LibraryCitationEntry, notify = true) {
    if (!manuscript || readOnly) return;
    try {
      const result = await ensureBibtexInManuscript(
        backend,
        project.id,
        files,
        manuscript.folder,
        entry,
        writingRoot,
      );
      if (result.added) {
        setRevision((value) => value + 1);
        if (notify)
          toast(t('已将 {key} 写入 {file}', { key: entry.key, file: relative(result.path) }));
      }
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }
  async function citeLibraryPaper(entry: LibraryCitationEntry) {
    if (!manuscript) return;
    if (!readOnly) await addLibraryBibtex(entry, false);
    const snippet = `\\cite{${entry.key}}`;
    if (activePath && /\.tex$/i.test(activePath) && inside(activePath) && !readOnly) {
      const session = getFileSession(backend, project.id, activePath, writingRoot);
      await session.load();
      session.requestEditorCommand({ type: 'insert', text: snippet });
      toast(t('已插入 {snippet}', { snippet }));
      return;
    }
    try {
      await navigator.clipboard?.writeText(snippet);
      toast(t('已复制 {snippet}，可粘贴到正文', { snippet }));
    } catch {
      toast(t('已加入参考文献：{key}', { key: entry.key }));
    }
  }

  const { extensions, texPaths, words, refs } = useManuscriptAnalysis(
    files,
    manuscript?.folder ?? '',
    libraryCitations,
    (entry) => void addLibraryBibtex(entry, true),
  );
  const errors = build.entries.filter((entry) => entry.kind === 'error');
  const warnings = build.entries.filter((entry) => entry.kind !== 'error');
  const engine = tex?.local
    ? tex.local.distribution
    : tex?.builtin
      ? t('内置引擎')
      : tex
        ? t('没有 TeX')
        : '';
  const noTex = !!tex && !tex.local && !tex.builtin;

  const activeSession =
    activePath && /\.tex$/i.test(activePath)
      ? getFileSession(backend, project.id, activePath)
      : null;
  const sessionText = useSyncExternalStore(
    (listener) => activeSession?.subscribe(listener) ?? (() => {}),
    () => activeSession?.getSnapshot().content ?? '',
  );
  const headings = useMemo(() => outline(sessionText), [sessionText]);

  const sidebar = (
    <WritingSidebar
      project={project}
      backend={backend}
      writingRoot={writingRoot}
      manuscript={manuscript}
      activePath={activePath}
      viewActive={viewActive}
      side={side}
      headings={headings}
      refs={refs}
      libraryCitations={libraryCitations}
      readOnly={readOnly}
      onSideChange={setSide}
      onOpen={onOpen}
      onReveal={(path, line) => void reveal(path, line)}
      onOutlineJump={(line) => {
        if (!activePath) return;
        void reveal(activePath, line);
        const spot = build.synctex
          ? forwardSearch(build.synctex, relative(activePath), line)
          : null;
        if (spot) setHighlight({ ...spot, at: Date.now() });
      }}
      onCiteLibraryPaper={(entry) => void citeLibraryPaper(entry)}
      onAddLibraryBibtex={(entry) => void addLibraryBibtex(entry, true)}
    />
  );

  const editor = (
    <FileWorkspace
      project={project}
      backend={backend}
      workspaceRoot={writingRoot}
      mode="writing"
      view="files"
      scope={manuscript?.id ?? '*'}
      activePath={activePath}
      onActivePathChange={onOpen}
      // The writing folder is not a code folder: chats started here keep theirs.
      onContext={({ workspaceRoot: _, ...context }) => onContext(context)}
      onSaved={onSaved}
      onCursor={(path, line) => (cursor.current = { path, line })}
      editorExtensions={(path) => (/\.tex$/i.test(path) && manuscript ? extensions : [])}
      empty={
        manuscript ? (
          <div className="sf-ide-welcome">
            <h2>{manuscript.name}</h2>
            <div className="sf-ide-welcome-actions">
              <Button
                variant="ghost"
                onClick={() => onOpen(join(manuscript.folder, manuscript.main))}
              >
                <FileText size={15} />
                {t('打开主文档')}
              </Button>
              <Button variant="ghost" onClick={() => void compile()}>
                <RefreshCw size={15} />
                {t('重新编译')}
              </Button>
            </div>
          </div>
        ) : undefined
      }
    />
  );

  const split = useRef<HTMLDivElement>(null);
  const body = !manuscript ? (
    editor
  ) : (
    <div className="sf-writing-split" ref={split} data-layout={layout}>
      {layout !== 'pdf' ? (
        <div
          className="sf-writing-editor"
          style={layout === 'split' ? { flexBasis: `${ratio * 100}%` } : undefined}
        >
          {editor}
        </div>
      ) : null}
      {layout === 'split' ? (
        <div
          className="sf-writing-divider"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={(event) => {
            const host = split.current;
            if (!host || (event.target as Element).closest('button')) return;
            const move = (next: PointerEvent) => {
              const rect = host.getBoundingClientRect();
              setRatio(Math.max(0.25, Math.min(0.75, (next.clientX - rect.left) / rect.width)));
            };
            const up = () => {
              window.removeEventListener('pointermove', move);
              window.removeEventListener('pointerup', up);
            };
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', up);
          }}
        >
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('在 PDF 中定位')}
            tooltip={t('在 PDF 中定位')}
            onClick={syncForward}
          >
            <ChevronRight size={14} />
          </Button>
        </div>
      ) : null}
      {layout !== 'source' ? (
        <div className="sf-writing-pdf">
          <WritingPdfPane
            projectId={project.id}
            manuscript={manuscript}
            pane={pane}
            build={build}
            errors={errors}
            warnings={warnings}
            noTex={noTex}
            highlight={highlight}
            onSetPane={setPane}
            onCompile={(clean) => void compile(clean)}
            onReveal={(path, line) => void reveal(path, line)}
            onLocate={syncBackward}
          />
        </div>
      ) : null}
      {notice ? (
        <WritingPackageNotice
          notice={notice}
          readOnly={readOnly}
          running={build.running}
          onUseBuiltin={() => {
            setNotice(null);
            void saveManuscript(store, project.id, { ...manuscript, engine: 'builtin' }).catch(
              (reason) => setError(errorMessage(reason)),
            );
          }}
          onCompile={(chosenEngine) => {
            setNotice(null);
            void compile(false, chosenEngine);
          }}
          onDismiss={() => setNotice(null)}
        />
      ) : null}
    </div>
  );

  const toolbar = (
    <div className="sf-ide-toolbar">
      <Button
        variant="ghost"
        className="sf-ide-widget is-folder"
        aria-label={t('稿件：{name}', { name: manuscript?.name ?? t('项目文件') })}
        aria-haspopup="menu"
        onClick={(event) => setMenu({ kind: 'manuscript', anchor: below(event) })}
      >
        <PenLine size={14} />
        <span>{manuscript?.name ?? t('项目文件')}</span>
        <ChevronDown size={12} className="sf-ide-widget-caret" />
      </Button>
    </div>
  );

  const shownError = error || build.error;

  return (
    <WorkspaceFrame
      label="写作"
      views={[]}
      view="files"
      onView={() => {}}
      sidebar={slot ? undefined : sidebar}
      sidebarOpen={!slot}
      onSidebarToggle={() => {}}
      width={240}
      activity={toolbar}
      actions={
        manuscript && target ? (
          <WritingActions
            projectId={project.id}
            target={target}
            build={build}
            outcome={outcome}
            errorsCount={errors.length}
            warningsCount={warnings.length}
            pane={pane}
            layout={layout}
            onCompile={() => void compile()}
            onToggleLog={() => {
              setPane(pane === 'log' ? 'pdf' : 'log');
              autoLog.current = false;
              if (layout === 'source') setLayout('split');
            }}
            onSetLayout={setLayout}
            onOpenMenu={setMenu}
            onError={setError}
          />
        ) : undefined
      }
      footer={
        manuscript ? (
          <WritingStatusBar
            manuscript={manuscript}
            engine={engine}
            build={build}
            errorsCount={errors.length}
            words={words}
            onSettings={() => setDialog('settings')}
            onOpenLog={() => setPane('log')}
            onWords={() => setDialog('words')}
          />
        ) : undefined
      }
    >
      {slot && viewActive ? createPortal(sidebar, slot) : null}
      {shownError ? (
        <div role="alert" className="sf-experiment-error">
          {translateError(shownError)}
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('关闭提示')}
            onClick={() => {
              setError('');
              if (manuscript) setBuild(key, { ...build, error: undefined });
            }}
          >
            <X size={13} />
          </Button>
        </div>
      ) : null}
      {!manuscript && !manuscripts.length ? (
        <div className="sf-writing-start">
          <div className="sf-ide-welcome">
            <h2>{t('还没有稿件')}</h2>
            <div className="sf-ide-welcome-actions">
              <Button variant="ghost" disabled={readOnly} onClick={() => setDialog('new')}>
                <Plus size={15} />
                {t('新建稿件…')}
              </Button>
              <Button
                variant="ghost"
                disabled={readOnly || importing}
                onClick={() => void importZip()}
              >
                <FileArchive size={15} />
                {t('导入 zip…')}
              </Button>
              <Button variant="ghost" disabled={readOnly} onClick={() => setDialog('overleaf')}>
                <Leaf size={15} />
                {t('从 Overleaf 导入…')}
              </Button>
              <Button variant="ghost" disabled={readOnly} onClick={() => setDialog('add')}>
                <FolderOpen size={15} />
                {t('使用项目里的 LaTeX 文件夹…')}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        body
      )}
      <WritingMenusAndDialogs
        store={store}
        project={project}
        backend={backend}
        manuscripts={manuscripts}
        manuscript={manuscript}
        target={target}
        tex={tex}
        files={files}
        texPaths={texPaths}
        words={words}
        readOnly={readOnly}
        importing={importing}
        draft={draft}
        stopOnError={stopOnError}
        build={build}
        menu={menu}
        dialog={dialog}
        relative={relative}
        onCloseMenu={() => setMenu(null)}
        onChoose={choose}
        onSetDialog={setDialog}
        onSetDraft={setDraft}
        onSetStopOnError={setStopOnError}
        onCompile={(clean) => void compile(clean)}
        onImportZip={() => void importZip()}
        onAdopt={adopt}
        onOpen={onOpen}
        onError={setError}
      />
    </WorkspaceFrame>
  );
}
