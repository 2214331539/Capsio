import { useState } from 'react';
import { AlertTriangle, Clock, RefreshCw } from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobileConflictStrategy, MobileOutboxItem } from '../../platform/mobile';
import { BottomSheet } from './BottomSheet';
import { useMobileApp } from '../state/MobileContext';

export function OutboxSheet({ open, onClose }: { open: boolean; onClose(): void }) {
  const { outbox, projects, flushOutboxNow, resolveConflict } = useMobileApp();
  const [busyId, setBusyId] = useState<number | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [localError, setLocalError] = useState('');

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

  async function handleFlush() {
    setFlushing(true);
    setLocalError('');
    try {
      await flushOutboxNow();
    } catch (reason) {
      setLocalError(errorMessage(reason));
    } finally {
      setFlushing(false);
    }
  }

  async function handleResolve(item: MobileOutboxItem, strategy: MobileConflictStrategy) {
    setBusyId(item.id);
    setLocalError('');
    try {
      await resolveConflict(item.id, strategy);
    } catch (reason) {
      setLocalError(errorMessage(reason));
    } finally {
      setBusyId(null);
    }
  }

  const pendingCount = outbox.filter((item) => item.status !== 'conflict').length;

  return (
    <BottomSheet
      open={open}
      title={t('离线同步队列与冲突')}
      subtitle={
        outbox.length > 0
          ? t('共 {count} 项待处理改动', { count: outbox.length })
          : t('所有本地修改均已同步')
      }
      onClose={onClose}
    >
      <div className="cm-outbox-sheet">
        {localError ? (
          <div className="cm-inline-alert" role="alert">
            {localError}
          </div>
        ) : null}

        {pendingCount > 0 ? (
          <button
            type="button"
            className="cm-btn-primary"
            disabled={flushing}
            onClick={() => void handleFlush()}
          >
            <RefreshCw size={15} className={flushing ? 'cm-spin' : undefined} />
            <span>{flushing ? t('正在重试上传…') : t('立即重试全部待同步')}</span>
          </button>
        ) : null}

        {outbox.length === 0 ? (
          <p className="cm-muted-line">{t('当前没有待同步或冲突的离线修改。')}</p>
        ) : (
          <div className="cm-outbox-list">
            {outbox.map((item) => {
              const isConflict = item.status === 'conflict';
              const busy = busyId === item.id;
              return (
                <article
                  key={item.id}
                  className={`cm-outbox-card${isConflict ? ' is-conflict' : ''}`}
                >
                  <div className="cm-outbox-head">
                    <span className="cm-outbox-status">
                      {isConflict ? <AlertTriangle size={14} /> : <Clock size={14} />}
                      <span>{isConflict ? t('同步冲突') : t('待联网重推')}</span>
                    </span>
                    <small className="truncate">{projectName(item.projectId)}</small>
                  </div>
                  <strong className="cm-outbox-path">{item.path}</strong>
                  {item.lastError ? <p className="cm-outbox-err">{item.lastError}</p> : null}

                  <div className="cm-conflict-compare">
                    <div className="cm-conflict-box">
                      <small>{t('本机修改')}</small>
                      <p>{item.localPreview || '—'}</p>
                    </div>
                    {isConflict && item.remotePreview !== null ? (
                      <div className="cm-conflict-box">
                        <small>{t('云端最新')}</small>
                        <p>{item.remotePreview || '—'}</p>
                      </div>
                    ) : null}
                  </div>

                  {isConflict ? (
                    <div className="cm-conflict-actions">
                      <button
                        type="button"
                        className="cm-btn-primary cm-btn-compact"
                        disabled={busy}
                        onClick={() => void handleResolve(item, 'keep_both')}
                      >
                        {t('保留双方副本')}
                      </button>
                      <button
                        type="button"
                        className="cm-btn-secondary cm-btn-compact"
                        disabled={busy}
                        onClick={() => void handleResolve(item, 'keep_local')}
                      >
                        {t('用本机覆盖')}
                      </button>
                      <button
                        type="button"
                        className="cm-btn-secondary cm-btn-compact"
                        disabled={busy}
                        onClick={() => void handleResolve(item, 'keep_remote')}
                      >
                        {t('采用云端')}
                      </button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
