import {
  Check,
  ChevronDown,
  CircleX,
  Code2,
  Columns2,
  Download,
  FileArchive,
  FileText,
  FolderOpen,
  Leaf,
  List,
  MoreHorizontal,
  PackageOpen,
  Plus,
  RefreshCw,
  Settings2,
  Square,
} from 'lucide-react';
import { Spinner, StateLabel } from '../../components/feedback';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/primitives';
import { Menu, type MenuAnchor } from '../../components/primitives/Menu';
import { confirmAction } from '../../components/prompts';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import type { Project } from '../../domain/workspace';
import { emit } from '../../platform/events';
import type { ResearchBackend } from '../../platform/research';
import { writingApi, type Imported, type TexStatus } from '../../platform/writing';
import type { WorkspaceStore } from '../../stores/workspace';
import { AddFolder, ExportSource, NewManuscript, OverleafImport, Settings } from './dialogs';
import {
  compilerLabel,
  createManuscript,
  join,
  removeManuscript,
  saveManuscript,
  type Manuscript,
} from './manuscripts';
import type { WritingBuild } from './WritingPreviewPane';

export type WritingDialog = 'new' | 'add' | 'overleaf' | 'export' | 'settings' | 'words' | null;
export type WritingMenu = {
  kind: 'manuscript' | 'compile' | 'more';
  anchor: MenuAnchor;
} | null;

const below = (event: React.MouseEvent<HTMLElement>): MenuAnchor => {
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4, trigger: event.currentTarget };
};

export function WritingActions({
  projectId,
  target,
  build,
  outcome,
  errorsCount,
  warningsCount,
  pane,
  layout,
  onCompile,
  onToggleLog,
  onSetLayout,
  onOpenMenu,
  onError,
}: {
  projectId: string;
  target: { folder: string; main: string };
  build: WritingBuild;
  outcome: 'done' | 'failed' | null;
  errorsCount: number;
  warningsCount: number;
  pane: 'pdf' | 'log';
  layout: string;
  onCompile(): void;
  onToggleLog(): void;
  onSetLayout(layout: string): void;
  onOpenMenu(menu: NonNullable<WritingMenu>): void;
  onError(message: string): void;
}) {
  return (
    <div className="sf-writing-actions">
      <span className="sf-writing-compile">
        <Button
          variant="primary"
          className="sf-writing-compile-main"
          title={build.running ? t('停止编译') : t('重新编译 (Ctrl+Enter)')}
          onClick={() => (build.running ? void writingApi.cancel(projectId, target) : onCompile())}
        >
          <StateLabel
            state={build.running ? 'busy' : (outcome ?? 'idle')}
            labels={{
              idle: (
                <>
                  <RefreshCw size={13} />
                  {t('重新编译')}
                </>
              ),
              busy: (
                <>
                  <Spinner />
                  {t('正在编译…')}
                </>
              ),
              done: (
                <>
                  <Check size={13} />
                  {t('编译成功')}
                </>
              ),
              failed: (
                <>
                  <CircleX size={13} />
                  {errorsCount ? t('{count} 个错误', { count: errorsCount }) : t('编译失败')}
                </>
              ),
            }}
          />
        </Button>
        <Button
          variant="primary"
          iconOnly
          className="sf-writing-compile-more"
          aria-label={t('编译选项')}
          aria-haspopup="menu"
          onClick={(event) => onOpenMenu({ kind: 'compile', anchor: below(event) })}
        >
          <ChevronDown size={13} />
        </Button>
      </span>
      <Button
        variant="ghost"
        className="sf-writing-log-button"
        aria-label={t('日志和输出文件')}
        aria-pressed={pane === 'log'}
        onClick={onToggleLog}
      >
        <List size={15} />
        {errorsCount ? <span className="is-error">{errorsCount}</span> : null}
        {warningsCount ? <span className="is-warning">{warningsCount}</span> : null}
      </Button>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('下载 PDF')}
        tooltip={t('下载 PDF')}
        disabled={!build.pdf}
        onClick={() =>
          void writingApi
            .exportPdf(projectId, target)
            .catch((reason) => onError(errorMessage(reason)))
        }
      >
        <Download size={15} />
      </Button>
      <span className="sf-writing-layout" role="group" aria-label={t('布局')}>
        {(
          [
            ['source', Code2, '只看源码'],
            ['split', Columns2, '源码和 PDF'],
            ['pdf', FileText, '只看 PDF'],
          ] as const
        ).map(([id, Icon, label]) => (
          <Button
            key={id}
            variant="ghost"
            iconOnly
            aria-label={t(label)}
            tooltip={t(label)}
            aria-pressed={layout === id}
            onClick={() => onSetLayout(id)}
          >
            <Icon size={14} />
          </Button>
        ))}
      </span>
      <Button
        variant="ghost"
        iconOnly
        aria-label={t('更多操作')}
        aria-haspopup="menu"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          onOpenMenu({
            kind: 'more',
            anchor: { x: rect.right - 200, y: rect.bottom + 4, trigger: event.currentTarget },
          });
        }}
      >
        <MoreHorizontal size={15} />
      </Button>
    </div>
  );
}

export function WritingStatusBar({
  manuscript,
  engine,
  build,
  errorsCount,
  words,
  onSettings,
  onOpenLog,
  onWords,
}: {
  manuscript: Manuscript;
  engine: string;
  build: WritingBuild;
  errorsCount: number;
  words: number;
  onSettings(): void;
  onOpenLog(): void;
  onWords(): void;
}) {
  return (
    <footer className="sf-ide-status" aria-label={t('状态栏')}>
      <Button variant="ghost" className="sf-ide-status-item" onClick={onSettings}>
        <Settings2 size={12} />
        {`${compilerLabel(manuscript.compiler)}${engine ? ` · ${engine}` : ''}`}
      </Button>
      <span className="sf-ide-status-item">{manuscript.main}</span>
      {manuscript.autoCompile ? (
        <span className="sf-ide-status-item">{t('保存时编译')}</span>
      ) : null}
      {build.result ? (
        <Button variant="ghost" className="sf-ide-status-item" onClick={onOpenLog}>
          {build.result.status === 'success' ? <Check size={12} /> : <CircleX size={12} />}
          {build.result.status === 'success'
            ? t('编译成功 · {seconds} 秒', {
                seconds: (build.result.durationMs / 1000).toFixed(1),
              })
            : build.result.status === 'cancelled'
              ? t('已停止编译')
              : t('编译失败 · {count} 个错误', { count: errorsCount })}
        </Button>
      ) : null}
      <span className="spacer" />
      <Button variant="ghost" className="sf-ide-status-item" onClick={onWords}>
        {t('{count} 词', { count: words.toLocaleString() })}
      </Button>
    </footer>
  );
}

export function WritingMenusAndDialogs({
  store,
  project,
  backend,
  manuscripts,
  manuscript,
  target,
  tex,
  files,
  texPaths,
  words,
  readOnly,
  importing,
  draft,
  stopOnError,
  build,
  menu,
  dialog,
  relative,
  onCloseMenu,
  onChoose,
  onSetDialog,
  onSetDraft,
  onSetStopOnError,
  onCompile,
  onImportZip,
  onAdopt,
  onOpen,
  onError,
}: {
  store: WorkspaceStore;
  project: Project;
  backend: ResearchBackend;
  manuscripts: Manuscript[];
  manuscript: Manuscript | null;
  target: { folder: string; main: string } | null;
  tex: TexStatus | null;
  files: { paths: string[]; texts: Map<string, string> };
  texPaths: string[];
  words: number;
  readOnly: boolean;
  importing: boolean;
  draft: boolean;
  stopOnError: boolean;
  build: WritingBuild;
  menu: WritingMenu;
  dialog: WritingDialog;
  relative(path: string): string;
  onCloseMenu(): void;
  onChoose(id: string): void;
  onSetDialog(dialog: WritingDialog): void;
  onSetDraft(value: boolean): void;
  onSetStopOnError(value: boolean): void;
  onCompile(clean?: boolean): void;
  onImportZip(): void;
  onAdopt(imported: Imported, name: string): Promise<void>;
  onOpen(path: string | null): void;
  onError(message: string): void;
}) {
  const check = (on: boolean) => (
    <span className="sf-ide-menu-check">{on ? <Check size={13} /> : null}</span>
  );
  return (
    <>
      <Menu
        anchor={menu?.kind === 'manuscript' ? menu.anchor : null}
        label={t('稿件')}
        onClose={onCloseMenu}
      >
        {manuscripts.map((item) => (
          <Button
            key={item.id}
            variant="ghost"
            role="menuitemradio"
            aria-checked={item.id === manuscript?.id}
            onClick={() => onChoose(item.id)}
          >
            {check(item.id === manuscript?.id)}
            {item.name}
          </Button>
        ))}
        <Button
          variant="ghost"
          role="menuitemradio"
          aria-checked={!manuscript}
          onClick={() => onChoose('*')}
        >
          {check(!manuscript)}
          {t('项目文件')}
        </Button>
        <div role="separator" className="sf-menu-separator" />
        <Button
          variant="ghost"
          role="menuitem"
          disabled={readOnly}
          onClick={() => onSetDialog('new')}
        >
          <Plus size={14} />
          {t('新建稿件…')}
        </Button>
        <Button
          variant="ghost"
          role="menuitem"
          disabled={readOnly || importing}
          onClick={onImportZip}
        >
          <FileArchive size={14} />
          {t('导入 zip…')}
        </Button>
        <Button
          variant="ghost"
          role="menuitem"
          disabled={readOnly}
          onClick={() => onSetDialog('overleaf')}
        >
          <Leaf size={14} />
          {t('从 Overleaf 导入…')}
        </Button>
        <Button
          variant="ghost"
          role="menuitem"
          disabled={readOnly}
          onClick={() => onSetDialog('add')}
        >
          <FolderOpen size={14} />
          {t('使用项目里的 LaTeX 文件夹…')}
        </Button>
        {manuscript ? (
          <>
            <div role="separator" className="sf-menu-separator" />
            <Button variant="ghost" role="menuitem" onClick={() => onSetDialog('settings')}>
              <Settings2 size={14} />
              {t('编译设置…')}
            </Button>
            <Button
              variant="ghost"
              role="menuitem"
              disabled={readOnly}
              onClick={async () => {
                if (
                  !(await confirmAction(
                    t('从写作中移除“{name}”？文件夹和文件都会保留。', { name: manuscript.name }),
                  ))
                )
                  return;
                await removeManuscript(store, project.id, manuscript.id).catch((reason) =>
                  onError(errorMessage(reason)),
                );
                onChoose('');
              }}
            >
              {t('从写作中移除')}
            </Button>
          </>
        ) : null}
      </Menu>
      <Menu
        anchor={menu?.kind === 'compile' ? menu.anchor : null}
        label={t('编译选项')}
        onClose={onCloseMenu}
      >
        {manuscript && target ? (
          <>
            <Button
              variant="ghost"
              role="menuitemcheckbox"
              aria-checked={manuscript.autoCompile}
              disabled={readOnly}
              onClick={() =>
                void saveManuscript(store, project.id, {
                  ...manuscript,
                  autoCompile: !manuscript.autoCompile,
                }).catch((reason) => onError(errorMessage(reason)))
              }
            >
              {check(manuscript.autoCompile)}
              {t('保存时自动编译')}
            </Button>
            <Button
              variant="ghost"
              role="menuitemcheckbox"
              aria-checked={draft}
              onClick={() => onSetDraft(!draft)}
            >
              {check(draft)}
              {t('草稿模式（不渲染图片，更快）')}
            </Button>
            <Button
              variant="ghost"
              role="menuitemcheckbox"
              aria-checked={stopOnError}
              onClick={() => onSetStopOnError(!stopOnError)}
            >
              {check(stopOnError)}
              {t('遇到第一个错误就停止')}
            </Button>
            <div role="separator" className="sf-menu-separator" />
            {build.running ? (
              <Button
                variant="ghost"
                role="menuitem"
                onClick={() => void writingApi.cancel(project.id, target)}
              >
                <Square size={13} />
                {t('停止编译')}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              role="menuitem"
              disabled={build.running}
              onClick={() => onCompile(true)}
            >
              <RefreshCw size={13} />
              {t('清除缓存后重新编译')}
            </Button>
            <Button variant="ghost" role="menuitem" onClick={() => onSetDialog('settings')}>
              <Settings2 size={13} />
              {t('编译设置…')}
            </Button>
          </>
        ) : null}
      </Menu>
      <Menu
        anchor={menu?.kind === 'more' ? menu.anchor : null}
        label={t('更多操作')}
        onClose={onCloseMenu}
      >
        <Button variant="ghost" role="menuitem" onClick={() => onSetDialog('words')}>
          <List size={14} />
          {t('字数统计')}
        </Button>
        {manuscript ? (
          <Button variant="ghost" role="menuitem" onClick={() => onSetDialog('export')}>
            <PackageOpen size={14} />
            {t('导出源码包…')}
          </Button>
        ) : null}
        <Button variant="ghost" role="menuitem" onClick={() => onSetDialog('settings')}>
          <Settings2 size={14} />
          {t('编译设置…')}
        </Button>
        {manuscript && backend.reveal ? (
          <Button
            variant="ghost"
            role="menuitem"
            onClick={() =>
              void backend.reveal!(project.id, join(manuscript.folder, manuscript.main)).catch(
                (reason) => onError(errorMessage(reason)),
              )
            }
          >
            <FolderOpen size={14} />
            {t('在文件管理器中显示')}
          </Button>
        ) : null}
      </Menu>
      {dialog === 'new' ? (
        <NewManuscript
          onClose={() => onSetDialog(null)}
          onCreate={async (name, template) => {
            const listed = await backend.listFiles(project.id);
            const taken = new Set(
              listed
                .filter((file) => !file.path.includes('/'))
                .map((file) => file.path.toLowerCase()),
            );
            const next = await createManuscript(backend, project, name, template, taken);
            await saveManuscript(store, project.id, next);
            emit('capsio-project-files-changed', project.id);
            onChoose(next.id);
            onSetDialog(null);
            onOpen(join(next.folder, next.main));
          }}
        />
      ) : null}
      {dialog === 'add' ? (
        <AddFolder
          backend={backend}
          project={project}
          taken={manuscripts}
          onClose={() => onSetDialog(null)}
          onAdd={async (next) => {
            await saveManuscript(store, project.id, next);
            onChoose(next.id);
            onSetDialog(null);
            onOpen(join(next.folder, next.main));
          }}
        />
      ) : null}
      {dialog === 'settings' && manuscript ? (
        <Settings
          manuscript={manuscript}
          texFiles={texPaths.map(relative)}
          tex={tex}
          readOnly={readOnly}
          onClose={() => onSetDialog(null)}
          onSave={async (next) => {
            await saveManuscript(store, project.id, next);
            onSetDialog(null);
          }}
        />
      ) : null}
      {dialog === 'overleaf' ? (
        <OverleafImport
          onClose={() => onSetDialog(null)}
          onZip={onImportZip}
          onClone={async (url, name, token) => {
            if (!writingApi.available()) throw new Error(t('导入需要桌面应用。'));
            await onAdopt(await writingApi.clone(project.id, url, name, token), name);
          }}
        />
      ) : null}
      {dialog === 'export' && manuscript && target ? (
        <ExportSource
          main={manuscript.main}
          paths={files.paths.map(relative)}
          texts={new Map([...files.texts].map(([path, text]) => [relative(path), text] as const))}
          onClose={() => onSetDialog(null)}
          onExport={async (chosen, bbl) => {
            if (!writingApi.available()) throw new Error(t('导出需要桌面应用。'));
            if (await writingApi.exportSource(project.id, target, chosen, bbl)) onSetDialog(null);
          }}
        />
      ) : null}
      {dialog === 'words' ? (
        <Modal title={t('字数统计')} onClose={() => onSetDialog(null)}>
          <table className="sf-writing-words">
            <tbody>
              <tr>
                <td>{t('正文')}</td>
                <td>{words.toLocaleString()}</td>
              </tr>
              <tr>
                <td>{t('tex 文件')}</td>
                <td>{texPaths.length}</td>
              </tr>
            </tbody>
          </table>
        </Modal>
      ) : null}
    </>
  );
}
