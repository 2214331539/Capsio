import { t } from '../i18n';
import type { PaperAnnotation } from '../platform/library';
import type { PageSelection } from './PdfPageSurface';
import { AnnotationPopover, SelectionToolbar } from './ReaderAnnotations';
import { QuickTranslatePopover } from './QuickTranslatePopover';
import type { Counterpart } from './PdfReader';

export type PickedSelection = { page: number; text: string } & PageSelection & { box: DOMRect };

export function PdfReaderPopovers({
  projectId,
  paperId,
  title,
  readOnly,
  canAnnotate,
  counterpart,
  annotations,
  picked,
  quickTranslate,
  opened,
  onAnnotate,
  onClearPicked,
  onOpenQuickTranslate,
  onCloseQuickTranslate,
  onAskSelection,
  onQuote,
  onChangeAnnotation,
  onRemoveAnnotation,
  onCloseOpened,
}: {
  projectId: string;
  paperId: string;
  title: string;
  readOnly: boolean;
  canAnnotate: boolean;
  counterpart?: Counterpart;
  annotations: PaperAnnotation[];
  picked: PickedSelection | null;
  quickTranslate: { text: string; page: number; box: DOMRect } | null;
  opened: { id: string; at: DOMRect; edit: boolean } | null;
  onAnnotate(kind: PaperAnnotation['kind'], color: string, edit?: boolean): void;
  onClearPicked(): void;
  onOpenQuickTranslate(value: { text: string; page: number; box: DOMRect }): void;
  onCloseQuickTranslate(): void;
  onAskSelection(prompt?: string): void;
  onQuote?: (text: string, page: number) => void;
  onChangeAnnotation(next: PaperAnnotation): void;
  onRemoveAnnotation(id: string): void;
  onCloseOpened(): void;
}) {
  const activeAnnotation = opened ? annotations.find((a) => a.id === opened.id) : undefined;
  return (
    <>
      {picked ? (
        <SelectionToolbar
          box={picked.box}
          canAnnotate={canAnnotate}
          onHighlight={(color) => onAnnotate('highlight', color)}
          onUnderline={() => onAnnotate('underline', '#ff6666')}
          onComment={() => onAnnotate('highlight', '#ffd400', true)}
          onCopy={() => {
            void navigator.clipboard?.writeText(picked.text);
            onClearPicked();
          }}
          onTranslate={() => {
            onOpenQuickTranslate({ text: picked.text, page: picked.page, box: picked.box });
            onClearPicked();
          }}
          onAsk={() => onAskSelection()}
          onExplain={() => onAskSelection(t('请通俗清晰地解释这段内容的核心思路与公式含义。'))}
          onQuote={
            onQuote && !readOnly
              ? () => {
                  onQuote(picked.text, picked.page);
                  onClearPicked();
                }
              : undefined
          }
          locate={
            counterpart && picked.rects.length
              ? {
                  label: counterpart.label,
                  run: () => {
                    const [x1, y1, x2, y2] = picked.rects[0];
                    counterpart.locate({
                      page: picked.page,
                      point: [Math.min(x1, x2), Math.max(y1, y2)],
                    });
                    onClearPicked();
                  },
                }
              : undefined
          }
          onClose={onClearPicked}
        />
      ) : null}
      {quickTranslate ? (
        <QuickTranslatePopover
          source={quickTranslate.text}
          page={quickTranslate.page}
          box={quickTranslate.box}
          projectId={projectId}
          paperId={paperId}
          title={title}
          readOnly={readOnly}
          onClose={onCloseQuickTranslate}
        />
      ) : null}
      {opened && activeAnnotation ? (
        <AnnotationPopover
          key={opened.id}
          annotation={activeAnnotation}
          at={opened.at}
          readOnly={!canAnnotate}
          focusComment={opened.edit}
          onChange={onChangeAnnotation}
          onDelete={() => onRemoveAnnotation(opened.id)}
          onClose={onCloseOpened}
        />
      ) : null}
    </>
  );
}
