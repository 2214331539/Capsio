import {
  getFileSession,
  getFileRuntime,
  hasPendingFileOperations,
  hasUnsavedFileChanges,
  type FileSession,
} from '../../editor/sessions';
import { nativeLibrary, noteFiles, type LibraryBackend } from '../../platform/library';
import { readStorageJson, writeStorageJson } from '../../platform/storage';
import { storageKeys } from '../../domain/storage-keys';
import { isTranslationTab, translationTab } from '../translation';

export type LocalTab = {
  id: string;
  kind: 'pdf' | 'text' | 'web' | 'recommendations';
  title: string;
  paperId?: string;
  path?: string;
  url?: string;
};
export type LocalSession = {
  root: string | null;
  tabs: LocalTab[];
  active: string | null;
  notes: string[];
  activeNote: string | null;
  showNotes: boolean;
  noteWidth: number;
};
export const emptyLocalSession = (): LocalSession => ({
  root: null,
  tabs: [],
  active: null,
  notes: [],
  activeNote: null,
  showNotes: false,
  noteWidth: 340,
});
const liveSessions = new Map<string, LocalSession>();
export function saveLocalSession(project: string, session: LocalSession) {
  liveSessions.set(project, session);
  writeStorageJson(storageKeys.library(project), session);
}
export function readLocalSession(project: string): LocalSession {
  const live = liveSessions.get(project);
  if (live) return live;
  const s = readStorageJson<Partial<LocalSession> | null>(storageKeys.library(project), null);
  if (s && Array.isArray(s.tabs) && Array.isArray(s.notes))
    return {
      ...emptyLocalSession(),
      ...s,
      tabs: s.tabs.filter(
        (t: LocalTab) =>
          t &&
          typeof t.id === 'string' &&
          typeof t.title === 'string' &&
          (t.kind === 'recommendations' ||
            (t.kind === 'pdf' && typeof t.paperId === 'string') ||
            (t.kind === 'text' && typeof t.path === 'string') ||
            (t.kind === 'web' && (!t.url || typeof t.url === 'string'))),
      ),
      root: typeof s.root === 'string' ? s.root : null,
      active: typeof s.active === 'string' ? s.active : null,
      activeNote: typeof s.activeNote === 'string' ? s.activeNote : null,
      notes: s.notes.filter((id: unknown) => typeof id === 'string'),
      // The reader narrows a wider note to fit the window.
      noteWidth: Math.min(2400, Math.max(240, Number(s.noteWidth) || 340)),
    };
  return emptyLocalSession();
}
function syncRightPaneForPaper(
  s: LocalSession,
  paperId: string | undefined,
): Pick<LocalSession, 'notes' | 'activeNote'> {
  if (!paperId || !s.showNotes) return { notes: s.notes, activeNote: s.activeNote };
  // When reading side-by-side with a translation open, switching papers switches the translation too.
  if (s.activeNote && isTranslationTab(s.activeNote)) {
    const tr = translationTab(paperId);
    return {
      notes: s.notes.includes(tr) ? s.notes : [...s.notes, tr],
      activeNote: tr,
    };
  }
  return {
    notes: s.notes,
    activeNote: s.notes.includes(paperId) ? paperId : s.activeNote,
  };
}

export function openLocalPdf(s: LocalSession, id: string, title: string): LocalSession {
  const existing = s.tabs.find((t) => t.paperId === id && t.kind === 'pdf');
  return {
    ...s,
    tabs: existing ? s.tabs : [...s.tabs, { id: `pdf:${id}`, paperId: id, title, kind: 'pdf' }],
    active: existing?.id ?? `pdf:${id}`,
    // Do not auto-open the note split when clicking a paper; notes open only on explicit demand
    // (context menu "打开论文笔记", table note action, quote, or AI-to-note).
    ...syncRightPaneForPaper(s, id),
  };
}
export function selectLocalTab(s: LocalSession, id: string | null): LocalSession {
  if (!id) return { ...s, active: null };
  const tab = s.tabs.find((t) => t.id === id);
  return {
    ...s,
    active: id,
    ...syncRightPaneForPaper(s, tab?.paperId),
  };
}
export function openLocalText(s: LocalSession, path: string, title: string): LocalSession {
  const existing = s.tabs.find((t) => t.kind === 'text' && t.path === path);
  return {
    ...s,
    tabs: existing ? s.tabs : [...s.tabs, { id: `text:${path}`, path, title, kind: 'text' }],
    active: existing?.id ?? `text:${path}`,
  };
}
export function closeLocalTab(s: LocalSession, id: string): LocalSession {
  const i = s.tabs.findIndex((t) => t.id === id);
  const tabs = s.tabs.filter((t) => t.id !== id);
  const nextActive =
    s.active === id
      ? i >= 0
        ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null)
        : (tabs.at(-1)?.id ?? null)
      : s.active;
  const nextTab = nextActive ? tabs.find((t) => t.id === nextActive) : undefined;
  return {
    ...s,
    tabs,
    active: nextActive,
    ...(s.active === id && nextTab?.paperId ? syncRightPaneForPaper(s, nextTab.paperId) : {}),
  };
}
export function closeLocalNote(s: LocalSession, id: string): LocalSession {
  const i = s.notes.indexOf(id);
  const notes = s.notes.filter((n) => n !== id);
  return {
    ...s,
    notes,
    activeNote:
      s.activeNote === id
        ? i >= 0
          ? (notes[Math.min(i, notes.length - 1)] ?? null)
          : (notes.at(-1) ?? null)
        : s.activeNote,
    showNotes: notes.length > 0,
  };
}
export function closeOtherLocalTabs(s: LocalSession, keepId: string | null): LocalSession {
  const tabs = keepId ? s.tabs.filter((t) => t.id === keepId) : [];
  const nextActive = keepId && tabs.some((t) => t.id === keepId) ? keepId : null;
  const nextTab = nextActive ? tabs.find((t) => t.id === nextActive) : undefined;
  return {
    ...s,
    tabs,
    active: nextActive,
    ...(nextTab?.paperId ? syncRightPaneForPaper(s, nextTab.paperId) : {}),
  };
}
export function closeRightLocalTabs(s: LocalSession, id: string | null): LocalSession {
  const index = id ? s.tabs.findIndex((t) => t.id === id) : -1;
  const tabs = id ? (index >= 0 ? s.tabs.slice(0, index + 1) : s.tabs) : [];
  const stillOpen = s.active !== null && tabs.some((t) => t.id === s.active);
  const nextActive = stillOpen ? s.active : (tabs.at(-1)?.id ?? null);
  const nextTab = nextActive ? tabs.find((t) => t.id === nextActive) : undefined;
  return {
    ...s,
    tabs,
    active: nextActive,
    ...(!stillOpen && nextTab?.paperId ? syncRightPaneForPaper(s, nextTab.paperId) : {}),
  };
}

const watched = new WeakSet<FileSession>();
export function paperNote(library: LibraryBackend, project: string, id: string) {
  const note = getFileSession(noteFiles(library), project, id);
  if (!watched.has(note)) {
    watched.add(note);
    let timer: ReturnType<typeof setTimeout> | undefined;
    note.subscribe(() => {
      clearTimeout(timer);
      const state = note.getSnapshot();
      if (state.dirty && state.phase === 'ready' && !state.error)
        timer = setTimeout(() => void note.save(), 900);
    });
  }
  return note;
}
export function notesPending(library = nativeLibrary) {
  return hasPendingFileOperations(noteFiles(library));
}
export function notesDirty(library = nativeLibrary) {
  return hasUnsavedFileChanges(noteFiles(library));
}
export async function flushPaperNotes(library = nativeLibrary) {
  if (notesPending(library)) return false;
  for (const note of getFileRuntime(noteFiles(library)).sessions.values())
    if (note.getSnapshot().dirty && !(await note.save())) return false;
  return !notesDirty(library) && !notesPending(library);
}
