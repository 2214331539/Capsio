import { t, translateError } from '../../i18n';
import { Button, Input } from '../../components/primitives';
import { Panel } from '../../components/layout/Panel';
import { useActiveView } from '../../components/workspace/ViewTransition';
import type { Extension } from '@codemirror/state';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useStore } from 'zustand';
import { FileCode2, FileText, X } from 'lucide-react';
import type { Project } from '../../domain/workspace';
import type { WorkContext } from '../../domain/context';
import type { FileContent, ResearchBackend } from '../../platform/research';
import { canEditProject, requestProjectSync } from '../../platform/collaboration';
import {
  beginFileOperation,
  getFileRuntime,
  getFileSession,
  hasUnsavedFileChanges,
  notifyFileRuntime,
} from '../../editor/sessions';
import { BinaryView, fileKind } from './viewers';
import { errorMessage } from '../../domain/errors';
import '../../components/workspace/files.css';
import { emit } from '../../platform/events';
import { useWorkspaceStore } from '../../stores/context';
import { FileDocument, fileName, type FileMode } from './FileDocument';
export { FileResources, type CreateRequest } from './FileResources';

/** A tab that is not a file: run records, the Git log, a diff. */
export interface CustomTab {
  title: string;
  icon: ReactNode;
  render(): ReactNode;
}
type FileWorkspaceProps = {
  project: Project;
  backend: ResearchBackend;
  mode: FileMode;
  view: string;
  activePath?: string | null;
  onActivePathChange?: (path: string | null) => void;
  onContext: (context: WorkContext) => void;
  onDirtyChange?: (dirty: boolean) => void;
  workspaceRoot?: string;
  /** Resolves tab ids that are not files; files get `null`. */
  customTab?: (id: string) => CustomTab | null;
  /** Shown when no tab is open, instead of the default. */
  empty?: ReactNode;
  /** Keeps a separate set of tabs, for example one per manuscript. */
  scope?: string;
  /** After a file is saved. */
  onSaved?: (path: string) => void;
  onCursor?: (path: string, line: number) => void;
  /** Extra editor behavior for a file, such as LaTeX completion. */
  editorExtensions?: (path: string) => Extension[];
};

function useRuntime(backend: ResearchBackend) {
  const runtime = getFileRuntime(backend);
  const subscribe = useCallback(
    (listener: () => void) => {
      runtime.listeners.add(listener);
      return () => {
        runtime.listeners.delete(listener);
      };
    },
    [runtime],
  );
  const getSnapshot = useCallback(() => runtime.revision, [runtime]);
  useSyncExternalStore(subscribe, getSnapshot);
  return runtime;
}

export function FileWorkspace(props: FileWorkspaceProps) {
  const viewActive = useActiveView();
  const { project, backend, mode, view, onContext, onDirtyChange, onActivePathChange } = props;
  const readOnly = !canEditProject(project, 'code');
  const runtime = useRuntime(backend);
  const store = useWorkspaceStore();
  const shortcuts = useStore(store, (state) => state.data?.settings.shortcuts);
  const workspaceRoot = props.workspaceRoot;
  const scope = JSON.stringify(
    props.scope
      ? [project.id, mode, workspaceRoot ?? '', props.scope]
      : [project.id, mode, workspaceRoot ?? ''],
  );
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const tabs = runtime.tabs.get(scope) ?? [];
  const activePath =
    props.activePath === undefined ? (runtime.active.get(scope) ?? null) : props.activePath;
  // "Save a copy" after a conflict: the current buffer goes to a new path.
  const [copy, setCopy] = useState<{ content: string; name: string } | null>(null);
  const [copyError, setCopyError] = useState('');
  const [copying, setCopying] = useState(false);
  const [closeTarget, setCloseTarget] = useState<string | null>(null);
  const [lockedWidth, setLockedWidth] = useState<number | null>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabCardRefs = useRef(new Map<string, HTMLDivElement>());
  const prevTabCount = useRef(tabs.length);
  useEffect(() => {
    if (tabs.length > prevTabCount.current || tabs.length === 0) setLockedWidth(null);
    prevTabCount.current = tabs.length;
  }, [tabs.length]);
  useEffect(() => {
    const element = tabListRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (element.scrollWidth <= element.clientWidth + 1) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return;
      element.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);
  const onContextRef = useRef(onContext);
  onContextRef.current = onContext;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const dirty = hasUnsavedFileChanges(backend);
  const onSavedRef = useRef(props.onSaved);
  onSavedRef.current = props.onSaved;
  const notifySaves = mode === 'experiments' || !!props.onSaved;
  const onCodeSaved = useCallback(
    async (file: FileContent, _previousVersion: string | null) => {
      if (mode === 'experiments') requestProjectSync(project.id);
      onSavedRef.current?.(file.path);
    },
    [mode, project.id],
  );
  const getSession = useCallback(
    (path: string) =>
      getFileSession(
        backend,
        project.id,
        path,
        workspaceRoot,
        notifySaves ? onCodeSaved : undefined,
      ),
    [backend, notifySaves, onCodeSaved, project.id, workspaceRoot],
  );

  const open = useCallback(
    (path: string) => {
      const current = runtime.tabs.get(scope) ?? [];
      if (!current.includes(path)) runtime.tabs.set(scope, [...current, path]);
      runtime.active.set(scope, path);
      notifyFileRuntime(backend);
      onActivePathChange?.(path);
    },
    [backend, runtime, scope, onActivePathChange],
  );
  useEffect(() => {
    if (!activePath) return;
    const tabs = runtime.tabs.get(scope) ?? [];
    let changed = false;
    if (!tabs.includes(activePath)) {
      runtime.tabs.set(scope, [...tabs, activePath]);
      changed = true;
    }
    if (runtime.active.get(scope) !== activePath) {
      runtime.active.set(scope, activePath);
      changed = true;
    }
    if (changed) notifyFileRuntime(backend);
  }, [activePath, backend, runtime, scope]);
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);
  useEffect(() => {
    setCloseTarget(null);
    setCopy(null);
    setCopyError('');
    setCopying(false);
  }, [project.id, mode, workspaceRoot]);
  useEffect(() => {
    if (!viewActive) return;
    if (!activePath)
      onContextRef.current({
        projectId: project.id,
        workspace: mode,
        title: mode === 'writing' ? t('Paper') : mode === 'files' ? t('Files') : t('Code'),
      });
  }, [activePath, project.id, mode, view, viewActive]);

  function lockWidthForClose(path: string) {
    const rect = tabCardRefs.current.get(path)?.getBoundingClientRect();
    if (rect && rect.width > 0) setLockedWidth(Math.round(rect.width));
  }

  function close(path: string) {
    const current = runtime.tabs.get(scope) ?? [];
    const index = current.indexOf(path);
    const next = current.filter((item) => item !== path);
    runtime.tabs.set(scope, next);
    if (activePath === path) {
      const nextPath =
        index >= 0 ? (next[Math.min(index, next.length - 1)] ?? null) : (next.at(-1) ?? null);
      if (nextPath) runtime.active.set(scope, nextPath);
      else runtime.active.delete(scope);
      if (mounted.current && activeScope.current === scope) onActivePathChange?.(nextPath);
    }
    setCloseTarget(null);
    notifyFileRuntime(backend);
  }
  async function saveCopy() {
    if (!copy) return;
    const path = copy.name.trim().replace(/\\/g, '/');
    if (!path || path.startsWith('/') || path.split('/').some((part) => part === '..' || !part)) {
      setCopyError(t('请输入项目内相对路径，例如 notes/idea.md。'));
      return;
    }
    setCopying(true);
    setCopyError('');
    const finishOperation = beginFileOperation(backend);
    try {
      const created = await backend.writeFile(
        project.id,
        path,
        copy.content,
        null,
        ...(workspaceRoot ? [workspaceRoot] : []),
      );
      if (mode === 'experiments') void onCodeSaved(created, null);
      if (mounted.current && activeScope.current === scope) {
        open(path);
        setCopy(null);
      }
      emit('capsio-project-files-changed', project.id);
    } catch (error) {
      if (mounted.current && activeScope.current === scope) setCopyError(errorMessage(error));
    } finally {
      finishOperation();
      if (mounted.current && activeScope.current === scope) setCopying(false);
    }
  }

  const custom = activePath ? props.customTab?.(activePath) : null;
  // Images, PDFs and other binary files are shown, not loaded as editable text.
  const binary =
    !!activePath && !custom && ['image', 'pdf', 'binary'].includes(fileKind(activePath));
  const session = activePath && !custom && !binary ? getSession(activePath) : null;
  return (
    <Panel
      className="sf-file-workspace"
      aria-label={
        mode === 'writing'
          ? t('论文文件工作区')
          : mode === 'files'
            ? t('项目文件工作区')
            : t('实验文件工作区')
      }
    >
      <div
        className="sf-file-tabs"
        ref={tabListRef}
        role="tablist"
        aria-label={t('打开的文件')}
        hidden={!tabs.length}
        onPointerLeave={() => {
          if (lockedWidth !== null) setLockedWidth(null);
        }}
      >
        {tabs.map((path) => {
          const custom = props.customTab?.(path);
          const title = custom?.title ?? fileName(path);
          const dirty = !custom && getSession(path).getSnapshot().dirty;
          return (
            <div
              key={path}
              ref={(node) => {
                if (node) tabCardRefs.current.set(path, node);
                else tabCardRefs.current.delete(path);
              }}
              className={`sf-file-tab ${path === activePath ? 'is-active' : ''}`}
              style={
                lockedWidth !== null
                  ? { width: `${lockedWidth}px`, flexBasis: `${lockedWidth}px`, flexShrink: 0 }
                  : undefined
              }
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                lockWidthForClose(path);
                if (dirty) setCloseTarget(path);
                else close(path);
              }}
            >
              <Button
                variant="ghost"
                role="tab"
                aria-selected={path === activePath}
                title={custom ? title : path}
                onClick={() => open(path)}
              >
                {custom?.icon ?? (
                  <FileText
                    size={14}
                    className="sf-file-type-icon"
                    data-extension={path.split('.').pop()?.toLowerCase()}
                  />
                )}
                <span>{title}</span>
                {dirty ? (
                  <span className="sf-file-dirty" aria-label={t('未保存')}>
                    ●
                  </span>
                ) : null}
              </Button>
              <Button
                variant="ghost"
                iconOnly
                className="sf-file-close"
                aria-label={t('关闭 {name}', { name: title })}
                onClick={() => {
                  lockWidthForClose(path);
                  if (dirty) setCloseTarget(path);
                  else close(path);
                }}
              >
                <X size={12} />
              </Button>
            </div>
          );
        })}
      </div>
      {copy ? (
        <form
          className="sf-file-create"
          onSubmit={(event) => {
            event.preventDefault();
            void saveCopy();
          }}
        >
          <label htmlFor="file-copy-path">{t('副本路径')}</label>
          <Input
            autoFocus
            id="file-copy-path"
            value={copy.name}
            onChange={(event) => setCopy({ ...copy, name: event.target.value })}
            disabled={copying}
          />
          <Button variant="primary" type="submit" disabled={copying || !copy.name.trim()}>
            {copying ? t('保存中…') : t('保存副本')}
          </Button>
          <Button type="button" onClick={() => setCopy(null)} disabled={copying}>
            {t('取消')}
          </Button>
          {copyError ? <p role="alert">{translateError(copyError)}</p> : null}
        </form>
      ) : null}
      {closeTarget ? (
        <div className="sf-file-confirm" role="alert">
          <span>{t('“{name}” 尚未保存。', { name: fileName(closeTarget) })}</span>
          <Button
            onClick={async () => {
              if (await getSession(closeTarget).save()) close(closeTarget);
            }}
          >
            {t('保存并关闭')}
          </Button>
          <Button
            onClick={() => {
              close(closeTarget);
            }}
          >
            {t('关闭标签，保留草稿')}
          </Button>
          <Button onClick={() => setCloseTarget(null)}>{t('取消')}</Button>
        </div>
      ) : null}
      {custom ? (
        <div className="sf-file-custom">{custom.render()}</div>
      ) : binary ? (
        <BinaryView
          key={JSON.stringify([project.id, activePath, workspaceRoot ?? ''])}
          backend={backend}
          projectId={project.id}
          path={activePath!}
          workspaceRoot={workspaceRoot}
          onContext={onContext}
        />
      ) : session ? (
        <FileDocument
          key={JSON.stringify([project.id, activePath, workspaceRoot ?? ''])}
          session={session}
          backend={backend}
          project={project}
          mode={mode}
          shortcuts={shortcuts}
          onContext={onContext}
          onPreview={
            // HTML runs in the built-in browser (charts and all), over this module.
            workspaceRoot && /\.html?$/i.test(activePath!)
              ? () =>
                  emit('capsio-preview-file', {
                    projectId: project.id,
                    root: workspaceRoot,
                    path: activePath!,
                  })
              : undefined
          }
          extensions={props.editorExtensions?.(activePath!)}
          onCursor={props.onCursor}
          onSaveCopy={(content) => {
            if (readOnly) return;
            setCopyError('');
            setCopy({ content, name: '' });
          }}
        />
      ) : props.empty ? (
        props.empty
      ) : (
        <div className="sf-file-empty">
          <FileCode2 size={30} strokeWidth={1.3} aria-hidden="true" />
          <h2>{t('没有打开的文件')}</h2>
        </div>
      )}
    </Panel>
  );
}
