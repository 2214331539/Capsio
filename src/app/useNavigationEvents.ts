import type { Workspace } from '../domain/workspace';
import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { locationDefault, type UISession } from './session';
import { type AppEvents, emit, on } from '../platform/events';
import type { WorkContext } from '../domain/context';
import type { WorkspaceStore } from '../stores/workspace';
import { sameCodeRoot } from '../workspaces/experiments/catalog';
import { selectExperiment } from '../workspaces/experiments/code-context';
import { storageKeys } from '../domain/storage-keys';
import { t } from '../i18n';

/**
 * Other parts of the window ask to go somewhere: what a context points at (a paper page, a
 * document, a file, a run), a run, a browser tab, or a project's recommendations. Each moves the
 * window there; a document and a paper page are opened once the module shows.
 */
export function useNavigationEvents({
  data,
  windowMode,
  store,
  setUI,
  setPendingNote,
  setRecommendationsRequest,
}: {
  data: Workspace | null;
  windowMode: string;
  store: WorkspaceStore;
  setUI: Dispatch<SetStateAction<UISession>>;
  setPendingNote: (note: { scope: string; id: string }) => void;
  setRecommendationsRequest: (request: { projectId: string; item?: string }) => void;
}) {
  useEffect(() => {
    const open = (source: WorkContext) => {
      if (!source?.projectId || !data?.projects.some((p) => p.id === source.projectId)) return;
      const w = source.workspace === 'projects' ? 'literature' : source.workspace;
      if (w === 'experiments' && (source.experimentId || source.workspaceRoot)) {
        const target = data.experiments?.find(
          (experiment) =>
            experiment.project === source.projectId &&
            (experiment.id === source.experimentId ||
              sameCodeRoot(experiment.root, source.workspaceRoot)),
        );
        if (target && !target.archived) selectExperiment(source.projectId!, target);
        else if (source.path) {
          store.setState({ error: t('此材料的实验已移除或归档，请先恢复实验登记。') });
          return;
        }
      }
      const run =
        w === 'experiments' && !source.path
          ? data.runs.find(
              (item) => item.project === source.projectId && item.id === source.resourceId,
            )
          : undefined;
      setUI((s) => ({
        ...s,
        projectId: source.projectId!,
        space: data.projects.find((p) => p.id === source.projectId)?.space ?? s.space,
        locations: {
          ...s.locations,
          [source.projectId!]: {
            ...(s.locations[source.projectId!] ?? locationDefault),
            workspace: w,
            view: run ? 'runs' : w === 'literature' ? 'local' : w === 'notes' ? '' : 'files',
            views: {
              ...s.locations[source.projectId!]?.views,
              [w]: run ? 'runs' : w === 'literature' ? 'local' : w === 'notes' ? '' : 'files',
            },
            ...(run ? { runId: run.id } : {}),
            paperId: w === 'literature' ? (source.resourceId ?? null) : null,
            paths: run
              ? (s.locations[source.projectId!]?.paths ?? {})
              : {
                  ...(s.locations[source.projectId!]?.paths ?? {}),
                  // A document is opened by its page id.
                  [w]: w === 'notes' ? (source.resourceId ?? null) : (source.path ?? null),
                },
          },
        },
      }));
      if (w === 'notes' && source.resourceId)
        setPendingNote({ scope: source.projectId, id: source.resourceId });
      const { page, resourceId } = source;
      if (page && resourceId) {
        const paper = data.papers.find((p) => p.id === resourceId);
        if (typeof paper?.assetId === 'string' || w === 'literature')
          try {
            localStorage.setItem(
              storageKeys.readerPage(String(paper?.assetId ?? resourceId)),
              String(page),
            );
            requestAnimationFrame(() => emit('capsio-pdf-page', { paperId: resourceId, page }));
          } catch {
            /* Optional reading position. */
          }
      }
    };
    const openRun = (detail: AppEvents['capsio-open-run']) => {
      const target = data?.projects.find((p) => p.id === detail?.projectId);
      if (!target || typeof detail?.runId !== 'string') return;
      setUI((s) => ({
        ...s,
        projectId: target.id,
        space: target.space,
        locations: {
          ...s.locations,
          [target.id]: {
            ...(s.locations[target.id] ?? locationDefault),
            workspace: 'experiments',
            view: 'runs',
            runId: detail.runId,
          },
        },
      }));
    };
    const openBrowser = (detail: AppEvents['capsio-open-browser']) => {
      const target = data?.projects.find((p) => p.id === detail?.projectId);
      if (!target || typeof detail?.tabId !== 'string') return;
      setUI((s) => ({
        ...s,
        projectId: target.id,
        space: target.space,
        locations: {
          ...s.locations,
          [target.id]: {
            ...(s.locations[target.id] ?? locationDefault),
            workspace: 'literature',
            view: 'local',
            browserId: detail.tabId,
          },
        },
      }));
    };
    // A brief's notice shows that project's recommendations, in its literature module.
    const openRecommended = (detail: AppEvents['capsio-open-recommendations']) => {
      const target = data?.projects.find((p) => p.id === detail?.projectId);
      if (!target) return;
      setUI((s) => ({
        ...s,
        projectId: target.id,
        space: target.space,
        locations: {
          ...s.locations,
          [target.id]: {
            ...(s.locations[target.id] ?? locationDefault),
            workspace: 'literature',
            view: 'local',
          },
        },
      }));
      setRecommendationsRequest({ projectId: target.id, item: detail.item });
    };
    const stops = [
      on('capsio-open-source', open),
      on('capsio-open-browser', openBrowser),
      on('capsio-open-recommendations', openRecommended),
      on('capsio-open-run', openRun),
    ];
    return () => stops.forEach((stop) => stop());
  }, [data, windowMode]);
}
