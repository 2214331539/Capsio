import type { RefObject } from 'react';
import { Folder, Languages, NotebookPen, Upload } from 'lucide-react';
import { Modal } from '../../components/Modal';
import { Button, Input } from '../../components/primitives';
import { Menu } from '../../components/primitives/Menu';
import { confirmAction } from '../../components/prompts';
import { t, translateError } from '../../i18n';
import type { LibraryEntry, LibraryPaper, LibraryScan } from '../../platform/library';
import { filename } from './library-paths';

export type LiteratureDialog = {
  kind: 'move' | 'relink';
  path: string;
  value: string;
} | null;

export type LiteratureMenuState = { path: string; x: number; y: number } | null;
export type MoveMenuState = { x: number; y: number; trigger: HTMLElement } | null;

export function LiteratureMenus({
  hostRef,
  scan,
  readOnly,
  busy,
  error,
  showNotes,
  clipboard,
  batchFolders,
  moveMenu,
  menu,
  target,
  targetEntry,
  targetFolder,
  binding,
  dialog,
  pageDrag,
  droppingInto,
  onCloseMoveMenu,
  onMoveBatchTo,
  onCloseMenu,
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
  batchFolders: { path: string; depth: number; label: string }[];
  moveMenu: MoveMenuState;
  menu: LiteratureMenuState;
  target: string;
  targetEntry: LibraryEntry | undefined;
  targetFolder: string;
  binding: LibraryPaper | undefined;
  dialog: LiteratureDialog;
  pageDrag: boolean;
  droppingInto: string;
  onCloseMoveMenu(): void;
  onMoveBatchTo(folder: string): void;
  onCloseMenu(): void;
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
        <Button role="menuitem" disabled={readOnly || !clipboard || !scan.root} onClick={onPaste}>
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
      </Menu>
      {dialog && (
        <Modal
          title={t({ move: '移动到', relink: '重新关联' }[dialog.kind])}
          onClose={onCloseDialog}
          busy={busy}
        >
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
      )}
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
