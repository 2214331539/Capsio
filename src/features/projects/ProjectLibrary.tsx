import { useMemo, useState } from 'react';
import { isTrashed } from '../notes/model';
import { useStore } from 'zustand';
import {
  ArrowUpDown,
  Check,
  ChevronDown,
  FolderClosed,
  FolderPlus,
  LayoutGrid,
  List,
  MoreHorizontal,
  Plus,
  Search,
} from 'lucide-react';
import { t, translateError } from '../../i18n';
import { relativeTime } from '../../i18n/format';
import { Button, Input, segmentThumb } from '../../components/primitives';
import { toastUndo } from '../../components/feedback';
import { Menu, menuAnchor, type MenuAnchor } from '../../components/primitives/Menu';
import { ViewTransition } from '../../components/workspace/ViewTransition';
import type { Project } from '../../domain/workspace';
import type { WorkspaceStore } from '../../stores/workspace';
import { nativeLibrary } from '../../platform/library';
import { useCloud } from './cloud';
import { ProjectActions, type ProjectAction } from './ProjectActions';
import { DeleteProjectDialog, ShareProjectDialog } from './ProjectDialogs';
import { CenterEmpty, CenterHeader, MiniCover, ProjectCoverArt } from './ProjectCover';
import {
  coverColor,
  filterProjects,
  lastActive,
  personalProjects,
  readOpened,
  sortProjects,
  type ProjectFilter,
  type ProjectSort,
} from './model';
import './project-library.css';
import { storageKeys } from '../../domain/storage-keys';

const sortLabels: Record<ProjectSort, string> = {
  opened: '最近打开',
  updated: '最近更新',
  name: '名称',
  created: '创建时间',
};

function readSetting<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key) as T | null;
    return value && allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}
function writeSetting(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Optional display preference. */
  }
}

type Dialog = { kind: 'delete'; project: Project } | { kind: 'share'; project: Project };

/** “我的项目”: my own projects; signed in, the ones from my other computers arrive by themselves. */
export function ProjectLibrary({
  store,
  onOpen,
  onNew,
  onEdit,
  onShared,
}: {
  store: WorkspaceStore;
  onOpen(id: string): void;
  onNew(): void;
  onEdit(project: Project): void;
  onShared(id: string): void;
}) {
  const data = useStore(store, (s) => s.data)!;
  const busy = useStore(store, (s) => s.busy);
  const cloud = useCloud();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ProjectFilter>('all');
  const [sort, setSort] = useState<ProjectSort>(() =>
    readSetting(storageKeys.projectsSort, ['opened', 'updated', 'name', 'created'], 'opened'),
  );
  const [view, setView] = useState<'grid' | 'list'>(() =>
    readSetting(storageKeys.projectsView, ['grid', 'list'], 'grid'),
  );
  const [context, setContext] = useState<{ project: Project; anchor: MenuAnchor } | null>(null);
  const [sortMenu, setSortMenu] = useState<MenuAnchor | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [error, setError] = useState('');
  const opened = useMemo(readOpened, [data]);
  const signedIn = !!cloud.state?.authenticated;
  const mine = personalProjects(data);
  const counts = {
    all: mine.filter((p) => !p.archived).length,
    archived: mine.filter((p) => p.archived).length,
  };
  const projects = sortProjects(filterProjects(mine, filter, query), sort, opened);
  const total = projects.length;
  function choose(next: 'grid' | 'list') {
    setView(next);
    writeSetting(storageKeys.projectsView, next);
  }
  /** Archives or brings back a project at once; the toast takes it back. */
  async function toggle(project: Project, key: 'archived') {
    const set = (on: boolean) =>
      store.getState().update((value) => {
        const target = value.projects.find((entry) => entry.id === project.id);
        if (target) {
          target[key] = on;
          target.updatedAt = new Date().toISOString();
        }
      });
    const on = !project[key];
    if (await set(on))
      toastUndo(t(on ? '已归档“{name}”' : '已恢复“{name}”', { name: project.name }), async () => {
        await set(!on);
      });
  }
  function act(project: Project, action: ProjectAction) {
    setContext(null);
    setError('');
    if (action === 'open') onOpen(project.id);
    else if (action === 'edit') onEdit(project);
    else if (action === 'archive') void toggle(project, 'archived');
    else if (action === 'delete') {
      store.getState().clearMessage();
      setDialog({ kind: 'delete', project });
    } else if (action === 'share') setDialog({ kind: 'share', project });
    else if (action === 'reveal')
      void nativeLibrary
        .external(project.id, '', false)
        .catch((reason) => setError(translateError(String(reason))));
  }
  const contextEvents = (project: Project) => ({
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      if (!busy)
        setContext({
          project,
          anchor: {
            ...menuAnchor(event),
            trigger: event.currentTarget.querySelector<HTMLButtonElement>('button'),
          },
        });
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        if (!busy)
          setContext({
            project,
            anchor: { ...menuAnchor(event), trigger: event.target as HTMLElement },
          });
      }
    },
  });
  const menuButton = (project: Project, className = '') => (
    <Button
      variant="ghost"
      iconOnly
      className={`project-menu-button ${className}`}
      disabled={busy}
      aria-label={t('项目操作 {name}', { name: project.name })}
      aria-haspopup="menu"
      aria-expanded={context?.project.id === project.id}
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setContext({
          project,
          anchor: { x: rect.right - 220, y: rect.bottom + 4, trigger: event.currentTarget },
        });
      }}
    >
      <MoreHorizontal />
    </Button>
  );
  const meta = (project: Project) =>
    project.archived
      ? t('已归档')
      : sort === 'created'
        ? t('创建于 {date}', { date: relativeTime(project.createdAt) })
        : sort === 'updated'
          ? t('{time}更新', { time: relativeTime(project.updatedAt ?? project.createdAt) })
          : t('{time}打开', { time: relativeTime(lastActive(project, opened)) });
  const chip = (value: ProjectFilter, label: string) => (
    <Button
      variant="ghost"
      size="sm"
      className="center-chip"
      aria-pressed={filter === value}
      onClick={() => setFilter(value)}
    >
      {label}
    </Button>
  );
  const emptyAll = !mine.length;
  return (
    <section className="center-page" aria-label={t('我的项目')}>
      <CenterHeader title={t('我的项目')}>
        <Button variant="primary" disabled={busy} onClick={onNew} data-tour="new-project">
          <FolderPlus />
          {t('新建项目')}
        </Button>
      </CenterHeader>
      {emptyAll ? (
        <div className="center-scroll">
          <CenterEmpty
            icon={<FolderClosed />}
            title={t('还没有项目')}
            children={t('一个课题建一个项目，文献、代码和稿件都放在里面。')}
            actions={
              <Button variant="primary" disabled={busy} onClick={onNew}>
                <Plus />
                {t('新建项目')}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="center-scroll">
          <div className="center-toolbar">
            {counts.archived || filter === 'archived' ? (
              <div className="center-chips" role="group" aria-label={t('筛选项目')}>
                {chip('all', t('进行中'))}
                {chip('archived', t('已归档'))}
              </div>
            ) : null}
            <span className="spacer" />
            <label className="center-search-field">
              <Search aria-hidden="true" />
              <Input
                type="search"
                aria-label={t('搜索项目')}
                placeholder={t('筛选项目')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <Button
              variant="ghost"
              size="sm"
              aria-haspopup="menu"
              aria-label={t('排序：{order}', { order: t(sortLabels[sort]) })}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setSortMenu({ x: rect.left, y: rect.bottom + 4, trigger: event.currentTarget });
              }}
            >
              <ArrowUpDown />
              {t(sortLabels[sort])}
              <ChevronDown />
            </Button>
            <div
              ref={segmentThumb}
              className="center-view-switch"
              role="group"
              aria-label={t('项目显示方式')}
            >
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('书架视图')}
                aria-pressed={view === 'grid'}
                onClick={() => choose('grid')}
              >
                <LayoutGrid />
              </Button>
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('列表视图')}
                aria-pressed={view === 'list'}
                onClick={() => choose('list')}
              >
                <List />
              </Button>
            </div>
          </div>
          {error ? (
            <p role="alert" className="error-text center-error">
              {error}
            </p>
          ) : null}
          {!total ? (
            filter === 'archived' && !query ? (
              <CenterEmpty icon={<FolderClosed />} title={t('没有已归档的项目')} />
            ) : (
              <CenterEmpty
                icon={<Search />}
                title={t('没有符合条件的项目')}
                actions={
                  <Button
                    onClick={() => {
                      setQuery('');
                      setFilter('all');
                    }}
                  >
                    {t('清除筛选')}
                  </Button>
                }
              />
            )
          ) : (
            <ViewTransition viewKey={view} className="sf-view-stack--flow">
              {view === 'grid' ? (
                <div className="project-shelf" aria-label={t('项目书架')}>
                  {projects.map((project) => (
                    <article {...contextEvents(project)} className="project-book" key={project.id}>
                      <div className="project-book-binding">
                        <button
                          type="button"
                          className="project-cover"
                          aria-label={project.name}
                          title={project.question || project.name}
                          data-press
                          disabled={busy}
                          onClick={() => onOpen(project.id)}
                        >
                          <ProjectCoverArt
                            name={project.name}
                            field={project.field}
                            question={project.question}
                            color={coverColor(project)}
                            archived={project.archived}
                          />
                        </button>
                        {menuButton(project, 'on-cover')}
                      </div>
                      <span className="project-book-meta">{meta(project)}</span>
                    </article>
                  ))}
                  {filter === 'all' && !query ? (
                    <button
                      type="button"
                      className="project-new-book"
                      data-press
                      disabled={busy}
                      onClick={onNew}
                    >
                      <Plus />
                      <span>{t('新建项目')}</span>
                    </button>
                  ) : null}
                </div>
              ) : (
                <div className="center-table-wrap">
                  <table className="center-table project-list" aria-label={t('项目列表')}>
                    <thead>
                      <tr>
                        <th>{t('名称')}</th>
                        <th className="wide-only">{t('内容')}</th>
                        <th>{t(sortLabels[sort])}</th>
                        <th>
                          <span className="sr-only">{t('项目操作')}</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {projects.map((project) => {
                        const notes = data.records.filter(
                          (record) => record.project === project.id && !isTrashed(record),
                        ).length;
                        const runs = data.runs.filter((run) => run.project === project.id).length;
                        return (
                          <tr key={project.id} {...contextEvents(project)}>
                            <td>
                              <button
                                type="button"
                                className="center-row-open"
                                aria-label={project.name}
                                disabled={busy}
                                onClick={() => onOpen(project.id)}
                              >
                                <MiniCover color={coverColor(project)} />
                                <span>
                                  <strong>
                                    <span>{project.name}</span>
                                    {project.archived ? <em>{t('已归档')}</em> : null}
                                  </strong>
                                </span>
                              </button>
                            </td>
                            <td className="wide-only muted">
                              {t('笔记 {notes} · 运行 {runs}', { notes, runs })}
                            </td>
                            <td className="muted">
                              {relativeTime(
                                sort === 'created'
                                  ? project.createdAt
                                  : sort === 'updated'
                                    ? (project.updatedAt ?? project.createdAt)
                                    : lastActive(project, opened),
                              )}
                            </td>
                            <td className="center-row-actions">{menuButton(project)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </ViewTransition>
          )}
        </div>
      )}
      <Menu
        anchor={context?.anchor ?? null}
        label={context?.project.name ?? t('项目操作')}
        onClose={() => setContext(null)}
      >
        {context ? (
          <ProjectActions
            project={context.project}
            busy={busy}
            signedIn={signedIn}
            reachable={cloud.reachable}
            onAction={(action) => act(context.project, action)}
          />
        ) : null}
      </Menu>
      <Menu anchor={sortMenu} label={t('排序方式')} onClose={() => setSortMenu(null)}>
        {(Object.keys(sortLabels) as ProjectSort[]).map((value) => (
          <Button
            key={value}
            role="menuitemradio"
            aria-checked={sort === value}
            variant="ghost"
            onClick={() => {
              setSort(value);
              writeSetting(storageKeys.projectsSort, value);
              setSortMenu(null);
            }}
          >
            <span className="center-menu-check">{sort === value ? <Check /> : null}</span>
            {t(sortLabels[value])}
          </Button>
        ))}
      </Menu>
      {dialog?.kind === 'delete' ? (
        <DeleteProjectDialog
          store={store}
          project={dialog.project}
          onClose={() => setDialog(null)}
          onArchive={() => {
            const project = dialog.project;
            setDialog(null);
            void toggle(project, 'archived');
          }}
        />
      ) : null}
      {dialog?.kind === 'share' ? (
        <ShareProjectDialog
          store={store}
          projectId={dialog.project.id}
          onClose={() => setDialog(null)}
          onShared={(id) => {
            setDialog(null);
            onShared(id);
          }}
        />
      ) : null}
    </section>
  );
}
