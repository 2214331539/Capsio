import {
  ChevronLeft,
  ChevronRight,
  Crop,
  Highlighter,
  Maximize,
  MessageSquare,
  NotebookPen,
  PanelTop,
  Redo2,
  Rows3,
  Search,
  SunMoon,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button, Input } from '../components/primitives';
import { t } from '../i18n';

export type ReadingMode = 'paged' | 'continuous';
export type ReadingTint = 'default' | 'sepia' | 'dark';

export const TINT_ORDER: readonly ReadingTint[] = ['default', 'sepia', 'dark'];
export const TINT_LABELS: Record<ReadingTint, string> = {
  default: '页面色调：默认原色（点击切换护眼暖纸）',
  sepia: '页面色调：护眼暖纸（点击切换暗色护眼）',
  dark: '页面色调：暗色护眼（点击恢复默认原色）',
};

export function PdfToolbar({
  page,
  numPages,
  hasDocument,
  mode,
  zoom,
  compact,
  hasRecord,
  listOpen,
  annotationCount,
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  onNavigate,
  onToggleMode,
  onChangeZoom,
  onToggleAnnotations,
  onTool,
}: {
  page: number;
  numPages: number | null;
  hasDocument: boolean;
  mode: ReadingMode;
  zoom: number;
  compact: boolean;
  hasRecord: boolean;
  listOpen: boolean;
  annotationCount: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onNavigate(page: number): void;
  onToggleMode(): void;
  onChangeZoom(zoom: number): void;
  onToggleAnnotations(): void;
  onTool(tool: 'assistant' | 'notes'): void;
}) {
  return (
    <div className="toolbar" aria-label={t('PDF 阅读工具')}>
      {(canGoBack || canGoForward) && onGoBack && onGoForward ? (
        <>
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('返回上一阅读位置')}
            tooltip={t('返回上一位置 (Alt+←)')}
            disabled={!canGoBack}
            onClick={onGoBack}
          >
            <Undo2 size={14} />
          </Button>
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('前进到下一阅读位置')}
            tooltip={t('前进 (Alt+→)')}
            disabled={!canGoForward}
            onClick={onGoForward}
          >
            <Redo2 size={14} />
          </Button>
          <span className="toolbar-separator" />
        </>
      ) : null}
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('上一页')}
        disabled={page <= 1 || !hasDocument}
        onClick={() => onNavigate(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <label className="pdf-page-input">
        <Input
          aria-label={t('页码')}
          type="number"
          min={1}
          max={numPages ?? 1}
          value={page}
          onChange={(e) => onNavigate(Number(e.target.value))}
        />
        <span>/ {numPages ?? '—'}</span>
      </label>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('下一页')}
        disabled={!hasDocument || !numPages || page >= numPages}
        onClick={() => onNavigate(page + 1)}
      >
        <ChevronRight />
      </Button>
      <span className="toolbar-separator" />
      <Button
        variant="ghost"
        className="pdf-mode-toggle"
        aria-pressed={mode === 'continuous'}
        aria-label={mode === 'paged' ? t('切换为连续滚动') : t('切换为分页阅览')}
        onClick={onToggleMode}
      >
        {mode === 'continuous' ? <Rows3 /> : <PanelTop />}
        <span className="pdf-mode-label">
          {mode === 'continuous' ? t('连续滚动') : t('分页阅览')}
        </span>
      </Button>
      <span className="toolbar-separator" />
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('缩小 PDF')}
        onClick={() => onChangeZoom(Math.max(0.5, zoom - 0.15))}
      >
        <ZoomOut />
      </Button>
      <span className="muted">{Math.round(zoom * 100)}%</span>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('放大 PDF')}
        onClick={() => onChangeZoom(Math.min(3.5, zoom + 0.15))}
      >
        <ZoomIn />
      </Button>
      <Button variant="ghost" iconOnly aria-label={t('适应宽度')} onClick={() => onChangeZoom(1)}>
        <Maximize />
      </Button>
      {hasRecord ? (
        <Button
          variant="ghost"
          aria-label={t('批注列表')}
          aria-pressed={listOpen}
          className="pdf-annotations-toggle"
          onClick={onToggleAnnotations}
        >
          <Highlighter />
          {annotationCount ? <span>{annotationCount}</span> : null}
        </Button>
      ) : null}
      {!compact && (
        <>
          <span className="spacer" />
          <Button variant="ghost" onClick={() => onTool('assistant')}>
            <MessageSquare />
            {t('提问')}
          </Button>
          <Button variant="ghost" onClick={() => onTool('notes')}>
            <NotebookPen />
            {t('记笔记')}
          </Button>
        </>
      )}
    </div>
  );
}

export function PdfQuickTools({
  tint,
  onOpenFind,
  onStartCapture,
  onCycleTint,
}: {
  tint: ReadingTint;
  onOpenFind(): void;
  onStartCapture(): void;
  onCycleTint(): void;
}) {
  return (
    <div className="pdf-quick-tools" role="toolbar" aria-label={t('快捷阅读工具')}>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t('在 PDF 中查找')}
        tooltip={t('在当前论文中查找 (Ctrl/⌘ + F)')}
        onClick={onOpenFind}
      >
        <Search size={14} />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t('框选截图问 AI')}
        tooltip={t('框选图表或公式截图发送给 AI')}
        onClick={onStartCapture}
      >
        <Crop size={14} />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t(TINT_LABELS[tint])}
        aria-pressed={tint !== 'default'}
        tooltip={t(TINT_LABELS[tint])}
        onClick={onCycleTint}
      >
        <SunMoon size={14} />
      </Button>
    </div>
  );
}
