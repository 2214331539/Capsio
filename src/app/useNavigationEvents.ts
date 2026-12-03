import type { Workspace } from '../domain/workspace';
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { locationDefault, type UISession } from './session';
import { type AppEvents, emit, on } from '../platform/events';
import type { WorkContext } from '../domain/context';
import type { WorkspaceStore } from '../stores/workspace';
import { sameCodeRoot } from '../domain/experiments';
import { selectExperiment } from '../stores/code-context';
import { storageKeys } from '../domain/storage-keys';
import { writeStorage } from '../platform/storage';
import { onConnectorPaperImported } from '../platform/library';
import { toast } from '../components/feedback';
import { t } from '../i18n';

/**
 * Other parts of the window ask to go somewhere: what a context points at (a paper page, a
 * document, a file, a run), a run, a browser tab, or a project's recommendations. Each moves the
 * window there; a document and a paper page are opened once the module shows.
 */
export function useNavigationEvents({
  data,
  store,
  setUI,
  setPendingNote,
  setRecommendationsRequest,
}: {
  data: Workspace | null;
  windowMode?: string;
  store: WorkspaceStore;
  setUI: Dispatch<SetStateAction<UISession>>;
  setPendingNote: (note: { scope: string; id: string }) => void;
  setRecommendationsRequest: (request: { projectId: string; item?: string }) => void;
}) {
  const latest = useRef({ data, store, setUI, setPendingNote, setRecommendationsRequest });
  latest.current = { data, store, setUI, setPendingNote, setRecommendationsRequest };
  useEffect(() => {
    const open = (source: WorkContext) => {
      const {
        data: currentData,
        store: currentStore,
        setUI: updateUI,
        setPendingNote: markPendingNote,
      } = latest.current;
      if (!source?.projectId || !currentData?.projects.some((p) => p.id === source.projectId))
        return;
      const w = source.workspace === 'projects' ? 'literature' : source.workspace;
      if (w === 'experiments' && (source.experimentId || source.workspaceRoot)) {
        const target = currentData.experiments?.find(
          (experiment) =>
            experiment.project === source.projectId &&
            (experiment.id === source.experimentId ||
              sameCodeRoot(experiment.root, source.workspaceRoot)),
        );
        if (target && !target.archived) selectExperiment(source.projectId!, target);
        else if (source.path) {
          currentStore.setState({ error: t('此材料的实验已移除或归档，请先恢复实验登记。') });
          return;
        }
      }
      const run =
        w === 'experiments' && !source.path
          ? currentData.runs.find(
              (item) => item.project === source.projectId && item.id === source.resourceId,
            )
          : undefined;
      updateUI((s) => ({
        ...s,
        projectId: source.projectId!,
        space: currentData.projects.find((p) => p.id === source.projectId)?.space ?? s.space,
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
        markPendingNote({ scope: source.projectId, id: source.resourceId });
      const { page, resourceId } = source;
      if (page && resourceId) {
        const paper = currentData.papers.find((p) => p.id === resourceId);
        if (typeof paper?.assetId === 'string' || w === 'literature') {
          writeStorage(storageKeys.readerPage(String(paper?.assetId ?? resourceId)), String(page));
          requestAnimationFrame(() => emit('capsio-pdf-page', { paperId: resourceId, page }));
        }
      }
    };
    const openRun = (detail: AppEvents['capsio-open-run']) => {
      const { data: currentData, setUI: updateUI } = latest.current;
      const target = currentData?.projects.find((p) => p.id === detail?.projectId);
      if (!target || typeof detail?.runId !== 'string') return;
      updateUI((s) => ({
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
      const { data: currentData, setUI: updateUI } = latest.current;
      const target = currentData?.projects.find((p) => p.id === detail?.projectId);
      if (!target || typeof detail?.tabId !== 'string') return;
      updateUI((s) => ({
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
      const {
        data: currentData,
        setUI: updateUI,
        setRecommendationsRequest: requestRecommendations,
      } = latest.current;
      const target = currentData?.projects.find((p) => p.id === detail?.projectId);
      if (!target) return;
      updateUI((s) => ({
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
      requestRecommendations({ projectId: target.id, item: detail.item });
    };
    const stops = [
      on('capsio-open-source', open),
      on('capsio-open-browser', openBrowser),
      on('capsio-open-recommendations', openRecommended),
      on('capsio-open-run', openRun),
    ];
    let connectorUnlisten: (() => void) | null = null;
    let active = true;
    void onConnectorPaperImported((payload) => {
      open({
        projectId: payload.projectId,
        workspace: 'literature',
        title: payload.filename || t('文献'),
        resourceId: payload.paperId,
      });
      toast(
        payload.duplicate
          ? t('文献已在库中，已为你打开：{name}', { name: payload.filename || '' })
          : t('已从浏览器导入论文：{name}', { name: payload.filename || '' }),
      );
    })
      .then((stop) => {
        if (active) connectorUnlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      active = false;
      connectorUnlisten?.();
      stops.forEach((stop) => stop());
    };
  }, []);
}
