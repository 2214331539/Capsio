import { useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import { useMobileApp } from '../state/MobileContext';
import { submitMobileFeedback, type MobileFeedbackType } from '../utils/errorReporter';
import { BottomSheet } from './BottomSheet';

const FEEDBACK_TYPES: Array<{ id: MobileFeedbackType; label: string }> = [
  { id: 'bug', label: '缺陷 Bug' },
  { id: 'crash', label: '闪退 / 卡顿' },
  { id: 'ux', label: '体验问题' },
  { id: 'feature', label: '功能建议' },
];

export function FeedbackSheet({
  open,
  route,
  onClose,
}: {
  open: boolean;
  route: string;
  onClose(): void;
}) {
  const { session, updateInfo } = useMobileApp();
  const [feedbackType, setFeedbackType] = useState<MobileFeedbackType>('bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  const [attachDiagnostics, setAttachDiagnostics] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submittedId, setSubmittedId] = useState('');

  function resetAndClose() {
    setSubmittedId('');
    setTitle('');
    setDescription('');
    setError('');
    onClose();
  }

  async function handleSubmit() {
    if (!description.trim()) {
      setError(t('请描述你遇到的问题或复现步骤。'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await submitMobileFeedback({
        endpoint: session?.endpoint,
        version: updateInfo?.currentVersion ?? '0.6.0-alpha.7',
        clientId: session?.clientId,
        route,
        feedbackType,
        title,
        description,
        contact,
        attachDiagnostics,
      });
      setSubmittedId(res.id || 'ok');
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open={open}
      title={t('反馈问题与建议')}
      subtitle={t('将进入 Capsio Bug 中心每日审批与自动修复队列')}
      onClose={resetAndClose}
    >
      <div className="cm-feedback-sheet">
        {submittedId ? (
          <div className="cm-feedback-done">
            <CheckCircle2 size={28} aria-hidden="true" />
            <strong>{t('已提交，感谢反馈')}</strong>
            <p className="cm-muted-line">
              {t('我们会在每日审批队列中查看并跟进修复。')}
              {submittedId !== 'ok' ? `（编号：${submittedId}）` : ''}
            </p>
            <button type="button" className="cm-btn-primary cm-btn-full" onClick={resetAndClose}>
              {t('完成')}
            </button>
          </div>
        ) : (
          <>
            <div className="cm-feedback-chips" role="radiogroup" aria-label={t('问题类型')}>
              {FEEDBACK_TYPES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={feedbackType === item.id}
                  className={`cm-filter-chip${feedbackType === item.id ? ' is-active' : ''}`}
                  onClick={() => setFeedbackType(item.id)}
                >
                  {t(item.label)}
                </button>
              ))}
            </div>

            <label className="cm-feedback-field">
              <span>{t('简要标题（选填）')}</span>
              <input
                type="text"
                maxLength={120}
                placeholder={t('例如：阅读双语译文时滚动卡顿')}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>

            <label className="cm-feedback-field">
              <span>{t('详细描述')}</span>
              <textarea
                rows={4}
                maxLength={6000}
                placeholder={t('请说明操作步骤与预期表现')}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>

            <label className="cm-feedback-field">
              <span>{t('联系方式（选填）')}</span>
              <input
                type="text"
                maxLength={100}
                placeholder={t('微信号或邮箱')}
                value={contact}
                onChange={(event) => setContact(event.target.value)}
              />
            </label>

            <label className="cm-toggle-row">
              <span className="cm-toggle-label">
                <span>{t('附带脱敏诊断轨迹（不含任何论文或笔记内容）')}</span>
              </span>
              <span className={`cm-switch${attachDiagnostics ? ' is-checked' : ''}`}>
                <input
                  type="checkbox"
                  checked={attachDiagnostics}
                  onChange={(event) => setAttachDiagnostics(event.target.checked)}
                />
                <span className="cm-switch-thumb" aria-hidden="true" />
              </span>
            </label>

            {error ? (
              <div className="cm-inline-alert" role="alert">
                {error}
              </div>
            ) : null}

            <button
              type="button"
              className="cm-btn-primary cm-btn-full"
              disabled={busy}
              onClick={() => void handleSubmit()}
            >
              {busy ? t('提交中…') : t('提交反馈')}
            </button>
          </>
        )}
      </div>
    </BottomSheet>
  );
}
