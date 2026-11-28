import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/** How the paper service reads a requested PDF and hands back what it found. */
export interface PaperBridge<Result> {
  source(id: string): Promise<ArrayBuffer>;
  complete(id: string, result: Result | null, error: string | null): Promise<void>;
}

/** What answers the agent's requests for paper text in this window. */
export interface PaperWorker<Job> {
  enqueue(job: Job): void;
  cancel(id: string): void;
  dispose(): void;
}

/**
 * On the desktop, registers this window as the one that reads papers for the agent: `start` gets
 * the bridge to Rust and returns the worker that requests go to. Returns the way to stop.
 */
export function servePaperRequests<Job extends { id: string }, Result>(
  start: (bridge: PaperBridge<Result>) => PaperWorker<Job>,
  onError: (error: unknown) => void,
) {
  if (!isTauri()) return () => {};
  const service = start({
    source: (requestId) => invoke('agent_paper_source', { requestId }),
    complete: (requestId, result, error) =>
      invoke('agent_paper_complete', { requestId, result, error }),
  });
  let disposed = false;
  const registration = listen<Job | { id: string; cancel: true }>(
    'agent-paper-request',
    (event) => {
      if ('cancel' in event.payload) service.cancel(event.payload.id);
      else service.enqueue(event.payload);
    },
  ).then(async (unlisten) => {
    if (disposed) {
      unlisten();
      return null;
    }
    try {
      const serviceId = await invoke<string>('agent_paper_ready');
      return { unlisten, serviceId };
    } catch (error) {
      unlisten();
      throw error;
    }
  });
  void registration.catch(onError);
  return () => {
    disposed = true;
    service.dispose();
    void registration
      .then(async (registered) => {
        if (!registered) return;
        registered.unlisten();
        await invoke('agent_paper_stop', { serviceId: registered.serviceId });
      })
      .catch(onError);
  };
}
