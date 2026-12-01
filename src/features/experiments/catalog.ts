import type { Experiment } from '../../domain/workspace';
import type { WorkspaceStore } from '../../stores/workspace';
import { experimentCatalog } from '../../platform/experiments';

export { experimentCatalog } from '../../platform/experiments';
export { experimentsFor, sameCodeRoot } from '../../domain/experiments';
export async function registerExperiment(
  store: WorkspaceStore,
  project: string,
  name: string,
  purpose: string,
  source: 'existing' | 'empty' | 'clone',
  directory?: string,
  url?: string,
): Promise<Experiment> {
  const prepared = await experimentCatalog.prepare(project, source, directory, url);
  const now = new Date().toISOString();
  const experiment: Experiment = {
    ...prepared,
    project,
    name: name.trim(),
    purpose: purpose.trim(),
    createdAt: now,
    updatedAt: now,
    runConfigurations: [],
  };
  if (
    !(await store.getState().update((data) => {
      if (!data.projects.some((p) => p.id === project)) throw new Error('项目不存在。');
      (data.experiments ??= []).push(experiment);
    }))
  )
    throw new Error(store.getState().error ?? '实验保存失败。');
  return experiment;
}
