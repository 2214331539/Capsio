import type { Dispatch, SetStateAction } from 'react';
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
import { DocsWorkspace } from '../features/docs/DocsWorkspace';
import { ExperimentWorkspace } from '../features/experiments/ExperimentWorkspace';
import { LocalLiterature } from '../features/literature/LocalLiterature';
import { ProjectLibrary } from '../features/projects/ProjectLibrary';
import { TeamProjects } from '../features/projects/TeamProjects';
import type { CenterPage } from '../features/projects/model';
import { RemoteWorkspace } from '../features/remote/RemoteWorkspace';
import { WritingWorkspace } from '../features/writing/WritingWorkspace';
import { locationDefault, type Location, type UISession } from './session';
import type { AppDialog } from './AppDialogs';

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
          recommendationsRequest?.projectId === project.id ? recommendationsRequest.item : undefined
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
    );
  }
  if (workspace === 'notes') {
    return (
      <DocsWorkspace
        key={project.id}
        project={project}
        backend={backend}
        activePage={location.paths?.notes}
        onOpenPage={openFile}
        onContext={receiveContext}
        onTool={openTool}
      />
    );
  }
  if (workspace === 'experiments') {
    return (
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
    );
  }
  if (workspace === 'remote') {
    return <RemoteWorkspace key={project.id} project={project} onContext={receiveContext} />;
  }
  return (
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
  );
}
