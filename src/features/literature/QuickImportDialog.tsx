import { useState } from 'react';
import { Link2, LoaderCircle } from 'lucide-react';
import { Modal } from '../../components/Modal';
import { Button, Input } from '../../components/primitives';
import { toast } from '../../components/feedback';
import { errorMessage } from '../../domain/errors';
import { t, translateError } from '../../i18n';
import { requestProjectSync } from '../../platform/collaboration';
import type { ImportedSourcePaper, LibraryBackend } from '../../platform/library';

export function QuickImportDialog({
  projectId,
  folder,
  library,
  onClose,
  onImported,
}: {
  projectId: string;
  folder: string;
  library: LibraryBackend;
  onClose(): void;
  onImported?(paper: ImportedSourcePaper): void;
}) {
  const [input, setInput] = useState('');
  const [openAfter, setOpenAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    const trimmed = input.trim();
    if (!trimmed || busy || !library.importSource) return;
    setBusy(true);
    setError('');
    try {
      const result = await library.importSource(projectId, folder, trimmed);
      requestProjectSync(projectId);
      toast(
        result.duplicate
          ? t('该论文已在文献库中：《{title}》', { title: result.title })
          : t('已导入《{title}》', { title: result.title }),
      );
      if (openAfter) onImported?.(result);
      onClose();
    } catch (reason) {
      setError(translateError(errorMessage(reason)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t('通过链接 / DOI 导入论文')} busy={busy} onClose={onClose}>
      <form
        className="quick-import-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="quick-import-field">
          <span>{t('DOI、arXiv 编号或论文链接')}</span>
          <Input
            autoFocus
            disabled={busy}
            value={input}
            placeholder={t('例如：2410.12361、10.1145/... 或论文网页 / PDF 链接')}
            onChange={(event) => {
              setInput(event.target.value);
              if (error) setError('');
            }}
          />
        </label>
        <p className="quick-import-hints">
          {t(
            '支持 arXiv、DOI（自动解析开放获取 PDF）、OpenReview、ACL Anthology 及直接 PDF 链接。',
          )}
          {folder ? ` ${t('目标文件夹：{folder}', { folder })}` : ''}
        </p>
        <label className="quick-import-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={openAfter}
            onChange={(event) => setOpenAfter(event.target.checked)}
          />
          <span>{t('导入后立即打开阅读')}</span>
        </label>
        {error ? (
          <p role="alert" className="error-text">
            {error}
          </p>
        ) : null}
        <footer className="dialog-footer">
          <span className="spacer" />
          <Button type="button" disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !input.trim()}>
            {busy ? <LoaderCircle size={14} className="sf-ai-spinner" /> : <Link2 size={14} />}
            {busy ? t('正在获取 PDF…') : t('导入论文')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
