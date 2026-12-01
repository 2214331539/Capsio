/**
 * The documents module: a project's knowledge base. The sidebar holds the page tree; the main
 * area shows the documents home or one page with its block editor.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../components/primitives';
import { toast, toastUndo } from '../../components/feedback';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import type { WorkContext } from '../../domain/context';
import type { Project } from '../../domain/workspace';
import { storageKeys } from '../../domain/storage-keys';
import { canEditProject } from '../../platform/collaboration';
import { appDocs, type DocsBackend } from '../../platform/docs';
import { nativeLibrary, type LibraryBackend } from '../../platform/library';
import { noteImages } from '../../platform/note-images';
import type { ResearchBackend } from '../../platform/research';
import { readStorage, removeStorage, writeStorage } from '../../platform/storage';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { useSidebarSlot } from '../../components/layout/SidebarSlot';
import { useWorkspaceStore } from '../../stores/context';
import { DocsHome } from './DocsHome';
import { DocPage, type DocsDialog } from './DocPage';
import { DocsSide, type PageAction } from './DocsSide';
import {
  HistoryDialog,
  IconPicker,
  MoveDialog,
  PickDialog,
  TemplatesDialog,
  TrashDialog,
} from './dialogs';
import type { Pick } from './editor/env';
import { imageForWord, pageToDocx } from './docx';
import { readDocImage } from './images';
import { markdownToPage, pageToMarkdown } from './markdown';
import { useNoteMigration } from './migrate';
import type { Block, Page, PageSummary, TemplateId } from './model';
import { docsRuntime, useDocs } from './runtime';
import './docs.css';
import './docs-editor.css';
import './docs-overlays.css';

const notify = (message: string) => void toast(message);

export function DocsWorkspace({
  project,
  backend,
  docs = appDocs(),
  library = nativeLibrary,
  activePage: modulePage,
  onOpenPage: openModulePage,
  onContext,
  onTool,
  mode = 'module',
}: {
  project: Project;
  backend: ResearchBackend;
  docs?: DocsBackend;
  library?: LibraryBackend;
  activePage?: string | null;
  onOpenPage?(id: string | null): void;
  onContext(context: WorkContext): void;
  onTool(tool: 'assistant' | 'notes'): void;
  /** `dock` is the right-hand panel: the tree when no page is open, a narrow page when one is. */
  mode?: 'module' | 'dock';
}) {
  const store = useWorkspaceStore();
  const runtime = useMemo(() => docsRuntime(docs, project.id), [docs, project.id]);
  const dockKey = storageKeys.docsDock(project.id);
  const [dockPage, setDockPage] = useState<string | null>(() => readStorage(dockKey));
  const activePage = mode === 'dock' ? dockPage : modulePage;
  const onOpenPage = (id: string | null) => {
    if (mode !== 'dock') return openModulePage?.(id);
    setDockPage(id);
    if (id) writeStorage(dockKey, id);
    else removeStorage(dockKey);
  };
  const sidebarSlot = useSidebarSlot();
  const slot = mode === 'dock' ? null : sidebarSlot;
  const viewActive = useActiveView();
  const readOnly = !canEditProject(project, 'doc');
  const pages = useDocs(runtime, (state) => state.pages);
  const loaded = useDocs(runtime, (state) => state.loaded);
  const loadError = useDocs(runtime, (state) => state.error);
  const [dialog, setDialog] = useState<DocsDialog | null>(null);
  const [error, setError] = useState('');
  useNoteMigration(store, docs, project.id, runtime);
  useEffect(() => {
    void runtime.load().then(() => runtime.purgeExpired());
  }, [runtime]);
  const current =
    activePage && pages.some((page) => page.id === activePage && !page.deletedAt)
      ? activePage
      : null;
  const run = useCallback(
    (work: Promise<unknown>) => void work.catch((reason) => setError(errorMessage(reason))),
    [],
  );

  async function create(parent: string | null, template: TemplateId = 'blank') {
    const page = await runtime.create({ parent, template });
    onOpenPage(page.id);
  }
  async function action(kind: PageAction, page: PageSummary) {
    if (kind === 'subpage') return create(page.id);
    if (kind === 'duplicate') return onOpenPage((await runtime.duplicate(page.id)).id);
    if (kind === 'move') return setDialog({ kind: 'move', page });
    if (kind === 'star') return runtime.star(page.id);
    if (kind === 'export') return exportMarkdown(page.id);
    if (kind === 'exportWord') return exportWord(page.id);
    if (kind === 'delete') {
      const count = await runtime.trash(page.id);
      if (current && !pages.some((item) => item.id === current && !item.deletedAt))
        onOpenPage(null);
      else if (page.id === current) onOpenPage(page.parent);
      toastUndo(
        count > 1
          ? t('已移到回收站（含 {count} 个子页面）', { count: count - 1 })
          : t('已移到回收站'),
        async () => {
          await runtime.restore(page.id);
          if (page.id === current) onOpenPage(page.id);
        },
      );
    }
  }
  async function exportMarkdown(id: string) {
    const page = runtime.store.getState().open[id]?.page ?? (await docs.read(project.id, id)).page;
    const images: string[] = [];
    const collect = (blocks: Block[]) =>
      blocks.forEach((block) => {
        if (block.type === 'image' && typeof block.props?.asset === 'string')
          images.push(block.props.asset);
        collect(block.children ?? []);
      });
    collect(page.blocks);
    await docs.exportMarkdown?.(
      project.id,
      page.title || t('无标题'),
      pageToMarkdown(page.title, page.blocks),
      images,
    );
  }
  async function exportWord(id: string) {
    const page = runtime.store.getState().open[id]?.page ?? (await docs.read(project.id, id)).page;
    const images = noteImages(project.id);
    const bytes = await pageToDocx(page, {
      image: async (asset) =>
        imageForWord(await readDocImage(project.id, asset, images)).catch(() => null),
    });
    if (await docs.saveFile?.(page.title || t('无标题'), 'docx', bytes))
      toast(t('已导出 Word 文档'), { tone: 'success' });
  }
  async function importMarkdown() {
    const files = (await docs.importMarkdown?.(project.id)) ?? [];
    let last: Page | null = null;
    for (const file of files) {
      const parsed = markdownToPage(file.content, {
        page: (title) => {
          const found = runtime.store
            .getState()
            .pages.find((page) => page.title === title && !page.deletedAt);
          return found ? { id: found.id, label: found.title } : undefined;
        },
      });
      last = await runtime.create({
        parent: current,
        title: parsed.title || file.name,
        blocks: parsed.blocks.length ? parsed.blocks : undefined,
      });
    }
    if (last) onOpenPage(last.id);
  }

  const side = (
    <DocsSide
      runtime={runtime}
      current={current}
      readOnly={readOnly}
      onOpen={(id) => onOpenPage(id)}
      onAction={(kind, page) => run(action(kind, page))}
      onNew={(parent) => run(create(parent))}
      onTemplates={() => setDialog({ kind: 'templates', parent: null })}
      onImport={() => run(importMarkdown())}
      onTrash={() => setDialog({ kind: 'trash' })}
    />
  );

  return (
    <div className={`doc-workspace${mode === 'dock' ? ' is-dock' : ''}`}>
      {slot && viewActive ? createPortal(side, slot) : null}
      {slot || mode === 'dock' ? null : <aside className="doc-workspace-side">{side}</aside>}
      <div className="doc-main">
        {error || loadError ? (
          <div className="inline-error doc-error" role="alert">
            <span>{error || loadError}</span>
            <Button variant="ghost" onClick={() => setError('')}>
              {t('关闭')}
            </Button>
          </div>
        ) : null}
        {current ? (
          <DocPage
            key={current}
            runtime={runtime}
            id={current}
            onError={setError}
            onNotice={notify}
            wordExport={!!docs.saveFile}
            project={project}
            library={library}
            readOnly={readOnly}
            onOpenPage={onOpenPage}
            onContext={onContext}
            onTool={onTool}
            onDialog={setDialog}
            onAction={(kind, page) => run(action(kind, page))}
            onExport={(id) => run(exportMarkdown(id))}
            compact={mode === 'dock'}
          />
        ) : mode === 'dock' ? (
          <div className="doc-dock-tree">{side}</div>
        ) : loaded ? (
          <DocsHome
            runtime={runtime}
            readOnly={readOnly}
            onOpen={onOpenPage}
            onNew={() => run(create(null))}
            onTemplates={() => setDialog({ kind: 'templates', parent: null })}
            onImport={() => run(importMarkdown())}
            onContext={() =>
              onContext({ projectId: project.id, workspace: 'notes', title: t('文档') })
            }
          />
        ) : null}
      </div>
      {dialog?.kind === 'templates' ? (
        <TemplatesDialog
          onClose={() => setDialog(null)}
          onPick={(template) => {
            setDialog(null);
            run(create(dialog.parent, template));
          }}
        />
      ) : null}
      {dialog?.kind === 'trash' ? (
        <TrashDialog runtime={runtime} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'move' ? (
        <MoveDialog runtime={runtime} page={dialog.page} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'history' ? (
        <HistoryDialog
          runtime={runtime}
          page={dialog.page}
          onClose={() => setDialog(null)}
          onRestore={(version) =>
            runtime.edit(
              dialog.page.id,
              { title: version.title, icon: version.icon, blocks: version.blocks },
              true,
            )
          }
        />
      ) : null}
      {dialog?.kind === 'icon' ? (
        <IconPicker
          onClose={() => setDialog(null)}
          onPick={(icon) => {
            setDialog(null);
            run(runtime.setIcon(dialog.page.id, icon));
          }}
        />
      ) : null}
      {dialog?.kind === 'pick' ? (
        <PickDialog
          title={
            dialog.pick === 'file'
              ? t('插入项目文件')
              : dialog.pick === 'paperNote'
                ? t('插入论文笔记')
                : t('插入论文')
          }
          load={
            dialog.pick === 'file'
              ? () => projectFiles(backend, project.id)
              : () => papers(library, project.id)
          }
          onClose={() => {
            dialog.resolve(null);
            setDialog(null);
          }}
          onPick={(item) => {
            dialog.resolve(item);
            setDialog(null);
          }}
        />
      ) : null}
    </div>
  );
}

const papers = async (library: LibraryBackend, projectId: string): Promise<Pick[]> =>
  (await library.command(projectId, { op: 'scan' })).entries
    .filter((entry) => entry.pdf)
    .map((entry) => ({ path: entry.path, title: entry.name.replace(/\.pdf$/i, '') }));
const projectFiles = async (backend: ResearchBackend, projectId: string): Promise<Pick[]> =>
  (await backend.listFiles(projectId))
    .filter((file) => file.kind === 'file')
    .map((file) => ({ path: file.path, title: file.name }));
