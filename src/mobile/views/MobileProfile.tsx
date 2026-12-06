import { useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Download,
  HardDrive,
  LogOut,
  RefreshCw,
  Trash2,
  UserRound,
  Wifi,
} from 'lucide-react';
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

export function MobileProfile({ onOpenOutbox }: { onOpenOutbox?(): void }) {
  const {
    backend,
    session,
    projects,
    activeProjectId,
    syncing,
    precaching,
    syncNow,
    lastSync,
    cacheStats,
    outbox,
    updateInfo,
    wifiPrecache,
    setWifiPrecache,
    runPrecache,
    checkForUpdates,
    flushOutboxNow,
    refreshCacheStats,
    refreshProjectContent,
    signOut,
  } = useMobileApp();
  const prefs = usePreferences();
  const [clearing, setClearing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const pendingCount = outbox.filter((item) => item.status !== 'conflict').length;
  const conflictCount = outbox.filter((item) => item.status === 'conflict').length;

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

  async function handleCheckUpdate() {
    setCheckingUpdate(true);
    try {
      await checkForUpdates(false);
    } finally {
      setCheckingUpdate(false);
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
            {t('已关联 {count} 个云端项目 · 仅同步文献、译文、高亮、笔记、实验与文档元数据。', {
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

        {outbox.length > 0 ? (
          <section className={`cm-card${conflictCount > 0 ? ' cm-card-warn' : ''}`}>
            <div className="cm-card-head">
              <h3>
                {conflictCount > 0 ? (
                  <AlertTriangle size={15} aria-hidden="true" />
                ) : (
                  <Clock size={15} aria-hidden="true" />
                )}{' '}
                {t('离线队列与同步冲突')}
              </h3>
            </div>
            <p className="cm-muted-line">
              {conflictCount > 0
                ? t('有 {conflicts} 项冲突待确认，{pending} 项离线修改待上传。', {
                    conflicts: conflictCount,
                    pending: pendingCount,
                  })
                : t('有 {pending} 项离线修改待联网后自动上传。', { pending: pendingCount })}
            </p>
            <div className="cm-button-pair">
              {pendingCount > 0 ? (
                <button
                  type="button"
                  className="cm-btn-secondary"
                  disabled={flushing}
                  onClick={() => {
                    setFlushing(true);
                    void flushOutboxNow().finally(() => setFlushing(false));
                  }}
                >
                  <RefreshCw size={14} className={flushing ? 'cm-spin' : undefined} />
                  <span>{t('立即重试')}</span>
                </button>
              ) : null}
              {onOpenOutbox ? (
                <button type="button" className="cm-btn-primary" onClick={onOpenOutbox}>
                  <span>{conflictCount > 0 ? t('解决冲突') : t('查看队列')}</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        <section className="cm-card">
          <div className="cm-card-head">
            <h3>
              <HardDrive size={15} aria-hidden="true" /> {t('离线缓存与 Wi-Fi 预缓存')}
            </h3>
          </div>
          <p className="cm-muted-line">
            {cacheStats
              ? `${formatBytes(cacheStats.totalBytes)} / ${formatBytes(cacheStats.limitBytes)} · ${cacheStats.itemCount} 项（已固定 ${formatBytes(cacheStats.pinnedBytes)}）`
              : t('PDF 仅在阅读或固定离线时下载，自动按最近使用管理空间。')}
          </p>

          <label className="cm-toggle-row">
            <span className="cm-toggle-label">
              <Wifi size={15} aria-hidden="true" />
              <span>{t('仅在 Wi-Fi 下自动预缓存最近论文')}</span>
            </span>
            <input
              type="checkbox"
              aria-label={t('仅在 Wi-Fi 下自动预缓存最近论文')}
              checked={wifiPrecache}
              onChange={(e) => setWifiPrecache(e.target.checked)}
            />
          </label>

          {activeProjectId ? (
            <button
              type="button"
              className="cm-btn-secondary"
              disabled={precaching}
              onClick={() => void runPrecache(true)}
            >
              <Wifi size={14} className={precaching ? 'cm-spin' : undefined} />
              <span>{precaching ? t('正在预缓存最近论文…') : t('立即预缓存最近 10 篇论文')}</span>
            </button>
          ) : null}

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

        <section className="cm-card">
          <div className="cm-card-head">
            <h3>{t('版本与更新')}</h3>
            <button
              type="button"
              className="cm-btn-secondary cm-btn-compact"
              disabled={checkingUpdate}
              onClick={() => void handleCheckUpdate()}
            >
              <RefreshCw size={14} className={checkingUpdate ? 'cm-spin' : undefined} />
              <span>{checkingUpdate ? t('检查中…') : t('检查更新')}</span>
            </button>
          </div>
          <p className="cm-muted-line">
            {t('当前版本：Capsio Android {version}', {
              version: updateInfo?.currentVersion ?? '0.6.0-alpha.6',
            })}
          </p>
          {updateInfo?.updateAvailable ? (
            <div className="cm-update-box">
              <strong>
                {t('发现新版本：{version}', {
                  version: updateInfo.latestVersion ?? updateInfo.minimumVersion ?? '',
                })}
              </strong>
              {updateInfo.releaseNotes ? <p>{updateInfo.releaseNotes}</p> : null}
              {updateInfo.downloadUrl ? (
                <button
                  type="button"
                  className="cm-btn-primary"
                  onClick={() => void backend.openExternalUrl(updateInfo.downloadUrl!)}
                >
                  <Download size={15} />
                  <span>{t('下载新版 APK')}</span>
                </button>
              ) : null}
            </div>
          ) : updateInfo ? (
            <p className="cm-muted-line">{t('已是最新版本。')}</p>
          ) : null}
        </section>

        <p className="cm-version-foot">Capsio Mobile · Android 0.6.0-alpha.6</p>
      </div>
    </div>
  );
}
