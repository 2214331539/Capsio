import { lazy, Suspense, type Dispatch, type SetStateAction } from 'react';
import { BrandMark } from '../components/layout/BrandMark';
import { ResizeHandle } from '../components/layout/ResizeHandle';
import { Button } from '../components/primitives';
import { t, translateError } from '../i18n';
import type { WorkContext, WorkspaceId } from '../domain/context';
import type { Project, Workspace } from '../domain/workspace';
import type { CollaborationProject } from '../platform/collaboration';
import type { ResearchBackend } from '../platform/research';
import type { Execution } from '../stores/executions';
import type { WorkspaceStore } from '../stores/workspace';
import { ProjectLibrary } from '../features/projects/ProjectLibrary';
import { TeamProjects } from '../features/projects/TeamProjects';
import type { CenterPage } from '../features/projects/model';
import { locationDefault, type Location, type UISession } from './session';
import type { AppDialog } from './AppDialogs';

const DocsWorkspace = lazy(() =>
  import('../features/docs/DocsWorkspace').then((m) => ({ default: m.DocsWorkspace })),
);
const ExperimentWorkspace = lazy(() =>
  import('../features/experiments/ExperimentWorkspace').then((m) => ({
    default: m.ExperimentWorkspace,
  })),
);
const LocalLiterature = lazy(() =>
  import('../features/literature/LocalLiterature').then((m) => ({ default: m.LocalLiterature })),
);
const RemoteWorkspace = lazy(() =>
  import('../features/remote/RemoteWorkspace').then((m) => ({ default: m.RemoteWorkspace })),
);
const WritingWorkspace = lazy(() =>
  import('../features/writing/WritingWorkspace').then((m) => ({ default: m.WritingWorkspace })),
);

function WorkspaceLoadingFallback() {
  return (
    <div className="empty-state full">
      <p>{t('正在打开工作区…')}</p>
    </div>
  );
}

export function AppContent({
  store,
  backend,
  phase,
  data,
  error,
  ui,
  setUI,
  project,
  workspace,
  view,
  location,
  experiments,
  sidebarExpanded,
  setSidebarExpanded,
  resourceWidth,
  maxResourceWidth,
  browserRequest,
  setBrowserRequest,
  recommendationsRequest,
  setRecommendationsRequest,
  openProject,
  openRemoteProject,
  openDialog,
  showPage,
  openFile,
  openTool,
  patchLocation,
  receiveContext,
}: {
  store: WorkspaceStore;
  backend: ResearchBackend;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  data: Workspace | null;
  error: string | null;
  ui: UISession;
  setUI: Dispatch<SetStateAction<UISession>>;
  project: Project | undefined;
  workspace: WorkspaceId;
  view: string;
  location: Location;
  experiments: { runs: Execution[]; error: string };
  sidebarExpanded: boolean;
  setSidebarExpanded: Dispatch<SetStateAction<boolean>>;
  resourceWidth: number;
  maxResourceWidth: number;
  browserRequest: string | null;
  setBrowserRequest: Dispatch<SetStateAction<string | null>>;
  recommendationsRequest: { projectId: string; item?: string } | null;
  setRecommendationsRequest: Dispatch<SetStateAction<{ projectId: string; item?: string } | null>>;
  openProject(id: string): void;
  openRemoteProject(remote: CollaborationProject, team?: boolean): Promise<void>;
  openDialog(next: AppDialog): void;
  showPage(page: CenterPage): void;
  openFile(path: string | null): void;
  openTool(tool: 'assistant' | 'notes'): void;
  patchLocation(patch: Partial<Location>): void;
  receiveContext(next: WorkContext): void;
}) {
  if (!(phase === 'ready' && data)) {
    return (
      <div className="empty-state full">
        <BrandMark />
        {phase === 'error' ? (
          <>
            <h2>{t('工作区未能载入')}</h2>
            <p role="alert">{translateError(error)}</p>
            <Button onClick={() => void store.getState().load()}>{t('重新载入')}</Button>
            <Button onClick={() => openDialog({ kind: 'data' })}>{t('数据与备份')}</Button>
          </>
        ) : (
          <p>{t('正在打开工作区…')}</p>
        )}
      </div>
    );
  }
  if (!project) {
    return ui.page === 'mine' ? (
      <ProjectLibrary
        onOpen={openProject}
        onNew={() => openDialog({ kind: 'project' })}
        onEdit={(p) => openDialog({ kind: 'project', project: p })}
        onShared={() => showPage('team')}
      />
    ) : (
      <TeamProjects
        onOpenRemote={openRemoteProject}
        onNewTeamProject={() => openDialog({ kind: 'project', mode: 'team' })}
        onCollaborationSettings={() => openDialog({ kind: 'collaboration' })}
      />
    );
  }
  if (workspace === 'literature') {
    return (
      <Suspense fallback={<WorkspaceLoadingFallback />}>
        <LocalLiterature
          key={project.id}
          project={project}
          backend={backend}
          requestedPaper={location.paperId}
          requestedBrowser={location.browserId}
          requestedNewBrowser={browserRequest === project.id}
          onNewBrowserHandled={() => setBrowserRequest(null)}
          requestedRecommendations={recommendationsRequest?.projectId === project.id}
          recommendationFocus={
            recommendationsRequest?.projectId === project.id
              ? recommendationsRequest.item
              : undefined
          }
          onRecommendationsHandled={() => setRecommendationsRequest(null)}
          width={resourceWidth}
          resize={
            <ResizeHandle
              value={resourceWidth}
              min={180}
              max={maxResourceWidth}
              side="left"
              label={t('调整资源宽度')}
              onChange={(leftWidth) => setUI((s) => ({ ...s, leftWidth }))}
            />
          }
          onContext={receiveContext}
        />
      </Suspense>
    );
  }
  if (workspace === 'notes') {
    return (
      <Suspense fallback={<WorkspaceLoadingFallback />}>
        <DocsWorkspace
          key={project.id}
          project={project}
          backend={backend}
          activePage={location.paths?.notes}
          onOpenPage={openFile}
          onContext={receiveContext}
          onTool={openTool}
        />
      </Suspense>
    );
  }
  if (workspace === 'experiments') {
    return (
      <Suspense fallback={<WorkspaceLoadingFallback />}>
        <ExperimentWorkspace
          key={project.id}
          project={project}
          backend={backend}
          executions={experiments.runs}
          runtimeError={experiments.error}
          view={view}
          onView={(nextView) => patchLocation({ view: nextView })}
          activePath={location.paths?.experiments}
          onOpen={openFile}
          selectedRunId={location.runId}
          onSelect={(runId) => patchLocation({ runId })}
          onContext={receiveContext}
          sidebarOpen={sidebarExpanded}
          onProjectRun={(projectId, runId) =>
            setUI((s) => ({
              ...s,
              projectId,
              space: data.projects.find((p) => p.id === projectId)?.space ?? s.space,
              locations: {
                ...s.locations,
                [projectId]: {
                  ...(s.locations[projectId] ?? locationDefault),
                  workspace: 'experiments',
                  view: 'runs',
                  runId,
                },
              },
            }))
          }
          onSidebarToggle={() => setSidebarExpanded((v) => !v)}
          width={resourceWidth}
          resize={
            <ResizeHandle
              value={resourceWidth}
              min={180}
              max={maxResourceWidth}
              side="left"
              label={t('调整资源宽度')}
              onChange={(leftWidth) => setUI((s) => ({ ...s, leftWidth }))}
            />
          }
        />
      </Suspense>
    );
  }
  if (workspace === 'remote') {
    return (
      <Suspense fallback={<WorkspaceLoadingFallback />}>
        <RemoteWorkspace key={project.id} project={project} onContext={receiveContext} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<WorkspaceLoadingFallback />}>
      <WritingWorkspace
        key={project.id}
        project={project}
        backend={backend}
        view={view}
        onView={(next) => patchLocation({ view: next })}
        activePath={location.paths?.writing}
        onOpen={openFile}
        onContext={receiveContext}
      />
    </Suspense>
  );
}
