import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { FileBackend } from './research';
import { requestProjectSync } from './collaboration';

export type LibraryPaper = { id: string; path: string; notePath: string; fingerprint: string };
export type LibraryEntry = {
  path: string;
  name: string;
  directory: boolean;
  pdf: boolean;
  note: boolean;
  size: number;
  paperId: string | null;
};
export type LibraryScan = {
  root: string | null;
  entries: LibraryEntry[];
  papers: LibraryPaper[];
  warnings: string[];
};
export type LibraryOperation =
  | { op: 'scan' | 'detach' }
  | { op: 'pruneMissing'; id: string }
  | { op: 'mkdir' | 'open' | 'delete'; path: string }
  | { op: 'transfer'; path: string; destination: string; copy: boolean }
  | { op: 'relink'; id: string; path: string };
export type LibraryNote = { content: string; revision: string | null };
/** What a paper is, as a reference manager knows it. */
export type PaperReference = {
  kind?: string;
  key?: string;
  title?: string;
  authors?: string[];
  year?: string;
  venue?: string;
  doi?: string;
  url?: string;
  abstract?: string;
  tags?: string[];
  fields?: Record<string, string>;
};
/** A highlight, underline or note on a page; rects are PDF points, origin bottom left. */
/** Where a highlight is by its words (reader/text-anchor.ts), so a paper and its translation
 *  mark the same sentences rather than the same place. */
export type TextAnchor = {
  /** The version it was made on. */
  from: 'original' | 'translation';
  /** Its paragraph's box, in PDF points. */
  box: [number, number, number, number];
  /** The first and last sentence it covers, from 0. */
  sentences: [number, number];
  /** How many sentences the paragraph has. */
  count: number;
  /** Where it starts and ends in the paragraph, as shares of its length. */
  share: [number, number];
};
export type PaperAnnotation = {
  id: string;
  kind: 'highlight' | 'underline' | 'note';
  page: number;
  rects: [number, number, number, number][];
  text: string;
  comment: string;
  color: string;
  createdAt?: string;
  anchor?: TextAnchor;
};
/** `.scientify/papers/<fingerprint>.json`: synced with the PDF wherever it moves. */
export type PaperRecord = {
  version?: number;
  reference?: PaperReference;
  annotations?: PaperAnnotation[];
};
export type LibraryFile = { path: string; content: string; version: string };
export type ImportedSourcePaper = {
  paperId: string;
  path: string;
  filename: string;
  title: string;
  duplicate: boolean;
};
export interface LibraryBackend {
  choose(projectId: string): Promise<LibraryScan | null>;
  ensureManaged?(projectId: string): Promise<LibraryScan>;
  importSource?(projectId: string, folder: string, input: string): Promise<ImportedSourcePaper>;
  command(projectId: string, operation: LibraryOperation): Promise<LibraryScan>;
  open(projectId: string, path: string): Promise<LibraryPaper>;
  pdf(projectId: string, id: string): Promise<Uint8Array>;
  readFile?(projectId: string, path: string): Promise<LibraryFile>;
  note(projectId: string, id: string): Promise<LibraryNote>;
  saveNote(
    projectId: string,
    id: string,
    content: string,
    revision: string | null,
    copy?: string,
  ): Promise<LibraryNote>;
  external(projectId: string, path: string, open: boolean): Promise<void>;
  importFile(projectId: string, folder: string, file: File): Promise<LibraryScan>;
  changed(callback: (projectId: string, error?: string) => void): Promise<() => void>;
  /** References of the library's papers, by PDF fingerprint. */
  references?(projectId: string): Promise<Record<string, PaperReference>>;
  record?(projectId: string, id: string): Promise<PaperRecord | null>;
  saveRecord?(projectId: string, id: string, record: PaperRecord): Promise<PaperRecord>;
}
export function localCommand<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) return Promise.reject(new Error('请在桌面应用中使用本地文献目录和内嵌浏览器。'));
  return invoke<T>(name, args);
}

export const nativeLibrary: LibraryBackend = {
  choose: (projectId) => localCommand('library_choose', { projectId }),
  ensureManaged: (projectId) => localCommand('library_ensure_managed', { projectId }),
  importSource: (projectId, folder, input) =>
    localCommand('library_import_source', { projectId, folder, input }),
  command: (projectId, operation) => localCommand('library_command', { projectId, operation }),
  open: (projectId, path) => localCommand('library_open', { projectId, path }),
  pdf: async (projectId, id) =>
    new Uint8Array(await localCommand<ArrayBuffer>('library_pdf', { projectId, id })),
  readFile: (projectId, path) => localCommand('library_read_file', { projectId, path }),
  note: (projectId, id) =>
    localCommand('library_note', { projectId, id, content: null, revision: null, copy: null }),
  saveNote: (projectId, id, content, revision, copy) =>
    localCommand('library_note', { projectId, id, content, revision, copy: copy ?? null }),
  external: (projectId, path, open) => localCommand('library_external', { projectId, path, open }),
  importFile: async (projectId, folder, file) => {
    if (file.size > 150 * 1024 * 1024) throw new Error('文件名无效或文件超过 150 MiB。');
    if (!isTauri()) throw new Error('请在桌面应用中使用本地文献目录和内嵌浏览器。');
    const metadata = JSON.stringify({ projectId, folder, name: file.name }).replace(
      /[\u007f-\uffff]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    return invoke('library_import_bytes', await file.arrayBuffer(), {
      headers: { 'x-capsio-file': metadata },
    });
  },
  references: (projectId) => localCommand('library_references', { projectId }),
  record: (projectId, id) => localCommand('library_record', { projectId, id, record: null }),
  saveRecord: (projectId, id, record) => localCommand('library_record', { projectId, id, record }),
  changed: (callback) =>
    isTauri()
      ? listen<{ projectId: string; error?: string }>('library-changed', (event) =>
          callback(event.payload.projectId, event.payload.error),
        )
      : Promise.resolve(() => {}),
};

export type ConnectorImportedPaper = {
  projectId: string;
  paperId: string;
  path?: string;
  filename?: string;
  duplicate?: boolean;
};

/** Listens for papers pushed in by the local Capsio browser extension bridge. */
export function onConnectorPaperImported(
  callback: (paper: ConnectorImportedPaper) => void,
): Promise<() => void> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<ConnectorImportedPaper>('connector-paper-imported', (event) => {
    if (event.payload?.projectId && event.payload?.paperId) callback(event.payload);
  });
}

const adapters = new WeakMap<LibraryBackend, FileBackend>();
/** Reuse the proven file buffer/conflict runtime for adjacent paper notes. */
export function noteFiles(library: LibraryBackend): FileBackend {
  let adapter = adapters.get(library);
  if (adapter) return adapter;
  adapter = {
    readFile: async (project, id) => {
      const note = await library.note(project, id);
      return { path: id, content: note.content, version: note.revision ?? 'missing' };
    },
    writeFile: async (project, id, content, revision) => {
      const note = await library.saveNote(
        project,
        id,
        content,
        revision === 'missing' ? null : revision,
      );
      requestProjectSync(project);
      return { path: id, content: note.content, version: note.revision ?? 'missing' };
    },
  };
  adapters.set(library, adapter);
  return adapter;
}
