import type { ReactNode } from 'react';
import { BookOpen, Compass, FileText, RefreshCw, Sparkles, UserRound } from 'lucide-react';
import { BrandMark } from '../../components/layout/BrandMark';
import { t } from '../../i18n';
import type { ViewportMode } from '../hooks/useViewportMode';
import { useMobileApp } from '../state/MobileContext';

export type MobileTabId = 'literature' | 'discover' | 'documents' | 'assistant' | 'profile';

const TABS: { id: MobileTabId; label: string; icon: typeof BookOpen }[] = [
  { id: 'literature', label: '文献', icon: BookOpen },
  { id: 'discover', label: '发现', icon: Compass },
  { id: 'documents', label: '文档', icon: FileText },
  { id: 'assistant', label: 'AI 助手', icon: Sparkles },
  { id: 'profile', label: '我的', icon: UserRound },
];

export function MobileShell({
  viewport,
  activeTab,
  onSelectTab,
  children,
}: {
  viewport: ViewportMode;
  activeTab: MobileTabId;
  onSelectTab(tab: MobileTabId): void;
  children: ReactNode;
}) {
  const {
    projects,
    activeProjectId,
    setActiveProjectId,
    syncing,
    syncNow,
    outbox,
    updateInfo,
    error,
    notice,
    clearMessage,
  } = useMobileApp();
  const profileBadge = outbox.length > 0 || !!updateInfo?.updateAvailable;

  const isSidebarLayout = viewport !== 'phone';

  return (
    <div className={`cm-shell cm-viewport-${viewport}`}>
      {isSidebarLayout ? (
        <aside className="cm-rail" aria-label={t('主导航')}>
          <div className="cm-rail-brand">
            <BrandMark />
            {viewport === 'tablet' ? <strong>Capsio</strong> : null}
          </div>
          <nav className="cm-rail-nav">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={`cm-rail-item${activeTab === id ? ' is-active' : ''}`}
                aria-current={activeTab === id ? 'page' : undefined}
                title={t(label)}
                onClick={() => onSelectTab(id)}
              >
                <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
                {viewport === 'tablet' ? <span>{t(label)}</span> : null}
              </button>
            ))}
          </nav>

          {viewport === 'tablet' && projects.length > 0 ? (
            <div className="cm-rail-projects">
              <div className="cm-rail-section-label">{t('云端项目')}</div>
              {projects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  className={`cm-rail-project${project.id === activeProjectId ? ' is-active' : ''}`}
                  onClick={() => setActiveProjectId(project.id)}
                >
                  <span
                    className="cm-project-dot"
                    style={{ background: project.color || 'var(--sf-tone-2)' }}
                    aria-hidden="true"
                  />
                  <span className="truncate">{project.name}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="cm-rail-footer">
            <button
              type="button"
              className="cm-rail-item"
              disabled={syncing}
              title={t('立即同步')}
              onClick={() => void syncNow(false)}
            >
              <RefreshCw size={18} className={syncing ? 'cm-spin' : undefined} aria-hidden="true" />
              {viewport === 'tablet' ? <span>{syncing ? t('同步中…') : t('立即同步')}</span> : null}
            </button>
          </div>
        </aside>
      ) : null}

      <div className="cm-main-column">
        {error || notice ? (
          <div
            className={`cm-banner ${error ? 'is-error' : 'is-notice'}`}
            role={error ? 'alert' : 'status'}
            onClick={clearMessage}
          >
            <span>{error || notice}</span>
          </div>
        ) : null}

        <main className="cm-content">{children}</main>

        {!isSidebarLayout ? (
          <nav className="cm-bottom-nav" aria-label={t('底部导航')}>
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={`cm-bottom-tab${activeTab === id ? ' is-active' : ''}`}
                aria-current={activeTab === id ? 'page' : undefined}
                onClick={() => onSelectTab(id)}
              >
                <Icon size={20} strokeWidth={activeTab === id ? 2.1 : 1.7} aria-hidden="true" />
                {id === 'profile' && profileBadge ? <span className="cm-tab-dot" aria-hidden="true" /> : null}
                <span>{t(label)}</span>
              </button>
            ))}
          </nav>
        ) : null}
      </div>
    </div>
  );
}
