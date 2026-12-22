import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import {
  Copy,
  Languages,
  Lightbulb,
  LocateFixed,
  MessageSquarePlus,
  NotebookPen,
  StickyNote,
  Trash2,
  Underline,
} from 'lucide-react';
import { Button, Input, Textarea } from '../components/primitives';
import { toast } from '../components/feedback';
import { Mascot } from '../components/ai/Mascot';
import { t } from '../i18n';
import { motion, reducedMotion } from '../platform/motion';
import type { PaperAnnotation } from '../platform/library';
import { HIGHLIGHT_COLORS, readingOrder } from './annotations';

/** Above the point if there is room under the title bar, otherwise below it. */
function placement(box: { top: number; bottom: number; left: number; width: number }) {
  const above = box.top - 48;
  return {
    top: above > 72 ? above : box.bottom + 8,
    left: Math.min(Math.max(box.left + box.width / 2, 160), window.innerWidth - 160),
  };
}

function useDismiss(ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const down = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) close.current();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close.current();
    };
    // The pointer that made the selection must not close what it opened.
    const timer = setTimeout(() => window.addEventListener('pointerdown', down, true));
    window.addEventListener('keydown', key);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [ref]);
}

/** Closing plays the short exit first; the owner is told once it is over. Unmounting early
 *  (another highlight opened, the page changed) drops the pending close. */
function useLeave(onClose: () => void) {
  const [leaving, setLeaving] = useState(false);
  const latest = useRef(onClose);
  latest.current = onClose;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const close = useRef(() => {
    if (timer.current !== undefined) return;
    if (reducedMotion()) {
      latest.current();
      return;
    }
    setLeaving(true);
    timer.current = setTimeout(() => latest.current(), motion.exit);
  });
  return [leaving, close.current] as const;
}

function Swatches({ value, onPick }: { value?: string; onPick(color: string): void }) {
  return (
    <span className="pdf-swatches" role="group" aria-label={t('高亮颜色')}>
      {HIGHLIGHT_COLORS.map(({ color, name }) => (
        <button
          key={color}
          type="button"
          className="pdf-swatch"
          data-press
          style={{ '--swatch': color } as CSSProperties}
          aria-label={t('{color}高亮', { color: t(name) })}
          aria-pressed={value === color}
          data-tooltip={t('{color}高亮', { color: t(name) })}
          onClick={() => onPick(color)}
        />
      ))}
    </span>
  );
}

/** What a selection on the page can become, right where it was made. */
export function SelectionToolbar({
  box,
  canAnnotate,
  onHighlight,
  onUnderline,
  onComment,
  onCopy,
  onTranslate,
  onAsk,
  onExplain,
  onQuote,
  locate,
  onClose,
}: {
  box: DOMRect;
  canAnnotate: boolean;
  onHighlight(color: string): void;
  onUnderline(): void;
  onComment(): void;
  onCopy(): void;
  onTranslate?: () => void;
  onAsk(): void;
  onExplain?: () => void;
  onQuote?: () => void;
  /** The same place in the other version of the paper. */
  locate?: { label: string; run(): void };
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose);
  const { top, left } = placement(box);
  return (
    <div
      ref={ref}
      className="pdf-selection-toolbar"
      role="toolbar"
      aria-label={t('选中文字')}
      style={{ top, left }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {canAnnotate ? (
        <>
          <Swatches onPick={onHighlight} />
          <span className="pdf-toolbar-sep" />
          <Button variant="ghost" iconOnly size="sm" aria-label={t('下划线')} onClick={onUnderline}>
            <Underline />
          </Button>
          <Button variant="ghost" iconOnly size="sm" aria-label={t('批注')} onClick={onComment}>
            <MessageSquarePlus />
          </Button>
          <span className="pdf-toolbar-sep" />
        </>
      ) : null}
      <Button variant="ghost" iconOnly size="sm" aria-label={t('复制')} onClick={onCopy}>
        <Copy />
      </Button>
      {onTranslate ? (
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          aria-label={t('划词快译')}
          tooltip={t('即时翻译这段文字')}
          onClick={onTranslate}
        >
          <Languages size={15} />
        </Button>
      ) : null}
      {onQuote ? (
        <Button variant="ghost" iconOnly size="sm" aria-label={t('摘录到笔记')} onClick={onQuote}>
          <NotebookPen />
        </Button>
      ) : null}
      <Button variant="ghost" iconOnly size="sm" aria-label={t('问 AI')} onClick={onAsk}>
        <Mascot size={16} />
      </Button>
      {onExplain ? (
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          aria-label={t('解释选段')}
          tooltip={t('让 AI 解释这段内容或公式')}
          onClick={onExplain}
        >
          <Lightbulb size={15} />
        </Button>
      ) : null}
      {locate ? (
        <>
          <span className="pdf-toolbar-sep" />
          <Button variant="ghost" size="sm" onClick={locate.run}>
            <LocateFixed />
            {locate.label}
          </Button>
        </>
      ) : null}
    </div>
  );
}

/** One highlight opened: its color, its comment, and removing it. */
export function AnnotationPopover({
  annotation,
  at,
  readOnly,
  focusComment,
  onChange,
  onDelete,
  onClose,
}: {
  annotation: PaperAnnotation;
  at: { top: number; bottom: number; left: number; width: number };
  readOnly: boolean;
  focusComment: boolean;
  onChange(next: PaperAnnotation): void;
  onDelete(): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [comment, setComment] = useState(annotation.comment);
  const latest = useRef({ comment, annotation, onChange });
  latest.current = { comment, annotation, onChange };
  const finish = () => {
    const { comment, annotation, onChange } = latest.current;
    if (comment !== annotation.comment) onChange({ ...annotation, comment });
  };
  const [leaving, leave] = useLeave(onClose);
  useDismiss(ref, () => {
    finish();
    leave();
  });
  // Closing by any means keeps what was typed.
  useEffect(() => () => finish(), []);
  const { top, left } = placement(at);
  return (
    <div
      ref={ref}
      className="pdf-annotation-popover"
      role="dialog"
      aria-label={t('批注')}
      data-leaving={leaving || undefined}
      style={{ top, left }}
    >
      {annotation.text ? <blockquote>{annotation.text}</blockquote> : null}
      {readOnly ? (
        annotation.comment ? (
          <p className="pdf-annotation-comment">{annotation.comment}</p>
        ) : null
      ) : (
        <>
          <Textarea
            autoFocus={focusComment}
            value={comment}
            rows={3}
            aria-label={t('批注内容')}
            placeholder={t('写批注…')}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                finish();
                leave();
              }
            }}
          />
          <div className="pdf-annotation-actions">
            {annotation.kind !== 'note' ? (
              <Swatches
                value={annotation.color}
                onPick={(color) => onChange({ ...annotation, comment, color })}
              />
            ) : null}
            <span className="spacer" />
            <Button
              variant="ghost"
              iconOnly
              size="sm"
              aria-label={t('删除批注')}
              onClick={() => {
                latest.current.comment = annotation.comment;
                onDelete();
              }}
            >
              <Trash2 />
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function formatAnnotationsMarkdown(annotations: PaperAnnotation[]): string {
  const ordered = readingOrder(annotations);
  const lines = [`### ${t('论文高亮与批注汇总')}`];
  for (const item of ordered) {
    const pageNum = item.page + 1;
    const text = (item.text || '').trim().replace(/\s+/g, ' ');
    const comment = (item.comment || '').trim();
    lines.push(
      `\n- **[${t('第 {page} 页', { page: pageNum })}](capsio-page:${pageNum})**：${text ? `> ${text}` : t('便签')}`,
    );
    if (comment) lines.push(`  - ${t('批注')}：${comment}`);
  }
  return lines.join('\n');
}

/** Every highlight and note in the paper, in reading order, with color filtering and 1-click export. */
export function AnnotationList({
  annotations,
  active,
  onOpen,
  onDelete,
  onExportNotes,
}: {
  annotations: PaperAnnotation[];
  active: string | null;
  onOpen(annotation: PaperAnnotation): void;
  /** Absent when the paper is read-only. */
  onDelete?(annotation: PaperAnnotation): void;
  /** Exports filtered annotations as Markdown into the paper's note. */
  onExportNotes?(markdown: string): void;
}) {
  const [colorFilter, setColorFilter] = useState<string>('');
  const [query, setQuery] = useState('');
  const ordered = readingOrder(annotations);
  const needle = query.trim().toLowerCase();
  const visible = ordered.filter((item) => {
    if (colorFilter && item.color !== colorFilter) return false;
    if (!needle) return true;
    return (
      (item.text || '').toLowerCase().includes(needle) ||
      (item.comment || '').toLowerCase().includes(needle)
    );
  });
  const usedColors = HIGHLIGHT_COLORS.filter(({ color }) =>
    annotations.some((item) => item.color === color),
  );

  return (
    <aside className="pdf-annotations" aria-label={t('批注列表')}>
      <header>
        <span>
          {t('批注')} <em>{annotations.length}</em>
        </span>
        {visible.length ? (
          <span className="pdf-annotations-head-actions">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('复制全部批注')}
              tooltip={t('复制为 Markdown')}
              onClick={() => {
                void navigator.clipboard?.writeText(formatAnnotationsMarkdown(visible));
                toast(t('已复制 {count} 条批注', { count: visible.length }));
              }}
            >
              <Copy size={13} />
            </Button>
            {onExportNotes ? (
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('导出到论文笔记')}
                tooltip={t('全部汇总导出到论文笔记')}
                onClick={() => onExportNotes(formatAnnotationsMarkdown(visible))}
              >
                <NotebookPen size={13} />
              </Button>
            ) : null}
          </span>
        ) : null}
      </header>
      {annotations.length > 0 ? (
        <div className="pdf-annotations-tools">
          {usedColors.length > 1 ? (
            <div className="pdf-annotations-filters" role="group" aria-label={t('按颜色筛选')}>
              <button
                type="button"
                className={`pdf-color-chip${!colorFilter ? ' is-active' : ''}`}
                onClick={() => setColorFilter('')}
              >
                {t('全部')}
              </button>
              {usedColors.map(({ color, name }) => (
                <button
                  key={color}
                  type="button"
                  className={`pdf-swatch${colorFilter === color ? ' is-active' : ''}`}
                  style={{ '--swatch': color } as CSSProperties}
                  aria-label={t('筛选{color}', { color: t(name) })}
                  aria-pressed={colorFilter === color}
                  onClick={() => setColorFilter((cur) => (cur === color ? '' : color))}
                />
              ))}
            </div>
          ) : null}
          {annotations.length >= 3 ? (
            <Input
              aria-label={t('筛选批注')}
              placeholder={t('筛选高亮或批注…')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          ) : null}
        </div>
      ) : null}
      {visible.length ? (
        <ol>
          {visible.map((annotation) => (
            <li key={annotation.id}>
              <button
                type="button"
                className={`pdf-annotation-item${annotation.id === active ? ' is-active' : ''}`}
                style={{ '--highlight': annotation.color } as CSSProperties}
                onClick={() => onOpen(annotation)}
              >
                <span className="pdf-annotation-text">
                  {annotation.kind === 'note' ? <StickyNote /> : null}
                  {annotation.text || t('便签')}
                </span>
                {annotation.comment ? (
                  <span className="pdf-annotation-comment">{annotation.comment}</span>
                ) : null}
                <span className="pdf-annotation-page">
                  {t('第 {page} 页', { page: annotation.page + 1 })}
                </span>
              </button>
              {onDelete ? (
                <Button
                  variant="ghost"
                  iconOnly
                  size="sm"
                  className="pdf-annotation-delete"
                  aria-label={t('删除批注')}
                  onClick={() => onDelete(annotation)}
                >
                  <Trash2 />
                </Button>
              ) : null}
            </li>
          ))}
        </ol>
      ) : (
        <p className="pdf-annotations-empty">
          {annotations.length ? t('没有匹配的批注') : t('选中文字即可高亮或批注')}
        </p>
      )}
    </aside>
  );
}
