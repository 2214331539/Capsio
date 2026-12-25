import './translator.css';
import { useCallback, useEffect, useState } from 'react';
import { listen } from '../../platform/native';
import { Button } from '../../components/primitives';
import { t, translateError } from '../../i18n';
import { isMacOS } from '../../platform/os';
import { onRuntimeProgress, syncRuntimes, type RuntimeProgressEvent } from '../../platform/updates';
import {
  translationService,
  type TranslationAction,
  type TranslationStatus,
} from '../../platform/translation-window';

function installProgressText(progress: RuntimeProgressEvent) {
  if (progress.phase === 'verifying') return t('正在校验 SHA-256…');
  if (progress.phase === 'extracting') return t('正在解压安装…');
  if (progress.phase === 'ready') return t('组件安装完成，正在启动…');
  if (progress.phase === 'error') return progress.error || t('组件下载失败');
  if (progress.total && progress.total > 0) {
    const pct = Math.min(100, Math.round((progress.received / progress.total) * 100));
    return t('正在下载划词组件 {pct}%', { pct });
  }
  return t('正在下载划词组件…');
}

/** Settings entry for the optional system-wide Yita selection translator (on-demand download). */
export function NativeTranslationPanel() {
  const [status, setStatus] = useState<TranslationStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<RuntimeProgressEvent | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await translationService({ type: 'status' }));
      setError('');
    } catch (reason) {
      setError(translateError(String(reason)));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const update = () => {
      if (!disposed) void refresh();
    };
    update();
    window.addEventListener('focus', update);
    let unlistenStopped: (() => void) | undefined;
    void listen<string>('translation-service-stopped', ({ payload }) => {
      if (!disposed) {
        setStatus(null);
        setError(payload);
      }
    })
      .then((stop) => {
        if (disposed) stop();
        else unlistenStopped = stop;
      })
      .catch((reason: unknown) => {
        if (!disposed) setError(translateError(String(reason)));
      });
    return () => {
      disposed = true;
      window.removeEventListener('focus', update);
      unlistenStopped?.();
    };
  }, [refresh]);

  const run = async (action: TranslationAction) => {
    setBusy(true);
    setError('');
    try {
      setStatus(await translationService(action));
    } catch (reason) {
      setError(translateError(String(reason)));
    } finally {
      setBusy(false);
    }
  };

  const installAndEnable = async () => {
    setInstalling(true);
    setBusy(true);
    setError('');
    setProgress(null);
    let stopProgress: (() => void) | undefined;
    try {
      stopProgress = await onRuntimeProgress((ev) => {
        if (ev.id === 'yita') setProgress(ev);
      }).catch(() => undefined);
      await syncRuntimes(['yita']);
      setStatus(await translationService({ type: 'enabled', enabled: true }));
    } catch (reason) {
      setError(translateError(String(reason instanceof Error ? reason.message : reason)));
    } finally {
      stopProgress?.();
      setInstalling(false);
      setBusy(false);
    }
  };

  const missingComponent = status?.installed === false;
  const share =
    progress?.phase === 'downloading' && progress.total
      ? Math.min(100, Math.round((progress.received / progress.total) * 100))
      : undefined;

  return (
    <section
      className="settings-data settings-translation sf-native-translator"
      aria-label={t('翻译')}
    >
      <h3>{t('全局划词翻译')}</h3>
      <p>
        {t(
          '默认关闭。Capsio 阅读器内已内置划词快译；如需在浏览器或其他应用中选中文字自动翻译，可在此开启全局划词。',
        )}
      </p>
      {status && missingComponent ? (
        <div className="setting-row">
          <div>
            <strong>{t('全局划词组件尚未下载')}</strong>
            <p>
              {t(
                '为缩小安装包体积，系统级划词组件改为按需从云端下载（约 110 MB），不影响阅读器内划词快译。',
              )}
            </p>
            {installing && progress ? (
              <div className="sf-runtime-progress-wrap" role="status">
                <span>{installProgressText(progress)}</span>
                {progress.phase === 'downloading' ? (
                  <progress className="sf-update-progress" max={100} value={share} />
                ) : null}
              </div>
            ) : null}
          </div>
          <Button
            variant="primary"
            disabled={busy || installing}
            onClick={() => void installAndEnable()}
          >
            {installing ? t('正在下载…') : t('下载并启用划词')}
          </Button>
        </div>
      ) : null}
      {status && !missingComponent ? (
        <div className="setting-row">
          <div>
            <strong>{status.enabled ? t('自动划词已启用') : t('自动划词已暂停')}</strong>
            <p>
              {isMacOS()
                ? t('⌘⇧T 翻译剪贴板中的文字。')
                : t('Ctrl + Shift + T 翻译剪贴板中的文字。')}
            </p>
          </div>
          <Button
            disabled={busy}
            aria-pressed={status.enabled}
            onClick={() => void run({ type: 'enabled', enabled: !status.enabled })}
          >
            {status.enabled ? t('暂停划词') : t('启用划词')}
          </Button>
        </div>
      ) : null}
      {status?.enabled && !status.running && (
        <p role="status">
          {isMacOS()
            ? t(
                '系统取词尚未就绪：在“系统设置 → 隐私与安全性”的“辅助功能”和“输入监控”里允许 Capsio 和 Yita Native Helper，再重新打开 Capsio。',
              )
            : t('系统取词尚未就绪，请在翻译设置中检查权限或修复输入捕获。')}
        </p>
      )}
      {status?.enabled && !status.hotkeyRunning && (
        <p role="status">{t('剪贴板快捷键尚未就绪，仍可使用下方按钮。')}</p>
      )}
      {status?.settingsError && (
        <p role="alert">{t('翻译设置无法读取，请在翻译设置中检查原文件。')}</p>
      )}
      <div className="sf-native-translator-actions">
        <Button disabled={busy || missingComponent} onClick={() => void run({ type: 'settings' })}>
          {t('打开完整翻译设置')}
        </Button>
        <Button
          variant="ghost"
          disabled={busy || missingComponent}
          onClick={() => void run({ type: 'clipboard' })}
        >
          {t('翻译剪贴板')}
        </Button>
      </div>
      <p className="muted">
        {t('语言、术语表、字体、浮窗外观、纠错记忆和问答记录在翻译设置中管理。')}
      </p>
      {error && (
        <div role="alert">
          <p>{error}</p>
          <Button disabled={busy} onClick={() => void run({ type: 'status' })}>
            {t('重试')}
          </Button>
        </div>
      )}
    </section>
  );
}
