import { useEffect, useState } from 'react';
import { Check, CloudUpload, FileText, Link2 } from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobilePendingShare } from '../../platform/mobile';
import { BottomSheet } from './BottomSheet';
import { useMobileApp } from '../state/MobileContext';

export function ShareImportSheet({
  open,
  share,
  defaultFolder = '',
  onClose,
}: {
  open: boolean;
  share: MobilePendingShare | null;
  defaultFolder?: string;
  onClose(): void;
}) {
  const {
    backend,
    projects,
    activeProjectId,
    setActiveProjectId,
    refreshProjectContent,
    refreshCacheStats,
    refreshOutbox,
    dismissPendingShare,
  } = useMobileApp();

  const [targetProjectId, setTargetProjectId] = useState(activeProjectId ?? projects[0]?.id ?? '');
  const [folder, setFolder] = useState(defaultFolder);
  const [filename, setFilename] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [titleHint, setTitleHint] = useState('');
  const [importing, setImporting] = useState(false);
  const [donePath, setDonePath] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTargetProjectId(activeProjectId ?? projects[0]?.id ?? '');
    setFolder(defaultFolder);
    setDonePath('');
    setError('');
    if (share?.kind === 'pdf') {
      setFilename(share.filename ?? 'shared-paper.pdf');
      setUrlInput('');
      setTitleHint(share.subject ?? '');
    } else if (share?.kind === 'text') {
      setUrlInput(share.extractedUrl || share.text || '');
      setTitleHint(share.subject ?? '');
      setFilename('');
    } else {
      setUrlInput('');
      setTitleHint('');
      setFilename('');
    }
  }, [activeProjectId, defaultFolder, open, projects, share]);

  const isPdfShare = share?.kind === 'pdf';

  async function handleClose() {
    if (share) {
      await dismissPendingShare();
    }
    onClose();
  }

  async function handleImport(event: React.FormEvent) {
    event.preventDefault();
    if (!targetProjectId || importing) return;
    setImporting(true);
    setError('');
    try {
      const outcome =
        isPdfShare && share?.fileId
          ? await backend.importSharedPdf(
              targetProjectId,
              folder.trim(),
              share.fileId,
              filename.trim() || 'shared-paper.pdf',
            )
          : await backend.importPaperUrl(
              targetProjectId,
              folder.trim(),
              urlInput.trim(),
              titleHint.trim() || undefined,
            );
      setActiveProjectId(targetProjectId);
      await Promise.all([
        refreshProjectContent(targetProjectId),
        refreshCacheStats(),
        refreshOutbox(),
      ]);
      if (share && !isPdfShare) {
        await dismissPendingShare();
      }
      setDonePath(outcome.path);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setImporting(false);
    }
  }

  return (
    <BottomSheet
      open={open}
      title={isPdfShare ? t('导入分享的论文 PDF') : t('通过链接导入论文')}
      subtitle={t('入库后自动云同步，PC 端将接力完成全文翻译')}
      onClose={() => void handleClose()}
    >
      <form className="cm-share-sheet" onSubmit={(e) => void handleImport(e)}>
        {donePath ? (
          <div className="cm-share-done">
            <Check size={24} />
            <h4>{t('已入库并同步到云端')}</h4>
            <p className="cm-muted-line">{donePath}</p>
            <button type="button" className="cm-btn-primary" onClick={() => void handleClose()}>
              {t('完成')}
            </button>
          </div>
        ) : (
          <>
            {error ? (
              <div className="cm-inline-alert" role="alert">
                {error}
              </div>
            ) : null}

            {isPdfShare ? (
              <div className="cm-share-file-banner">
                <FileText size={18} />
                <div className="cm-share-file-meta">
                  <strong>{share?.filename || 'shared-paper.pdf'}</strong>
                  {share?.sizeBytes ? (
                    <small>{`${(share.sizeBytes / (1024 * 1024)).toFixed(2)} MB`}</small>
                  ) : null}
                </div>
              </div>
            ) : (
              <label className="cm-field">
                <span>
                  <Link2 size={13} aria-hidden="true" /> {t('论文链接（arXiv / OpenReview / PDF）')}
                </span>
                <input
                  type="text"
                  aria-label={t('论文链接')}
                  placeholder="https://arxiv.org/abs/2401.12345"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  required
                />
              </label>
            )}

            {isPdfShare ? (
              <label className="cm-field">
                <span>{t('保存文件名')}</span>
                <input
                  type="text"
                  aria-label={t('保存文件名')}
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                  required
                />
              </label>
            ) : (
              <label className="cm-field">
                <span>{t('论文标题或文件名（可选）')}</span>
                <input
                  type="text"
                  aria-label={t('论文标题或文件名')}
                  placeholder={t('留空则自动识别')}
                  value={titleHint}
                  onChange={(e) => setTitleHint(e.target.value)}
                />
              </label>
            )}

            <label className="cm-field">
              <span>{t('目标云端项目')}</span>
              <select
                className="cm-select-input"
                aria-label={t('目标云端项目')}
                value={targetProjectId}
                onChange={(e) => setTargetProjectId(e.target.value)}
                required
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="cm-field">
              <span>{t('子文件夹（可选）')}</span>
              <input
                type="text"
                aria-label={t('子文件夹')}
                placeholder={t('例如：Survey 或留空放根目录')}
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
              />
            </label>

            <button
              type="submit"
              className="cm-btn-primary"
              disabled={importing || !targetProjectId || (!isPdfShare && !urlInput.trim())}
            >
              <CloudUpload size={16} />
              <span>{importing ? t('正在抓取并同步入库…') : t('一键入库并同步到 PC')}</span>
            </button>
          </>
        )}
      </form>
    </BottomSheet>
  );
}
