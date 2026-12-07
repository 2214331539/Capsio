import { useState, type ChangeEvent, type ClipboardEvent } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { Button } from '../../components/primitives';
import { Modal } from '../../components/Modal';
import { t, translateError } from '../../i18n';
import { submitFeedback, type FeedbackType } from '../../platform/error-reports';

const TYPES: Array<{ id: FeedbackType; label: string }> = [
  { id: 'bug', label: '功能缺陷' },
  { id: 'crash', label: '崩溃 / 卡死' },
  { id: 'ux', label: '体验问题' },
  { id: 'feature', label: '功能建议' },
];

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

export function FeedbackModal({ onClose }: { onClose(): void }) {
  const [feedbackType, setFeedbackType] = useState<FeedbackType>('bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  const [screenshot, setScreenshot] = useState('');
  const [attachDiagnostics, setAttachDiagnostics] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submittedId, setSubmittedId] = useState('');

  function readImageFile(file: File | null | undefined) {
    if (!file) return;
    if (!/^image\/(?:png|jpeg|webp)$/.test(file.type)) {
      setError(t('截图仅支持 PNG、JPG 或 WebP 格式。'));
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setError(t('截图大小不能超过 2 MB。'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setScreenshot(reader.result);
        setError('');
      }
    };
    reader.readAsDataURL(file);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    readImageFile(event.target.files?.[0]);
    event.target.value = '';
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        readImageFile(item.getAsFile());
        break;
      }
    }
  }

  async function handleSubmit() {
    if (!description.trim()) {
      setError(t('请先描述你遇到的问题或复现步骤。'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await submitFeedback({
        feedbackType,
        title,
        description,
        contact,
        screenshotDataUrl: screenshot,
        attachDiagnostics,
      });
      setSubmittedId(result.id || 'ok');
    } catch (reason) {
      setError(translateError(String(reason instanceof Error ? reason.message : reason)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t('反馈问题与建议')} className="feedback-modal" busy={busy} onClose={onClose}>
      <div className="feedback-form" onPaste={handlePaste}>
        {submittedId ? (
          <div className="feedback-done">
            <h4>{t('已收到你的反馈')}</h4>
            <p>
              {t('该问题已自动录入 Capsio Bug 中心并进入每日审批修复队列。')}
              {submittedId !== 'ok' ? `（编号：${submittedId}）` : ''}
            </p>
            <div className="feedback-actions">
              <Button variant="primary" onClick={onClose}>
                {t('完成')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="feedback-types" role="radiogroup" aria-label={t('问题类型')}>
              {TYPES.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="sm"
                  variant={feedbackType === item.id ? 'primary' : 'secondary'}
                  aria-pressed={feedbackType === item.id}
                  onClick={() => setFeedbackType(item.id)}
                >
                  {t(item.label)}
                </Button>
              ))}
            </div>

            <label className="feedback-field">
              <span>{t('简要标题（选填）')}</span>
              <input
                className="sf-input"
                type="text"
                maxLength={120}
                placeholder={t('例如：打开某篇 PDF 译文时空白')}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>

            <label className="feedback-field">
              <span>{t('详细描述与复现步骤')}</span>
              <textarea
                className="sf-input feedback-textarea"
                rows={5}
                maxLength={6000}
                placeholder={t('发生了什么、预期行为是什么？支持直接 Ctrl+V 粘贴截图')}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>

            <div className="feedback-shot-row">
              {screenshot ? (
                <div className="feedback-shot-preview">
                  <img src={screenshot} alt={t('反馈截图预览')} />
                  <button
                    type="button"
                    className="feedback-shot-remove"
                    aria-label={t('移除截图')}
                    onClick={() => setScreenshot('')}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <label className="feedback-upload">
                  <ImagePlus size={15} aria-hidden="true" />
                  <span>{t('添加截图（≤ 2 MB，或直接 Ctrl+V 粘贴）')}</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={handleFileChange}
                  />
                </label>
              )}
            </div>

            <label className="feedback-field">
              <span>{t('联系方式（选填，用于回访）')}</span>
              <input
                className="sf-input"
                type="text"
                maxLength={100}
                placeholder={t('微信 / 邮箱 / 备注')}
                value={contact}
                onChange={(event) => setContact(event.target.value)}
              />
            </label>

            <label className="feedback-check">
              <input
                type="checkbox"
                checked={attachDiagnostics}
                onChange={(event) => setAttachDiagnostics(event.target.checked)}
              />
              <span>{t('附带脱敏诊断信息（最近操作轨迹与报错堆栈，不含任何文档或论文内容）')}</span>
            </label>

            {error ? (
              <p className="error-text" role="alert">
                {error}
              </p>
            ) : null}

            <div className="feedback-actions">
              <Button type="button" onClick={onClose} disabled={busy}>
                {t('取消')}
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleSubmit()}
                disabled={busy}
              >
                {busy ? t('提交中…') : t('提交反馈')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
