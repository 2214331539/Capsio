import type { Project } from '../domain/workspace';
import { storageKeys } from '../domain/storage-keys';
import type { Engine } from '../platform/writing';
import { readStorage } from '../platform/storage';

export type Compiler = 'pdflatex' | 'xelatex' | 'lualatex';

/** A LaTeX folder inside the project; `folder` is relative to the project folder ('' is the folder itself). */
export type Manuscript = {
  id: string;
  name: string;
  folder: string;
  main: string;
  compiler: Compiler;
  /** Which TeX compiles it: the computer's when it has the compiler ('auto'), or as chosen. */
  engine: Engine;
  autoCompile: boolean;
  writePdf: boolean;
};

const ENGINES: Engine[] = ['auto', 'builtin', 'local'];
const COMPILERS: Compiler[] = ['pdflatex', 'xelatex', 'lualatex'];
export const compilerLabel = (compiler: Compiler) =>
  ({ pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' })[compiler];

/** The project's manuscripts, skipping malformed entries from older or synced data. */
export function manuscriptsOf(project: Project | undefined): Manuscript[] {
  const list = Array.isArray(project?.manuscripts) ? (project.manuscripts as unknown[]) : [];
  return list.flatMap((value) => {
    const item = value as Partial<Manuscript>;
    if (typeof item?.id !== 'string' || typeof item.name !== 'string') return [];
    if (typeof item.folder !== 'string' || typeof item.main !== 'string') return [];
    return [
      {
        id: item.id,
        name: item.name,
        folder: item.folder,
        main: item.main,
        compiler: COMPILERS.includes(item.compiler as Compiler)
          ? (item.compiler as Compiler)
          : 'pdflatex',
        engine: ENGINES.includes(item.engine as Engine) ? (item.engine as Engine) : 'auto',
        autoCompile: item.autoCompile !== false,
        writePdf: item.writePdf === true,
      },
    ];
  });
}

export const manuscriptChoiceKey = storageKeys.manuscript;

/** The manuscript the writing page shows: the one picked last, else the first ('*' is the file view). */
export function currentManuscript(project: Project | undefined): Manuscript | null {
  const list = manuscriptsOf(project);
  const choice = (project && readStorage(manuscriptChoiceKey(project.id))) || '';
  return choice === '*' ? null : (list.find((item) => item.id === choice) ?? list[0] ?? null);
}
