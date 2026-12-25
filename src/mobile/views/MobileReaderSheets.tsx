import { Highlighter, Languages, Save, Sparkles, StickyNote, Trash2, X } from 'lucide-react';
import { t } from '../../i18n';
import type { PaperAnnotation } from '../../platform/library';
import type { MobilePaper } from '../../platform/mobile';
import { HIGHLIGHT_COLORS, type PdfRect } from '../../reader/annotations';
import type { TextAnchor } from '../../reader/text-anchor';
import { BottomSheet } from '../components/BottomSheet';
import { MobileAssistant } from './MobileAssistant';
import { MobileTranslateSheet, type OutlineItem } from './MobilePdfDocument';

export type SelectionDraft = {
  page: number; // 1-based page number
  text: string;
  rects: PdfRect[];
  anchor?: TextAnchor;
};

export type MobileReaderSheetKind = 'none' | 'outline' | 'note' | 'ai' | 'translate';

export function MobileSelectionDock({
  selection,
  activeAnnotation,
  onClearSelection,
  onClearAnnotation,
  onApplyHighlight,
  onUpdateHighlightColor,
  onRemoveHighlight,
  onQuickTranslate,
  onAskAi,
}: {
  selection: SelectionDraft | null;
  activeAnnotation: PaperAnnotation | null;
  onClearSelection(): void;
  onClearAnnotation(): void;
  onApplyHighlight(color: string): void;
  onUpdateHighlightColor(target: PaperAnnotation, color: string): void;
  onRemoveHighlight(id: string): void;
  onQuickTranslate(text: string): void;
  onAskAi(text: string, pageNum: number): void;
}) {
  if (selection) {
    return (
      <div className="cm-selection-dock" role="toolbar" aria-label={t('划词操作')}>
        <div className="cm-selection-preview">
          <span className="truncate">{selection.text}</span>
          <button
            type="button"
            className="cm-clear-btn"
            aria-label={t('取消选中')}
            onClick={onClearSelection}
          >
            <X size={15} />
          </button>
        </div>
        <div className="cm-selection-controls">
          <div className="cm-color-dots" role="group" aria-label={t('高亮着色')}>
            {HIGHLIGHT_COLORS.map((swatch) => (
              <button
                key={swatch.color}
                type="button"
                className="cm-color-dot"
                aria-label={t('用{name}高亮', { name: t(swatch.name) })}
                style={{ backgroundColor: swatch.color }}
                onClick={() => onApplyHighlight(swatch.color)}
              />
            ))}
          </div>
          <div className="cm-selection-btns">
            <button
              type="button"
              className="cm-btn-secondary cm-btn-compact"
              onClick={() => onQuickTranslate(selection.text)}
            >
              <Languages size={14} />
              <span>{t('快译')}</span>
            </button>
            <button
              type="button"
              className="cm-btn-primary cm-btn-compact"
              onClick={() => onAskAi(selection.text, selection.page)}
            >
              <Sparkles size={14} />
              <span>{t('问 AI')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!activeAnnotation) return null;
  return (
    <div className="cm-selection-dock" role="toolbar" aria-label={t('管理高亮')}>
      <div className="cm-selection-preview">
        <span className="truncate">{activeAnnotation.text || t('已选中高亮')}</span>
        <button
          type="button"
          className="cm-clear-btn"
          aria-label={t('关闭')}
          onClick={onClearAnnotation}
        >
          <X size={15} />
        </button>
      </div>
      <div className="cm-selection-controls">
        <div className="cm-color-dots" role="group" aria-label={t('更换高亮颜色')}>
          {HIGHLIGHT_COLORS.map((swatch) => (
            <button
              key={swatch.color}
              type="button"
              className={`cm-color-dot${activeAnnotation.color === swatch.color ? ' is-selected' : ''}`}
              aria-label={t('更换为{name}', { name: t(swatch.name) })}
              style={{ backgroundColor: swatch.color }}
              onClick={() => onUpdateHighlightColor(activeAnnotation, swatch.color)}
            />
          ))}
        </div>
        <div className="cm-selection-btns">
          {activeAnnotation.text ? (
            <button
              type="button"
              className="cm-btn-secondary cm-btn-compact"
              onClick={() => {
                const text = activeAnnotation.text;
                onClearAnnotation();
                onQuickTranslate(text);
              }}
            >
              <Languages size={14} />
              <span>{t('快译')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="cm-btn-secondary cm-btn-compact"
            onClick={() => onRemoveHighlight(activeAnnotation.id)}
          >
            <Trash2 size={14} />
            <span>{t('删除')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function MobileReaderSheets({
  sheet,
  paper,
  page,
  outline,
  noteTab,
  noteContent,
  noteSaving,
  noteSyncState,
  noteError,
  orderedAnnotations,
  translateSource,
  translateResult,
  translateLoading,
  translateError,
  translateSaved,
  aiPrompt,
  aiPaperContext,
  onClose,
  onSelectPage,
  onNoteTabChange,
  onNoteContentChange,
  onSaveNote,
  onRemoveHighlight,
  onSaveTranslation,
  onAskAi,
  onAppendAiReplyToNote,
}: {
  sheet: MobileReaderSheetKind;
  paper: MobilePaper;
  page: number;
  outline: OutlineItem[];
  noteTab: 'note' | 'highlights';
  noteContent: string;
  noteSaving: boolean;
  noteSyncState: string;
  noteError: string;
  orderedAnnotations: PaperAnnotation[];
  translateSource: string;
  translateResult: string;
  translateLoading: boolean;
  translateError: string;
  translateSaved: boolean;
  aiPrompt: { id: number; text: string; autoSend?: boolean } | null;
  aiPaperContext: string;
  onClose(): void;
  onSelectPage(pageNum: number): void;
  onNoteTabChange(tab: 'note' | 'highlights'): void;
  onNoteContentChange(value: string): void;
  onSaveNote(): void;
  onRemoveHighlight(id: string): void;
  onSaveTranslation(): void;
  onAskAi(text: string, pageNum: number): void;
  onAppendAiReplyToNote(markdown: string): Promise<void>;
}) {
  return (
    <>
      <BottomSheet
        open={sheet === 'outline'}
        title={t('论文目录')}
        subtitle={paper.title}
        onClose={onClose}
      >
        {outline.length === 0 ? (
          <p className="cm-muted-line">{t('该 PDF 未包含书签目录，可使用底部进度条快速翻页。')}</p>
        ) : (
          <div className="cm-outline-list">
            {outline.map((item, idx) => (
              <button
                key={`${item.title}-${idx}`}
                type="button"
                className="cm-outline-item"
                style={{ paddingLeft: `${12 + item.depth * 14}px` }}
                onClick={() => {
                  onSelectPage(item.page);
                  onClose();
                }}
              >
                <span className="truncate">{item.title}</span>
                <small>{item.page}</small>
              </button>
            ))}
          </div>
        )}
      </BottomSheet>

      <BottomSheet
        open={sheet === 'note'}
        title={noteTab === 'highlights' ? t('高亮与批注') : t('论文笔记')}
        subtitle={paper.title}
        onClose={onClose}
      >
        <div className="cm-note-sheet">
          <div className="cm-segment-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={noteTab === 'note'}
              className={noteTab === 'note' ? 'is-active' : undefined}
              onClick={() => onNoteTabChange('note')}
            >
              <StickyNote size={14} />
              <span>{t('论文笔记')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={noteTab === 'highlights'}
              className={noteTab === 'highlights' ? 'is-active' : undefined}
              onClick={() => onNoteTabChange('highlights')}
            >
              <Highlighter size={14} />
              <span>
                {t('高亮')} ({orderedAnnotations.length})
              </span>
            </button>
          </div>

          {noteTab === 'note' ? (
            <>
              {noteError ? (
                <div className="cm-inline-alert" role="alert">
                  {noteError}
                </div>
              ) : null}
              {noteSyncState === 'pending' ? (
                <p className="cm-muted-line">{t('当前笔记包含离线修改，联网后将自动同步。')}</p>
              ) : noteSyncState === 'conflict' ? (
                <div className="cm-inline-alert" role="alert">
                  {t('云端笔记有更新，请前往「我的」页解决同步冲突。')}
                </div>
              ) : null}
              <textarea
                className="cm-note-textarea"
                aria-label={t('论文笔记正文')}
                placeholder={t('记录阅读心得、公式推导或待查问题，保存后与 PC 端同步…')}
                value={noteContent}
                onChange={(e) => onNoteContentChange(e.target.value)}
              />
              <button
                type="button"
                className="cm-btn-primary"
                disabled={noteSaving}
                onClick={onSaveNote}
              >
                <Save size={15} />
                <span>{noteSaving ? t('正在同步笔记…') : t('保存并同步到云端')}</span>
              </button>
            </>
          ) : orderedAnnotations.length === 0 ? (
            <p className="cm-muted-line">
              {t(
                '在论文页面中长按选中任意段落，即可快速高亮着色、划词快译或向 AI 提问，并与 PC 端双向同步。',
              )}
            </p>
          ) : (
            <div className="cm-highlight-list">
              {orderedAnnotations.map((ann) => (
                <div key={ann.id} className="cm-highlight-card">
                  <button
                    type="button"
                    className="cm-highlight-body"
                    onClick={() => {
                      onSelectPage(ann.page + 1);
                      onClose();
                    }}
                  >
                    <span
                      className="cm-highlight-bar"
                      style={{ backgroundColor: ann.color }}
                      aria-hidden="true"
                    />
                    <div className="cm-highlight-text">
                      <small>{t('第 {page} 页', { page: ann.page + 1 })}</small>
                      <p>{ann.text || t('高亮选区')}</p>
                      {ann.comment ? <p className="cm-highlight-comment">{ann.comment}</p> : null}
                    </div>
                  </button>
                  <button
                    type="button"
                    className="cm-icon-btn"
                    aria-label={t('删除高亮')}
                    onClick={() => onRemoveHighlight(ann.id)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </BottomSheet>

      <MobileTranslateSheet
        open={sheet === 'translate'}
        title={paper.title}
        source={translateSource}
        result={translateResult}
        loading={translateLoading}
        error={translateError}
        saved={translateSaved}
        onClose={onClose}
        onSave={onSaveTranslation}
        onAskAi={() => onAskAi(translateSource, page)}
      />

      <BottomSheet
        open={sheet === 'ai'}
        title={t('AI 伴读')}
        subtitle={paper.title}
        onClose={onClose}
      >
        <MobileAssistant
          paper={paper}
          paperContext={aiPaperContext}
          currentPage={page}
          embedded
          initialPrompt={aiPrompt}
          onSaveToNote={onAppendAiReplyToNote}
        />
      </BottomSheet>
    </>
  );
}
