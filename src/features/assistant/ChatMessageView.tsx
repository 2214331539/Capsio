import { memo, useEffect, useRef, useState } from 'react';
import { Check, Copy, NotebookPen, Pencil, RotateCcw } from 'lucide-react';
import { t } from '../../i18n';
import { usePreferences } from '../../i18n/preferences';
import { Markdown } from '../../components/markdown/Markdown';
import { Button } from '../../components/primitives';
import { StateLabel } from '../../components/feedback';
import type { AgentSkillRef } from '../../platform/agent';
import { attachmentNote, type ChatAttachment } from './model';
import { useSmoothStream } from './useSmoothStream';

/** Presentation only: copying never includes hidden research context or changes the conversation. */
export const ChatMessageView = memo(function ChatMessageView({
  messageId,
  role,
  text,
  streaming = false,
  attachments = [],
  skills = [],
  onOpenLink,
  onOpenFile,
  loadImage,
  onRegenerate,
  onEdit,
  onSaveToNote,
  onSaveMessage,
  anchor,
}: {
  /** Stable identifier enabling referentially stable callbacks without defeating React.memo. */
  messageId?: string;
  role: 'user' | 'assistant';
  text: string;
  /** Keep the hot path cheap while the engine is still sending deltas. */
  streaming?: boolean;
  attachments?: ChatAttachment[];
  skills?: AgentSkillRef[];
  onOpenLink?: (url: string) => void;
  /** Local files named in an answer open in the center; pictures show inline. */
  onOpenFile?: (path: string) => void;
  loadImage?: (path: string) => Promise<Blob | null>;
  /** Ask the question behind this answer again. */
  onRegenerate?: () => void;
  /** Put this question back in the composer to change it. */
  onEdit?: () => void;
  /** Append this assistant answer into the active paper note. */
  onSaveToNote?: () => void;
  /** Stable callback alternative to `onSaveToNote` keyed by `messageId`. */
  onSaveMessage?: (id: string) => void;
  /** The element id the conversation rail scrolls to. */
  anchor?: string;
}) {
  usePreferences();
  const displayedText = useSmoothStream(text, streaming);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const copying = useRef(false);
  const mounted = useRef(true);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(resetTimer.current);
    };
  }, []);

  async function copy() {
    if (copying.current) return;
    copying.current = true;
    clearTimeout(resetTimer.current);
    try {
      await navigator.clipboard.writeText(text);
      if (!mounted.current) return;
      setCopyState('copied');
      resetTimer.current = setTimeout(() => setCopyState('idle'), 1800);
    } catch {
      if (mounted.current) setCopyState('error');
    } finally {
      copying.current = false;
    }
  }

  const canSaveToNote = Boolean(onSaveToNote || (onSaveMessage && messageId));
  const feedback =
    copyState === 'copied' ? t('已复制') : copyState === 'error' ? t('复制失败，请重试') : '';
  return (
    <article
      id={anchor}
      className={`sf-chat-message sf-chat-${role}`}
      aria-label={role === 'user' ? t('用户消息') : t('助手消息')}
      data-copy-state={copyState}
      data-streaming={streaming ? 'true' : undefined}
    >
      {skills.length ? (
        <div className="sf-ai-message-skills" aria-label={t('本轮技能')}>
          {skills.map((skill) => (
            <span key={skill.path}>{skill.name}</span>
          ))}
        </div>
      ) : null}
      {attachments.length ? (
        <div className="sf-chat-message-attachments">
          {attachments.map((attachment) =>
            attachment.mimeType.startsWith('image/') ? (
              <img
                key={`${attachment.name}-${attachment.data.slice(0, 12)}`}
                src={`data:${attachment.mimeType};base64,${attachment.data}`}
                alt={attachment.name}
              />
            ) : attachment.path ? (
              <span key={attachment.name} className="sf-chat-message-file" title={attachment.path}>
                {attachment.name}
              </span>
            ) : (
              <details key={attachment.name}>
                <summary>
                  {attachment.name}
                  {attachmentNote(attachment) ? ` · ${attachmentNote(attachment)}` : ''}
                </summary>
                <pre>{attachment.text}</pre>
              </details>
            ),
          )}
        </div>
      ) : null}
      <Markdown
        onLink={onOpenLink}
        rich={role === 'assistant'}
        streaming={streaming}
        onOpenFile={onOpenFile}
        loadImage={loadImage}
      >
        {displayedText}
      </Markdown>
      <div className="sf-message-actions">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          type="button"
          aria-label={t('复制消息')}
          tooltip={feedback || t('复制消息')}
          onClick={() => void copy()}
        >
          <StateLabel
            state={copyState === 'copied' ? 'copied' : 'idle'}
            labels={{ idle: <Copy size={13} />, copied: <Check size={13} /> }}
          />
        </Button>
        {canSaveToNote && role === 'assistant' && !streaming ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            type="button"
            aria-label={t('存入论文笔记')}
            tooltip={t('存入当前论文笔记')}
            onClick={() => {
              if (onSaveToNote) onSaveToNote();
              else if (onSaveMessage && messageId) onSaveMessage(messageId);
            }}
          >
            <NotebookPen size={13} />
          </Button>
        ) : null}
        {onRegenerate ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            type="button"
            aria-label={t('重新生成')}
            tooltip={t('重新生成')}
            onClick={onRegenerate}
          >
            <RotateCcw size={13} />
          </Button>
        ) : null}
        {onEdit ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            type="button"
            aria-label={t('编辑问题')}
            tooltip={t('编辑问题')}
            onClick={onEdit}
          >
            <Pencil size={13} />
          </Button>
        ) : null}
      </div>
      <span className="sr-only" role="status">
        {feedback}
      </span>
    </article>
  );
});
