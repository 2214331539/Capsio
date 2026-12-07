import { useState } from 'react';
import {
  AlertTriangle,
  Bug,
  Clock,
  Cloud,
  Download,
  Globe,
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
import { mobileErrorReportsOn, setMobileErrorReports } from '../utils/errorReporter';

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

export function MobileProfile({
  onOpenOutbox,
  onOpenFeedback,
}: {
  onOpenOutbox?(): void;
  onOpenFeedback?(): void;
}) {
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
  const [autoReport, setAutoReport] = useState(mobileErrorReportsOn);

  const pendingCount = outbox.filter((item) => item.status !== 'conflict').length;
  const conflictCount = outbox.filter((item) => item.status === 'conflict').length;

  const currentPalette =
    prefs.theme === 'light' ? prefs.palette : prefs.theme === 'dark' ? 'night' : 'system';

  const usedRatio =
    cacheStats && cacheStats.limitBytes > 0
      ? Math.min(100, Math.round((cacheStats.totalBytes / cacheStats.limitBytes) * 100))
      : 0;
  const pinnedRatio =
    cacheStats && cacheStats.limitBytes > 0
      ? Math.min(100, Math.round((cacheStats.pinnedBytes / cacheStats.limitBytes) * 100))
      : 0;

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

  const displayName = session?.name || session?.phone || t('Capsio 用户');
  const avatarInitial = session?.name?.trim().slice(0, 1).toUpperCase() || '';

  return (
    <div className="cm-page cm-page-tinted">
      <div className="cm-header-zone">
        <header className="cm-topbar">
          <span className="cm-topbar-title">{t('我的')}</span>
        </header>
      </div>

      <div className="cm-scroll-list cm-profile-stack">
        <section className="cm-card cm-account-card">
          <div className="cm-avatar" aria-hidden="true">
            {avatarInitial ? <span>{avatarInitial}</span> : <UserRound size={22} />}
          </div>
          <div className="cm-account-info">
            <strong className="truncate">{displayName}</strong>
            <small className="truncate">
              {session?.phone
                ? `${session.phone} · ${(session.endpoint || 'capsio.cloud').replace(/^https?:\/\//i, '')}`
                : session?.endpoint}
            </small>
          </div>
          <button
            type="button"
            className="cm-signout-btn"
            aria-label={t('退出登录')}
            onClick={() => void signOut()}
          >
            <LogOut size={15} />
            <span>{t('退出')}</span>
          </button>
        </section>

        <div className="cm-section-label">{t('云端同步与离线存储')}</div>
        <section className="cm-settings-group">
          <div className="cm-settings-block">
            <div className="cm-card-head">
              <h3>
                <Cloud size={15} aria-hidden="true" />
                <span>{t('云端同步')}</span>
              </h3>
              <button
                type="button"
                className="cm-btn-secondary cm-btn-compact"
                disabled={syncing}
                onClick={() => void syncNow(false)}
              >
                <RefreshCw size={13} className={syncing ? 'cm-spin' : undefined} />
                <span>{syncing ? t('同步中…') : t('立即同步')}</span>
              </button>
            </div>
            <p className="cm-muted-line">
              {t('已关联 {count} 个云端项目', { count: projects.length })}
              {lastSync
                ? ` · ${t('上次同步：{time}', {
                    time: new Date(lastSync.syncedAt).toLocaleTimeString(),
                  })}`
                : ` · ${t('自动同步文献、译文、高亮、笔记、实验与文档')}`}
            </p>
          </div>

          {outbox.length > 0 ? (
            <div className={`cm-settings-block${conflictCount > 0 ? ' is-warn' : ''}`}>
              <div className="cm-card-head">
                <h3>
                  {conflictCount > 0 ? (
                    <AlertTriangle size={15} aria-hidden="true" />
                  ) : (
                    <Clock size={15} aria-hidden="true" />
                  )}
                  <span>{t('离线队列与同步冲突')}</span>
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
                    className="cm-btn-secondary cm-btn-compact"
                    disabled={flushing}
                    onClick={() => {
                      setFlushing(true);
                      void flushOutboxNow().finally(() => setFlushing(false));
                    }}
                  >
                    <RefreshCw size={13} className={flushing ? 'cm-spin' : undefined} />
                    <span>{t('立即重试')}</span>
                  </button>
                ) : null}
                {onOpenOutbox ? (
                  <button
                    type="button"
                    className="cm-btn-primary cm-btn-compact"
                    onClick={onOpenOutbox}
                  >
                    <span>{conflictCount > 0 ? t('解决冲突') : t('查看队列')}</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="cm-settings-block">
            <div className="cm-card-head">
              <h3>
                <HardDrive size={15} aria-hidden="true" />
                <span>{t('离线缓存与 Wi-Fi 预缓存')}</span>
              </h3>
              {cacheStats ? (
                <span className="cm-storage-badge">
                  {formatBytes(cacheStats.totalBytes)} / {formatBytes(cacheStats.limitBytes)}
                </span>
              ) : null}
            </div>

            {cacheStats ? (
              <>
                <div className="cm-storage-bar" aria-hidden="true">
                  <span
                    className="cm-storage-used"
                    style={{ width: `${Math.max(usedRatio, cacheStats.totalBytes > 0 ? 3 : 0)}%` }}
                  />
                  {pinnedRatio > 0 ? (
                    <span
                      className="cm-storage-pinned"
                      style={{ width: `${Math.max(pinnedRatio, 2)}%` }}
                    />
                  ) : null}
                </div>
                <p className="cm-muted-line">
                  {t('共 {count} 项缓存 · 其中已固定离线 {pinned}', {
                    count: cacheStats.itemCount,
                    pinned: formatBytes(cacheStats.pinnedBytes),
                  })}
                </p>
              </>
            ) : (
              <p className="cm-muted-line">
                {t('PDF 仅在阅读或固定离线时下载，自动按最近使用管理空间。')}
              </p>
            )}

            <label className="cm-toggle-row">
              <span className="cm-toggle-label">
                <Wifi size={15} aria-hidden="true" />
                <span>{t('仅在 Wi-Fi 下自动预缓存最近论文')}</span>
              </span>
              <span className={`cm-switch${wifiPrecache ? ' is-checked' : ''}`}>
                <input
                  type="checkbox"
                  aria-label={t('仅在 Wi-Fi 下自动预缓存最近论文')}
                  checked={wifiPrecache}
                  onChange={(e) => setWifiPrecache(e.target.checked)}
                />
                <span className="cm-switch-thumb" aria-hidden="true" />
              </span>
            </label>

            {activeProjectId ? (
              <button
                type="button"
                className="cm-btn-secondary cm-btn-compact cm-btn-full"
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
                className="cm-btn-secondary cm-btn-compact cm-btn-grow"
                disabled={clearing}
                onClick={() => void handleClearCache(true)}
              >
                <Trash2 size={13} />
                <span>{t('清理临时缓存')}</span>
              </button>
              <button
                type="button"
                className="cm-btn-secondary cm-btn-compact"
                disabled={clearing}
                onClick={() => void handleClearCache(false)}
              >
                <span>{t('清空全部')}</span>
              </button>
            </div>
          </div>
        </section>

        <div className="cm-section-label">{t('外观与偏好')}</div>
        <section className="cm-settings-group">
          <div className="cm-settings-block">
            <h3 className="cm-block-title">{t('外观配色')}</h3>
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
          </div>

          <div className="cm-settings-block cm-inline-row">
            <span className="cm-toggle-label">
              <Globe size={15} aria-hidden="true" />
              <span>{t('界面语言')}</span>
            </span>
            <select
              className="cm-lang-select"
              aria-label={t('界面语言')}
              value={prefs.language}
              onChange={(e) => setPreferences({ language: e.target.value as Language })}
            >
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </div>
        </section>

        <div className="cm-section-label">{t('关于与更新')}</div>
        <section className="cm-settings-group">
          <div className="cm-settings-block">
            <div className="cm-card-head">
              <h3>{t('版本与更新')}</h3>
              <button
                type="button"
                className="cm-btn-secondary cm-btn-compact"
                disabled={checkingUpdate}
                onClick={() => void handleCheckUpdate()}
              >
                <RefreshCw size={13} className={checkingUpdate ? 'cm-spin' : undefined} />
                <span>{checkingUpdate ? t('检查中…') : t('检查更新')}</span>
              </button>
            </div>
            <p className="cm-muted-line">
              {t('当前版本：Capsio Android {version}', {
                version: updateInfo?.currentVersion ?? '0.6.0-alpha.7',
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
          </div>

          <div className="cm-settings-block">
            <div className="cm-card-head">
              <h3>
                <Bug size={15} aria-hidden="true" />
                <span>{t('问题反馈与错误报告')}</span>
              </h3>
              {onOpenFeedback ? (
                <button
                  type="button"
                  className="cm-btn-secondary cm-btn-compact"
                  onClick={onOpenFeedback}
                >
                  <span>{t('反馈问题')}</span>
                </button>
              ) : null}
            </div>
            <label className="cm-toggle-row">
              <span className="cm-toggle-label">
                <span>{t('自动发送脱敏错误报告（不含任何论文内容）')}</span>
              </span>
              <span className={`cm-switch${autoReport ? ' is-checked' : ''}`}>
                <input
                  type="checkbox"
                  aria-label={t('自动发送脱敏错误报告')}
                  checked={autoReport}
                  onChange={(event) => {
                    setMobileErrorReports(event.target.checked);
                    setAutoReport(event.target.checked);
                  }}
                />
                <span className="cm-switch-thumb" aria-hidden="true" />
              </span>
            </label>
          </div>
        </section>

        <p className="cm-version-foot">
          <img
            src="/brand/capsio-icon.png"
            alt=""
            width={16}
            height={16}
            className="cm-foot-logo"
            draggable={false}
          />
          <span>Capsio Mobile · Android 0.6.0-alpha.7</span>
        </p>
      </div>
    </div>
  );
}
