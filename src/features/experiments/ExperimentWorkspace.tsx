import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from 'zustand';
import { FileDiff, FileText, FolderClosed, History, Table2, X } from 'lucide-react';
import { Button } from '../../components/primitives';
import { WorkspaceFrame } from '../../components/workspace/WorkspaceFrame';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { confirmAction, requestText } from '../../components/prompts';
import type { SearchHit } from '../../components/workspace/CodeSearch';
import { useSidebarSlot } from '../../components/layout/SidebarSlot';
import type { Project, Experiment } from '../../domain/workspace';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import { canEditProject } from '../../platform/collaboration';
import { operatingSystem } from '../../platform/os';
import type { ResearchBackend } from '../../platform/research';
import { readStorage } from '../../platform/storage';
import { t, translateError } from '../../i18n';
import { getFileRuntime, getFileSession } from '../../editor/sessions';
import {
  clearCodeRoot,
  codeContext,
  selectExperiment,
  useCodeWorkspace,
} from '../../stores/code-context';
import { useWorkspaceStore } from '../../stores/context';
import {
  configurationsOf,
  executionStore,
  experimentApi,
  startExecution,
  type Execution,
  type RunConfiguration,
} from '../../stores/executions';
import { manuscriptsOf } from '../../stores/manuscripts';
import { FileWorkspace, type CreateRequest, type CustomTab } from '../files';
import { experimentCatalog, experimentsFor, registerExperiment, sameCodeRoot } from './catalog';
import { ConfigurationForm } from './ConfigurationForm';
import { developmentApi, ensureExecutionTrust, openTerminal, useDevelopment } from './development';
import { ExperimentManager } from './ExperimentManager';
import {
  BackgroundTasksDialog,
  ExperimentBottomPanel,
  ExperimentEmptyState,
  ExperimentWelcome,
} from './ExperimentPanels';
import { ExperimentRuns } from './ExperimentRuns';
import { ExperimentSidebar, type SideView } from './ExperimentSidebar';
import { useGitActions } from './git-actions';
import { GitWorkspace, type GitView } from './GitWorkspace';
import { InterpreterPicker } from './InterpreterPicker';
import { DiffView } from './SourceControl';
import { StatusBar } from './StatusBar';
import { BranchWidget, CloneDialog, FolderWidget, RunWidget } from './Toolbar';
import { useEnvironmentToasts } from './useEnvironmentToasts';
import './experiments.css';
import '../../components/workspace/terminal.css';
import '../../components/workspace/workbench.css';

/** Editor tabs that are not files. */
const RUNS_TAB = 'capsio:runs';
const GIT_TAB = 'capsio:git';
const FOLDERS_TAB = 'capsio:folders';
const diffTab = (path: string, staged: boolean) =>
  `capsio:diff:${staged ? 'index' : 'work'}:${path}`;
const isCustomTab = (id?: string | null) => !!id?.startsWith('capsio:');
const baseName = (path: string) =>
  path.replaceAll('\\', '/').replace(/\/+$/, '').split('/').at(-1) || path;

/**
 * The experiment module as a code workbench (VS Code and PyCharm layout): side views,
 * folder, branch and run widgets, one row of editor tabs, a panel and a status bar.
 */
export function ExperimentWorkspace({
  project,
  backend,
  executions,
  runtimeError,
  view,
  onView,
  activePath,
  onOpen,
  selectedRunId,
  onSelect,
  onContext,
  sidebarOpen,
  onSidebarToggle,
  width,
  resize,
  onProjectRun,
}: {
  project: Project;
  backend: ResearchBackend;
  executions: Execution[];
  runtimeError: string;
  view: string;
  onView(view: string): void;
  activePath?: string | null;
  onOpen(path: string | null): void;
  selectedRunId?: string | null;
  onSelect(id: string): void;
  onContext(context: WorkContext): void;
  sidebarOpen: boolean;
  onSidebarToggle(): void;
  width: number;
  resize: ReactNode;
  onProjectRun?: (projectId: string, runId: string) => void;
}) {
  const store = useWorkspaceStore();
  const readOnly = !canEditProject(project, 'code');
  const viewActive = useActiveView();
  const data = useStore(store, (state) => state.data);
  const experimentId = useStore(codeContext, (state) => state.experiments[project.id]);
  const catalog = experimentsFor(data, project.id).filter((item) => !item.archived);
  const experiment = catalog.find((item) => item.id === experimentId) ?? catalog[0];
  // The default experiment is the project folder itself; its manuscripts belong to writing.
  const manuscriptFolders =
    experiment?.source === 'project'
      ? manuscriptsOf(data?.projects.find((item) => item.id === project.id) ?? project)
          .map((item) => item.folder)
          .filter(Boolean)
      : [];
  const code = useCodeWorkspace(project, experiment);
  const git = useGitActions({ projectId: project.id, backend, store, code });
  const development = useDevelopment();
  // In the app the side views live in the shared sidebar.
  const slot = useSidebarSlot();
  const docked = !!slot;
  const [side, setSide] = useState<SideView>('explorer');
  const sideOpen = docked || sidebarOpen;
  function pick(next: Experiment) {
    selectExperiment(project.id, next);
  }
  async function openWorktree(root: string) {
    try {
      const existing = catalog.find((item) => sameCodeRoot(item.root, root));
      if (existing) {
        pick(existing);
        return;
      }
      const main = catalog.find((item) => item.source === 'project');
      if (
        main &&
        sameCodeRoot(
          root,
          project.path || project.repo || `${store.getState().directory}/projects/${project.id}`,
        )
      ) {
        pick(main);
        return;
      }
      pick(await registerExperiment(store, project.id, baseName(root), '', 'existing', root));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }
  async function openFolder() {
    try {
      // The picker starts where the current experiment is, not wherever the app started.
      const directory = await store.getState().chooseDirectory(experiment?.root || undefined);
      if (!directory) return;
      const existing = catalog.find((item) => sameCodeRoot(item.root, directory));
      pick(
        existing ??
          (await registerExperiment(
            store,
            project.id,
            baseName(directory),
            '',
            'existing',
            directory,
          )),
      );
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }
  async function newFolder() {
    const name = (await requestText(t('文件夹名称'), ''))?.trim();
    if (!name) return;
    try {
      pick(await registerExperiment(store, project.id, name, '', 'empty'));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }
  async function cloneRepository(url: string, parent?: string) {
    const name = baseName(url.replace(/^.*:/, '')).replace(/\.git$/, '') || 'repository';
    pick(await registerExperiment(store, project.id, name, '', 'clone', parent, url));
    setDialog(null);
  }
  const root = code.root;
  const currentRoot = useRef(root);
  currentRoot.current = root;
  const [gitView, setGitView] = useState<GitView>('history');
  const [createRequest, setCreateRequest] = useState<CreateRequest>();
  const newFile = () => {
    setSide('explorer');
    setCreateRequest((current) => ({ kind: 'file', id: (current?.id ?? 0) + 1 }));
  };
  // Python is chosen from the status bar, as in VS Code; a new environment is used once ready.
  const [picker, setPicker] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  const initialRoot = useRef<string | undefined>(undefined);
  if (code.ready && root && !initialRoot.current) initialRoot.current = root;
  const [directoryPaths, setDirectoryPaths] = useState<Record<string, string | null>>({});
  const currentPath = root
    ? Object.hasOwn(directoryPaths, root)
      ? directoryPaths[root]
      : (getFileRuntime(backend).active.get(JSON.stringify([project.id, 'experiments', root])) ??
        (root === initialRoot.current ? activePath : null))
    : activePath;
  /** The open file, if the active tab is one. */
  const filePath = currentPath && !isCustomTab(currentPath) ? currentPath : null;
  function openPath(path: string | null) {
    if (root) setDirectoryPaths((paths) => ({ ...paths, [root]: path }));
    onOpen(path);
  }
  const saved = useStore(
    store,
    (s) => s.data?.experiments?.find((e) => e.id === experiment?.id)?.runConfigurations,
  );
  const configurations = configurationsOf(saved);
  const [selectedConfig, setSelectedConfig] = useState('');
  const config = configurations.find((c) => c.id === selectedConfig) ?? configurations[0];
  const [dialog, setDialog] = useState<'config' | 'tasks' | 'clone' | null>(null);
  const [editConfig, setEditConfig] = useState<RunConfiguration | undefined>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [panelOpen, setPanelOpen] = useState(true);
  const [panelMaximized, setPanelMaximized] = useState(false);
  // The panel's height, dragged at its top edge and kept across sessions.
  const [panelHeight, setPanelHeight] = useState(
    () => Number(readStorage(storageKeys.experimentsPanelHeight)) || 225,
  );
  const codeArea = useRef<HTMLDivElement>(null);
  const [panelTab, setPanelTab] = useState<'terminal' | 'runs'>('runs');
  const [logRun, setLogRun] = useState('');
  const [terminalId, setTerminalId] = useState('');
  const ownTerminals = development.terminals.filter((info) => info.experimentId === experiment?.id);
  const ownRuns = executions
    .filter(
      (r) =>
        r.project === project.id &&
        (r.experimentId
          ? r.experimentId === experiment?.id
          : (r.workspaceRoot || r.source?.workspaceRoot || r.directory) === root ||
            (experiment?.source === 'project' && !r.workspaceRoot)),
    )
    .sort((a, b) => b.startedAt - a.startedAt);
  const activeRun = ownRuns.find((r) => r.id === logRun) ?? ownRuns[0];
  const runningRuns = ownRuns.filter((r) => r.status === 'running');
  // The run button shows how the last run ended for a moment, then goes back to its icon.
  const [outcome, setOutcome] = useState<'done' | 'failed' | null>(null);
  const wasRunning = useRef(false);
  const running = runningRuns.length > 0;
  useEffect(() => {
    wasRunning.current = false;
    setOutcome(null);
  }, [experiment?.id]);
  const latestRunStatusRef = useRef(ownRuns[0]?.status);
  latestRunStatusRef.current = ownRuns[0]?.status;
  useEffect(() => {
    if (running) {
      wasRunning.current = true;
      setOutcome(null);
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    const status = latestRunStatusRef.current;
    const next = status === 'completed' ? 'done' : status === 'failed' ? 'failed' : null;
    if (!next) return;
    setOutcome(next);
    const timer = setTimeout(() => setOutcome(null), 2400);
    return () => clearTimeout(timer);
  }, [running]);
  const handledRun = useRef<string | null>(null);
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  useEffect(() => {
    if (selectedRunId && handledRun.current !== selectedRunId) {
      const run = executions.find((r) => r.id === selectedRunId && r.project === project.id);
      const target = catalogRef.current.find(
        (e) => e.id === run?.experimentId || (e.root && e.root === run?.workspaceRoot),
      );
      if (target && target.id !== experiment?.id) selectExperiment(project.id, target);
      handledRun.current = selectedRunId;
      setLogRun(selectedRunId);
      setPanelTab('runs');
      setPanelOpen(true);
    }
  }, [selectedRunId, project.id, executions, experiment?.id]);
  // Older locations name a page; the workbench shows each as a tab or a side view.
  const legacyViewRef = useRef({ openPath, showSide, onView });
  legacyViewRef.current = { openPath, showSide, onView };
  useEffect(() => {
    if (view === 'files' || !code.ready) return;
    if (view === 'runs') legacyViewRef.current.openPath(RUNS_TAB);
    else if (view === 'versions') legacyViewRef.current.showSide('scm');
    legacyViewRef.current.onView('files');
  }, [view, code.ready]);
  const { announce } = useEnvironmentToasts({
    store,
    tasks: development.tasks,
    onError: setError,
  });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const activeExperimentId = experiment?.id;
  const experimentName = experiment?.name;
  const experimentPurpose = experiment?.purpose;
  useEffect(() => {
    // The run records tab names the selected run itself.
    if (!viewActive || !code.ready || !activeExperimentId || currentPath === RUNS_TAB) return;
    if (filePath)
      onContext({
        projectId: project.id,
        workspace: 'experiments',
        title: filePath,
        path: filePath,
        workspaceRoot: root,
        experimentId: activeExperimentId,
        text: getFileSession(backend, project.id, filePath, root).getSnapshot().content,
      });
    else
      onContext({
        projectId: project.id,
        workspace: 'experiments',
        title: experimentName ?? '',
        workspaceRoot: root,
        experimentId: activeExperimentId,
        text: experimentPurpose ?? '',
      });
  }, [
    currentPath,
    filePath,
    project.id,
    backend,
    onContext,
    viewActive,
    root,
    code.ready,
    activeExperimentId,
    experimentName,
    experimentPurpose,
  ]);
  async function run(configuration = config) {
    if (!code.ready || !experiment) return;
    if (
      configuration &&
      ['python', 'python3', 'python.exe'].includes(configuration.executable) &&
      !experiment.python &&
      developmentApi.available()
    ) {
      setPicker(true);
      return;
    }
    if (starting || !configuration) {
      if (!configuration) {
        setEditConfig(undefined);
        setDialog('config');
      }
      return;
    }
    setStarting(true);
    setError('');
    try {
      if (developmentApi.available() && !(await ensureExecutionTrust(project.id, experiment.id)))
        return;
      const drafts = [...getFileRuntime(backend).sessions.values()].filter(
        (s) =>
          s.projectId === project.id &&
          (s.workspaceRoot ?? '') === (root ?? '') &&
          s.getSnapshot().dirty,
      );
      if (drafts.length) {
        if (
          !(await confirmAction(
            t('运行前保存此项目的 {count} 个未保存文件？保存失败时不会启动。', {
              count: drafts.length,
            }),
          ))
        )
          return;
        for (const session of drafts)
          if (!(await session.save())) throw new Error(t('文件保存失败，请处理冲突后再运行。'));
      }
      const result = await startExecution(store, project.id, configuration, root);
      if (alive.current) {
        setLogRun(result.id);
        setPanelTab('runs');
        setPanelOpen(true);
        onSelect(result.id);
        if (result.error) setError(result.error);
      }
    } catch (e) {
      if (alive.current) setError(errorMessage(e));
    } finally {
      if (alive.current) setStarting(false);
    }
  }
  function editConfiguration(configuration?: RunConfiguration) {
    setEditConfig(configuration);
    setDialog('config');
  }
  function showSide(next: SideView) {
    const same = side === next;
    setSide(next);
    if (!docked && (!sidebarOpen || same)) onSidebarToggle();
  }
  function showPanel(tab: 'terminal' | 'runs') {
    setPanelTab(tab);
    setPanelOpen(true);
  }
  // As in VS Code, opening the terminal tab starts a shell when none is open.
  function openTerminalTab() {
    showPanel('terminal');
    if (!ownTerminals.length && !readOnly && experimentApi.available()) void startTerminal();
  }
  async function startTerminal(pythonFile = false) {
    if (readOnly) return;
    if (!experiment || !code.ready || starting) return;
    if (pythonFile && !experiment.python) {
      setPicker(true);
      return;
    }
    const owner = experiment.id;
    setStarting(true);
    setError('');
    try {
      if (pythonFile) {
        if (!filePath?.endsWith('.py')) return;
        const session = getFileSession(backend, project.id, filePath, root);
        await session.load();
        if (session.getSnapshot().dirty && !(await session.save()))
          throw new Error(t('文件保存失败，请处理冲突后再运行。'));
      }
      const info = await openTerminal(
        project.id,
        owner,
        pythonFile
          ? 'python'
          : operatingSystem() === 'macos'
            ? 'zsh'
            : operatingSystem() === 'windows'
              ? 'powershell'
              : 'bash',
        pythonFile ? filePath! : undefined,
      );
      if (info && alive.current && currentRoot.current === root) {
        setTerminalId(info.id);
        showPanel('terminal');
      }
      if (info) store.getState().setAgentTask(`terminal:${info.id}`, project.id);
    } catch (e) {
      if (alive.current) setError(errorMessage(e));
    } finally {
      if (alive.current) setStarting(false);
    }
  }
  async function openMatch(hit: SearchHit) {
    openPath(hit.path);
    const session = getFileSession(backend, project.id, hit.path, root);
    await session.load();
    if (alive.current && currentRoot.current === root && session.getSnapshot().phase === 'ready')
      session.requestEditorCommand({ type: 'reveal', from: hit.from, to: hit.to });
  }
  async function saveAll() {
    if (savingAll || !code.ready) return;
    setSavingAll(true);
    setError('');
    try {
      for (const session of getFileRuntime(backend).sessions.values()) {
        if (
          session.projectId === project.id &&
          (session.workspaceRoot ?? '') === (root ?? '') &&
          session.getSnapshot().dirty &&
          !(await session.save())
        )
          throw new Error(t('文件保存失败，请处理冲突后再运行。'));
      }
      code.refresh();
    } catch (e) {
      if (alive.current && currentRoot.current === root) setError(errorMessage(e));
    } finally {
      if (alive.current) setSavingAll(false);
    }
  }
  function openGraph(next: GitView = 'history') {
    setGitView(next);
    openPath(GIT_TAB);
  }
  async function createBranch() {
    const name = (await requestText(t('新分支名称'), ''))?.trim();
    if (name)
      void git.execute(
        { kind: 'branch-create', name, revision: 'HEAD' },
        { kind: 'branch-switch', name },
      );
  }
  function stopRun() {
    const target = runningRuns.find((r) => r.id === logRun) ?? runningRuns[0];
    if (target)
      void experimentApi.stop(target.id).catch((e) => {
        if (alive.current) setError(errorMessage(e));
      });
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        !viewActive ||
        event.defaultPrevented ||
        event.isComposing ||
        (!event.ctrlKey && !event.metaKey) ||
        document.querySelector('dialog[open]')
      )
        return;
      const key = event.key.toLowerCase();
      const views: Record<string, SideView> = {
        e: 'explorer',
        f: 'search',
        g: 'scm',
        d: 'experiments',
      };
      if (event.key === 'F5') {
        event.preventDefault();
        if (!readOnly && experimentApi.available()) void run();
      } else if ((event.shiftKey && views[key]) || (!event.shiftKey && key === 'p')) {
        event.preventDefault();
        const next = event.shiftKey ? views[key] : 'explorer';
        setSide(next);
        if (!docked && !sidebarOpen) onSidebarToggle();
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLInputElement>(
              next === 'search'
                ? '.sf-code-search input'
                : next === 'explorer'
                  ? '.sf-resource-search input'
                  : '.sf-scm-commit textarea',
            )
            ?.focus(),
        );
      } else if (key === '`') {
        event.preventDefault();
        if (panelOpen && panelTab === 'terminal') setPanelOpen(false);
        else {
          openTerminalTab();
        }
      } else if (event.shiftKey && key === 's') {
        event.preventDefault();
        void saveAll();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  function customTab(id: string): CustomTab | null {
    if (!isCustomTab(id)) return null;
    if (id === RUNS_TAB)
      return {
        title: t('运行记录'),
        icon: <Table2 size={14} />,
        render: () =>
          experiment ? (
            <ExperimentRuns
              project={project}
              experimentId={experiment.id}
              executions={ownRuns}
              selectedId={selectedRunId}
              onSelect={onSelect}
              onContext={onContext}
              onRerun={(r) => void run(r.configuration)}
            />
          ) : null,
      };
    if (id === GIT_TAB)
      return {
        title: t('Git 图'),
        icon: <History size={14} />,
        render: () => (
          <div className="sf-experiment-git">
            <GitWorkspace
              projectId={project.id}
              backend={backend}
              code={code}
              view={gitView}
              views={['history', 'branches', 'stashes', 'worktrees']}
              onView={setGitView}
              onSelectRoot={(next) => void openWorktree(next)}
              onOpen={openPath}
            />
          </div>
        ),
      };
    if (id === FOLDERS_TAB)
      return {
        title: t('管理文件夹'),
        icon: <FolderClosed size={14} />,
        render: () => <ExperimentManager project={project} executions={executions} onOpen={pick} />,
      };
    const diff = /^capsio:diff:(index|work):(.+)$/.exec(id);
    if (diff)
      return {
        title: `${baseName(diff[2])} (${t(diff[1] === 'index' ? '已暂存' : '工作树')})`,
        icon: <FileDiff size={14} />,
        render: () => (
          <DiffView
            key={id}
            projectId={project.id}
            code={code}
            path={diff[2]}
            staged={diff[1] === 'index'}
            onOpenFile={openPath}
          />
        ),
      };
    return {
      title: id.slice('capsio:'.length),
      icon: <FileText size={14} />,
      render: () => <p className="sf-ide-empty">{t('此标签已不可用')}</p>,
    };
  }

  const sideContent = (
    <ExperimentSidebar
      project={project}
      backend={backend}
      experiment={experiment}
      code={code}
      root={root}
      side={side}
      sideOpen={sideOpen}
      viewActive={viewActive}
      filePath={filePath}
      createRequest={createRequest}
      manuscriptFolders={manuscriptFolders}
      onShowSide={showSide}
      onOpenPath={openPath}
      onOpenMatch={(hit) => void openMatch(hit)}
      onOpenDiff={(path, staged) => openPath(diffTab(path, staged))}
      onGraph={() => openGraph()}
    />
  );
  const welcome = experiment ? (
    <ExperimentWelcome
      experiment={experiment}
      catalog={catalog}
      readOnly={readOnly}
      onNewFile={newFile}
      onOpenFolder={() => void openFolder()}
      onClone={() => setDialog('clone')}
      onPick={pick}
    />
  ) : null;
  const side_ = docked && viewActive && slot ? createPortal(sideContent, slot) : null;
  const shownError = error || git.error || runtimeError || development.error;
  return (
    <WorkspaceFrame
      label={experiment?.name ?? t('Experiments')}
      views={[]}
      view={view}
      onView={onView}
      sidebar={docked ? undefined : sideContent}
      sidebarOpen={sidebarOpen}
      onSidebarToggle={onSidebarToggle}
      width={width}
      resize={resize}
      activity={
        <div className="sf-ide-toolbar">
          <FolderWidget
            folders={catalog}
            current={experiment}
            readOnly={readOnly || !experimentCatalog.available()}
            onSwitch={pick}
            onOpenFolder={() => void openFolder()}
            onClone={() => setDialog('clone')}
            onNewFolder={() => void newFolder()}
            onManage={() => openPath(FOLDERS_TAB)}
          />
          <BranchWidget
            snapshot={code.snapshot}
            readOnly={readOnly || git.blocked}
            onInit={() => void git.execute({ kind: 'init' })}
            onCheckout={(name) => void git.execute({ kind: 'branch-switch', name })}
            onCreate={() => void createBranch()}
            onWorktree={() => openGraph('worktrees')}
            onGraph={() => openGraph()}
            onOpenRoot={(next) => void openWorktree(next)}
          />
        </div>
      }
      actions={
        experiment ? (
          <RunWidget
            configurations={configurations}
            current={config}
            currentFile={filePath}
            disabled={readOnly || !code.ready}
            starting={starting}
            running={running}
            outcome={outcome}
            unavailable={!experimentApi.available()}
            onSelect={setSelectedConfig}
            onRun={() => void run()}
            onRunFile={() => void startTerminal(true)}
            onStop={stopRun}
            onEdit={() => editConfiguration(config)}
            onNew={() => editConfiguration(undefined)}
            onTerminal={() => void startTerminal()}
            onSaveAll={() => void saveAll()}
            onTasks={() => setDialog('tasks')}
            onGraph={() => openGraph()}
          />
        ) : undefined
      }
      footer={
        experiment ? (
          <StatusBar
            snapshot={code.snapshot}
            running={runningRuns.length}
            path={filePath}
            interpreter={experiment.python}
            preparing={development.tasks.some(
              (task) => task.experimentId === experiment.id && task.status === 'running',
            )}
            onBranch={() => showSide('scm')}
            onRuns={() => showPanel('runs')}
            onInterpreter={readOnly ? undefined : () => setPicker(true)}
          />
        ) : undefined
      }
    >
      {side_}
      {shownError && (
        <div role="alert" className="sf-experiment-error">
          {translateError(shownError)}
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('关闭提示')}
            onClick={() => {
              setError('');
              git.setError('');
              executionStore.setState({ error: '' });
            }}
          >
            <X size={13} />
          </Button>
        </div>
      )}
      {experiment ? (
        <div className="sf-experiment-code" ref={codeArea}>
          <div className="sf-experiment-editor" hidden={panelOpen && panelMaximized}>
            {code.ready ? (
              <FileWorkspace
                project={project}
                backend={backend}
                mode="experiments"
                view="files"
                activePath={currentPath}
                onActivePathChange={openPath}
                workspaceRoot={root}
                customTab={customTab}
                empty={welcome}
                onContext={(context) => onContext({ ...context, experimentId: experiment.id })}
              />
            ) : (
              <div className="sf-git-empty" role={code.error ? 'alert' : 'status'}>
                {code.error ? (
                  <>
                    <span>{translateError(code.error)}</span>
                    <Button onClick={() => clearCodeRoot(project.id)}>{t('打开项目原目录')}</Button>
                  </>
                ) : (
                  t('正在读取…')
                )}
              </div>
            )}
          </div>
          <ExperimentBottomPanel
            codeArea={codeArea}
            projectId={project.id}
            experimentId={experiment.id}
            codeReady={code.ready}
            readOnly={readOnly}
            starting={starting}
            panelOpen={panelOpen}
            panelMaximized={panelMaximized}
            panelHeight={panelHeight}
            panelTab={panelTab}
            ownTerminals={ownTerminals}
            terminalId={terminalId}
            ownRuns={ownRuns}
            activeRun={activeRun}
            onResize={setPanelHeight}
            onPanelOpen={setPanelOpen}
            onPanelMaximized={setPanelMaximized}
            onOpenTerminalTab={openTerminalTab}
            onShowPanel={showPanel}
            onStartTerminal={() => void startTerminal()}
            onOpenRunsTab={() => openPath(RUNS_TAB)}
            onTerminalId={setTerminalId}
            onLogRun={setLogRun}
            onError={setError}
          />
        </div>
      ) : (
        <ExperimentEmptyState
          readOnly={readOnly}
          onOpenFolder={() => void openFolder()}
          onClone={() => setDialog('clone')}
        />
      )}
      {dialog === 'config' && (
        <ConfigurationForm
          key={editConfig?.id || 'new'}
          project={project}
          experimentId={experiment?.id}
          initial={editConfig}
          onClose={() => setDialog(null)}
          onSaved={(id) => {
            setSelectedConfig(id);
            setDialog(null);
          }}
        />
      )}
      {picker && experiment && (
        <InterpreterPicker
          projectId={project.id}
          experiment={experiment}
          backend={backend}
          root={root}
          onStarted={announce}
          onClose={() => setPicker(false)}
        />
      )}
      {dialog === 'clone' && (
        <CloneDialog onClose={() => setDialog(null)} onClone={cloneRepository} />
      )}
      {dialog === 'tasks' && (
        <BackgroundTasksDialog
          store={store}
          project={project}
          executions={executions}
          onSelectLocalRun={(runId) => {
            setLogRun(runId);
            showPanel('runs');
          }}
          onProjectRun={onProjectRun}
          onError={setError}
          onClose={() => setDialog(null)}
        />
      )}
    </WorkspaceFrame>
  );
}
