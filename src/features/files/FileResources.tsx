import { useEffect, useRef, useState } from 'react';
import { ChevronsDownUp, FilePlus2, FolderPlus, RefreshCw } from 'lucide-react';
import { Button, Input } from '../../components/primitives';
import { TreeView, type TreeItem } from '../../components/workspace/TreeView';
import { t, translateError } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import type { Project } from '../../domain/workspace';
import { canEditProject, requestProjectSync } from '../../platform/collaboration';
import { emit, on } from '../../platform/events';
import { displayPath } from '../../platform/os';
import type { GitChange, ResearchBackend, ResearchFile } from '../../platform/research';
import { beginFileOperation } from '../../editor/sessions';
import type { FileMode } from './FileDocument';

type TreeNode = { name: string; path: string; directory: boolean; children: TreeNode[] };

function createTree(files: ResearchFile[], mode: FileMode, search: string): TreeNode[] {
  const root: TreeNode[] = [];
  for (const file of files) {
    if (
      mode === 'writing' &&
      (file.kind === 'directory' ||
        !/\.(md|markdown|mdown|tex|bib|sty|cls|txt|csv)$/i.test(file.path))
    )
      continue;
    if (search && !file.path.toLowerCase().includes(search.toLowerCase())) continue;
    const parts = file.path.replace(/\\/g, '/').split('/');
    let current = root;
    parts.forEach((name, index) => {
      const path = parts.slice(0, index + 1).join('/');
      let node = current.find((item) => item.path === path);
      if (!node) {
        node = {
          name,
          path,
          directory: file.kind === 'directory' || index !== parts.length - 1,
          children: [],
        };
        current.push(node);
      }
      current = node.children;
    });
  }
  function sort(nodes: TreeNode[]) {
    nodes.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    nodes.forEach((node) => sort(node.children));
  }
  sort(root);
  return root;
}

/** A request from outside the explorer (a start page, a menu) to name a new file or folder. */
export type CreateRequest = { kind: 'file' | 'folder'; id: number };

export function FileResources({
  project,
  backend,
  mode,
  view,
  activePath,
  onOpen,
  workspaceRoot,
  label,
  changes,
  createRequest,
  folder,
  hide,
}: {
  project: Project;
  backend: ResearchBackend;
  mode: FileMode;
  view: string;
  activePath?: string | null;
  onOpen: (path: string) => void;
  workspaceRoot?: string;
  label?: string;
  /** Git changes shown as M, A, U, D on rows; folders with changes get a dot. */
  changes?: GitChange[];
  createRequest?: CreateRequest;
  /** Shows only this project-relative folder, with every file in it ('' is the whole project). */
  folder?: string;
  /** Folders that belong to another page, such as manuscripts inside the project folder. */
  hide?: string[];
}) {
  const editable = canEditProject(project, 'code');
  const scoped = folder !== undefined;
  const prefix = folder ? folder + '/' : '';
  const canMakeFolders = (mode !== 'writing' || scoped) && !!backend.createDirectory;
  const [files, setFiles] = useState<ResearchFile[]>([]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [refresh, setRefresh] = useState(0);
  // The explorer's own selection, as in VS Code: new items go into the selected folder
  // (or the selected file's folder); clicking empty space selects the root.
  const [selected, setSelected] = useState(activePath ?? '');
  const [draft, setDraft] = useState<{
    kind: 'file' | 'folder';
    parent: string;
    value: string;
    error?: string;
  } | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (activePath) setSelected(activePath);
  }, [activePath]);
  useEffect(() => {
    let alive = true;
    setPhase('loading');
    setError('');
    backend
      .listFiles(project.id, workspaceRoot)
      .then((result) => {
        if (alive) {
          setFiles(result);
          setPhase('ready');
        }
      })
      .catch((reason) => {
        if (alive) {
          setError(errorMessage(reason));
          setPhase('error');
        }
      });
    return () => {
      alive = false;
    };
  }, [backend, project.id, project.path, refresh, workspaceRoot]);
  useEffect(
    () =>
      on('capsio-project-files-changed', (projectId) => {
        if (projectId === project.id) setRefresh((value) => value + 1);
      }),
    [project.id],
  );
  useEffect(() => {
    setDraft(null);
    setSelected('');
  }, [project.id, workspaceRoot]);
  function startCreate(kind: 'file' | 'folder') {
    if (!editable || creating || (kind === 'folder' && !canMakeFolders)) return;
    const entry = files.find((file) => file.path === selected);
    const parent =
      (entry?.kind === 'directory' ? selected : selected.split('/').slice(0, -1).join('/')) ||
      (folder ?? '');
    if (parent)
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(parent);
        return next;
      });
    setSearch('');
    setDraft({ kind, parent, value: '' });
  }
  const startRef = useRef(startCreate);
  startRef.current = startCreate;
  useEffect(() => {
    if (createRequest?.id) startRef.current(createRequest.kind);
  }, [createRequest?.id, createRequest?.kind]);
  async function commitCreate() {
    if (!draft || creating) return;
    const name = draft.value.trim().replace(/\\/g, '/');
    if (!name) {
      setDraft(null);
      return;
    }
    const parts = name.split('/');
    if (/[:*?"<>|]/.test(name) || parts.some((part) => !part || part === '.' || part === '..')) {
      setDraft({ ...draft, error: t('名称不能包含 \\ / : * ? " < > |') });
      return;
    }
    const path = draft.parent ? `${draft.parent}/${name}` : name;
    if (files.some((file) => file.path.toLowerCase() === path.toLowerCase())) {
      setDraft({ ...draft, error: t('此位置已存在文件或文件夹“{name}”。', { name }) });
      return;
    }
    setCreating(true);
    const finishOperation = beginFileOperation(backend);
    try {
      if (draft.kind === 'folder') await backend.createDirectory!(project.id, path, workspaceRoot);
      else
        await backend.writeFile(
          project.id,
          path,
          '',
          null,
          ...(workspaceRoot ? [workspaceRoot] : []),
        );
      if (mode === 'experiments') requestProjectSync(project.id);
      setDraft(null);
      setSelected(path);
      emit('capsio-project-files-changed', project.id);
      if (draft.kind === 'file') onOpen(path);
    } catch (reason) {
      setDraft({ ...draft, error: translateError(errorMessage(reason)) });
    } finally {
      finishOperation();
      setCreating(false);
    }
  }
  // In a folder view, the tree is built from paths inside it and its ids get the folder back.
  const outside = (path: string) =>
    !!hide?.some((item) => path === item || path.startsWith(item + '/'));
  const shown = scoped
    ? files
        .filter((file) => file.path.startsWith(prefix) && file.path !== folder)
        .map((file) => ({ ...file, path: file.path.slice(prefix.length) }))
    : files.filter((file) => !outside(file.path));
  const tree = createTree(shown, scoped ? 'files' : mode, search);
  const status = new Map(changes?.map((change) => [change.path, change.status]));
  const changedFolders = new Set(
    changes?.flatMap((change) =>
      change.path
        .split('/')
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join('/')),
    ),
  );
  const decoration = (node: TreeNode): TreeItem['decoration'] => {
    if (node.directory)
      return changedFolders.has(prefix + node.path) ? { text: '•', tone: 'modified' } : undefined;
    const code = status.get(prefix + node.path);
    if (!code) return undefined;
    if (code.includes('U') || code === 'AA' || code === 'DD')
      return { text: '!', tone: 'conflict' };
    if (code === '??') return { text: 'U', tone: 'added' };
    if (code.includes('A')) return { text: 'A', tone: 'added' };
    if (code.includes('D')) return { text: 'D', tone: 'deleted' };
    return { text: 'M', tone: 'modified' };
  };
  const items = (nodes: TreeNode[]): TreeItem[] =>
    nodes.map((node) => ({
      id: prefix + node.path,
      label: node.name,
      children: node.directory ? items(node.children) : undefined,
      decoration: decoration(node),
    }));
  const root = workspaceRoot || project.path;
  return (
    <div className="sf-file-resources">
      <div className="sf-resource-heading">
        <span>
          {label ??
            (view === 'versions' ? t('项目文件') : mode === 'writing' ? t('论文文件') : t('文件'))}
        </span>
        {editable ? (
          <>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('新建文件')}
              tooltip={t('新建文件…')}
              disabled={phase !== 'ready' || creating}
              onClick={() => startCreate('file')}
            >
              <FilePlus2 size={13} />
            </Button>
            {canMakeFolders ? (
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('新建文件夹')}
                tooltip={t('新建文件夹…')}
                disabled={phase !== 'ready' || creating}
                onClick={() => startCreate('folder')}
              >
                <FolderPlus size={13} />
              </Button>
            ) : null}
          </>
        ) : null}
        <Button
          variant="ghost"
          iconOnly
          aria-label={t('折叠所有文件夹')}
          onClick={() =>
            setCollapsed(
              new Set(files.filter((file) => file.kind === 'directory').map((file) => file.path)),
            )
          }
        >
          <ChevronsDownUp size={13} />
        </Button>
        <Button
          variant="ghost"
          iconOnly
          aria-label={t('刷新项目文件')}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw size={13} />
        </Button>
      </div>
      <div className="sf-resource-search">
        <Input
          aria-label={t('筛选项目文件')}
          placeholder={t('筛选文件…')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && search) {
              const match = files.find(
                (file) =>
                  file.kind === 'file' &&
                  file.path.toLowerCase().includes(search.toLowerCase()) &&
                  (mode !== 'writing' ||
                    /\.(md|markdown|mdown|tex|bib|sty|cls|txt|csv)$/i.test(file.path)),
              );
              if (match) {
                event.preventDefault();
                onOpen(match.path);
              }
            }
          }}
        />
      </div>
      <div
        className="sf-resource-tree"
        onClick={(event) => {
          // Empty space selects the root, so the next new item goes there.
          if (!(event.target as Element).closest('[data-tree-id], button, input')) setSelected('');
        }}
      >
        {phase === 'loading' ? (
          <p>{t('正在读取…')}</p>
        ) : phase === 'error' ? (
          <p role="alert">{translateError(error)}</p>
        ) : tree.length || draft ? (
          <TreeView
            label={t('项目文件')}
            items={items(tree)}
            selectedId={selected || null}
            draft={
              draft
                ? {
                    ...draft,
                    parent: draft.parent === (folder ?? '') ? '' : draft.parent,
                    label: t(draft.kind === 'file' ? '文件名称' : '文件夹名称'),
                    onChange: (value) => setDraft({ ...draft, value, error: undefined }),
                    onCommit: () => void commitCreate(),
                    onCancel: () => setDraft(null),
                  }
                : null
            }
            collapsed={search ? new Set() : collapsed}
            onToggle={(id) => {
              setSelected(id);
              setCollapsed((current) => {
                const next = new Set(current);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              });
            }}
            onOpen={(id) => {
              setSelected(id);
              onOpen(id);
            }}
          />
        ) : (
          <p>{search ? t('没有匹配的文件') : t('暂无文件')}</p>
        )}
      </div>
      {/* The code workbench names its folder in the title bar widget instead. */}
      {root && mode !== 'experiments' ? (
        <div className="sf-resource-root" title={displayPath(root)}>
          {displayPath(root)}
        </div>
      ) : null}
    </div>
  );
}
