import { useState } from 'react';
import { useStore } from 'zustand';
import {
  Bell,
  Bot,
  CircleArrowUp,
  CircleX,
  CloudUpload,
  FileText,
  FlaskConical,
  Newspaper,
  TriangleAlert,
  UserPlus,
} from 'lucide-react';
import { Button } from '../components/primitives';
import { Popover } from '../components/primitives/Popover';
import { t, translateError } from '../i18n';
import { errorMessage } from '../domain/errors';
import type { WorkContext } from '../domain/context';
import { isSyncedProject, type CollaborationProject } from '../platform/collaboration';
import { memberName } from '../domain/account';
import { classifyCloud, isNewCloudProject, markCloudSeen, useCloud } from '../stores/cloud';
import { relativeTime } from '../i18n/format';
import { describeSyncProblem } from '../features/projects';
import {
  dismissUpdate,
  downloadUpdate,
  installUpdate,
  useUpdate,
} from '../features/update/updater';
import { downloadShare } from '../features/update/UpdatePanel';
import {
  assistantNotices,
  dismissAssistantNotice,
  noticeText,
  openConversation,
} from '../features/assistant/notices';
import {
  alertNotices,
  briefNotices,
  dismissAlert,
  dismissBrief,
  openRecommendations,
} from '../stores/recommendations';
import './notifications.css';
import { storageKeys } from '../domain/storage-keys';
import { emit } from '../platform/events';
import { readStorageJson, writeStorageJson } from '../platform/storage';
import { useWorkspaceStore } from '../stores/context';

function readDismissed(): string[] {
  const value = readStorageJson<unknown>(storageKeys.homeDismissed, []);
  return Array.isArray(value) ? value : [];
}

const roleNames: Record<string, string> = {
  owner: '所有者',
  editor: '编辑者',
  reviewer: '审阅者',
  viewer: '查看者',
};

type Item = {
  key: string;
  tone: 'info' | 'warn' | 'bad';
  icon: React.ReactNode;
  title: string;
  detail: string;
  network?: boolean;
  actions: { label: string; primary?: boolean; run(): void }[];
};

/** Things that need the user: new team projects, sync trouble and failed runs this week. */
export function Notifications({
  projectId,
  onOpenRemote,
  onOpenSource,
  onSyncSettings,
}: {
  /** The open project, whose recommendations the panel leads to. */
  projectId?: string;
  onOpenRemote(project: CollaborationProject, team: boolean): Promise<void>;
  onOpenSource(source: WorkContext): void;
  onSyncSettings(projectId?: string): void;
}) {
  const store = useWorkspaceStore();
  const data = useStore(store, (s) => s.data);
  const busy = useStore(store, (s) => s.busy);
  const cloud = useCloud();
  const update = useUpdate();
  const assistantItems = useStore(assistantNotices, (state) => state.items);
  const briefItems = useStore(briefNotices, (state) => state.items);
  const alertItems = useStore(alertNotices, (state) => state.items);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [error, setError] = useState('');
  if (!data) return null;
  const close = () => setAnchor(null);
  function dismiss(key: string) {
    const next = [...dismissed, key];
    setDismissed(next);
    writeStorageJson(storageKeys.homeDismissed, next.slice(-200));
  }
  const items: Item[] = [];
  if (
    ['available', 'downloading', 'ready'].includes(update.phase) &&
    !update.dismissed &&
    update.version
  ) {
    const share = downloadShare(update);
    const about = () => {
      close();
      emit('capsio-open-settings', 'about');
    };
    items.push({
      key: `update:${update.version}`,
      tone: 'info',
      icon: <CircleArrowUp />,
      title:
        update.phase === 'ready'
          ? t('新版本 {version} 已下载', { version: update.version })
          : t('新版本 {version} 可用', { version: update.version }),
      detail:
        update.phase === 'downloading'
          ? share === null
            ? t('正在后台下载')
            : t('正在后台下载：{share}%', { share })
          : (update.notes?.split('\n')[0] ?? t('重启后完成更新，项目和数据不受影响')),
      actions:
        update.phase === 'ready'
          ? [
              {
                label: t('重启以完成更新'),
                primary: true,
                run: () => (close(), void installUpdate()),
              },
              { label: t('更新内容'), run: about },
              { label: t('稍后'), run: dismissUpdate },
            ]
          : update.phase === 'available'
            ? [
                { label: t('下载更新'), primary: true, run: () => void downloadUpdate() },
                { label: t('更新内容'), run: about },
                { label: t('稍后'), run: dismissUpdate },
              ]
            : [{ label: t('更新内容'), run: about }],
    });
  }
  for (const entry of classifyCloud(cloud, data.projects).team) {
    if (entry.local || entry.remote.role === 'owner' || !isNewCloudProject(entry.remote.id))
      continue;
    const owner = entry.members?.find((member) => member.role === 'owner');
    items.push({
      key: `joined:${entry.remote.id}`,
      tone: 'info',
      icon: <UserPlus />,
      title: t('你已加入「{name}」', { name: entry.remote.name }),
      detail: [
        owner ? t('所有者 {phone}', { phone: memberName(owner) }) : '',
        t(roleNames[entry.remote.role] ?? entry.remote.role),
      ]
        .filter(Boolean)
        .join(' · '),
      network: true,
      actions: [
        {
          label: t('打开'),
          primary: true,
          run: () => {
            setError('');
            markCloudSeen(entry.remote.id);
            void onOpenRemote(entry.remote, true)
              .then(close)
              .catch((reason) => setError(translateError(errorMessage(reason))));
          },
        },
        { label: t('知道了'), run: () => markCloudSeen(entry.remote.id) },
      ],
    });
  }
  for (const project of data.projects.filter(isSyncedProject)) {
    const sync = cloud.sync[project.id];
    if (!sync) continue;
    if (sync.conflicts.length)
      items.push({
        key: `conflict:${project.id}`,
        tone: 'warn',
        icon: <TriangleAlert />,
        title: t('「{name}」有 {count} 处同步冲突', {
          name: project.name,
          count: sync.conflicts.length,
        }),
        detail: t('本机版本已另存为冲突副本'),
        actions: [{ label: t('查看'), run: () => (close(), onSyncSettings(project.id)) }],
      });
    else if (sync.lastError && !sync.syncing) {
      const problem = describeSyncProblem(sync.lastError);
      items.push({
        key: `sync-error:${project.id}`,
        tone: problem.kind === 'transfer' ? 'info' : 'bad',
        icon: problem.kind === 'transfer' ? <CloudUpload /> : <CircleX />,
        title: problem.notificationTitle(project.name),
        detail: problem.detail,
        network: true,
        actions: [{ label: t('查看'), run: () => (close(), onSyncSettings(project.id)) }],
      });
    }
  }
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  for (const run of data.runs) {
    const project = data.projects.find((p) => p.id === run.project && !p.archived);
    const at = typeof run.updatedAt === 'string' ? run.updatedAt : '';
    if (!project || run.status !== 'failed' || at < weekAgo || dismissed.includes(`run:${run.id}`))
      continue;
    const name = typeof run.name === 'string' && run.name ? run.name : t('运行记录');
    items.push({
      key: `run:${run.id}`,
      tone: 'bad',
      icon: <FlaskConical />,
      title: t('运行失败：{name}', { name }),
      detail: `${project.name} · ${relativeTime(at)}`,
      actions: [
        {
          label: t('查看'),
          run: () => {
            close();
            onOpenSource({
              projectId: project.id,
              workspace: 'experiments',
              resourceId: run.id,
              title: name,
            });
          },
        },
        { label: t('知道了'), run: () => dismiss(`run:${run.id}`) },
      ],
    });
  }
  // What the assistant finished out of sight (another project, a closed assistant, the tray).
  for (const notice of assistantItems) {
    const project = data.projects.find((item) => item.id === notice.projectId);
    items.push({
      key: `assistant:${notice.key}`,
      tone: notice.kind === 'blocked' || notice.kind === 'budget' ? 'warn' : 'info',
      icon: <Bot />,
      title: noticeText(notice),
      detail: [project?.name, relativeTime(notice.at)].filter(Boolean).join(' · '),
      actions: [
        {
          label: t('查看'),
          primary: true,
          run: () => {
            close();
            dismissAssistantNotice(notice.key);
            openConversation(notice.projectId, notice.conversationId);
          },
        },
        { label: t('知道了'), run: () => dismissAssistantNotice(notice.key) },
      ],
    });
  }
  // Recommendations worth telling at once: a paper citing the library, a followed author's.
  for (const alert of alertItems) {
    const project = data.projects.find((item) => item.id === alert.projectId && !item.archived);
    if (!project) continue;
    items.push({
      key: `alert:${alert.workId}`,
      tone: 'info',
      icon: <FileText />,
      title: t('新论文提醒：{title}', { title: alert.title }),
      detail: `${alert.why} · ${project.name}`,
      actions: [
        {
          label: t('查看'),
          primary: true,
          run: () => {
            close();
            openRecommendations(alert.projectId, alert.workId);
          },
        },
        { label: t('知道了'), run: () => dismissAlert(alert.workId) },
      ],
    });
  }
  // Daily briefs of recommended papers, one per project.
  for (const brief of briefItems) {
    const project = data.projects.find((item) => item.id === brief.projectId && !item.archived);
    if (!project) continue;
    items.push({
      key: `brief:${brief.projectId}`,
      tone: 'info',
      icon: <Newspaper />,
      title: t('今日推荐：{count} 篇新论文', { count: brief.count }),
      detail: project.name,
      actions: [
        {
          label: t('查看'),
          primary: true,
          run: () => {
            close();
            openRecommendations(brief.projectId);
          },
        },
        { label: t('知道了'), run: () => dismissBrief(brief.projectId) },
      ],
    });
  }
  const offline = !!cloud.state?.authenticated && !cloud.reachable;
  const hasUrgent = items.some((item) => item.tone === 'bad');
  return (
    <>
      <Button
        variant="ghost"
        iconOnly
        className="sf-bell"
        aria-label={items.length ? t('通知（{count}）', { count: items.length }) : t('通知')}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(event) => {
          const trigger = event.currentTarget;
          setAnchor((current) => (current ? null : trigger));
        }}
      >
        <Bell />
        {/* Keyed on the count so a new notification pops the dot again. */}
        {items.length ? (
          <span
            key={items.length}
            className={`sf-bell-dot${hasUrgent ? '' : ' is-calm'}`}
            aria-hidden="true"
          />
        ) : null}
      </Button>
      <Popover anchor={anchor} label={t('通知')} width={340} align="end" onClose={close}>
        <div className="sf-notice-head">
          {t('通知')}
          {projectId ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                close();
                openRecommendations(projectId);
              }}
            >
              <Newspaper />
              {t('推荐')}
            </Button>
          ) : null}
        </div>
        {items.length ? (
          <ul className="sf-notices">
            {items.map((item) => (
              <li key={item.key} className={`sf-notice tone-${item.tone}`}>
                <span className="sf-notice-icon">{item.icon}</span>
                <div className="sf-notice-body">
                  <strong>{item.title}</strong>
                  <small>{item.detail}</small>
                  <div className="sf-notice-actions">
                    {item.network && offline ? (
                      <Button size="sm" disabled>
                        {t('联网后处理')}
                      </Button>
                    ) : (
                      item.actions.map((action) => (
                        <Button
                          key={action.label}
                          size="sm"
                          variant={action.primary ? 'primary' : 'ghost'}
                          disabled={busy}
                          onClick={action.run}
                        >
                          {action.label}
                        </Button>
                      ))
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="sf-notice-none">{t('没有需要处理的事项')}</p>
        )}
        {error ? (
          <p role="alert" className="error-text">
            {error}
          </p>
        ) : null}
      </Popover>
    </>
  );
}
