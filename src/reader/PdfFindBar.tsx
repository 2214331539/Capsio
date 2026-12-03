import { useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Button, Input } from '../components/primitives';
import { t } from '../i18n';

export function PdfFindBar({
  query,
  total,
  index,
  searching,
  onQueryChange,
  onPrev,
  onNext,
  onClose,
}: {
  query: string;
  total: number;
  index: number;
  searching: boolean;
  onQueryChange(value: string): void;
  onPrev(): void;
  onNext(): void;
  onClose(): void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  const hasQuery = query.trim().length > 0;
  const counter = !hasQuery
    ? ''
    : searching
      ? t('查找中…')
      : total > 0
        ? `${index + 1} / ${total}`
        : t('无匹配');
  return (
    <div className="pdf-find-bar" role="search" aria-label={t('在 PDF 中查找')}>
      <Search size={14} className="pdf-find-icon" aria-hidden="true" />
      <Input
        ref={inputRef}
        className="pdf-find-input"
        aria-label={t('在 PDF 中查找')}
        placeholder={t('查找当前论文…')}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (event.shiftKey) onPrev();
            else onNext();
          }
        }}
      />
      {counter ? (
        <span className="pdf-find-count" role="status" aria-live="polite">
          {counter}
        </span>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t('上一处')}
        disabled={total === 0}
        onClick={onPrev}
      >
        <ChevronUp size={14} />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t('下一处')}
        disabled={total === 0}
        onClick={onNext}
      >
        <ChevronDown size={14} />
      </Button>
      <Button variant="ghost" size="sm" iconOnly aria-label={t('关闭查找')} onClick={onClose}>
        <X size={14} />
      </Button>
    </div>
  );
}
