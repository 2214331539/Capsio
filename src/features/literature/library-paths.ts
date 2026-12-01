import type { TreeItem } from '../../components/workspace/TreeView';
import { locale, t } from '../../i18n';
import type { LibraryScan } from '../../platform/library';

export const parent = (path: string) => path.split('/').slice(0, -1).join('/');
export const filename = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
export const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

const textExtensions =
  /\.(md|markdown|mdown|txt|text|csv|tsv|json|tex|bib|xml|yaml|yml|toml|ini|log|rst|py|js|jsx|ts|tsx|css|scss|html|sql|sh|ps1|c|cc|cpp|h|hpp)$/i;

export const isTextEntry = (entry: { name: string; directory: boolean; note: boolean }) =>
  !entry.directory && (entry.note || textExtensions.test(entry.name));

export const isBelowPath = (path: string, parentPath: string) =>
  path === parentPath || path.startsWith(`${parentPath}/`);

export const pathFromElement = (element: EventTarget | null) =>
  element instanceof Element
    ? (element.closest('[data-tree-id]')?.getAttribute('data-tree-id') ?? '')
    : '';

export function buildLibraryTree(
  scan: LibraryScan,
  showNotes: boolean,
  query: string,
  readOnly: boolean,
): { tree: TreeItem[]; collator: Intl.Collator } {
  const visible = scan.entries.filter((e) => showNotes || !e.note);
  const matches = new Set<string>();
  for (const e of visible)
    if (!query || e.path.toLocaleLowerCase().includes(query.toLocaleLowerCase())) {
      matches.add(e.path);
      let p = parent(e.path);
      while (p) {
        matches.add(p);
        p = parent(p);
      }
    }
  const nodes = new Map<string, TreeItem>();
  for (const entry of visible.filter((e) => matches.has(e.path)))
    nodes.set(entry.path, {
      id: entry.path,
      label: entry.name,
      tooltip: entry.path,
      draggable: !readOnly,
      ...(entry.directory ? { children: [] } : {}),
    });
  const tree: TreeItem[] = [];
  for (const [path, item] of nodes) {
    const p = parent(path);
    if (p && nodes.has(p)) nodes.get(p)!.children!.push(item);
    else tree.push(item);
  }
  // Folders before files, each group in natural name order, as in VS Code's explorer.
  const collator = new Intl.Collator(locale(), { numeric: true, sensitivity: 'base' });
  const arrange = (items: TreeItem[]) => {
    items.sort(
      (a, b) =>
        Number(a.children === undefined) - Number(b.children === undefined) ||
        collator.compare(a.label, b.label),
    );
    for (const item of items) if (item.children) arrange(item.children);
  };
  arrange(tree);
  return { tree, collator };
}

export function resolveTransferPaths(scan: LibraryScan, paths: Iterable<string>): string[] {
  const existing = [...new Set(paths)].filter((path) =>
    scan.entries.some((entry) => entry.path === path),
  );
  return existing.filter(
    (path) =>
      !existing.some((other) => other !== path && isBelowPath(path, other)) &&
      !scan.papers.some((paper) => paper.notePath === path && existing.includes(paper.path)) &&
      !scan.entries.some(
        (entry) =>
          entry.pdf &&
          existing.includes(entry.path) &&
          entry.path.replace(/\.pdf$/i, '.notes.md').toLowerCase() === path.toLowerCase(),
      ),
  );
}

export function computePasteDestination(
  scan: LibraryScan,
  source: string,
  folder: string,
  copy: boolean,
): string {
  const wanted = join(folder, filename(source));
  if (!copy || wanted !== source) return wanted;
  const entry = scan.entries.find((e) => e.path === source),
    name = filename(source);
  const dot = entry?.directory ? -1 : name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name,
    ext = dot > 0 ? name.slice(dot) : '';
  let n = 1;
  while (
    scan.entries.some(
      (e) => e.path.toLowerCase() === join(folder, `${stem} (${n})${ext}`).toLowerCase(),
    )
  )
    n++;
  return join(folder, `${stem} (${n})${ext}`);
}

export function listBatchFolders(scan: LibraryScan, batch: string[], collator: Intl.Collator) {
  return [
    { path: '', depth: 0, label: scan.root ? filename(scan.root) : t('文献库') },
    ...scan.entries
      .filter((entry) => entry.directory && !batch.some((path) => isBelowPath(entry.path, path)))
      .sort((a, b) => collator.compare(a.path, b.path))
      .map((entry) => ({
        path: entry.path,
        depth: entry.path.split('/').length,
        label: entry.name,
      })),
  ];
}
