import { useEffect, useRef, useState } from 'react';
import { ChevronDown, LoaderCircle, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '../../components/primitives';
import { Menu, menuAnchor, type MenuAnchor } from '../../components/primitives/Menu';
import { t } from '../../i18n';
import type { Workspace } from '../../domain/workspace';
import type { AgentRuntime } from './agent-runtime';
import type { ChatRuntime } from './chat-runtime';
import type { Conversation } from './model';

export type AssistantMenu = {
  kind: 'sessions' | 'tools' | 'models' | 'permissions';
  anchor: MenuAnchor;
};

interface Props {
  scope: string;
  conversation: Conversation;
  history: Workspace['sessions'];
  runtime: AgentRuntime;
  chatRuntime: ChatRuntime;
  disabled: boolean;
  menu: AssistantMenu | null;
  onOpenMenu(kind: 'sessions' | 'tools', trigger: HTMLButtonElement): void;
  onCloseMenu(): void;
  onSelect(id: string): void;
  onRename(id: string, title: string): Promise<boolean>;
  onDelete(id: string): Promise<void>;
}

type RenameTarget = { id: string; place: 'header' | 'list'; value: string };

/** Conversation navigation reads task status; the runtimes still own execution. */
export function AssistantConversations({
  scope,
  conversation,
  history,
  runtime,
  chatRuntime,
  disabled,
  menu,
  onOpenMenu,
  onCloseMenu,
  onSelect,
  onRename,
  onDelete,
}: Props) {
  // `list` is the button that opened the conversation list: after deleting from
  // the right-click menu the list opens again, as it was.
  const [action, setAction] = useState<{
    id: string;
    place: 'header' | 'list';
    anchor: MenuAnchor;
    list?: HTMLElement | null;
  } | null>(null);
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const renameDone = useRef(false);
  const renameInput = useRef<HTMLInputElement>(null);
  const reopen = (list?: HTMLElement | null) => {
    if (list instanceof HTMLButtonElement && list.isConnected) onOpenMenu('sessions', list);
  };
  useEffect(() => {
    if (menu?.kind !== 'sessions')
      setRenaming((current) => (current?.place === 'list' ? null : current));
  }, [menu?.kind]);
  useEffect(() => {
    setRenaming((current) =>
      current?.place === 'header' && current.id !== conversation.id ? null : current,
    );
  }, [conversation.id, scope]);
  const renamingKey = renaming ? `${renaming.place}:${renaming.id}` : null;
  useEffect(() => {
    if (!renamingKey) return;
    const input = renameInput.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [renamingKey]);

  const headerTitle =
    conversation.messages.length || conversation.title !== t('新对话')
      ? conversation.title
      : t('新对话');
  const titleFor = (id: string) => {
    const item = history.find((entry) => entry.id === id);
    if (item) return String(item.title || t('历史对话'));
    return id === conversation.id ? headerTitle : t('历史对话');
  };
  function startRename(id: string, place: 'header' | 'list', initial: string) {
    if (disabled) return;
    renameDone.current = false;
    setAction(null);
    if (place === 'header') onCloseMenu();
    setRenaming({ id, place, value: initial });
  }
  function cancelRename() {
    renameDone.current = true;
    setRenaming(null);
  }
  async function commitRename(target: RenameTarget) {
    if (renameDone.current) return;
    renameDone.current = true;
    setRenaming(null);
    const trimmed = target.value.trim();
    if (!trimmed) return;
    await onRename(target.id, trimmed);
  }
  function closeSessionsMenu() {
    if (renaming?.place === 'list') void commitRename(renaming);
    onCloseMenu();
  }

  // Finds past chats by title or by what was said in them.
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = (item: Workspace['sessions'][number]) =>
    !needle ||
    String(item.title ?? '')
      .toLowerCase()
      .includes(needle) ||
    (Array.isArray(item.messages) &&
      item.messages.some(
        (message: { text?: unknown }) =>
          typeof message?.text === 'string' && message.text.toLowerCase().includes(needle),
      ));
  const backgroundTasks = [...runtime.tasks.values(), ...chatRuntime.tasks.values()].filter(
    (task) =>
      task.projectId === scope &&
      task.conversationId !== conversation.id &&
      (task.saveError || ('state' in task ? runtime.pending(task) : task.pending || task.saving)),
  );
  const actionSaved = action ? history.some((entry) => entry.id === action.id) : false;
  const agentTask = action ? runtime.get(scope, action.id) : undefined;
  const chatTask = action ? chatRuntime.get(scope, action.id) : undefined;
  const deleteDisabled =
    disabled ||
    !actionSaved ||
    !!(agentTask && (runtime.pending(agentTask) || agentTask.saveError)) ||
    !!(chatTask && (chatTask.pending || chatTask.saving || chatTask.saveError));

  return (
    <>
      <div className="sf-ai-session-header">
        {renaming?.place === 'header' && renaming.id === conversation.id ? (
          <input
            ref={renameInput}
            className="sf-ai-session-rename"
            type="text"
            value={renaming.value}
            maxLength={120}
            aria-label={t('重命名对话')}
            autoFocus
            onChange={(event) =>
              setRenaming((current) => (current ? { ...current, value: event.target.value } : null))
            }
            onBlur={() => void commitRename(renaming)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                void commitRename(renaming);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelRename();
              }
            }}
          />
        ) : (
          <Button
            variant="ghost"
            className="sf-ai-session-title"
            aria-label={t('当前 AI 对话')}
            aria-haspopup="menu"
            aria-expanded={menu?.kind === 'sessions'}
            disabled={disabled}
            title={headerTitle}
            onClick={(event) => onOpenMenu('sessions', event.currentTarget)}
            onDoubleClick={(event) => {
              if (disabled) return;
              event.preventDefault();
              startRename(conversation.id, 'header', headerTitle);
            }}
            onContextMenu={(event) => {
              if (disabled) return;
              event.preventDefault();
              event.stopPropagation();
              onCloseMenu();
              setAction({
                id: conversation.id,
                place: 'header',
                anchor: menuAnchor(event),
              });
            }}
            onKeyDown={(event) => {
              if (disabled) return;
              if (event.key === 'F2') {
                event.preventDefault();
                startRename(conversation.id, 'header', headerTitle);
              } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault();
                onCloseMenu();
                setAction({
                  id: conversation.id,
                  place: 'header',
                  anchor: menuAnchor(event),
                });
              }
            }}
          >
            <span>{headerTitle}</span>
            <ChevronDown size={12} />
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('新建 AI 对话')}
          tooltip={t('新建 AI 对话')}
          disabled={disabled}
          onClick={() => onSelect('')}
        >
          <Plus size={15} />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('对话选项')}
          aria-haspopup="menu"
          aria-expanded={menu?.kind === 'tools'}
          onClick={(event) => onOpenMenu('tools', event.currentTarget)}
        >
          <MoreHorizontal size={16} />
        </Button>
      </div>
      {backgroundTasks.length ? (
        <div className="sf-ai-background-tasks" aria-label={t('后台任务')}>
          {backgroundTasks.map((task) => (
            <Button
              key={task.conversationId}
              variant="ghost"
              size="sm"
              onClick={() => onSelect(task.conversationId)}
            >
              <LoaderCircle className="sf-ai-spinner" size={12} />
              <span>
                {String(
                  history.find((item) => item.id === task.conversationId)?.title ?? t('历史对话'),
                )}
              </span>
              <span>
                {task.saveError
                  ? t('待保存')
                  : 'state' in task
                    ? task.state.phase === 'waiting'
                      ? t('等待审批')
                      : task.state.phase === 'stopping'
                        ? t('正在中止…')
                        : t('运行中')
                    : task.stopping
                      ? t('正在中止…')
                      : t('运行中')}
              </span>
            </Button>
          ))}
        </div>
      ) : null}
      <Menu
        anchor={menu?.kind === 'sessions' ? menu.anchor : null}
        label={t('历史对话')}
        onClose={closeSessionsMenu}
      >
        <Button role="menuitem" variant="ghost" onClick={() => onSelect('')}>
          <Plus size={14} />
          {t('新建 AI 对话')}
        </Button>
        {history.length > 6 ? (
          <input
            className="sf-ai-session-search"
            type="search"
            value={query}
            placeholder={t('搜索对话')}
            aria-label={t('搜索对话')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
        ) : null}
        <div className="sf-ai-session-list">
          {[...history]
            .filter(matches)
            .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
            .map((item) => {
              const itemTitle = String(item.title || t('历史对话'));
              const task = runtime.get(scope, item.id);
              const running =
                (task && runtime.pending(task)) || chatRuntime.get(scope, item.id)?.pending;
              if (renaming?.place === 'list' && renaming.id === item.id) {
                return (
                  <div key={item.id} className="sf-ai-session-row is-editing">
                    <input
                      ref={renameInput}
                      className="sf-ai-session-row-rename"
                      type="text"
                      value={renaming.value}
                      maxLength={120}
                      aria-label={t('重命名对话')}
                      autoFocus
                      onClick={(event) => event.stopPropagation()}
                      onContextMenu={(event) => event.stopPropagation()}
                      onChange={(event) =>
                        setRenaming((current) =>
                          current ? { ...current, value: event.target.value } : null,
                        )
                      }
                      onBlur={() => void commitRename(renaming)}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void commitRename(renaming);
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          cancelRename();
                        }
                      }}
                    />
                  </div>
                );
              }
              return (
                <div key={item.id} className="sf-ai-session-row">
                  <Button
                    role="menuitemradio"
                    aria-checked={item.id === conversation.id}
                    variant="ghost"
                    onContextMenu={(event) => {
                      if (disabled) return;
                      event.preventDefault();
                      event.stopPropagation();
                      // The list stays open under the right-click menu.
                      setAction({
                        id: item.id,
                        place: 'list',
                        anchor: menuAnchor(event),
                        list: menu?.anchor.trigger,
                      });
                    }}
                    onKeyDown={(event) => {
                      if (disabled) return;
                      if (event.key === 'F2') {
                        event.preventDefault();
                        event.stopPropagation();
                        startRename(item.id, 'list', itemTitle);
                      } else if (
                        event.key === 'ContextMenu' ||
                        (event.shiftKey && event.key === 'F10')
                      ) {
                        event.preventDefault();
                        setAction({
                          id: item.id,
                          place: 'list',
                          anchor: menuAnchor(event),
                          list: menu?.anchor.trigger,
                        });
                      }
                    }}
                    onClick={() => onSelect(item.id)}
                  >
                    <span className="sf-ai-session-name">{itemTitle}</span>
                    {running ? (
                      <LoaderCircle
                        className="sf-ai-spinner"
                        size={12}
                        aria-label={t('任务进行中')}
                      />
                    ) : null}
                  </Button>
                  {disabled ? null : (
                    <button
                      type="button"
                      tabIndex={-1}
                      className="sf-ai-session-row-edit"
                      aria-label={t('重命名 {title}', { title: itemTitle })}
                      title={t('重命名对话')}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation();
                        startRename(item.id, 'list', itemTitle);
                      }}
                    >
                      <Pencil size={12} />
                    </button>
                  )}
                </div>
              );
            })}
        </div>
      </Menu>
      <Menu
        anchor={action?.anchor ?? null}
        label={t('对话操作')}
        nested={action?.place === 'list'}
        onClose={() => setAction(null)}
      >
        {action ? (
          <>
            <Button
              variant="ghost"
              role="menuitem"
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                startRename(action.id, action.place, titleFor(action.id));
              }}
            >
              <Pencil size={14} />
              {t('重命名对话')}
            </Button>
            {actionSaved ? (
              <>
                <div role="separator" className="sf-menu-separator" />
                <Button
                  variant="ghost"
                  role="menuitem"
                  className="sf-menu-danger"
                  disabled={deleteDisabled}
                  onClick={() => void onDelete(action.id).finally(() => reopen(action.list))}
                >
                  <Trash2 size={14} />
                  {t('删除对话')}
                </Button>
              </>
            ) : null}
          </>
        ) : null}
      </Menu>
    </>
  );
}
