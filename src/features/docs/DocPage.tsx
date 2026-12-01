import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  FileDown,
  FileText,
  FolderInput,
  History,
  Image as ImageIcon,
  Link2,
  MoreHorizontal,
  MoveHorizontal,
  Smile,
  Star,
  Trash2,
} from 'lucide-react';
import { Button } from '../../components/primitives';
import { Menu, type MenuAnchor } from '../../components/primitives/Menu';
import { StateLabel } from '../../components/feedback';
import { t } from '../../i18n';
import { relativeTime } from '../../i18n/format';
import { errorMessage } from '../../domain/errors';
import type { WorkContext } from '../../domain/context';
import type { Project } from '../../domain/workspace';
import { storageKeys } from '../../domain/storage-keys';
import { locateAttachment, pickAttachments, saveAttachment } from '../../platform/attachments';
import {
  blockLink,
  openDocTarget,
  parseBlockLink,
  revealBlock,
  takePendingBlock,
} from '../../platform/doc-links';
import { emit } from '../../platform/events';
import type { LibraryBackend } from '../../platform/library';
import { noteImages } from '../../platform/note-images';
import { readStorage, writeStorage } from '../../platform/storage';
import { linkImport, linkPreview } from '../../platform/weblinks';
import { listenZoom } from '../../platform/zoom-gestures';
import { useCloud } from '../../stores/cloud';
import type { PageAction } from './DocsSide';
import { defaultCover, PageCover } from './cover';
import { DocEditor } from './editor/DocEditor';
import type { DocEnv, Pick } from './editor/env';
import { readDocImage } from './images';
import { markdownToPage, pageToMarkdown } from './markdown';
import {
  blockText,
  pathTo,
  templateBlocks,
  TEMPLATES,
  type Block,
  type PageSummary,
} from './model';
import { useDocs, type DocsRuntime } from './runtime';

export type DocsDialog =
  | { kind: 'templates'; parent: string | null }
  | { kind: 'trash' }
  | { kind: 'move'; page: PageSummary }
  | { kind: 'history'; page: PageSummary }
  | { kind: 'icon'; page: PageSummary }
  | { kind: 'pick'; pick: 'paper' | 'paperNote' | 'file'; resolve(item: Pick | null): void };

const emptyPage = (blocks: Block[]) =>
  blocks.length <= 1 &&
  !blocks.some((block) => blockText(block).trim() || block.type !== 'paragraph');

const clampZoom = (value: number) => Math.min(2, Math.max(0.5, value));
function savedZoom() {
  return clampZoom(Number(readStorage(storageKeys.docsZoom)) || 1);
}

export function DocPage({
  runtime,
  id,
  project,
  library,
  readOnly,
  onOpenPage,
  onContext,
  onTool,
  onDialog,
  onAction,
  onExport,
  onError,
  onNotice,
  wordExport,
  compact = false,
}: {
  onError(message: string): void;
  onNotice(message: string): void;
  /** Whether pages can be saved as Word documents here (the app, not the browser preview). */
  wordExport: boolean;
  runtime: DocsRuntime;
  id: string;
  project: Project;
  library: LibraryBackend;
  readOnly: boolean;
  onOpenPage(id: string | null): void;
  onContext(context: WorkContext): void;
  onTool(tool: 'assistant' | 'notes'): void;
  onDialog(dialog: DocsDialog | null): void;
  onAction(kind: PageAction, page: PageSummary): void;
  onExport(id: string): void;
  /** The narrow page of the right-hand panel. */
  compact?: boolean;
}) {
  const open = useDocs(runtime, (state) => state.open[id]);
  const pages = useDocs(runtime, (state) => state.pages);
  const starred = useDocs(runtime, (state) => state.starred.includes(id));
  const cloud = useCloud();
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const selection = useRef('');
  // Ctrl + wheel or a trackpad pinch scales the page; the size is kept for every page.
  const [zoom, setZoom] = useState(savedZoom);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!scroller) return;
    return listenZoom(scroller, (factor) => setZoom((value) => clampZoom(value * factor)));
  }, [scroller]);
  useEffect(() => {
    writeStorage(storageKeys.docsZoom, String(zoom));
  }, [zoom]);
  const percent = Math.round(zoom * 100);
  // "Saved" shows for a moment after a save finishes, then gives way to who edited and when.
  const [savedFlash, setSavedFlash] = useState(false);
  const wasSaving = useRef(false);
  const isSaving = !!open?.saving;
  const hasError = !!open?.error;
  useEffect(() => {
    if (isSaving) {
      wasSaving.current = true;
      setSavedFlash(false);
      return;
    }
    if (!wasSaving.current) return;
    wasSaving.current = false;
    if (hasError) return;
    setSavedFlash(true);
    const timer = setTimeout(() => setSavedFlash(false), 1800);
    return () => clearTimeout(timer);
  }, [isSaving, hasError]);
  useEffect(() => {
    void runtime.open(id);
    return () => void runtime.save(id);
  }, [id, runtime]);
  const me = cloud.state?.userId ?? null;
  const members = cloud.members[project.id];
  const userLabel = useCallback(
    (user: string) => {
      if (!user) return '';
      if (user === me) return t('我');
      const member = members?.find((item) => item.id === user);
      return member ? t('尾号 {digits}', { digits: member.phone.slice(-4) }) : '';
    },
    [me, members],
  );
  const images = useMemo(() => noteImages(project.id), [project.id]);
  const imageCache = useRef(new Map<string, Promise<string>>());
  useEffect(() => {
    imageCache.current.clear();
  }, [project.id]);
  const loadImage = useCallback(
    (asset: string) => {
      let cached = imageCache.current.get(asset);
      if (!cached) {
        cached = readDocImage(project.id, asset, images).catch((reason) => {
          imageCache.current.delete(asset);
          throw reason;
        });
        imageCache.current.set(asset, cached);
      }
      return cached;
    },
    [project.id, images],
  );
  const env: DocEnv = useMemo(
    () => ({
      projectId: project.id,
      pageId: id,
      pages,
      readOnly,
      openPage: (target) => onOpenPage(target),
      openPaper: (path) =>
        void library
          .open(project.id, path)
          .then((paper) =>
            emit('capsio-open-source', {
              projectId: project.id,
              workspace: 'literature',
              resourceId: paper.id,
              title: path,
              paperPath: path,
            }),
          )
          .catch(() => {}),
      openFile: (path) =>
        emit('capsio-open-source', {
          projectId: project.id,
          workspace: 'experiments',
          path,
          title: path,
        }),
      loadImage,
      saveImage: (file) => images.save(file),
      attachFiles: (files) => Promise.all(files.map((file) => saveAttachment(project.id, file))),
      pickAttachments: () => pickAttachments(project.id),
      openUrl: (url) => {
        const target = parseBlockLink(url);
        if (target) return openDocTarget(target, { projectId: project.id, pageId: id });
        emit('capsio-preview-url', { projectId: project.id, url });
      },
      notify: onNotice,
      previewLink: (url) => linkPreview(url),
      importLink: async (url) => {
        const imported = await linkImport(url);
        const parsed = markdownToPage(imported.markdown);
        const page = await runtime.create({
          parent: id,
          title: imported.title || parsed.title || url,
          blocks: parsed.blocks.length ? parsed.blocks : undefined,
        });
        if (page) onOpenPage(page.id);
      },
      openAttachment: (asset) =>
        void locateAttachment(project.id, asset)
          .then((located) => emit('capsio-preview-file', { projectId: project.id, ...located }))
          .catch((reason) => onError(errorMessage(reason))),
      paperNote: async (path) => {
        const paper = await library.open(project.id, path);
        return (await library.note(project.id, paper.id)).content;
      },
      pick: (kind) => new Promise((resolve) => onDialog({ kind: 'pick', pick: kind, resolve })),
      createSubpage: async () => runtime.create({ parent: id }),
      userLabel,
      members: () =>
        (members ?? [])
          .filter((member) => !member.pending)
          .map((member) => ({
            id: member.id,
            label:
              member.id === me ? t('我') : t('尾号 {digits}', { digits: member.phone.slice(-4) }),
          })),
    }),
    [
      id,
      images,
      library,
      loadImage,
      me,
      members,
      onDialog,
      onError,
      onNotice,
      onOpenPage,
      pages,
      project.id,
      readOnly,
      runtime,
      userLabel,
    ],
  );

  const page = open?.page;
  const publish = useRef(onContext);
  publish.current = onContext;
  const describe = useCallback(
    (text = selection.current) => {
      if (!page) return;
      publish.current({
        projectId: project.id,
        workspace: 'notes',
        resourceId: page.id,
        title: page.title || t('无标题'),
        text: pageToMarkdown(page.title, page.blocks).slice(0, 12000),
        ...(text ? { selection: text } : {}),
      });
    },
    [page, project.id],
  );
  useEffect(() => {
    const timer = setTimeout(() => describe(), 400);
    return () => clearTimeout(timer);
  }, [describe]);
  // A link to one of this page's blocks brings it into view once the page is shown.
  const shown = !!page;
  useEffect(() => {
    const block = shown ? takePendingBlock(id) : null;
    if (!block) return;
    const frame = requestAnimationFrame(() => revealBlock(block));
    return () => cancelAnimationFrame(frame);
  }, [id, shown]);

  if (!open || !page) return <div className="doc-scroll" />;
  const summary = pages.find((item) => item.id === id);
  const crumbs = pathTo(pages, id);
  const headings = page.blocks.filter(
    (block) => block.type === 'heading' && blockText(block).trim(),
  );
  const status = open.error
    ? 'error'
    : open.saving
      ? 'saving'
      : open.dirty
        ? 'dirty'
        : savedFlash
          ? 'saved'
          : 'idle';
  const statusText = (text: string) => <span className="doc-status-text">{text}</span>;
  return (
    <div
      className={`doc-page${compact ? ' is-compact' : ''}${page.cover ? ' has-cover' : ''}`}
      data-width={page.width ?? 'standard'}
    >
      <header className="doc-top">
        {compact ? (
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('返回页面列表')}
            onClick={() => onOpenPage(null)}
          >
            <ArrowLeft size={15} />
          </Button>
        ) : null}
        <nav className="doc-crumbs" aria-label={t('页面路径')}>
          {(compact ? crumbs.slice(-1) : crumbs).map((item, i) => (
            <span key={item.id}>
              {i ? <span className="doc-crumb-sep">/</span> : null}
              <button
                type="button"
                onClick={() => onOpenPage(item.id)}
                aria-current={item.id === id ? 'page' : undefined}
              >
                {i < crumbs.length - 1 && item.icon ? `${item.icon} ` : ''}
                {item.title || t('无标题')}
              </button>
            </span>
          ))}
        </nav>
        <span className="spacer" />
        <span className={`doc-status${open.error ? ' is-error' : ''}`} role="status">
          <StateLabel
            state={status}
            labels={{
              idle: statusText(
                [userLabel(page.updatedBy ?? ''), relativeTime(page.updatedAt)]
                  .filter(Boolean)
                  .join(' · '),
              ),
              dirty: statusText(t('未保存')),
              saving: statusText(t('正在保存…')),
              saved: (
                <>
                  <Check size={12} />
                  {t('已保存')}
                </>
              ),
              ...(open.error ? { error: statusText(open.error) } : {}),
            }}
          />
        </span>
        {percent !== 100 ? (
          <Button variant="ghost" size="sm" tooltip={t('恢复 100%')} onClick={() => setZoom(1)}>
            {`${percent}%`}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          iconOnly
          aria-label={starred ? t('取消收藏') : t('收藏')}
          aria-pressed={starred}
          onClick={() => runtime.star(id)}
        >
          <Star size={15} />
        </Button>
        <Button
          variant="ghost"
          iconOnly
          aria-label={t('更多')}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenu({ x: rect.right - 220, y: rect.bottom + 4, trigger: event.currentTarget });
          }}
        >
          <MoreHorizontal size={15} />
        </Button>
      </header>
      <div className="doc-scroll" ref={setScroller}>
        {page.cover ? (
          <PageCover
            cover={page.cover}
            readOnly={readOnly}
            loadImage={env.loadImage}
            saveImage={env.saveImage}
            onChange={(cover) => runtime.edit(id, { cover })}
          />
        ) : null}
        <article className="doc-column" style={percent === 100 ? undefined : { zoom }}>
          <div className="doc-head">
            {readOnly || (page.icon && page.cover) ? null : (
              <div className="doc-head-actions">
                {page.icon ? null : (
                  <button
                    type="button"
                    className="doc-add-icon"
                    onClick={() => summary && onDialog({ kind: 'icon', page: summary })}
                  >
                    <Smile size={14} />
                    {t('添加图标')}
                  </button>
                )}
                {page.cover ? null : (
                  <button
                    type="button"
                    className="doc-add-icon"
                    onClick={() => runtime.edit(id, { cover: defaultCover() })}
                  >
                    <ImageIcon size={14} />
                    {t('添加封面')}
                  </button>
                )}
              </div>
            )}
            {page.icon ? (
              <button
                type="button"
                className="doc-icon"
                disabled={readOnly}
                aria-label={t('更换图标')}
                onClick={() => summary && onDialog({ kind: 'icon', page: summary })}
              >
                {page.icon}
              </button>
            ) : null}
            <textarea
              className="doc-title"
              rows={1}
              value={page.title}
              readOnly={readOnly}
              placeholder={t('无标题')}
              aria-label={t('页面标题')}
              onChange={(event) =>
                runtime.edit(id, { title: event.target.value.replace(/\n/g, '') })
              }
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  (
                    document.querySelector('.doc-editor .ProseMirror') as HTMLElement | null
                  )?.focus();
                }
              }}
              ref={(element) => {
                if (element) {
                  element.style.height = 'auto';
                  element.style.height = `${element.scrollHeight}px`;
                }
              }}
            />
          </div>
          {!readOnly && emptyPage(page.blocks) ? (
            <div className="doc-template-row">
              {TEMPLATES.filter((item) => item.id !== 'blank').map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() =>
                    runtime.edit(
                      id,
                      {
                        blocks: templateBlocks(item.id),
                        ...(page.title ? {} : { title: t(item.label) }),
                        ...(page.icon ? {} : { icon: item.icon }),
                      },
                      true,
                    )
                  }
                >
                  {item.icon} {t(item.label)}
                </button>
              ))}
            </div>
          ) : null}
          <DocEditor
            blocks={page.blocks}
            revision={open.revision}
            readOnly={readOnly}
            env={env}
            onChange={(blocks) => runtime.edit(id, { blocks })}
            onSelection={(text) => {
              selection.current = text;
            }}
            onAsk={(text) => {
              selection.current = text;
              describe(text);
              onTool('assistant');
            }}
          />
        </article>
        {headings.length > 1 && !compact ? (
          <nav className="doc-outline" aria-label={t('目录')}>
            {headings.map((block) => (
              <button
                type="button"
                key={block.id}
                data-level={String(block.props?.level ?? 2)}
                onClick={() =>
                  document
                    .querySelector(`.doc-editor [data-id="${CSS.escape(block.id)}"]`)
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }
              >
                {blockText(block)}
              </button>
            ))}
          </nav>
        ) : null}
      </div>
      <Menu anchor={menu} label={t('页面菜单')} onClose={() => setMenu(null)}>
        {summary ? (
          <>
            {readOnly ? null : (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  runtime.edit(id, { width: page.width === 'wide' ? 'standard' : 'wide' });
                }}
              >
                <MoveHorizontal size={14} />
                {page.width === 'wide' ? t('标准宽度') : t('全宽')}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => (setMenu(null), onDialog({ kind: 'history', page: summary }))}
            >
              <History size={14} />
              {t('历史记录')}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                void navigator.clipboard
                  .writeText(blockLink({ projectId: project.id, pageId: id }))
                  .then(() => onNotice(t('已复制链接')));
              }}
            >
              <Link2 size={14} />
              {t('复制链接')}
            </button>
            <div role="separator" className="sf-menu-separator" />
            <button type="button" role="menuitem" onClick={() => (setMenu(null), onExport(id))}>
              <Download size={14} />
              {t('导出 Markdown')}
            </button>
            {wordExport ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => summary && (setMenu(null), onAction('exportWord', summary))}
              >
                <FileText size={14} />
                {t('导出 Word')}
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                requestAnimationFrame(() => window.print());
              }}
            >
              <FileDown size={14} />
              {t('导出 PDF')}
            </button>
            {readOnly ? null : (
              <>
                <div role="separator" className="sf-menu-separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => (setMenu(null), onAction('move', summary))}
                >
                  <FolderInput size={14} />
                  {t('移动到…')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => (setMenu(null), onAction('duplicate', summary))}
                >
                  <Copy size={14} />
                  {t('创建副本')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sf-menu-danger"
                  onClick={() => (setMenu(null), onAction('delete', summary))}
                >
                  <Trash2 size={14} />
                  {t('删除')}
                </button>
              </>
            )}
          </>
        ) : null}
      </Menu>
    </div>
  );
}
