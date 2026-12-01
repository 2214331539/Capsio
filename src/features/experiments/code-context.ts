import { createStore } from 'zustand/vanilla';
import { listen } from '../../platform/native';
import { useStore } from 'zustand';
import { useCallback, useEffect, useState } from 'react';
import { gitApi, type GitSnapshot } from '../../platform/git';
import type { Project, Experiment } from '../../domain/workspace';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import { on } from '../../platform/events';
import { readStorageJson, writeStorageJson } from '../../platform/storage';
// Selection is navigation state. Persisted native conversations own their original cwd.
function rememberedRoots(key: string = storageKeys.codeWorktrees): Record<string, string> {
  const value = readStorageJson<unknown>(key, {});
  if (value && typeof value === 'object' && !Array.isArray(value))
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  return {};
}
export const codeContext = createStore<{
  roots: Record<string, string>;
  experiments: Record<string, string>;
}>(() => ({
  roots: rememberedRoots(),
  experiments: rememberedRoots(storageKeys.codeExperiments),
}));
codeContext.subscribe((state) => {
  writeStorageJson(storageKeys.codeWorktrees, state.roots);
  writeStorageJson(storageKeys.codeExperiments, state.experiments);
});
export function selectCodeRoot(project: string, root: string) {
  codeContext.setState((state) => ({ roots: { ...state.roots, [project]: root } }));
}
export function clearCodeRoot(project: string) {
  codeContext.setState((state) => ({
    roots: Object.fromEntries(Object.entries(state.roots).filter(([id]) => id !== project)),
  }));
}
export function selectExperiment(project: string, experiment: Experiment) {
  codeContext.setState((state) => ({
    experiments: { ...state.experiments, [project]: experiment.id },
    roots: experiment.root
      ? { ...state.roots, [project]: experiment.root }
      : Object.fromEntries(Object.entries(state.roots).filter(([id]) => id !== project)),
  }));
}
export function useCodeWorkspace(project: Project, experiment?: Experiment) {
  const selected = useStore(codeContext, (state) => state.experiments[project.id]);
  const remembered = useStore(codeContext, (state) => state.roots[project.id]);
  const root =
    experiment && selected && selected !== experiment.id
      ? experiment.root || undefined
      : experiment?.root || remembered;
  const key = JSON.stringify([project.id, project.path ?? '', project.repo ?? '', root ?? '']);
  const [loaded, setLoaded] = useState<{ key: string; snapshot: GitSnapshot } | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((r) => r + 1), []);
  useEffect(() => {
    if (!gitApi.available()) return;
    let alive = true;
    let stop: (() => void) | undefined;
    void listen<{ projectId: string }>('code-git-event', ({ payload }) => {
      if (payload.projectId === project.id) refresh();
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => {});
    const stopFiles = on('capsio-project-files-changed', (projectId) => {
      if (projectId === project.id) refresh();
    });
    window.addEventListener('focus', refresh);
    return () => {
      alive = false;
      stop?.();
      stopFiles();
      window.removeEventListener('focus', refresh);
    };
  }, [project.id, refresh]);
  const experimentId = experiment?.id;
  useEffect(() => {
    if (!gitApi.available()) return;
    let alive = true;
    setLoading(true);
    setError('');
    void gitApi
      .inspect(project.id, root)
      .then((value) => {
        if (!alive) return;
        setLoaded({ key, snapshot: value });
        setError(value.error ?? '');
        if (root !== value.root) selectCodeRoot(project.id, value.root);
        if (experimentId && selected !== experimentId)
          codeContext.setState((state) => ({
            experiments: { ...state.experiments, [project.id]: experimentId },
          }));
      })
      .catch((e) => {
        if (alive) {
          setLoaded(null);
          setError(errorMessage(e));
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [project.id, project.path, project.repo, root, revision, key, experimentId, selected]);
  const snapshot = loaded?.key === key && loaded.snapshot.root === root ? loaded.snapshot : null;
  return { root, snapshot, ready: !gitApi.available() || !!snapshot, error, loading, refresh };
}
