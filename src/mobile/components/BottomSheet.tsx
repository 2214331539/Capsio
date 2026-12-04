import { useEffect, useState, type ReactNode } from 'react';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { t } from '../../i18n';

/**
 * Responsive mobile overlay sheet:
 * - On phones (< 640px): bottom sheet with expandable height (55% / 90%)
 * - On foldables & tablets (>= 640px): clean right-side drawer
 */
export function BottomSheet({
  open,
  title,
  subtitle,
  onClose,
  expandable = true,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose(): void;
  expandable?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!open) setExpanded(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="cm-sheet-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className={`cm-sheet${expanded ? ' is-expanded' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="cm-sheet-grabber" aria-hidden="true" />
        <header className="cm-sheet-header">
          <div className="cm-sheet-title-group">
            <h2>{title}</h2>
            {subtitle ? <small>{subtitle}</small> : null}
          </div>
          <div className="cm-sheet-actions">
            {expandable ? (
              <button
                type="button"
                className="cm-icon-btn"
                aria-label={expanded ? t('恢复半屏') : t('展开全屏')}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
              </button>
            ) : null}
            <button type="button" className="cm-icon-btn" aria-label={t('关闭')} onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </header>
        <div className="cm-sheet-body">{children}</div>
      </section>
    </div>
  );
}
