import { invoke, isTauri } from '@tauri-apps/api/core';
import type { Interpreter } from './development';
import type { FileContent, ResearchFile } from './research';

/** Runs of an experiment: starting and stopping them, their logs and the files they wrote. */
export type RunConfiguration = {
  id: string;
  name: string;
  executable: string;
  args: string[];
  cwd: string;
};
export type Execution = {
  id: string;
  project: string;
  experimentId?: string | null;
  environment?: Interpreter | null;
  name: string;
  status: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  configuration: RunConfiguration;
  directory: string;
  executable: string;
  platform: string;
  gitCommit: string | null;
  gitChanges: string[];
  error: string | null;
  permission?: string;
  workspaceRoot?: string;
  branch?: string | null;
  source?: {
    conversationId: string;
    threadId: string;
    turnId: string;
    callId: string;
    workspaceRoot: string;
  } | null;
};
export const experimentApi = {
  available: () => isTauri(),
  list: () => invoke<Execution[]>('experiment_list'),
  start: (projectId: string, configuration: RunConfiguration, workspaceRoot?: string) =>
    invoke<Execution>('experiment_start', { projectId, configuration, workspaceRoot }),
  stop: (runId: string) => invoke<void>('experiment_stop', { runId }),
  log: (runId: string) => invoke<string>('experiment_log', { runId }),
  artifacts: (runId: string) => invoke<ResearchFile[]>('experiment_artifacts', { runId }),
  artifact: (runId: string, path: string) =>
    invoke<FileContent>('experiment_read_artifact', { runId, path }),
  diff: (projectId: string, path: string) =>
    invoke<string>('research_git_diff', { projectId, path }),
};

/** Experiment folders: an existing one, a new empty one, or a clone. */
export const experimentCatalog = {
  available: () => isTauri(),
  /** A clone goes into `directory` (a parent folder) or, without one, the app's data folder. */
  prepare: (
    projectId: string,
    source: 'existing' | 'empty' | 'clone',
    directory?: string,
    url?: string,
  ) =>
    invoke<{ id: string; root: string; source: 'existing' | 'empty' }>('experiment_prepare', {
      projectId,
      source,
      directory,
      url,
    }),
};
