import { useEffect, useMemo, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, FileText, Folder, FolderPlus, Languages, NotebookPen, Upload } from 'lucide-react';
import { Modal } from '../../components/Modal';
import { Button, Input } from '../../components/primitives';
import { Menu } from '../../components/primitives/Menu';
import { confirmAction } from '../../components/prompts';
import { t, translateError } from '../../i18n';
import type { LibraryEntry, LibraryPaper, LibraryScan } from '../../platform/library';
import { filename, parent } from './library-paths';

export type LiteratureDialog =
  { kind: 'move'; paths: string[] } | { kind: 'relink'; path: string; value: string } | null;

export type LiteratureTabMenu = {
  pane: 'main' | 'note';
  id: string;
  pinned?: boolean;
  hasOthers: boolean;
  hasRight: boolean;
};

export type LiteratureMenuState = {
  path: string;
  x: number;
  y: number;
  tab?: LiteratureTabMenu;
} | null;
export type MoveMenuState = { x: number; y: number; trigger: HTMLElement } | null;

type FolderOption = { path: string; depth: number; label: string };

function MoveFolderDialog({
  paths,
  folders,
  busy,
  error,
  onMoveTo,
  onCreateFolder,
  onClose,
}: {
  paths: string[];
  folders: FolderOption[];
  busy: boolean;
  error: string;
  onMoveTo(folder: string): void;
  onCreateFolder(parentFolder: string, name: string): Promise<string | null>;
  onClose(): void;
}) {
  const [filter, setFilter] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState('');

  useEffect(() => {
    setFilter('');
    setChosen(null);
    setCreating(false);
    setNewName('');
    setCreateError('');
  }, [paths]);

  const commonParent = useMemo(() => {
    if (!paths.length) return null;
    const first = parent(paths[0]);
    return paths.every((p) => parent(p) === first) ? first : null;
  }, [paths]);

  const visibleFolders = useMemo(() => {
    const term = filter.trim().toLocaleLowerCase();
    if (!term) return folders;
    return folders.filter(
      (folder) =>
        folder.label.toLocaleLowerCase().includes(term) ||
        folder.path.toLocaleLowerCase().includes(term),
    );
  }, [filter, folders]);

  const canConfirm = chosen !== null && chosen !== commonParent && !busy;
  const chosenOption = chosen !== null ? folders.find((f) => f.path === chosen) : undefined;

  async function submitNewFolder() {
    const trimmed = newName.trim();
    if (!trimmed) return;
    if (/[\\/:*?"<>|]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
      setCreateError(t('名称不能包含 \\ / : * ? " < > |'));
      return;
    }
    setCreateError('');
    const base = chosen ?? '';
    const createdPath = await onCreateFolder(base, trimmed);
    if (createdPath) {
      setChosen(createdPath);
      setCreating(false);
      setNewName('');
    }
  }

  return (
    <Modal title={t('移动到文件夹')} className="library-move-modal" onClose={onClose} busy={busy}>
      <div className="library-move-body">
        <p className="library-move-summary">
          {paths.length === 1
            ? t('将“{name}”移至目标文件夹（关联论文笔记会一并移动）', {
                name: filename(paths[0]),
              })
            : t('将选中的 {count} 项移至目标文件夹（关联论文笔记会一并移动）', {
                count: paths.length,
              })}
        </p>
        {folders.length > 5 ? (
          <Input
            aria-label={t('筛选目标文件夹')}
            placeholder={t('筛选目标文件夹…')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            disabled={busy}
          />
        ) : null}
        <div className="library-move-list" role="listbox" aria-label={t('目标文件夹列表')}>
          {visibleFolders.map((folder) => {
            const isCurrent = folder.path === commonParent;
            const isSelected = folder.path === chosen;
            return (
              <button
                key={folder.path || '/'}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={busy}
                className={`library-move-option${isSelected ? ' is-selected' : ''}`}
                style={{ paddingInlineStart: 10 + Math.min(folder.depth, 5) * 16 }}
                onClick={() => setChosen(folder.path)}
                onDoubleClick={() => {
                  if (!isCurrent && !busy) onMoveTo(folder.path);
                }}
              >
                <Folder size={14} />
                <span className="library-move-name" title={folder.path || folder.label}>
                  {folder.label}
                </span>
                {folder.depth === 0 ? (
                  <span className="library-move-tag">{t('根目录')}</span>
                ) : null}
                {isCurrent ? (
                  <span className="library-move-tag">{t('当前位置')}</span>
                ) : isSelected ? (
                  <Check size={14} className="library-move-check" />
                ) : null}
              </button>
            );
          })}
          {!visibleFolders.length ? (
            <p className="library-move-empty">{t('没有匹配的文件夹')}</p>
          ) : null}
        </div>
        {creating ? (
          <div className="library-move-create">
            <Input
              aria-label={t('新文件夹名称')}
              placeholder={
                chosenOption && chosenOption.path
                  ? t('在“{folder}”下新建文件夹', { folder: chosenOption.label })
                  : t('在根目录新建文件夹')
              }
              value={newName}
              autoFocus
              disabled={busy}
              onChange={(e) => {
                setNewName(e.target.value);
                setCreateError('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitNewFolder();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setCreating(false);
                  setCreateError('');
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              disabled={busy || !newName.trim()}
              onClick={() => void submitNewFolder()}
            >
              {t('创建')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setCreating(false);
                setCreateError('');
              }}
            >
              {t('取消')}
            </Button>
          </div>
        ) : null}
        {createError ? <p role="alert">{createError}</p> : null}
        {error ? <p role="alert">{translateError(error)}</p> : null}
        <div className="library-move-footer">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || creating}
            onClick={() => setCreating(true)}
          >
            <FolderPlus size={14} />
            {t('新建文件夹')}
          </Button>
          <span className="spacer" />
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            {t('取消')}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={!canConfirm}
            onClick={() => {
              if (chosen !== null) onMoveTo(chosen);
            }}
          >
            {chosenOption && canConfirm
              ? t('移动到“{folder}”', { folder: chosenOption.label })
              : t('移动到此处')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function LiteratureMenus({
  hostRef,
  scan,
  readOnly,
  busy,
  error,
  showNotes,
  clipboard,
  batchFolders,
  moveDialogFolders,
  moveMenu,
  menu,
  target,
  targetEntry,
  targetFolder,
  binding,
  dialog,
  pageDrag,
  droppingInto,
  canReopenTab,
  onCloseMoveMenu,
  onMoveBatchTo,
  onMoveDialogTo,
  onCreateFolderInMove,
  onCloseMenu,
  onTabClose,
  onTabCloseOthers,
  onTabCloseRight,
  onReopenClosedTab,
  onStartFolder,
  onStartRename,
  onCutTarget,
  onCopyTarget,
  onCommandMove,
  onPaste,
  onShowNote,
  onShowTranslation,
  onRevealExternal,
  onDeleteTarget,
  onToggleShowNotes,
  onDetach,
  onDialogChange,
  onCloseDialog,
  onSubmitDialog,
}: {
  hostRef: RefObject<HTMLDivElement | null>;
  scan: LibraryScan;
  readOnly: boolean;
  busy: boolean;
  error: string;
  showNotes: boolean;
  clipboard: { paths: string[]; copy: boolean } | null;
  batchFolders: FolderOption[];
  moveDialogFolders: FolderOption[];
  moveMenu: MoveMenuState;
  menu: LiteratureMenuState;
  target: string;
  targetEntry: LibraryEntry | undefined;
  targetFolder: string;
  binding: LibraryPaper | undefined;
  dialog: LiteratureDialog;
  pageDrag: boolean;
  droppingInto: string;
  canReopenTab: boolean;
  onCloseMoveMenu(): void;
  onMoveBatchTo(folder: string): void;
  onMoveDialogTo(paths: string[], folder: string): void;
  onCreateFolderInMove(parentFolder: string, name: string): Promise<string | null>;
  onCloseMenu(): void;
  onTabClose(tab: LiteratureTabMenu): void;
  onTabCloseOthers(tab: LiteratureTabMenu): void;
  onTabCloseRight(tab: LiteratureTabMenu): void;
  onReopenClosedTab(): void;
  onStartFolder(folder: string): void;
  onStartRename(): void;
  onCutTarget(): void;
  onCopyTarget(): void;
  onCommandMove(): void;
  onPaste(): void;
  onShowNote(path: string): void;
  onShowTranslation(path: string): void;
  onRevealExternal(path: string): void;
  onDeleteTarget(path: string): void;
  onToggleShowNotes(): void;
  onDetach(): void;
  onDialogChange(value: string): void;
  onCloseDialog(): void;
  onSubmitDialog(): void;
}) {
  return (
    <>
      <Menu
        anchor={moveMenu ? { ...moveMenu, placement: 'top' } : null}
        label={t('移动到')}
        onClose={onCloseMoveMenu}
      >
        {batchFolders.map((folder) => (
          <Button
            key={folder.path || '/'}
            role="menuitem"
            style={{ paddingInlineStart: 8 + Math.min(folder.depth, 4) * 12 }}
            onClick={() => onMoveBatchTo(folder.path)}
          >
            <Folder size={14} />
            {folder.label}
          </Button>
        ))}
      </Menu>
      <Menu
        anchor={
          menu
            ? {
                x: menu.x,
                y: menu.y,
                trigger: hostRef.current?.querySelector<HTMLElement>(
                  '[role="treeitem"][tabindex="0"]',
                ),
              }
            : null
        }
        label={t('文献操作')}
        onClose={onCloseMenu}
      >
        {menu?.tab ? (
          <>
            {!menu.tab.pinned ? (
              <Button
                role="menuitem"
                onClick={() => {
                  const tab = menu.tab!;
                  onCloseMenu();
                  onTabClose(tab);
                }}
              >
                {t('关闭标签')}
              </Button>
            ) : null}
            <Button
              role="menuitem"
              disabled={!menu.tab.hasOthers}
              onClick={() => {
                const tab = menu.tab!;
                onCloseMenu();
                onTabCloseOthers(tab);
              }}
            >
              {t('关闭其他标签')}
            </Button>
            <Button
              role="menuitem"
              disabled={!menu.tab.hasRight}
              onClick={() => {
                const tab = menu.tab!;
                onCloseMenu();
                onTabCloseRight(tab);
              }}
            >
              {t('关闭右侧标签')}
            </Button>
            {menu.tab.pane === 'main' ? (
              <Button
                role="menuitem"
                disabled={!canReopenTab}
                onClick={() => {
                  onCloseMenu();
                  onReopenClosedTab();
                }}
              >
                {t('重新打开已关闭标签')}
              </Button>
            ) : null}
            {menu.path ? <div role="separator" className="sf-menu-separator" /> : null}
          </>
        ) : null}
        {!menu?.tab || menu.path ? (
          <>
            <Button disabled={readOnly} role="menuitem" onClick={() => onStartFolder(targetFolder)}>
              {t('新建文件夹')}
            </Button>
            {target && (
              <>
                <Button disabled={readOnly} role="menuitem" onClick={onStartRename}>
                  {t('重命名')}
                </Button>
                <Button role="menuitem" disabled={readOnly} onClick={onCutTarget}>
                  {t('剪切')}
                </Button>
                <Button role="menuitem" onClick={onCopyTarget}>
                  {t('复制')}
                </Button>
                <Button disabled={readOnly} role="menuitem" onClick={onCommandMove}>
                  {t('移动到')}
                </Button>
              </>
            )}
            <Button
              role="menuitem"
              disabled={readOnly || !clipboard || !scan.root}
              onClick={onPaste}
            >
              {t('粘贴')}
            </Button>
            {(binding || targetEntry?.pdf) && (
              <Button
                role="menuitem"
                onClick={() => {
                  onCloseMenu();
                  onShowNote(target);
                }}
              >
                <NotebookPen />
                {t('打开论文笔记')}
              </Button>
            )}
            {(binding || targetEntry?.pdf) && (
              <Button
                role="menuitem"
                onClick={() => {
                  onCloseMenu();
                  onShowTranslation(target);
                }}
              >
                <Languages />
                {t('全文翻译')}
              </Button>
            )}
            <Button
              role="menuitem"
              disabled={!scan.root}
              onClick={() => {
                onRevealExternal(target);
                onCloseMenu();
              }}
            >
              {t('在文件管理器中显示')}
            </Button>
            {target && (
              <Button
                role="menuitem"
                disabled={readOnly}
                onClick={async () => {
                  onCloseMenu();
                  if (
                    await confirmAction(
                      targetEntry?.directory
                        ? t('将文件夹“{name}”及其全部内容、关联笔记移入系统回收站？', {
                            name: filename(target),
                          })
                        : targetEntry?.pdf
                          ? t('将“{name}”及对应笔记移入系统回收站？', { name: filename(target) })
                          : t('将文件“{name}”移入系统回收站？', { name: filename(target) }),
                    )
                  )
                    onDeleteTarget(target);
                }}
              >
                {t('移入回收站')}
              </Button>
            )}
            <Button
              role="menuitemcheckbox"
              aria-checked={showNotes}
              onClick={() => {
                onToggleShowNotes();
                onCloseMenu();
              }}
            >
              {t('显示笔记文件')}
            </Button>
            <Button
              role="menuitem"
              disabled={!scan.root}
              onClick={async () => {
                onCloseMenu();
                if (await confirmAction(t('解除目录关联不会删除文件，是否继续？'))) onDetach();
              }}
            >
              {t('解除目录关联')}
            </Button>
          </>
        ) : null}
      </Menu>
      {dialog?.kind === 'move' ? (
        <MoveFolderDialog
          paths={dialog.paths}
          folders={moveDialogFolders}
          busy={busy}
          error={error}
          onMoveTo={(folder) => onMoveDialogTo(dialog.paths, folder)}
          onCreateFolder={onCreateFolderInMove}
          onClose={onCloseDialog}
        />
      ) : null}
      {dialog?.kind === 'relink' ? (
        <Modal title={t('重新关联')} onClose={onCloseDialog} busy={busy}>
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              onSubmitDialog();
            }}
          >
            <Input
              aria-label={t('相对路径')}
              value={dialog.value}
              autoFocus
              onChange={(e) => onDialogChange(e.target.value)}
              disabled={busy}
            />
            {error && <p role="alert">{translateError(error)}</p>}
            <Button type="submit" disabled={busy || !dialog.value.trim()}>
              {t('保存')}
            </Button>
          </form>
        </Modal>
      ) : null}
      <div className="library-drop-overlay" data-open={pageDrag} aria-hidden="true">
        <div className="library-drop-card">
          <Upload />
          <strong>{t('松开导入')}</strong>
          <small>{t('导入到 {folder}', { folder: droppingInto })}</small>
        </div>
      </div>
    </>
  );
}

export function LibraryDragGhost({
  drag,
  root,
}: {
  drag: { paths: string[]; x: number; y: number; target: string | null; copy: boolean } | null;
  root: string | null;
}) {
  if (!drag) return null;
  return createPortal(
    <div
      className="library-drag-ghost"
      aria-hidden="true"
      style={{ transform: `translate3d(${drag.x + 14}px, ${drag.y + 12}px, 0)` }}
    >
      <FileText size={13} />
      <span className="library-drag-ghost-name">
        {drag.paths.length > 1
          ? t('已选 {count} 项', { count: drag.paths.length })
          : filename(drag.paths[0])}
      </span>
      {drag.target !== null ? (
        <span className="library-drag-ghost-dest">
          {t(drag.copy ? '复制到 {folder}' : '移动到 {folder}', {
            folder: drag.target || filename(root ?? t('文献库')),
          })}
        </span>
      ) : null}
    </div>,
    document.body,
  );
}
