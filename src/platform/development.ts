import { invoke, isTauri } from '@tauri-apps/api/core';

/** Terminals, Python environments and the trust each experiment folder needs to run them. */
export type Interpreter = { executable: string; version: string; prefix: string; manager: string };
export type TerminalInfo = {
  id: string;
  project: string;
  experimentId: string;
  root: string;
  name: string;
  profile: string;
  environment: Interpreter | null;
  status: string;
  exitCode: number | null;
};
export type EnvironmentTask = {
  id: string;
  project: string;
  experimentId: string;
  root: string;
  kind: string;
  command: string[];
  prefix: string;
  status: string;
  exitCode: number | null;
  error: string | null;
  environment: Interpreter | null;
  startedAt: number;
};
export const developmentApi = {
  available: () => isTauri(),
  snapshot: () =>
    invoke<{ terminals: TerminalInfo[]; tasks: EnvironmentTask[]; platform?: string }>(
      'development_snapshot',
    ),
  trust: (projectId: string, experimentId: string, allow?: boolean) =>
    invoke<boolean>('experiment_trust', { projectId, experimentId, allow }),
  terminal: <T>(projectId: string, request: object) =>
    invoke<T>('terminal_command', { projectId, request }),
  python: <T>(projectId: string, experimentId: string, request: object) =>
    invoke<T>('python_command', { projectId, experimentId, request }),
};
