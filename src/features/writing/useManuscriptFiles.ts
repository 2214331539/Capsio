import { useEffect, useMemo, useRef, useState } from 'react';
import { latexCompletion, type LatexSource } from '../../editor/latex';
import { getFileRuntime } from '../../editor/sessions';
import type { ResearchBackend } from '../../platform/research';
import { bibKeys, citations, countWords, labels } from './latex';

const IMAGE = /\.(png|jpe?g|pdf|eps|svg)$/i;

/** Every file of a manuscript, and the text of its .tex and .bib files (open buffers win). */
export function useManuscriptFiles(
  backend: ResearchBackend,
  projectId: string,
  folder: string | null,
  revision: number,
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
          JSON.stringify([projectId, file.path, '']),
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
  }, [backend, projectId, folder, revision]);
  return state;
}

export type ManuscriptRefs = {
  missing: [string, { path: string; line: number }][];
  used: [string, { path: string; line: number }][];
  unused: string[];
};

/** Derives LaTeX completion extensions, word count, and citation cross-references for a manuscript. */
export function useManuscriptAnalysis(
  files: { paths: string[]; texts: Map<string, string> },
  folder: string,
) {
  const index = useRef(files);
  index.current = files;
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const source = useMemo<LatexSource>(
    () => ({
      labels: () =>
        [...index.current.texts]
          .filter(([path]) => path.endsWith('.tex'))
          .flatMap(([, text]) => labels(text)),
      citations: () =>
        [...index.current.texts]
          .filter(([path]) => path.endsWith('.bib'))
          .flatMap(([, text]) =>
            bibKeys(text).map((entry) => {
              const rest = text.slice(text.indexOf(entry));
              const title = /title\s*=\s*[{"]([^}"]*)/i.exec(rest)?.[1];
              return { key: entry, detail: title?.replace(/\s+/g, ' ').slice(0, 80) };
            }),
          ),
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
    return { missing, used, unused };
  }, [files.texts]);

  return { extensions, texPaths, words, refs };
}
