import { useEffect, useRef } from 'react';
import { useStore } from 'zustand';
import { t } from '../../i18n';
import { maskPhone, memberName } from '../../domain/account';
import { isSyncedProject, type ProjectSyncState } from '../../platform/collaboration';
import { classifyCloud, refreshCloud, useCloud } from '../../stores/cloud';
import { describeSyncProblem, ProjectSyncControl, roleName } from '../projects';
import { useWorkspaceStore } from '../../stores/context';

function SyncProblemCallout({ sync }: { sync: ProjectSyncState | undefined }) {
  if (!sync) return null;
  if (sync.syncing) {
    return (
      <p className="settings-team-notice is-info" role="status">
        {t('正在传输文件，完成后会自动更新同步状态。')}
      </p>
    );
  }
  if (sync.conflicts.length) {
    return (
      <p className="settings-team-notice is-warn" role="status">
        {t('有 {count} 处同步冲突，本机版本已另存为冲突副本。点击右侧状态按钮查看对比并解决。', {
          count: sync.conflicts.length,
        })}
      </p>
    );
  }
  if (sync.lastError) {
    const problem = describeSyncProblem(sync.lastError);
    return (
      <p
        className={`settings-team-notice ${problem.kind === 'transfer' ? 'is-info' : 'is-error'}`}
        role={problem.kind === 'transfer' ? 'status' : 'alert'}
      >
        {problem.detail}
      </p>
    );
  }
  return null;
}

/** Settings → 协作: team projects and personal cloud-synced projects with sync status, errors, and conflicts. */
export function CollaborationPreferences({ focusProjectId }: { focusProjectId?: string }) {
  const store = useWorkspaceStore();
  const data = useStore(store, (s) => s.data);
  const cloud = useCloud();
  const focusedRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    void refreshCloud(store.getState().data?.projects ?? []);
  }, [store]);
  useEffect(() => {
    if (focusProjectId && focusedRef.current) {
      focusedRef.current.scrollIntoView?.({ block: 'nearest' });
    }
  }, [focusProjectId]);
  const userId = cloud.state?.userId;
  const localProjects = data?.projects ?? [];
  const { team } = classifyCloud(cloud, localProjects);
  const teamIds = new Set(team.map((entry) => entry.remote.id));
  const personalSynced = localProjects.filter(
    (project) => isSyncedProject(project) && !teamIds.has(project.id),
  );
  if (!team.length && !personalSynced.length)
    return (
      <p className="muted settings-team-empty">
        {t('还没有团队项目。在“团队项目”里新建，或把自己的项目共享给团队。')}
      </p>
    );
  return (
    <div className="settings-teams">
      {team.length ? (
        <>
          {personalSynced.length ? (
            <h4 className="settings-team-group-title">{t('团队协作项目')}</h4>
          ) : null}
          {team.map(({ remote, local, members, sync }) => {
            const focused =
              !!focusProjectId && (local?.id === focusProjectId || remote.id === focusProjectId);
            return (
              <section
                key={remote.id}
                ref={focused ? focusedRef : undefined}
                className={`settings-team${focused ? ' is-focused' : ''}`}
                aria-label={remote.name}
              >
                <header>
                  <div>
                    <strong>{remote.name}</strong>
                    <small>
                      {remote.role === 'owner'
                        ? t('你是所有者')
                        : t('你是{role}', { role: roleName(remote.role) })}
                    </small>
                  </div>
                  {local ? <ProjectSyncControl project={local} defaultOpen={focused} /> : null}
                </header>
                <SyncProblemCallout sync={sync ?? cloud.sync[remote.id]} />
                <ul aria-label={t('成员')}>
                  {(members ?? []).map((member) => {
                    const me = member.id === userId;
                    const nickname = !me ? member.name?.trim() : '';
                    return (
                      <li key={member.id}>
                        <span className="settings-team-member">
                          <span>{me ? t('我') : memberName(member)}</span>
                          {nickname && member.phone ? (
                            <small>{maskPhone(member.phone)}</small>
                          ) : null}
                        </span>
                        <small>
                          {roleName(member.role)}
                          {member.pending ? ` · ${t('待加入')}` : ''}
                        </small>
                      </li>
                    );
                  })}
                  {!members ? <li className="muted">{t('正在载入成员…')}</li> : null}
                </ul>
              </section>
            );
          })}
        </>
      ) : null}
      {personalSynced.length ? (
        <>
          <h4 className="settings-team-group-title">{t('个人云同步项目')}</h4>
          {personalSynced.map((project) => {
            const focused = focusProjectId === project.id;
            const sync = cloud.sync[project.id];
            return (
              <section
                key={project.id}
                ref={focused ? focusedRef : undefined}
                className={`settings-team${focused ? ' is-focused' : ''}`}
                aria-label={project.name}
              >
                <header>
                  <div>
                    <strong>{project.name}</strong>
                    <small>{t('个人同步项目')}</small>
                  </div>
                  <ProjectSyncControl project={project} defaultOpen={focused} />
                </header>
                <SyncProblemCallout sync={sync} />
              </section>
            );
          })}
        </>
      ) : null}
    </div>
  );
}
