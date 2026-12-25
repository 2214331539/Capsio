import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../components/primitives';
import { t } from '../../i18n';
import { isTauri } from '../../platform/native';
import {
  getRuntimesStatus,
  onRuntimeProgress,
  syncRuntimes,
  type RuntimeItemStatus,
  type RuntimeProgressEvent,
  type RuntimesReport,
} from '../../platform/updates';

function formatMb(bytes: number | null | undefined) {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sourceBadge(item: Pick<RuntimeItemStatus, 'source' | 'optional'>) {
  switch (item.source) {
    case 'managed':
      return t('独立持久');
    case 'bundled':
      return t('内置');
    case 'dev':
      return t('开发');
    case 'missing':
      return item.optional ? t('按需') : t('未安装');
  }
}

function progressText(progress: RuntimeProgressEvent) {
  if (progress.phase === 'verifying') return t('正在校验 SHA-256…');
  if (progress.phase === 'extracting') return t('正在解压切换…');
  if (progress.phase === 'ready') return t('已更新至 {version}', { version: progress.version });
  if (progress.phase === 'error') return progress.error || t('组件更新失败');
  if (progress.total && progress.total > 0) {
    const pct = Math.min(100, Math.round((progress.received / progress.total) * 100));
    return t('下载中 {pct}%', { pct });
  }
  return t('下载中…');
}

/** Settings → 关于: decoupled runtime engines (Codex, BabelDOC, Yita, Tectonic) with independent hot-update. */
export function RuntimesPanel() {
  const [report, setReport] = useState<RuntimesReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, RuntimeProgressEvent>>({});
  const [error, setError] = useState<string | null>(null);
  const desktop = isTauri();

  const refresh = useCallback(async (checkRemote: boolean) => {
    setChecking(true);
    setError(null);
    try {
      const next = await getRuntimesStatus(checkRemote);
      setReport(next);
      if (next.remoteError) setError(next.remoteError);
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!desktop) return;
    void refresh(false);
    let active = true;
    let dispose: (() => void) | undefined;
    void onRuntimeProgress((ev) => {
      if (!active) return;
      setProgress((prev) => ({ ...prev, [ev.id]: ev }));
    })
      .then((unlisten) => {
        if (active) dispose = unlisten;
        else unlisten();
      })
      .catch(() => {});
    return () => {
      active = false;
      dispose?.();
    };
  }, [desktop, refresh]);

  if (!desktop) return null;

  const pendingIds = (report?.items ?? [])
    .filter((item) => (item.missing && !item.optional) || (item.updateAvailable && !item.missing))
    .map((item) => item.id);

  async function runSync(ids?: string[]) {
    const key = ids?.length === 1 ? ids[0] : '*';
    setSyncingId(key);
    setError(null);
    try {
      const result = await syncRuntimes(ids);
      setReport(result.report);
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setSyncingId(null);
    }
  }

  return (
    <div className="sf-runtimes" aria-live="polite">
      <div className="sf-runtimes-header">
        <strong>{t('内置引擎与组件')}</strong>
        <div className="sf-runtimes-header-actions">
          {pendingIds.length > 0 ? (
            <Button
              size="sm"
              variant="primary"
              disabled={syncingId !== null}
              onClick={() => void runSync(pendingIds)}
            >
              {syncingId === '*' ? t('正在同步…') : t('更新全部组件')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={checking || syncingId !== null}
            onClick={() => void refresh(true)}
          >
            {checking ? t('检查中…') : t('检查组件更新')}
          </Button>
        </div>
      </div>
      <p className="sf-runtimes-hint">
        {t('各引擎独立保存，应用小版本更新时不会重复下载或重装重型依赖。')}
      </p>
      {error ? (
        <p className="sf-update-status error-text" role="alert">
          {error}
        </p>
      ) : null}
      {report ? (
        <ul className="sf-runtimes-list">
          {report.items.map((item) => {
            const live = progress[item.id];
            const busyThis =
              syncingId === item.id ||
              (syncingId === '*' && (item.missing || item.updateAvailable));
            const share =
              live?.phase === 'downloading' && live.total
                ? Math.min(100, Math.round((live.received / live.total) * 100))
                : undefined;
            return (
              <li key={item.id} className="sf-runtime-row">
                <div className="sf-runtime-main">
                  <div className="sf-runtime-title">
                    <span>{item.label}</span>
                    <span className={`sf-runtime-badge is-${item.source}`}>
                      {sourceBadge(item)}
                    </span>
                  </div>
                  <div className="sf-runtime-meta">
                    {item.installedVersion ? (
                      <span>{t('当前：{version}', { version: item.installedVersion })}</span>
                    ) : (
                      <span>{item.optional ? t('按需下载，默认未安装') : t('尚未安装')}</span>
                    )}
                    {item.updateAvailable && item.remoteVersion ? (
                      <span className="sf-runtime-remote">
                        {' → '}
                        {item.remoteVersion}
                        {item.remoteSizeBytes ? ` (${formatMb(item.remoteSizeBytes)})` : ''}
                      </span>
                    ) : null}
                  </div>
                  {live && (busyThis || live.phase === 'error') ? (
                    <div className="sf-runtime-progress-wrap">
                      <span className={live.phase === 'error' ? 'error-text' : ''}>
                        {progressText(live)}
                      </span>
                      {live.phase === 'downloading' ? (
                        <progress className="sf-update-progress" max={100} value={share} />
                      ) : null}
                    </div>
                  ) : null}
                </div>
                {item.missing || item.updateAvailable ? (
                  <Button
                    size="sm"
                    variant={item.missing ? 'primary' : 'secondary'}
                    disabled={syncingId !== null}
                    onClick={() => void runSync([item.id])}
                  >
                    {busyThis ? t('处理中…') : item.missing ? t('下载安装') : t('热更新')}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
