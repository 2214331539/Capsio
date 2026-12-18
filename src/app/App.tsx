import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { UsersRound, X } from 'lucide-react';
import { ResizeHandle } from '../components/layout/ResizeHandle';
import { SidebarSlotProvider } from '../components/layout/SidebarSlot';
import { secondaryViews as secondary } from '../components/navigation/workspaces';
import { Button } from '../components/primitives';
import { ViewTransition } from '../components/workspace/ViewTransition';
import { t, translateError } from '../i18n';
import type { WorkContext, WorkspaceId } from '../domain/context';
import { storageKeys } from '../domain/storage-keys';
import { openBrowserSource, hideBrowsers } from '../platform/browser-pane';
import { canEditProject, type CollaborationProject } from '../platform/collaboration';
import { reportError } from '../platform/error-reports';
import { emit, on, type AppEvents } from '../platform/events';
import { getCurrentWindow, isTauri } from '../platform/native';
import { nativeResearch, type ResearchBackend } from '../platform/research';
import { enabledKeys } from '../platform/shortcuts';
import { classifyCloud, isNewCloudProject } from '../stores/cloud';
import { WorkspaceStoreProvider } from '../stores/context';
import { useDevelopmentRuntime } from '../stores/development';
import { useExecutions } from '../stores/executions';
import { workspaceStore, type WorkspaceStore } from '../stores/workspace';
import { SignInPage } from '../features/account/SignInPage';
import { Onboarding } from '../features/onboarding/Onboarding';
import { ProjectSyncControl } from '../features/projects/ProjectSyncControl';
import {
  COLLABORATION_TEAM_ID,
  ensureCollaborationTeam,
  isTeamProject,
  markOpened,
  type CenterPage,
} from '../features/projects/model';
import type { SearchTarget } from '../features/search/SearchDialog';
import { AppContent } from './AppContent';
import { AppDialogs, settingsSection, type AppDialog } from './AppDialogs';
import { AppFrame } from '../shell/AppFrame';
import { FilePreview } from '../shell/FilePreview';
import { GlobalDock } from '../shell/GlobalDock';
import { Notifications } from '../shell/Notifications';
import {
  CenterNavigation,
  ProjectNavigation,
  SidebarFooter,
  projectModules,
  type SettingsSection,
} from '../shell/Sidebar';
import { TitleBar, type Crumb } from '../shell/TitleBar';
import { WebPreview } from '../shell/WebPreview';
import {
  locationDefault,
  MIN_CENTRAL_WIDTH,
  MIN_DOCK_WIDTH,
  readSession,
  SIDEBAR_COLLAPSE_THRESHOLD,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  type Location,
} from './session';
import { useAppLifecycle } from './useAppLifecycle';
import { useAppShortcuts } from './useAppShortcuts';
import { useCloseProtection } from './useCloseProtection';
import { useCloudSync } from './useCloudSync';
import { useNavigationEvents } from './useNavigationEvents';
import { usePreviews } from './usePreviews';
import { useTrail } from './useTrail';

type AppProps = {
  store?: WorkspaceStore;
  backend?: ResearchBackend;
  preview?: boolean;
  /** `main` is the desktop window; `browser` is the preview and the tests. */
  windowMode?: 'main' | 'browser';
};

/** The window: its workspace store, given to everything inside, and the shell around it. */
export function App({ store = workspaceStore, ...props }: AppProps) {
  return (
    <WorkspaceStoreProvider store={store}>
      <AppWindow store={store} {...props} />
    </WorkspaceStoreProvider>
  );
}

function AppWindow({
  store,
  backend = nativeResearch,
  windowMode = 'browser',
}: AppProps & { store: WorkspaceStore }) {
  const experiments = useExecutions(store, true);
  useDevelopmentRuntime(store, true);
  const epoch = useStore(store, (s) => s.epoch);
  const data = useStore(store, (s) => s.data),
    phase = useStore(store, (s) => s.phase),
    error = useStore(store, (s) => s.error);
  const sessionKey = windowMode === 'browser' ? storageKeys.ui : storageKeys.uiOf(windowMode);
  const [ui, setUI] = useState(() => {
      const saved = readSession(sessionKey);
      // The desktop starts in the project center.
      if (windowMode === 'main') return { ...saved, projectId: null, dockOpen: false };
      return saved;
    }),
    [dialog, setDialog] = useState<AppDialog>(null),
    [sidebarExpanded, setSidebarExpanded] = useState(true),
    [sidebarOpen, setSidebarOpen] = useState(true),
    [sharing, setSharing] = useState<string | null>(null),
    [resourceSlot, setResourceSlot] = useState<HTMLElement | null>(null);
  const [context, setContext] = useState<WorkContext>({
    workspace: 'projects',
    title: t('项目管理'),
  });
  const [pendingNote, setPendingNote] = useState<{ scope: string; id: string } | null>(null);
  const notesLayerRef = useRef<HTMLElement>(null);
  const [notesPlacement, setNotesPlacement] = useState(false);

  const project = data?.projects.find((p) => p.id === ui.projectId);
  const openedProject = phase === 'ready' ? project?.id : undefined;
  const watchedProjectId = project?.id ?? null;

  useCloseProtection(store, backend);
  const { windowWidth } = useAppLifecycle({
    store,
    backend,
    windowMode,
    epoch,
    phase,
    data,
    sessionKey,
    ui,
    setUI,
    setDialog,
    openedProject,
    watchedProjectId,
  });

  const cloudWatched = phase === 'ready';
  const cloud = useCloudSync(store, cloudWatched, ui.projectId);
  // A brief's notice: the project whose literature module should show its recommendations.
  const [recommendationsRequest, setRecommendationsRequest] = useState<{
    projectId: string;
    item?: string;
  } | null>(null);
  const location = project ? (ui.locations[project.id] ?? locationDefault) : locationDefault;
  const workspace = projectModules.some((w) => w.id === location.workspace)
    ? location.workspace
    : 'literature';
  // The title bar's globe: the project whose literature module should open a new browser tab.
  const [browserRequest, setBrowserRequest] = useState<string | null>(null);
  const { preview, setPreview, filePreview, setFilePreview } = usePreviews(
    store,
    project?.id,
    workspace,
  );
  const view = secondary[workspace].some((v) => v.id === location.view)
    ? location.view
    : (secondary[workspace][0]?.id ?? '');
  // Back and forward walk the places the user visited: center pages and project modules.
  const place = project ? `p:${project.id}:${workspace}` : `c:${ui.page}`;
  const { trail, visit } = useTrail(store, phase, place, setUI);
  const effectiveContext: WorkContext =
    context.projectId === project?.id && context.workspace === (project ? workspace : 'projects')
      ? context
      : {
          projectId: project?.id,
          workspace: project ? workspace : 'projects',
          title: project?.name ?? t('项目管理'),
          text: project?.question,
        };
  const activeLocation = useRef({ projectId: project?.id, workspace });
  activeLocation.current = { projectId: project?.id, workspace };
  const receiveContext = useCallback((next: WorkContext) => {
    if (
      next.projectId === activeLocation.current.projectId &&
      next.workspace === activeLocation.current.workspace
    )
      setContext(next);
  }, []);
  const patchLocation = useCallback((patch: Partial<Location>) => {
    setUI((s) => {
      if (!s.projectId) return s;
      return {
        ...s,
        locations: {
          ...s.locations,
          [s.projectId]: {
            ...(s.locations[s.projectId] ?? locationDefault),
            ...patch,
            ...(patch.view !== undefined
              ? {
                  views: {
                    ...s.locations[s.projectId]?.views,
                    [patch.workspace ?? s.locations[s.projectId]?.workspace ?? 'literature']:
                      patch.view,
                  },
                }
              : {}),
          },
        },
      };
    });
  }, []);
  const openTool = useCallback(
    (tool: 'assistant' | 'notes') => setUI((s) => ({ ...s, dock: tool, dockOpen: true })),
    [],
  );
  function toggleTool(tool: 'assistant' | 'notes') {
    if (tool === 'notes' && workspace === 'notes') return;
    setUI((s) => ({ ...s, dock: tool, dockOpen: s.dock !== tool || !s.dockOpen }));
  }
  // A passage sent to the AI opens its panel; the panel itself takes the draft.
  useEffect(
    () =>
      on('capsio-assistant-ask', () => setUI((s) => ({ ...s, dock: 'assistant', dockOpen: true }))),
    [],
  );
  useAppShortcuts({
    shortcuts: data?.settings.shortcuts,
    workspace,
    activeLocation,
    setSidebarOpen,
    setDialog,
    toggleTool,
    navigate,
    openTool,
    patchLocation,
  });
  function openProject(id: string) {
    markOpened(id);
    // A project created a moment ago may not be in this render's data yet.
    const p = store.getState().data?.projects.find((p) => p.id === id);
    if (p) {
      setUI((s) => ({ ...s, projectId: id, space: p.space }));
      setSidebarExpanded(true);
    }
  }

  /** Bind a cloud project to this device; team projects go to the team space, my own stay personal. */
  async function openRemoteProject(remote: CollaborationProject, team = true) {
    const timestamp = new Date().toISOString();
    const space = team ? COLLABORATION_TEAM_ID : 'personal';
    const saved = await store.getState().update((workspaceData) => {
      if (team) ensureCollaborationTeam(workspaceData);
      const local = workspaceData.projects.find((project) => project.id === remote.id);
      if (local) {
        Object.assign(local, {
          // Read-only members get the new name from sync; writing it here would be refused.
          ...(canEditProject(local) ? { name: remote.name } : {}),
          updatedAt: remote.updatedAt ?? timestamp,
          collaborationRole: remote.role,
        });
      } else {
        workspaceData.projects.push({
          id: remote.id,
          name: remote.name,
          question: '',
          createdAt: remote.createdAt ?? timestamp,
          updatedAt: remote.updatedAt ?? timestamp,
          space,
          color: '#56746a',
          collaborationRole: remote.role,
        });
      }
    });
    if (!saved) throw new Error(store.getState().error ?? t('协作项目无法载入，请重试。'));
    markOpened(remote.id);
    setUI((current) => ({
      ...current,
      projectId: remote.id,
      space: store.getState().data?.projects.find((p) => p.id === remote.id)?.space ?? space,
      locations: {
        ...current.locations,
        [remote.id]: current.locations[remote.id] ?? locationDefault,
      },
    }));
    setSidebarExpanded(true);
  }
  function openTarget(id: string, target: SearchTarget | { source: WorkContext }) {
    markOpened(id);
    if ('source' in target) emit('capsio-open-source', target.source);
    else goToTarget(target);
  }
  // A chat moved out of the inbox offers to open its project at the assistant.
  const latestOpenTarget = useRef(openTarget);
  latestOpenTarget.current = openTarget;
  useEffect(
    () =>
      on('capsio-open-project', (detail) => {
        const projectId = detail?.projectId;
        if (projectId)
          latestOpenTarget.current(projectId, {
            projectId,
            workspace: 'literature',
            tool: 'assistant',
          });
      }),
    [],
  );
  // A notice about a finished conversation opens it: its project where the user last was, with
  // the assistant showing that conversation.
  const latestUI = useRef(ui);
  latestUI.current = ui;
  useEffect(() => {
    const open = (detail: AppEvents['capsio-open-conversation']) => {
      const projectId = detail?.projectId;
      const conversationId = detail?.conversationId;
      if (!projectId || !conversationId) return;
      if (isTauri())
        void getCurrentWindow()
          .show()
          .catch(() => {});
      const last = latestUI.current.locations[projectId]?.workspace;
      if (latestUI.current.projectId === projectId) openTool('assistant');
      else
        latestOpenTarget.current(projectId, {
          projectId,
          workspace: !last || last === 'remote' || last === 'files' ? 'literature' : last,
          tool: 'assistant',
        });
      // The project's assistant may mount a moment later; ask until it takes the conversation.
      let tries = 0;
      const select = () => {
        let accepted = false;
        emit('capsio-assistant-open-session', {
          scope: projectId,
          id: conversationId,
          accept: () => (accepted = true),
        });
        if (!accepted && ++tries < 20) setTimeout(select, 100);
      };
      setTimeout(select, 0);
    };
    return on('capsio-open-conversation', open);
  }, [openTool]);
  function returnToProjects(page?: CenterPage) {
    setUI((s) => ({ ...s, projectId: null, page: page ?? s.page }));
  }
  function navigate(id: WorkspaceId) {
    if (id === workspace) return;
    patchLocation({ workspace: id, view: location.views?.[id] ?? secondary[id][0]?.id ?? '' });
    setSidebarExpanded(true);
  }
  const openFile = useCallback((path: string | null) => {
    setUI((s) => {
      if (!s.projectId) return s;
      const previous = s.locations[s.projectId] ?? locationDefault;
      return {
        ...s,
        locations: {
          ...s.locations,
          [s.projectId]: {
            ...previous,
            view: 'files',
            views: { ...previous.views, [previous.workspace]: 'files' },
            paths: { ...previous.paths, [previous.workspace]: path },
          },
        },
      };
    });
  }, []);
  function goToTarget(target: SearchTarget) {
    setDialog(null);
    setUI((s) => ({
      ...s,
      projectId: target.projectId ?? null,
      space: data?.projects.find((p) => p.id === target.projectId)?.space ?? s.space,
      // A project result opens the project where the user left it.
      ...(target.projectId && target.workspace !== 'overview'
        ? {
            locations: {
              ...s.locations,
              [target.projectId]: {
                ...(s.locations[target.projectId] ?? locationDefault),
                workspace: target.workspace === 'projects' ? 'literature' : target.workspace,
                view: target.workspace === 'literature' ? 'local' : '',
                views: {
                  ...s.locations[target.projectId]?.views,
                  [target.workspace === 'projects' ? 'literature' : target.workspace]:
                    target.workspace === 'literature' ? 'local' : '',
                },
                paperId: target.workspace === 'literature' ? (target.resourceId ?? null) : null,
              },
            },
          }
        : {}),
      ...(target.tool ? { dock: target.tool, dockOpen: true } : {}),
    }));
    if ((target.tool === 'notes' || target.workspace === 'notes') && target.resourceId)
      setPendingNote({ scope: target.projectId ?? '__inbox__', id: target.resourceId });
  }
  useEffect(() => {
    if (!pendingNote) return;
    const frame = requestAnimationFrame(() => {
      emit('capsio-open-note', pendingNote);
      setPendingNote(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingNote, ui.projectId]);
  useNavigationEvents({
    data,
    windowMode,
    store,
    setUI,
    setPendingNote,
    setRecommendationsRequest,
  });
  function openDialog(next: AppDialog) {
    store.getState().clearMessage();
    if (isTauri() && windowMode !== 'browser') void hideBrowsers().then(() => setDialog(next));
    else setDialog(next);
    // A window asked for that never shows is reported, so silent failures reach the error list.
    if (next && next.kind in settingsSection)
      window.setTimeout(() => {
        if (!document.querySelector('dialog[open]'))
          reportError(new Error(`Dialog "${next?.kind}" did not open`), 'dialog');
      }, 1500);
  }
  const ready = phase === 'ready' && data;
  function showPage(page: CenterPage) {
    setUI((s) => ({ ...s, page }));
  }
  const signedIn = !!cloud.state?.authenticated;
  const centerTeam = data && signedIn ? classifyCloud(cloud, data.projects).team : [];
  const teamAlert = centerTeam.some(
    (entry) =>
      (!entry.local && entry.remote.role !== 'owner' && isNewCloudProject(entry.remote.id)) ||
      !!entry.sync?.conflicts.length,
  );
  // The old notes page lived inside the right-hand panel; documents are a normal module.
  const notesWorkspace = false;
  if (notesWorkspace && !notesPlacement) setNotesPlacement(true);
  const inlineDockOpen =
    ui.dockOpen && windowWidth > 900 && (!notesWorkspace || ui.dock !== 'notes');
  const maxSidebarWidth = Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, windowWidth - MIN_CENTRAL_WIDTH),
  );
  const sidebarWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(ui.sidebarWidth, maxSidebarWidth));
  const effectiveSidebarWidth = sidebarOpen ? sidebarWidth : SIDEBAR_RAIL_WIDTH;
  function handleSidebarResize(next: number) {
    if (next < SIDEBAR_COLLAPSE_THRESHOLD) {
      setSidebarOpen(false);
      return;
    }
    const clamped = Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxSidebarWidth, next));
    setSidebarOpen(true);
    setUI((s) => (s.sidebarWidth === clamped ? s : { ...s, sidebarWidth: clamped }));
  }
  const rightWidth = Math.min(
    ui.rightWidths?.[workspace] ?? ui.rightWidth,
    Math.max(MIN_DOCK_WIDTH, windowWidth - effectiveSidebarWidth - MIN_CENTRAL_WIDTH),
  );
  const maxResourceWidth = Math.max(
    180,
    Math.min(
      300,
      windowWidth - effectiveSidebarWidth - (inlineDockOpen ? rightWidth : 0) - MIN_CENTRAL_WIDTH,
    ),
  );
  const resourceWidth = Math.min(ui.leftWidth, maxResourceWidth);
  const central = (
    <main className="central-area" aria-hidden={notesWorkspace || undefined} inert={notesWorkspace}>
      {error && ready && !dialog && (
        <div className="inline-error" role="alert">
          <span>{translateError(error)}</span>
          <Button
            variant="ghost"
            iconOnly
            className="icon-button"
            aria-label={t('关闭提示')}
            onClick={() => store.getState().clearMessage()}
          >
            <X />
          </Button>
        </div>
      )}
      <div className="workspace-content" data-workspace={workspace} data-view={view}>
        <ViewTransition
          key={`${epoch}:${project?.id ?? 'launcher'}:${phase}`}
          viewKey={project ? workspace : ui.page}
          onSettled={() => {
            if (!notesWorkspace) setNotesPlacement(false);
          }}
        >
          <AppContent
            store={store}
            backend={backend}
            phase={phase}
            data={data}
            error={error}
            ui={ui}
            setUI={setUI}
            project={project}
            workspace={workspace}
            view={view}
            location={location}
            experiments={experiments}
            sidebarExpanded={sidebarExpanded}
            setSidebarExpanded={setSidebarExpanded}
            resourceWidth={resourceWidth}
            maxResourceWidth={maxResourceWidth}
            browserRequest={browserRequest}
            setBrowserRequest={setBrowserRequest}
            recommendationsRequest={recommendationsRequest}
            setRecommendationsRequest={setRecommendationsRequest}
            openProject={openProject}
            openRemoteProject={openRemoteProject}
            openDialog={openDialog}
            showPage={showPage}
            openFile={openFile}
            openTool={openTool}
            patchLocation={patchLocation}
            receiveContext={receiveContext}
          />
        </ViewTransition>
        {filePreview && project && filePreview.projectId === project.id ? (
          <FilePreview target={filePreview} onClose={() => setFilePreview(null)} />
        ) : null}
        {preview && project && preview.projectId === project.id ? (
          <WebPreview
            target={preview}
            onClose={() => setPreview(null)}
            onKeep={(url) => {
              setPreview(null);
              void openBrowserSource(project.id, url).catch((reason) =>
                store.setState({ error: translateError(String(reason)) }),
              );
            }}
          />
        ) : null}
      </div>
    </main>
  );
  const footer = (
    <SidebarFooter
      collapsed={!sidebarOpen}
      onSettings={(section: SettingsSection) =>
        openDialog({ kind: section === 'general' ? 'profile' : section })
      }
      onFeedback={() => openDialog({ kind: 'feedback' })}
    />
  );
  const moduleName = projectModules.find((item) => item.id === workspace)?.label ?? '';
  const crumbs: Crumb[] = project
    ? [{ label: project.name }, { label: t(moduleName) }]
    : [{ label: ui.page === 'team' ? t('团队项目') : t('我的项目') }];
  // A personal project shares to a team (it syncs across this account's devices
  // anyway); a team project's panel shows its members, sync and conflicts.
  const share =
    project && isTeamProject(project) ? (
      <ProjectSyncControl
        key={project.id}
        project={project}
        automatic={windowMode === 'main'}
        trigger="share"
      />
    ) : project ? (
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('共享')}
        data-tour="share"
        disabled={!ready || !canEditProject(project)}
        onClick={() => setSharing(project.id)}
      >
        <UsersRound />
      </Button>
    ) : undefined;
  // Signed out, Capsio is only the account page: at first launch and after signing out.
  // The browser preview has no accounts and stays open.
  if (
    cloudWatched &&
    isTauri() &&
    windowMode !== 'browser' &&
    cloud.state &&
    !cloud.state.authenticated
  )
    return <SignInPage />;
  return (
    <AppFrame
      rightWidth={rightWidth}
      sidebarOpen={sidebarOpen}
      sidebarWidth={sidebarWidth}
      sidebarRailWidth={SIDEBAR_RAIL_WIDTH}
      sidebarResize={
        <ResizeHandle
          value={effectiveSidebarWidth}
          min={SIDEBAR_RAIL_WIDTH}
          max={maxSidebarWidth}
          side="left"
          label={t('调整侧边栏宽度')}
          onChange={handleSidebarResize}
        />
      }
      titlebar={
        <TitleBar
          crumbs={crumbs}
          ready={!!ready}
          canBack={trail.index > 0}
          canForward={trail.index < trail.places.length - 1}
          sidebarOpen={sidebarOpen}
          searchPlaceholder={
            project ? t('在 {name} 中搜索', { name: project.name }) : t('搜索项目、论文和笔记')
          }
          share={share}
          notifications={
            ready ? (
              <Notifications
                projectId={project?.id}
                onOpenRemote={openRemoteProject}
                onOpenSource={(source) => emit('capsio-open-source', source)}
                onSyncSettings={(syncProjectId) =>
                  openDialog({
                    kind: 'collaboration',
                    ...(syncProjectId ? { projectId: syncProjectId } : {}),
                  })
                }
              />
            ) : null
          }
          dock={
            project
              ? {
                  tool: ui.dock,
                  open: ui.dockOpen,
                  notesAvailable: workspace !== 'notes',
                  keys: {
                    assistant: enabledKeys(data?.settings.shortcuts, 'app.openAssistant'),
                  },
                  onTool: toggleTool,
                }
              : undefined
          }
          onBrowser={
            project
              ? () => {
                  setBrowserRequest(project.id);
                  navigate('literature');
                }
              : undefined
          }
          onHome={() => returnToProjects()}
          onBack={() => visit(trail.index - 1)}
          onForward={() => visit(trail.index + 1)}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
          onSearch={() => openDialog({ kind: 'search' })}
        />
      }
      sidebar={
        project ? (
          <ProjectNavigation
            project={project}
            projects={data?.projects ?? []}
            module={workspace}
            ready={!!ready}
            collapsed={!sidebarOpen}
            onExpand={() => setSidebarOpen(true)}
            onModule={navigate}
            onBack={(page) => returnToProjects(page)}
            onSwitch={openProject}
            onProjectSettings={() => openDialog({ kind: 'project', project })}
            onNewProject={() => openDialog({ kind: 'project' })}
            onSlot={setResourceSlot}
            footer={footer}
          />
        ) : (
          <CenterNavigation
            page={ui.page}
            ready={!!ready}
            teamAlert={teamAlert}
            collapsed={!sidebarOpen}
            onPage={showPage}
            footer={footer}
          />
        )
      }
      dialogs={
        <AppDialogs
          dialog={dialog}
          setDialog={setDialog}
          sharing={sharing}
          setSharing={setSharing}
          backend={backend}
          data={data}
          project={project}
          sidebarOpen={sidebarOpen}
          setSidebarOpen={setSidebarOpen}
          openProject={openProject}
          goToTarget={goToTarget}
          toggleTool={toggleTool}
          openTool={openTool}
        />
      }
    >
      <SidebarSlotProvider slot={project ? resourceSlot : null}>
        {(!ready || !project) && central}
        {ready && (
          <GlobalDock
            key={epoch}
            backend={backend}
            tool={ui.dock}
            open={ui.dockOpen && !!project}
            notesWorkspace={notesPlacement && !!project}
            workspaceContent={project ? central : undefined}
            notesLayerRef={notesLayerRef}
            notesWorkspaceActive={notesWorkspace}
            context={effectiveContext}
            onNoteContext={receiveContext}
            onToolChange={openTool}
            onClose={() => {
              setUI((s) => ({ ...s, dockOpen: false }));
              document
                .getElementById(ui.dock === 'assistant' ? 'assistant-toggle' : 'notes-toggle')
                ?.focus();
            }}
            resizeHandle={
              <ResizeHandle
                value={rightWidth}
                min={MIN_DOCK_WIDTH}
                max={Math.max(
                  MIN_DOCK_WIDTH,
                  windowWidth - effectiveSidebarWidth - MIN_CENTRAL_WIDTH,
                )}
                side="right"
                label={t('调整辅助栏宽度')}
                onChange={(rightWidth) =>
                  setUI((s) => ({
                    ...s,
                    rightWidth,
                    rightWidths: { ...s.rightWidths, [workspace]: rightWidth },
                  }))
                }
              />
            }
          />
        )}
      </SidebarSlotProvider>
      {windowMode === 'main' ? <Onboarding ready={!!ready} inProject={!!project} /> : null}
    </AppFrame>
  );
}
