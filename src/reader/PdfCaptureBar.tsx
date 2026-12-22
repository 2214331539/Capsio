import { useEffect, useState } from 'react';
import { Copy, NotebookPen, X } from 'lucide-react';
import { Mascot } from '../components/ai/Mascot';
import { toast } from '../components/feedback';
import { Button } from '../components/primitives';
import { errorMessage } from '../domain/errors';
import { t } from '../i18n';
import { emit } from '../platform/events';
import { noteImages } from '../platform/note-images';

export type CapturedShot = { page: number; base64: string };

function base64ToBlob(base64: string, mime = 'image/png'): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** Post-capture action card: ask AI, clip directly into the paper's notes, or copy image. */
export function PdfCaptureBar({
  shot,
  projectId,
  paperId,
  title,
  readOnly,
  onClose,
}: {
  shot: CapturedShot;
  projectId: string;
  paperId: string;
  title: string;
  readOnly: boolean;
  onClose(): void;
}) {
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function askAi() {
    emit('capsio-assistant-ask', {
      scope: projectId,
      draft: `${t('请结合论文上下文解读这张截图（{title}，第 {page} 页）：', { title, page: shot.page })}\n`,
      attachments: [
        {
          name: `${title.replace(/\.pdf$/i, '')}-p${shot.page}.png`,
          mimeType: 'image/png',
          data: shot.base64,
        },
      ],
    });
    toast(t('已截取第 {page} 页区域并添加到 AI 助手', { page: shot.page }));
    onClose();
  }

  async function clipToNote() {
    if (saving || readOnly) return;
    setSaving(true);
    try {
      const blob = base64ToBlob(shot.base64);
      const file = new File([blob], `clip-p${shot.page}.png`, { type: 'image/png' });
      const storedPath = await noteImages(projectId, paperId).save(file);
      emit('capsio-append-paper-note', {
        projectId,
        paperId,
        markdown: `![${t('第 {page} 页截图', { page: shot.page })}](${storedPath})\n\n[${t('页码')} ${shot.page}](capsio-page:${shot.page})`,
      });
      onClose();
    } catch (reason) {
      toast(errorMessage(reason));
      setSaving(false);
    }
  }

  async function copyImage() {
    try {
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
        throw new Error(t('当前环境不支持复制图片到剪贴板'));
      }
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': base64ToBlob(shot.base64) }),
      ]);
      toast(t('已复制截图到剪贴板'));
      onClose();
    } catch (reason) {
      toast(errorMessage(reason));
    }
  }

  return (
    <div className="pdf-capture-card" role="dialog" aria-label={t('区域截图操作')}>
      <div className="pdf-capture-preview">
        <img
          src={`data:image/png;base64,${shot.base64}`}
          alt={t('第 {page} 页截图', { page: shot.page })}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          className="pdf-capture-close"
          aria-label={t('取消截图')}
          onClick={onClose}
        >
          <X size={14} />
        </Button>
      </div>
      <div className="pdf-capture-actions">
        <Button variant="primary" size="sm" onClick={askAi}>
          <Mascot size={14} />
          {t('问 AI')}
        </Button>
        {!readOnly ? (
          <Button variant="secondary" size="sm" disabled={saving} onClick={() => void clipToNote()}>
            <NotebookPen size={14} />
            {saving ? t('正在插入…') : t('插入论文笔记')}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" onClick={() => void copyImage()}>
          <Copy size={14} />
          {t('复制图片')}
        </Button>
      </div>
    </div>
  );
}
