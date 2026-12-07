import type { ReactNode } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Compass,
  FileText,
  RefreshCw,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react';
import { t } from '../../i18n';
import type { ViewportMode } from '../hooks/useViewportMode';
import { useMobileApp } from '../state/MobileContext';

export type MobileTabId = 'literature' | 'discover' | 'documents' | 'assistant' | 'profile';

const TABS: {
  id: MobileTabId;
  label: string;
  shortLabel: string;
  icon: typeof BookOpen;
}[] = [
  { id: 'literature', label: '文献', shortLabel: '文献', icon: BookOpen },
  { id: 'discover', label: '发现', shortLabel: '发现', icon: Compass },
  { id: 'documents', label: '文档', shortLabel: '文档', icon: FileText },
  { id: 'assistant', label: 'AI 助手', shortLabel: '助手', icon: Sparkles },
  { id: 'profile', label: '我的', shortLabel: '我的', icon: UserRound },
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
            <img
              src="/brand/capsio-icon.png"
              alt=""
              width={28}
              height={28}
              className="cm-rail-logo"
              draggable={false}
            />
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
                <span className="cm-rail-icon-wrap">
                  <Icon size={20} strokeWidth={activeTab === id ? 2.1 : 1.75} aria-hidden="true" />
                  {id === 'profile' && profileBadge ? (
                    <span className="cm-tab-dot" aria-hidden="true" />
                  ) : null}
                </span>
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
        <main className="cm-content">{children}</main>

        {error || notice ? (
          <div className="cm-toast-wrap" aria-live="polite">
            <button
              type="button"
              className={`cm-toast-pill ${error ? 'is-error' : 'is-notice'}`}
              role={error ? 'alert' : 'status'}
              onClick={clearMessage}
            >
              {error ? (
                <AlertCircle size={15} aria-hidden="true" />
              ) : (
                <CheckCircle2 size={15} aria-hidden="true" />
              )}
              <span className="cm-toast-text">{error || notice}</span>
              {error ? <X size={14} className="cm-toast-close" aria-hidden="true" /> : null}
            </button>
          </div>
        ) : null}

        {!isSidebarLayout ? (
          <nav className="cm-bottom-nav" aria-label={t('底部导航')}>
            {TABS.map(({ id, label, shortLabel, icon: Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`cm-bottom-tab${active ? ' is-active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  title={t(label)}
                  onClick={() => onSelectTab(id)}
                >
                  <span className="cm-bottom-tab-pill" aria-hidden="true">
                    <Icon size={20} strokeWidth={active ? 2.15 : 1.7} />
                    {id === 'profile' && profileBadge ? <span className="cm-tab-dot" /> : null}
                  </span>
                  <span className="cm-bottom-tab-label">{t(shortLabel)}</span>
                </button>
              );
            })}
          </nav>
        ) : null}
      </div>
    </div>
  );
}
