import type { WorkContext } from '../domain/context';
import type { AIProtocol } from '../domain/workspace';

/**
 * What one part of the page tells another that it doesn't hold a reference to, by event name,
 * with what each event carries. They travel on `window` under these names, so a listener that
 * isn't mounted when one is sent misses it.
 */
export interface AppEvents {
  // Opening places
  /** Go to what a context points at: a paper page, a document block, a file, a run. */
  'capsio-open-source': WorkContext;
  'capsio-open-project': { projectId?: string };
  /** Open the settings, at a section such as 'account', 'data' or 'about'. */
  'capsio-open-settings': string;
  'capsio-open-note': { scope?: string; id?: string };
  'capsio-open-run': { projectId: string; runId: string };
  'capsio-open-browser': { projectId: string; tabId: string };
  'capsio-open-recommendations': { projectId: string; item?: string };
  'capsio-open-conversation': { projectId?: string; conversationId?: string };
  'capsio-preview-file': { projectId: string; path: string; root?: string };
  'capsio-preview-url': { projectId: string; url: string };
  'capsio-start-tour': undefined;

  // The reader
  'capsio-pdf-page': { paperId: string; page: number };
  /** Open the in-document find bar on the active PDF reader. */
  'capsio-pdf-find': { assetId: string };
  /** The source and translation of a paper should line up again. */
  'capsio-pdf-spot': { assetId: string };
  /** Synchronized scrolling between a paper and its translation. */
  'capsio-pdf-scroll': { paperId: string; fromAssetId: string; page: number; ratio: number };
  'capsio-pdf-scroll-sync-changed': boolean;

  // The assistant
  'capsio-new-conversation': undefined;
  /** Start a question in the project's chat with this text and optional captured images. */
  'capsio-assistant-ask': {
    scope: string;
    draft: string;
    attachments?: { name: string; mimeType: string; data: string }[];
  };
  /** Append a snippet (e.g. an assistant reply) to the active paper note. */
  'capsio-append-paper-note': { projectId: string; paperId?: string; markdown: string };
  /** Show a conversation, adding the draft to it; the panel calls `accept` once it has. */
  'capsio-assistant-open-session': { scope: string; id: string; draft?: string; accept(): void };
  /** An Agent task in this project finished. */
  'capsio-agent-finished': string;
  'capsio-connection-key-changed': { provider: AIProtocol; endpoint: string };

  // Files and sync
  /** Files in this project changed on disk. */
  'capsio-project-files-changed': string;
  'capsio-collaboration-state-changed': undefined;
  'capsio-project-sync-request': { projectId: string };
}

export type AppEvent = keyof AppEvents;

/** Sends an event to every part of the page listening for it now. */
export function emit<K extends AppEvent>(
  name: K,
  ...detail: AppEvents[K] extends undefined ? [] : [AppEvents[K]]
) {
  window.dispatchEvent(new CustomEvent(name, { detail: detail[0] }));
}

/** Calls `listener` with each event's payload until the returned function is called. */
export function on<K extends AppEvent>(name: K, listener: (detail: AppEvents[K]) => void) {
  const handle = (event: Event) => listener((event as CustomEvent<AppEvents[K]>).detail);
  window.addEventListener(name, handle);
  return () => window.removeEventListener(name, handle);
}
