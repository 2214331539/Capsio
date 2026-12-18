import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from 'react';
import {
  ChevronDown,
  ChevronUp,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Newspaper,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Button, Input } from '../../components/primitives';
import { confirmAction } from '../../components/prompts';
import { TreeView, type TreeItem } from '../../components/workspace/TreeView';
import { t } from '../../i18n';
import type { LibraryScan } from '../../platform/library';
import { filename, parent, pathFromElement } from './library-paths';

export type LibraryDraft = {
  id?: string;
  kind?: 'file' | 'folder';
  parent: string;
  value: string;
  error?: string;
};

export type LibraryFileEvents = {
  onContextMenu: (e: ReactMouseEvent<HTMLElement>) => void;
  onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
  onDragStart: (e: ReactDragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onDragOver: (e: ReactDragEvent<HTMLElement>) => void;
  onDragLeave: (e: ReactDragEvent<HTMLElement>) => void;
  onDrop: (e: ReactDragEvent<HTMLElement>) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
};

export function createLibraryFileEvents({
  busy,
  readOnly,
  scan,
  selected,
  selectedPaths,
  clipboard,
  drag,
  selectedBundle,
  setSelectedPaths,
  setDropTarget,
  setDropCopy,
  setClipboard,
  showMenu,
  transferMany,
  importFiles,
  startRename,
  onPointerDown,
}: {
  busy: boolean;
  readOnly: boolean;
  scan: LibraryScan;
  selected: string;
  selectedPaths: Set<string>;
  clipboard: { paths: string[]; copy: boolean } | null;
  drag: RefObject<string[]>;
  selectedBundle(path: string): string[];
  setSelectedPaths(paths: Set<string>): void;
  setDropTarget(target: string | null): void;
  setDropCopy(copy: boolean): void;
  setClipboard(value: { paths: string[]; copy: boolean } | null): void;
  showMenu(path: string, x: number, y: number): Promise<void>;
  transferMany(paths: string[], folder: string, copy: boolean): Promise<void>;
  importFiles(files: File[], folder: string, hasDirectory?: boolean): Promise<boolean>;
  startRename(path?: string): void;
  onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
}): LibraryFileEvents {
  return {
    onContextMenu: (e) => {
      e.preventDefault();
      void showMenu(pathFromElement(e.target), e.clientX, e.clientY);
    },
    ...(onPointerDown ? { onPointerDown } : {}),
    onDragStart: (e) => {
      if (busy || !scan.root) {
        e.preventDefault();
        return;
      }
      const path = pathFromElement(e.target);
      drag.current = selectedBundle(path);
      if (!selectedPaths.has(path)) setSelectedPaths(new Set([path]));
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('text/plain', drag.current.join('\n'));
      e.dataTransfer.setData('application/x-capsio-library', JSON.stringify(drag.current));
    },
    onDragEnd: () => {
      drag.current = [];
      setDropTarget(null);
      setDropCopy(false);
    },
    onDragOver: (e) => {
      if (drag.current.length || e.dataTransfer.types.includes('Files')) {
        e.preventDefault();
        const path = pathFromElement(e.target);
        const entry = scan.entries.find((item) => item.path === path);
        const isCopy = !drag.current.length || !!(e.ctrlKey || e.metaKey);
        setDropTarget(entry?.directory ? path : parent(path));
        setDropCopy(isCopy);
        e.dataTransfer.dropEffect = busy || !scan.root ? 'none' : isCopy ? 'copy' : 'move';
      }
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setDropTarget(null);
        setDropCopy(false);
      }
    },
    onDrop: (e) => {
      e.preventDefault();
      if (readOnly) return;
      setDropTarget(null);
      setDropCopy(false);
      const dest = pathFromElement(e.target);
      const entry = scan.entries.find((v) => v.path === dest);
      const folder = entry?.directory ? dest : parent(dest);
      if (drag.current.length) {
        void transferMany(drag.current, folder, !!(e.ctrlKey || e.metaKey));
        drag.current = [];
      } else if (e.dataTransfer.types.includes('Files')) {
        const files = Array.from(e.dataTransfer.files);
        const hasDirectory = Array.from(e.dataTransfer.items).some(
          (item) => item.webkitGetAsEntry?.()?.isDirectory,
        );
        void importFiles(files, folder, hasDirectory);
      }
    },
    onKeyDown: (e) => {
      if ((e.ctrlKey || e.metaKey) && ['c', 'x', 'v'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        const focusPath = pathFromElement(e.target) || selected;
        const focusEntry = scan.entries.find((entry) => entry.path === focusPath);
        const pasteFolder = focusEntry?.directory ? focusPath : parent(focusPath);
        if (e.key.toLowerCase() === 'v' && clipboard)
          void transferMany(clipboard.paths, pasteFolder, clipboard.copy);
        else if (focusPath)
          setClipboard({
            paths: selectedBundle(focusPath),
            copy: e.key.toLowerCase() === 'c',
          });
      }
      if (e.key === 'F2') {
        const focusPath = pathFromElement(e.target) || selected;
        if (focusPath) {
          e.preventDefault();
          startRename(focusPath);
        }
      }
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        const r = (e.target as HTMLElement).getBoundingClientRect();
        void showMenu(pathFromElement(e.target), r.left, r.bottom);
      }
    },
  };
}

export function LibrarySidebar({
  docked,
  width,
  scan,
  tree,
  treeRef,
  searchOpen,
  query,
  matchedSet,
  activeMatchPath,
  matchIndex,
  matchCount,
  searchRef,
  searchTriggerRef,
  activeIsRecommendations,
  busy,
  readOnly,
  directory,
  draft,
  selected,
  selectedPaths,
  dropTarget,
  dropCopy,
  collapsed,
  fileEvents,
  onSetSearchOpen,
  onSetQuery,
  onStepMatch,
  onClearQuery,
  onChoose,
  onOpenRecommendations,
  onShowMenu,
  onStartFolder,
  onClearSelection,
  onDraftChange,
  onCommitDraft,
  onCancelDraft,
  onSelectionChange,
  onToggleCollapse,
  onOpen,
  onRelinkPaper,
  onPruneMissing,
}: {
  docked: boolean;
  width: number;
  scan: LibraryScan;
  tree: TreeItem[];
  treeRef: RefObject<HTMLDivElement | null>;
  searchOpen: boolean;
  query: string;
  matchedSet: ReadonlySet<string>;
  activeMatchPath: string | null;
  matchIndex: number;
  matchCount: number;
  searchRef: RefObject<HTMLInputElement | null>;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  activeIsRecommendations: boolean;
  busy: boolean;
  readOnly: boolean;
  directory: string;
  draft: LibraryDraft | null;
  selected: string;
  selectedPaths: Set<string>;
  dropTarget: string | null;
  dropCopy: boolean;
  collapsed: Set<string>;
  fileEvents: LibraryFileEvents;
  onSetSearchOpen(open: boolean): void;
  onSetQuery(query: string): void;
  onStepMatch(delta: 1 | -1): void;
  onClearQuery(): void;
  onChoose(): void;
  onOpenRecommendations(): void;
  onShowMenu(path: string, x: number, y: number): void;
  onStartFolder(folder: string): void;
  onClearSelection(): void;
  onDraftChange(value: string): void;
  onCommitDraft(): void;
  onCancelDraft(): void;
  onSelectionChange(paths: Set<string>, active: string): void;
  onToggleCollapse(id: string): void;
  onOpen(path: string): void;
  onRelinkPaper(id: string, path: string): void;
  onPruneMissing(id: string): void;
}) {
  return (
    <aside
      className={`literature-sidebar${docked ? ' is-docked' : ''}`}
      style={{ '--literature-sidebar-width': `${width}px` } as CSSProperties}
      aria-label={t('本地文献目录')}
    >
      <div className="library-directory">
        <div className="library-root-toolbar" aria-label={t('文献目录工具')}>
          {searchOpen ? (
            <Input
              ref={searchRef}
              className="library-toolbar-search"
              autoFocus
              aria-label={t('搜索文献')}
              placeholder={t('搜索文件名和路径')}
              value={query}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => onSetQuery(e.target.value)}
              onBlur={() => onSetSearchOpen(false)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || (e.key === 'F3' && !e.shiftKey)) {
                  if (matchCount > 0) {
                    e.preventDefault();
                    onStepMatch(1);
                  }
                  return;
                }
                if (e.key === 'ArrowUp' || (e.key === 'F3' && e.shiftKey)) {
                  if (matchCount > 0) {
                    e.preventDefault();
                    onStepMatch(-1);
                  }
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Escape') {
                  e.preventDefault();
                  if (e.key === 'Escape') onClearQuery();
                  onSetSearchOpen(false);
                  requestAnimationFrame(() => {
                    if (!searchRef.current) searchTriggerRef.current?.focus();
                  });
                }
              }}
            />
          ) : (
            <>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('打开文献文件夹')}
                onClick={onChoose}
                disabled={busy}
              >
                <FolderOpen />
              </Button>
              <div className="library-root-title">
                <span className="truncate" title={scan.root ?? ''}>
                  {scan.root ? filename(scan.root) : t('文献库')}
                </span>
              </div>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('搜索文献')}
                aria-pressed={query.trim().length > 0}
                ref={searchTriggerRef}
                onClick={() => onSetSearchOpen(true)}
              >
                <Search />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('推荐')}
                aria-pressed={activeIsRecommendations}
                onClick={onOpenRecommendations}
              >
                <Newspaper />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('更多操作')}
                onClick={(e) =>
                  onShowMenu(
                    '',
                    e.currentTarget.getBoundingClientRect().left,
                    e.currentTarget.getBoundingClientRect().bottom,
                  )
                }
              >
                <MoreHorizontal />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('新建文件夹')}
                disabled={readOnly || !scan.root || busy}
                onClick={() => onStartFolder(directory)}
              >
                <FolderPlus />
              </Button>
            </>
          )}
        </div>
        {query.trim() ? (
          <div className="library-search-strip" role="status" aria-label={t('文献搜索结果')}>
            <span className="library-search-count">
              {matchCount > 0
                ? t('{current}/{total} 项匹配', { current: matchIndex + 1, total: matchCount })
                : t('无匹配文献')}
            </span>
            <div className="library-search-nav">
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                aria-label={t('上一个匹配')}
                disabled={matchCount <= 1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onStepMatch(-1)}
              >
                <ChevronUp size={13} />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                aria-label={t('下一个匹配')}
                disabled={matchCount <= 1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onStepMatch(1)}
              >
                <ChevronDown size={13} />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                aria-label={t('清除搜索')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={onClearQuery}
              >
                <X size={13} />
              </Button>
            </div>
          </div>
        ) : null}
        <div
          ref={treeRef}
          className={`local-file-tree${dropTarget !== null ? ' is-file-dragging' : ''}`}
          {...fileEvents}
          onClick={(event) => {
            // Clicking empty space clears the selection, so new folders go to the root.
            if ((event.target as Element).closest('[data-tree-id], button, input, a')) return;
            onClearSelection();
          }}
        >
          <TreeView
            label={t('项目文献')}
            items={tree}
            draft={
              draft
                ? {
                    ...draft,
                    label: draft.id ? t('名称') : t('文件夹名称'),
                    onChange: onDraftChange,
                    onCommit: onCommitDraft,
                    onCancel: onCancelDraft,
                  }
                : null
            }
            selectedId={selected}
            selectedIds={selectedPaths}
            onSelectionChange={onSelectionChange}
            dropTargetId={dropTarget}
            highlightedIds={matchedSet}
            activeHighlightId={activeMatchPath}
            collapsed={collapsed}
            onToggle={onToggleCollapse}
            onOpen={onOpen}
            onContextMenu={(path, event) => onShowMenu(path, event.clientX, event.clientY)}
          />
          {dropTarget !== null && (
            <div className="library-drop-hint">
              {t(dropCopy ? '复制到 {folder}' : '移动到 {folder}', {
                folder: dropTarget || filename(scan.root ?? t('文献库')),
              })}
            </div>
          )}
          {!scan.root && (
            <div className="library-unmounted">
              <Button onClick={onChoose}>{t('打开文献文件夹')}</Button>
              <p>{t('选择真实目录，PDF 与笔记保存在原位置。')}</p>
            </div>
          )}
          {scan.papers
            .filter((p) => !scan.entries.some((e) => e.path === p.path))
            .map((p) => (
              <div key={p.id} className="missing-paper-row">
                <Button
                  variant="ghost"
                  className="missing-paper"
                  onClick={() => onRelinkPaper(p.id, p.path)}
                >
                  {t('重新关联')} · {filename(p.path)}
                </Button>
                <Button
                  variant="ghost"
                  iconOnly
                  size="sm"
                  aria-label={t('移除失联记录')}
                  title={t('移除失联记录')}
                  onClick={async () => {
                    if (
                      await confirmAction(
                        t('移除“{name}”的失联记录？不会删除仍存在的文件。', {
                          name: filename(p.path),
                        }),
                      )
                    )
                      onPruneMissing(p.id);
                  }}
                >
                  <Trash2 size={14} />
                </Button>
              </div>
            ))}
        </div>
      </div>
    </aside>
  );
}
