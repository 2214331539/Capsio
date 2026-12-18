import { useEffect, useMemo, useRef, useState } from 'react';
import { latexCompletion, type LatexSource } from '../../editor/latex';
import { getFileRuntime, getFileSession } from '../../editor/sessions';
import { t } from '../../i18n';
import { emit } from '../../platform/events';
import { nativeLibrary, type LibraryBackend } from '../../platform/library';
import type { ResearchBackend } from '../../platform/research';
import { bibKeys, citations, countWords, labels } from './latex';
import {
  appendBibtexEntry,
  buildLibraryCitations,
  pickTargetBibPath,
  type LibraryCitationEntry,
} from './library-bibtex';

const IMAGE = /\.(png|jpe?g|pdf|eps|svg)$/i;

/** Scans the current project's literature library into citeable BibTeX entries. */
export function useProjectLibraryCitations(
  projectId: string,
  enabled: boolean,
  library: LibraryBackend = nativeLibrary,
): LibraryCitationEntry[] {
  const [entries, setEntries] = useState<LibraryCitationEntry[]>([]);
  useEffect(() => {
    if (!enabled) {
      setEntries([]);
      return;
    }
    let alive = true;
    const load = async () => {
      try {
        const scan = await library.command(projectId, { op: 'scan' });
        if (!alive) return;
        const refs = library.references
          ? await library.references(projectId).catch(() => ({}))
          : {};
        if (!alive) return;
        setEntries(buildLibraryCitations(scan.papers, refs));
      } catch {
        if (alive) setEntries([]);
      }
    };
    void load();
    let stop: (() => void) | undefined;
    void library
      .changed((changedProjectId) => {
        if (changedProjectId === projectId) void load();
      })
      .then((unsubscribe) => {
        if (alive) stop = unsubscribe;
        else unsubscribe();
      })
      .catch(() => {});
    return () => {
      alive = false;
      stop?.();
    };
  }, [projectId, enabled, library]);
  return entries;
}

/** Ensures a library paper's BibTeX entry exists in the manuscript's target .bib file. */
export async function ensureBibtexInManuscript(
  backend: ResearchBackend,
  projectId: string,
  files: { paths: string[]; texts: Map<string, string> },
  folder: string,
  entry: LibraryCitationEntry,
  writingRoot?: string,
): Promise<{ path: string; added: boolean }> {
  const targetPath = pickTargetBibPath(files.paths, folder, files.texts);
  const exists = files.paths.some((item) => item.toLowerCase() === targetPath.toLowerCase());
  if (exists) {
    const session = getFileSession(backend, projectId, targetPath, writingRoot);
    await session.load();
    const current = session.getSnapshot().content;
    const next = appendBibtexEntry(current, entry.key, entry.bibtex);
    if (!next.added) return { path: targetPath, added: false };
    session.edit(next.content);
    const saved = await session.save();
    if (!saved) throw new Error(t('写入参考文献文件失败，请检查文件状态后重试。'));
    return { path: targetPath, added: true };
  }
  const next = appendBibtexEntry('', entry.key, entry.bibtex);
  await backend.writeFile(
    projectId,
    targetPath,
    next.content,
    null,
    ...(writingRoot ? [writingRoot] : []),
  );
  emit('capsio-project-files-changed', projectId);
  return { path: targetPath, added: true };
}

/** Every file of a manuscript, and the text of its .tex and .bib files (open buffers win). */
export function useManuscriptFiles(
  backend: ResearchBackend,
  projectId: string,
  folder: string | null,
  revision: number,
  writingRoot?: string,
) {
  const [state, setState] = useState<{ paths: string[]; texts: Map<string, string> }>({
    paths: [],
    texts: new Map(),
  });
  useEffect(() => {
    if (folder === null) return;
    let alive = true;
    void (async () => {
      const prefix = folder ? folder + '/' : '';
      const files = (await backend.listFiles(projectId)).filter(
        (file) => file.kind === 'file' && file.path.startsWith(prefix),
      );
      const texts = new Map<string, string>();
      for (const file of files.filter((item) => /\.(tex|bib)$/i.test(item.path)).slice(0, 300)) {
        const open = getFileRuntime(backend).sessions.get(
          JSON.stringify([projectId, file.path, writingRoot ?? '']),
        );
        const snapshot = open?.getSnapshot();
        try {
          texts.set(
            file.path,
            snapshot && snapshot.phase !== 'idle' && snapshot.phase !== 'error'
              ? snapshot.content
              : (await backend.readFile(projectId, file.path)).content,
          );
        } catch {
          /* An unreadable file only drops out of completion and references. */
        }
      }
      if (alive) setState({ paths: files.map((file) => file.path), texts });
    })().catch(() => {});
    return () => {
      alive = false;
    };
  }, [backend, projectId, folder, revision, writingRoot]);
  return state;
}

export type ManuscriptRefs = {
  missing: [string, { path: string; line: number }][];
  used: [string, { path: string; line: number }][];
  unused: string[];
  bibSet: Set<string>;
};

/** Derives LaTeX completion extensions, word count, and citation cross-references for a manuscript. */
export function useManuscriptAnalysis(
  files: { paths: string[]; texts: Map<string, string> },
  folder: string,
  libraryCitations: LibraryCitationEntry[] = [],
  onSelectLibraryCitation?: (entry: LibraryCitationEntry) => void,
) {
  const index = useRef(files);
  index.current = files;
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const libraryRef = useRef(libraryCitations);
  libraryRef.current = libraryCitations;
  const onSelectRef = useRef(onSelectLibraryCitation);
  onSelectRef.current = onSelectLibraryCitation;
  const source = useMemo<LatexSource>(
    () => ({
      labels: () =>
        [...index.current.texts]
          .filter(([path]) => path.endsWith('.tex'))
          .flatMap(([, text]) => labels(text)),
      citations: () => {
        const fromBib = [...index.current.texts]
          .filter(([path]) => path.endsWith('.bib'))
          .flatMap(([, text]) =>
            bibKeys(text).map((entry) => {
              const rest = text.slice(text.indexOf(entry));
              const title = /title\s*=\s*[{"]([^}"]*)/i.exec(rest)?.[1];
              return { key: entry, detail: title?.replace(/\s+/g, ' ').slice(0, 80) };
            }),
          );
        const existing = new Set(fromBib.map((item) => item.key));
        const fromLibrary = libraryRef.current
          .filter((item) => !existing.has(item.key))
          .map((item) => ({
            key: item.key,
            detail: `${t('文献库')} · ${item.detail}`,
          }));
        return [...fromBib, ...fromLibrary];
      },
      onCitationSelected: (key) => {
        const entry = libraryRef.current.find((item) => item.key === key);
        if (entry) onSelectRef.current?.(entry);
      },
      files: (kind) => {
        const prefix = folderRef.current ? folderRef.current + '/' : '';
        return index.current.paths
          .filter((path) => (kind === 'image' ? IMAGE.test(path) : /\.tex$/i.test(path)))
          .map((path) => (path.startsWith(prefix) ? path.slice(prefix.length) : path));
      },
    }),
    [],
  );
  const extensions = useMemo(() => [latexCompletion(source)], [source]);
  const texPaths = files.paths.filter((path) => path.endsWith('.tex'));
  const words = useMemo(
    () =>
      [...files.texts]
        .filter(([path]) => path.endsWith('.tex'))
        .reduce((sum, [, text]) => sum + countWords(text), 0),
    [files.texts],
  );
  const refs = useMemo<ManuscriptRefs>(() => {
    const bib = new Set(
      [...files.texts]
        .filter(([path]) => path.endsWith('.bib'))
        .flatMap(([, text]) => bibKeys(text)),
    );
    const cited = new Map<string, { path: string; line: number }>();
    for (const [path, text] of files.texts)
      if (path.endsWith('.tex'))
        for (const item of citations(text))
          if (!cited.has(item.key)) cited.set(item.key, { path, line: item.line });
    const missing = [...cited].filter(([entry]) => !bib.has(entry));
    const used = [...cited].filter(([entry]) => bib.has(entry));
    const unused = [...bib].filter((entry) => !cited.has(entry));
    return { missing, used, unused, bibSet: bib };
  }, [files.texts]);

  return { extensions, texPaths, words, refs };
}
