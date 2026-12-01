import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { undoDepth, redoDepth } from '@codemirror/commands';
import type { Extension } from '@codemirror/state';
import { Eye, Redo2, RefreshCw, Replace, Save, Search, Undo2, WrapText, X } from 'lucide-react';
import { Button, segmentThumb } from '../../components/primitives';
import MarkdownPreview, { markdownImageLoader } from '../../components/markdown/MarkdownPreview';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { t, translateError } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import type { Project } from '../../domain/workspace';
import { canEditProject } from '../../platform/collaboration';
import type { ResearchBackend } from '../../platform/research';
import type { ShortcutSettings } from '../../platform/shortcuts';
import type { FileSession } from '../../editor/sessions';
import { fileKind, NotebookView, TableView } from './viewers';

const CodeEditor = lazy(() =>
  import('../../editor/CodeEditor').then((module) => ({ default: module.CodeEditor })),
);

export type FileMode = 'experiments' | 'writing' | 'files';

export const fileName = (path: string) => path.split('/').pop() || path;

export function FileDocument({
  session,
  backend,
  project,
  mode,
  shortcuts,
  onContext,
  onSaveCopy,
  extensions,
  onCursor,
  onPreview,
}: {
  session: FileSession;
  backend: ResearchBackend;
  project: Project;
  mode: FileMode;
  shortcuts?: ShortcutSettings;
  onContext: (value: WorkContext) => void;
  onPreview?: () => void;
  extensions?: Extension[];
  onCursor?: (path: string, line: number) => void;
  onSaveCopy: (content: string) => void;
}) {
  const viewActive = useActiveView();
  const readOnly = !canEditProject(project, 'code');
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [layout, setLayout] = useState<'source' | 'split' | 'preview'>('split');
  const [wide, setWide] = useState(false);
  const [selection, setSelection] = useState('');
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [confirmReload, setConfirmReload] = useState(false);
  const [diskContent, setDiskContent] = useState<string | null>(null);
  const [compareError, setCompareError] = useState('');
  const canvas = useRef<HTMLDivElement>(null);
  const onContextRef = useRef(onContext);
  onContextRef.current = onContext;
  const isMarkdown = /\.(md|markdown|mdown)$/i.test(session.path);
  const kind = fileKind(session.path);
  const rendered = kind === 'table' || kind === 'notebook';
  const [showSource, setShowSource] = useState(false);
  const isTex = /\.(tex|sty|cls|bib)$/i.test(session.path);
  const deferredText = useDeferredValue(snapshot.content);
  const actualLayout = layout === 'split' && !wide ? 'source' : layout;
  useEffect(() => {
    void session.load();
  }, [session]);
  useEffect(() => {
    if (session.pendingEditorCommand) setLayout('source');
  }, [session, snapshot]);
  useEffect(() => {
    if (!viewActive) return;
    onContextRef.current({
      projectId: project.id,
      workspace: mode,
      title: fileName(session.path),
      resourceId: session.path,
      path: session.path,
      workspaceRoot: session.workspaceRoot,
      text: snapshot.content.slice(0, 24000),
      selection,
    });
  }, [project.id, mode, session, snapshot.content, selection, viewActive]);
  useEffect(() => {
    const element = canvas.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => setWide(entries[0].contentRect.width >= 960));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const loaded =
    snapshot.phase !== 'loading' && snapshot.phase !== 'idle' && snapshot.phase !== 'error';
  const loadMarkdownImage = useMemo(
    () =>
      isMarkdown
        ? markdownImageLoader(project.id, session.path, backend, session.workspaceRoot)
        : undefined,
    [isMarkdown, project.id, session.path, backend, session.workspaceRoot],
  );
  return (
    <>
      <div className="sf-file-toolbar">
        <span className="sf-file-breadcrumb" title={session.path}>
          {session.path}
        </span>
        <Button
          variant="ghost"
          onClick={() => void session.save()}
          disabled={readOnly || !snapshot.dirty || !loaded || snapshot.phase === 'saving'}
          title={t('保存 (Ctrl+S)')}
        >
          <Save size={14} />
          {snapshot.phase === 'saving' ? t('保存中…') : t('保存')}
        </Button>
        <Button
          variant="ghost"
          iconOnly
          aria-label={t('重新读取文件')}
          title={t('重新读取磁盘文件')}
          disabled={snapshot.phase === 'saving' || snapshot.phase === 'loading'}
          onClick={() =>
            snapshot.dirty ? setConfirmReload(true) : void session.reloadDiscardingEdits()
          }
        >
          <RefreshCw size={14} />
        </Button>
        {mode === 'experiments' && (
          <>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('撤销')}
              disabled={!session.editorState || !undoDepth(session.editorState)}
              onClick={() => session.requestEditorCommand({ type: 'undo' })}
            >
              <Undo2 size={14} />
            </Button>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('重做')}
              disabled={!session.editorState || !redoDepth(session.editorState)}
              onClick={() => session.requestEditorCommand({ type: 'redo' })}
            >
              <Redo2 size={14} />
            </Button>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('查找文件内容')}
              disabled={!loaded}
              onClick={() => session.requestEditorCommand({ type: 'find' })}
            >
              <Search size={14} />
            </Button>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('替换文件内容')}
              disabled={!loaded}
              onClick={() => session.requestEditorCommand({ type: 'replace' })}
            >
              <Replace size={14} />
            </Button>
            <Button
              variant="ghost"
              iconOnly
              aria-label={t('自动换行')}
              aria-pressed={session.editorWrap}
              disabled={!loaded}
              onClick={() => session.requestEditorCommand({ type: 'toggleWrap' })}
            >
              <WrapText size={14} />
            </Button>
          </>
        )}
        {rendered ? (
          <div ref={segmentThumb} className="sf-file-segments" aria-label={t('显示方式')}>
            <Button variant="ghost" aria-pressed={!showSource} onClick={() => setShowSource(false)}>
              {t(kind === 'table' ? '表格' : '笔记本')}
            </Button>
            <Button variant="ghost" aria-pressed={showSource} onClick={() => setShowSource(true)}>
              {t('源码')}
            </Button>
          </div>
        ) : null}
        {isMarkdown ? (
          <div ref={segmentThumb} className="sf-file-segments" aria-label={t('稿件显示模式')}>
            {(['source', 'split', 'preview'] as const).map((value) => (
              <Button
                variant="ghost"
                key={value}
                aria-pressed={actualLayout === value}
                disabled={value === 'split' && !wide}
                title={
                  value === 'split' && !wide ? t('中央区域宽度达到 960px 后可分栏') : undefined
                }
                onClick={() => setLayout(value)}
              >
                {{ source: t('源码'), split: t('分栏'), preview: t('预览') }[value]}
              </Button>
            ))}
          </div>
        ) : null}
        {onPreview ? (
          <Button variant="ghost" size="sm" onClick={onPreview}>
            <Eye size={14} aria-hidden="true" />
            {t('预览')}
          </Button>
        ) : null}
        <span className={`sf-file-save-state ${snapshot.dirty ? 'is-dirty' : ''}`}>
          {snapshot.dirty ? t('未保存') : loaded ? t('已保存') : ''}
        </span>
      </div>
      {confirmReload ? (
        <div className="sf-file-confirm" role="alert">
          <span>{t('重新读取会丢弃当前未保存编辑。')}</span>
          <Button
            onClick={async () => {
              if (await session.reloadDiscardingEdits()) setConfirmReload(false);
            }}
          >
            {t('丢弃编辑并重新读取')}
          </Button>
          <Button onClick={() => setConfirmReload(false)}>{t('保留编辑')}</Button>
        </div>
      ) : null}
      {snapshot.error ? (
        <div className="sf-file-error" role="alert">
          <span>{translateError(snapshot.error)}</span>
          {snapshot.dirty ? (
            <>
              <span>{t('当前编辑已保留。')}</span>
              <Button
                onClick={async () => {
                  setCompareError('');
                  try {
                    setDiskContent(
                      (
                        await session.backend.readFile(
                          project.id,
                          session.path,
                          session.workspaceRoot,
                        )
                      ).content,
                    );
                  } catch (error) {
                    setCompareError(errorMessage(error));
                  }
                }}
              >
                {t('查看磁盘内容')}
              </Button>
              <Button onClick={() => onSaveCopy(snapshot.content)}>{t('另存副本')}</Button>
            </>
          ) : (
            <Button onClick={() => void session.reloadDiscardingEdits()}>{t('重试')}</Button>
          )}
        </div>
      ) : null}
      {compareError ? (
        <div className="sf-file-error" role="alert">
          {translateError(compareError)}
        </div>
      ) : null}
      {diskContent !== null ? (
        <div className="sf-file-disk">
          <div>
            <strong>{t('磁盘版本 · 只读')}</strong>
            <Button
              variant="ghost"
              iconOnly
              onClick={() => setDiskContent(null)}
              aria-label={t('关闭磁盘内容')}
            >
              <X size={14} />
            </Button>
          </div>
          <pre>{diskContent}</pre>
          <p>{t('可将所需内容复制回编辑器；“重新读取”会丢弃当前未保存编辑。')}</p>
        </div>
      ) : null}
      <div
        ref={canvas}
        className={`sf-file-canvas ${isMarkdown && actualLayout === 'split' ? 'is-split' : ''}`}
      >
        {!loaded ? (
          <div className="sf-file-loading" role={snapshot.phase === 'error' ? 'alert' : undefined}>
            {snapshot.phase === 'error'
              ? translateError(snapshot.error ?? t('文件未能打开，请检查项目目录后重试。'))
              : t('正在读取文件…')}
          </div>
        ) : rendered && !showSource ? (
          kind === 'table' ? (
            <TableView content={deferredText} path={session.path} />
          ) : (
            <NotebookView content={deferredText} />
          )
        ) : (
          <>
            {!isMarkdown || actualLayout !== 'preview' ? (
              <Suspense fallback={<div className="sf-file-loading">{t('正在加载编辑器…')}</div>}>
                <CodeEditor
                  readOnly={readOnly}
                  session={session}
                  shortcuts={shortcuts}
                  onSelection={setSelection}
                  extensions={extensions}
                  onCursor={(line, column) => {
                    setCursor({ line, column });
                    onCursor?.(session.path, line);
                  }}
                />
              </Suspense>
            ) : null}
            {isMarkdown && actualLayout !== 'source' ? (
              <MarkdownPreview content={deferredText} loadImage={loadMarkdownImage} />
            ) : null}
          </>
        )}
      </div>
      <div className="sf-file-footer">
        <span>
          {isMarkdown
            ? 'Markdown'
            : isTex
              ? 'LaTeX / BibTeX'
              : /\.py$/i.test(session.path)
                ? 'Python'
                : kind === 'table'
                  ? 'CSV'
                  : kind === 'notebook'
                    ? 'Jupyter'
                    : t('纯文本 / 源码')}
        </span>
        <span>UTF-8</span>
        <span>{t('{count} 行', { count: snapshot.content.split('\n').length })}</span>
        <span className="sf-file-footer-tip">
          {mode === 'experiments' ? (
            t('行 {line}，列 {column}', cursor)
          ) : (
            <>
              {t('Ctrl+S 保存 ·')}{' '}
              {selection
                ? t('已选 {count} 字符', { count: selection.length })
                : t('选区可用于 AI 提问或研究笔记')}
            </>
          )}
        </span>
      </div>
    </>
  );
}
