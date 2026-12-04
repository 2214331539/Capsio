import { useState } from 'react';
import { HardDrive, LogOut, RefreshCw, Trash2, UserRound } from 'lucide-react';
import { t } from '../../i18n';
import {
  setPreferences,
  usePreferences,
  type Language,
  type Palette,
} from '../../i18n/preferences';
import { useMobileApp } from '../state/MobileContext';

const PALETTES = [
  { id: 'system', label: '跟随系统' },
  { id: 'graphite', label: '石墨' },
  { id: 'paper', label: '纸' },
  { id: 'night', label: '夜' },
] as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function MobileProfile() {
  const {
    backend,
    session,
    projects,
    syncing,
    syncNow,
    lastSync,
    cacheStats,
    refreshCacheStats,
    refreshProjectContent,
    signOut,
  } = useMobileApp();
  const prefs = usePreferences();
  const [clearing, setClearing] = useState(false);

  const currentPalette =
    prefs.theme === 'light' ? prefs.palette : prefs.theme === 'dark' ? 'night' : 'system';

  function choosePalette(id: (typeof PALETTES)[number]['id']) {
    if (id === 'system') setPreferences({ theme: 'system' });
    else if (id === 'night') setPreferences({ theme: 'dark' });
    else setPreferences({ theme: 'light', palette: id as Palette });
  }

  async function handleClearCache(keepPinned: boolean) {
    setClearing(true);
    try {
      await backend.clearCache(keepPinned);
      await refreshCacheStats();
      await refreshProjectContent();
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="cm-page">
      <header className="cm-topbar">
        <span className="cm-topbar-title">{t('我的与设置')}</span>
      </header>

      <div className="cm-scroll-list cm-profile-stack">
        <section className="cm-card cm-account-card">
          <div className="cm-avatar">
            <UserRound size={22} />
          </div>
          <div className="cm-account-info">
            <strong>{session?.name || session?.phone || t('Capsio 用户')}</strong>
            <small>{session?.phone || session?.endpoint}</small>
          </div>
          <button
            type="button"
            className="cm-icon-btn"
            aria-label={t('退出登录')}
            onClick={() => void signOut()}
          >
            <LogOut size={18} />
          </button>
        </section>

        <section className="cm-card">
          <div className="cm-card-head">
            <h3>{t('云端同步')}</h3>
            <button
              type="button"
              className="cm-btn-secondary cm-btn-compact"
              disabled={syncing}
              onClick={() => void syncNow(false)}
            >
              <RefreshCw size={14} className={syncing ? 'cm-spin' : undefined} />
              <span>{syncing ? t('同步中…') : t('立即同步')}</span>
            </button>
          </div>
          <p className="cm-muted-line">
            {t('已关联 {count} 个云端项目 · 仅同步文献、译文、高亮、笔记与文档元数据。', {
              count: projects.length,
            })}
          </p>
          {lastSync ? (
            <p className="cm-muted-line">
              {t('上次同步：{time}', {
                time: new Date(lastSync.syncedAt).toLocaleTimeString(),
              })}
            </p>
          ) : null}
        </section>

        <section className="cm-card">
          <div className="cm-card-head">
            <h3>
              <HardDrive size={15} aria-hidden="true" /> {t('离线缓存（按需下载）')}
            </h3>
          </div>
          <p className="cm-muted-line">
            {cacheStats
              ? `${formatBytes(cacheStats.totalBytes)} / ${formatBytes(cacheStats.limitBytes)} · ${cacheStats.itemCount} 项（已固定 ${formatBytes(cacheStats.pinnedBytes)}）`
              : t('PDF 仅在阅读或固定离线时下载，自动按最近使用管理空间。')}
          </p>
          <div className="cm-button-pair">
            <button
              type="button"
              className="cm-btn-secondary"
              disabled={clearing}
              onClick={() => void handleClearCache(true)}
            >
              <Trash2 size={14} />
              <span>{t('清理临时缓存')}</span>
            </button>
            <button
              type="button"
              className="cm-btn-secondary"
              disabled={clearing}
              onClick={() => void handleClearCache(false)}
            >
              <span>{t('清空全部')}</span>
            </button>
          </div>
        </section>

        <section className="cm-card">
          <h3>{t('外观配色')}</h3>
          <div className="cm-palette-grid" role="radiogroup" aria-label={t('配色')}>
            {PALETTES.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={currentPalette === id}
                className={`cm-palette-chip${currentPalette === id ? ' is-active' : ''}`}
                onClick={() => choosePalette(id)}
              >
                <span className={`cm-palette-swatch is-${id}`} aria-hidden="true" />
                <span>{t(label)}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="cm-card cm-inline-row">
          <span>{t('界面语言')}</span>
          <select
            className="cm-lang-select"
            aria-label={t('界面语言')}
            value={prefs.language}
            onChange={(e) => setPreferences({ language: e.target.value as Language })}
          >
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </section>

        <p className="cm-version-foot">Capsio Mobile · Android 0.6.0-alpha.6</p>
      </div>
    </div>
  );
}
