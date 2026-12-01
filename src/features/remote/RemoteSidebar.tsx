import type { ReactNode } from 'react';
import { ChevronsDownUp, FilePlus2, FolderOpen, FolderPlus, RefreshCw, Unplug } from 'lucide-react';
import { Button } from '../../components/primitives';
import { menuAnchor, type MenuAnchor } from '../../components/primitives/Menu';
import { TreeView, type TreeItem } from '../../components/workspace/TreeView';
import { t } from '../../i18n';
import { nameOf, type RemoteConnection, type RemoteEntry } from '../../platform/remote';

export type RemoteDraft = {
  /** Set when an existing row is being renamed in place. */
  id?: string;
  kind: 'file' | 'folder';
  parent: string;
  value: string;
  error?: string;
};

export function RemoteSidebar({
  connection,
  folder,
  active,
  lost,
  reconnecting,
  readOnly,
  entries,
  items,
  draft,
  selected,
  collapsed,
  hostsBlock,
  onMake,
  onPickFolder,
  onCollapseAll,
  onRefresh,
  onRefreshTree,
  onSelect,
  onRename,
  onDraftChange,
  onCommitDraft,
  onCancelDraft,
  onToggle,
  onOpen,
  onContextMenu,
  onDisconnect,
}: {
  connection: RemoteConnection | undefined;
  folder: string | undefined;
  active: string | null | undefined;
  lost: boolean | undefined;
  reconnecting: boolean;
  readOnly: boolean;
  entries: Record<string, RemoteEntry[] | 'loading' | undefined>;
  items(path: string): TreeItem[];
  draft: RemoteDraft | null;
  selected: string | null;
  collapsed: ReadonlySet<string>;
  hostsBlock: ReactNode;
  onMake(directory: boolean): void;
  onPickFolder(): void;
  onCollapseAll(): void;
  onRefresh(): void;
  onRefreshTree(): void;
  onSelect(path: string | null): void;
  onRename(path: string): void;
  onDraftChange(value: string): void;
  onCommitDraft(): void;
  onCancelDraft(): void;
  onToggle(path: string): void;
  onOpen(id: string): void;
  onContextMenu(menu: { anchor: MenuAnchor; path: string }): void;
  onDisconnect(): void;
}) {
  return (
    <div className="sf-ide-side remote-side">
      <div className="sf-ide-view-title">{connection ? t('资源管理器') : t('云主机')}</div>
      {folder && connection ? (
        <>
          <div className="sf-file-resources">
            <div className="sf-resource-heading">
              <span title={folder}>{nameOf(folder)}</span>
              {!readOnly ? (
                <>
                  <Button
                    variant="ghost"
                    iconOnly
                    aria-label={t('新建文件')}
                    tooltip={t('新建文件…')}
                    onClick={() => onMake(false)}
                  >
                    <FilePlus2 size={13} />
                  </Button>
                  <Button
                    variant="ghost"
                    iconOnly
                    aria-label={t('新建文件夹')}
                    tooltip={t('新建文件夹…')}
                    onClick={() => onMake(true)}
                  >
                    <FolderPlus size={13} />
                  </Button>
                </>
              ) : null}
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('打开文件夹')}
                tooltip={t('打开文件夹…')}
                onClick={onPickFolder}
              >
                <FolderOpen size={13} />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('折叠所有文件夹')}
                onClick={onCollapseAll}
              >
                <ChevronsDownUp size={13} />
              </Button>
              <Button variant="ghost" iconOnly aria-label={t('刷新')} onClick={onRefresh}>
                <RefreshCw size={13} />
              </Button>
            </div>
            <div
              className="sf-resource-tree"
              onPointerEnter={onRefreshTree}
              onClick={(event) => {
                if (!(event.target as Element).closest('[data-tree-id], button')) onSelect(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'F2' && !readOnly && !draft) {
                  const focused = (event.target as HTMLElement | null)?.closest<HTMLElement>(
                    '[data-tree-id]',
                  )?.dataset.treeId;
                  const target = focused || selected;
                  if (target) {
                    event.preventDefault();
                    onRename(target);
                  }
                }
              }}
            >
              {entries[folder] === 'loading' || entries[folder] === undefined ? (
                <p>{t('正在读取…')}</p>
              ) : items(folder).length || draft ? (
                <TreeView
                  label={t('云主机文件')}
                  items={items(folder)}
                  draft={
                    draft
                      ? {
                          ...draft,
                          // The tree's top level has no parent id.
                          parent: draft.parent === folder ? '' : draft.parent,
                          label: t(draft.kind === 'file' ? '文件名称' : '文件夹名称'),
                          onChange: onDraftChange,
                          onCommit: onCommitDraft,
                          onCancel: onCancelDraft,
                        }
                      : null
                  }
                  selectedId={selected ?? active ?? null}
                  collapsed={collapsed}
                  onToggle={onToggle}
                  onOpen={onOpen}
                  onContextMenu={(id, event) => {
                    event.preventDefault();
                    onSelect(id);
                    onContextMenu({ anchor: menuAnchor(event), path: id });
                  }}
                />
              ) : (
                <p>{t('这个文件夹是空的')}</p>
              )}
            </div>
          </div>
          <div className="remote-host-bar">
            <span
              className="remote-dot"
              data-state={lost ? (reconnecting ? 'connecting' : 'lost') : 'connected'}
              aria-hidden
            />
            <span title={connection.target}>SSH: {connection.target}</span>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('断开连接')}
              tooltip={t('断开连接')}
              onClick={onDisconnect}
            >
              <Unplug size={13} />
            </Button>
          </div>
        </>
      ) : (
        <div className="remote-side-hosts">{hostsBlock}</div>
      )}
    </div>
  );
}
