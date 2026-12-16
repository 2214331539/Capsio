import { t } from '../i18n';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { FileText, X } from 'lucide-react';
import { Mascot } from '../components/ai/Mascot';
import { useStore } from 'zustand';
import { Button, segmentThumb } from '../components/primitives';
import type { WorkContext } from '../domain/context';
import type { ResearchBackend } from '../platform/research';
import { AssistantPanel } from '../features/assistant/AssistantPanel';

const DocsWorkspace = lazy(() =>
  import('../features/docs/DocsWorkspace').then((m) => ({ default: m.DocsWorkspace })),
);
const NotesPanel = lazy(() =>
  import('../features/notes/NotesPanel').then((m) => ({ default: m.NotesPanel })),
);
import { scopeFor } from '../stores/notes';
import {
  translationConversation,
  type TranslationConversationRequest,
} from '../features/translation/conversations';
import { slideIn } from '../platform/motion';
import './auxiliary.css';
import { translationWindow, watchTranslationWindow } from '../platform/translation-window';
import { emit } from '../platform/events';
import { useWorkspaceStore } from '../stores/context';

export interface GlobalDockProps {
  backend: ResearchBackend;
  tool: 'assistant' | 'notes';
  context: WorkContext;
  open?: boolean;
  notesWorkspace?: boolean;
  resizeHandle?: ReactNode;
  onNoteContext?: (context: WorkContext) => void;
  onToolChange: (tool: 'assistant' | 'notes') => void;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  workspaceContent?: ReactNode;
  notesLayerRef?: RefObject<HTMLElement | null>;
  notesWorkspaceActive?: boolean;
}

function AuxiliarySession({
  tool,
  scope,
  context,
  active,
  backend,
  markDirty,
  split,
  onNoteContext,
  onTool,
}: {
  tool: 'assistant' | 'notes';
  scope: string;
  context: WorkContext;
  active: boolean;
  backend: ResearchBackend;
  markDirty: (source: string, dirty: boolean) => void;
  split?: boolean;
  onNoteContext?: (context: WorkContext) => void;
  onTool(tool: 'assistant' | 'notes'): void;
}) {
  const store = useWorkspaceStore();
  // Projects keep documents here; chats outside a project keep their notes.
  const project = useStore(store, (state) =>
    state.data?.projects.find((item) => item.id === scope),
  );
  const dirty = useCallback(
    (value: boolean) => markDirty(`${tool}:${scope}`, value),
    [markDirty, scope, tool],
  );
  return (
    <div className="sf-dock-session" hidden={!active}>
      {tool === 'assistant' ? (
        <AssistantPanel backend={backend} scope={scope} context={context} onDirtyChange={dirty} />
      ) : project ? (
        <Suspense fallback={null}>
          <DocsWorkspace
            mode="dock"
            project={project}
            backend={backend}
            onContext={() => {}}
            onTool={onTool}
          />
        </Suspense>
      ) : (
        <Suspense fallback={null}>
          <NotesPanel
            scope={scope}
            context={context}
            split={split}
            onDirtyChange={dirty}
            onContext={active ? onNoteContext : undefined}
          />
        </Suspense>
      )}
    </div>
  );
}

/** One persistent note editor per project; changing its placement never duplicates or remounts drafts. */
export function GlobalDock({
  backend,
  tool,
  context,
  open = true,
  notesWorkspace = false,
  resizeHandle,
  onNoteContext,
  onToolChange,
  onClose,
  onDirtyChange,
  workspaceContent,
  notesLayerRef,
  notesWorkspaceActive = notesWorkspace,
}: GlobalDockProps) {
  const store = useWorkspaceStore();
  const scope = scopeFor(context);
  const handoffTarget = useRef({ scope, onToolChange });
  handoffTarget.current = { scope, onToolChange };
  useEffect(
    () =>
      watchTranslationWindow(
        'translation-conversation-request',
        async () => {
          const requests = await translationWindow<TranslationConversationRequest[] | null>({
            type: 'takeConversations',
          });
          for (const request of requests ?? []) {
            let result: unknown;
            try {
              const target = handoffTarget.current;
              result = await translationConversation(
                store,
                backend,
                target.scope,
                request,
                (id, draft) => {
                  target.onToolChange('assistant');
                  let accepted = false;
                  emit('capsio-assistant-open-session', {
                    scope: target.scope,
                    id,
                    draft,
                    accept: () => {
                      accepted = true;
                    },
                  });
                  if (!accepted) throw new Error('请先保存当前草稿或处理附件，再跳转到此会话。');
                },
              );
            } catch (error) {
              result = { error: String(error) };
            }
            await translationWindow({ type: 'conversationReply', id: request.id, result });
          }
        },
        (error) => store.setState({ error: String(error) }),
      ),
    [store, backend],
  );
  const scopes = useRef(new Map<string, WorkContext>());
  const dirtySources = useRef(new Set<string>());
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;
  scopes.current.set(scope, context);
  const markDirty = useCallback((source: string, dirty: boolean) => {
    const before = dirtySources.current.size > 0;
    if (dirty) dirtySources.current.add(source);
    else dirtySources.current.delete(source);
    if (before !== dirtySources.current.size > 0)
      dirtyCallback.current?.(dirtySources.current.size > 0);
  }, []);
  const integrated = workspaceContent !== undefined;
  const sideVisible = open && (!notesWorkspaceActive || tool !== 'notes');
  const notesVisible = notesWorkspaceActive || (open && tool === 'notes' && !notesWorkspace);
  const assistantVisible = open && tool === 'assistant';
  const layout = useRef<HTMLDivElement>(null);
  const wasVisible = useRef(sideVisible);
  useLayoutEffect(() => {
    if (sideVisible && !wasVisible.current && layout.current)
      slideIn(
        layout.current.querySelectorAll(
          ':scope > .sf-dock-header, :scope > .sf-dock-layer[data-active="true"]:not([role="main"])',
        ),
        '16px 0',
      );
    wasVisible.current = sideVisible;
  }, [sideVisible]);
  useLayoutEffect(() => {
    if (!notesWorkspace && notesLayerRef?.current) {
      notesLayerRef.current.hidden = !notesVisible;
      notesLayerRef.current.inert = !notesVisible;
      notesLayerRef.current.setAttribute('aria-hidden', String(!notesVisible));
    }
  }, [notesWorkspace, notesVisible, notesLayerRef]);
  const sessions = (current: 'assistant' | 'notes') =>
    [...scopes.current.entries()].map(([sessionScope, scopedContext]) => (
      <AuxiliarySession
        key={sessionScope}
        tool={current}
        scope={sessionScope}
        context={scopedContext}
        active={sessionScope === scope}
        backend={backend}
        markDirty={markDirty}
        split={current === 'notes' && notesWorkspaceActive && sessionScope === scope}
        onNoteContext={notesWorkspaceActive ? onNoteContext : undefined}
        onTool={onToolChange}
      />
    ));
  return (
    <div
      ref={layout}
      className={`sf-dock-layout${notesWorkspace ? ' has-notes-workspace' : ' auxiliary-surface'}${integrated ? ' sf-workspace-layout' : ''}`}
      data-side-open={sideVisible}
      data-tool={tool}
      hidden={!integrated && !notesWorkspace && !open}
      role={integrated || notesWorkspace ? undefined : 'complementary'}
      aria-label={integrated || notesWorkspace ? undefined : t('全局辅助工具')}
    >
      {integrated && <div className="sf-dock-main">{workspaceContent}</div>}
      <div className="sf-dock-resize" hidden={!sideVisible}>
        {resizeHandle}
      </div>
      <div className="sf-dock-header sf-dock-shared-header" hidden={!sideVisible}>
        <div
          ref={segmentThumb}
          className="sf-dock-tabs"
          role="group"
          aria-label={t('辅助工具切换')}
        >
          <span className="sf-dock-tab-indicator" aria-hidden="true" />
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={tool === 'assistant'}
            onClick={() => onToolChange('assistant')}
          >
            <Mascot size={14} />
            {t('AI Assistant')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={tool === 'notes'}
            onClick={() => onToolChange('notes')}
          >
            <FileText size={14} />
            {t('文档')}
          </Button>
        </div>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('收起辅助栏')} onClick={onClose}>
          <X size={15} />
        </Button>
      </div>
      <div
        ref={notesLayerRef as RefObject<HTMLDivElement | null> | undefined}
        className={`sf-dock-layer sf-dock-notes sf-global-dock${notesWorkspace ? ' notes-workspace-surface' : ''}`}
        data-active={notesVisible}
        aria-hidden={!notesVisible}
        inert={!notesVisible}
        role={notesWorkspaceActive ? 'main' : integrated ? 'complementary' : undefined}
        aria-label={
          notesWorkspaceActive ? t('Notes workspace') : integrated ? t('全局辅助工具') : t('Notes')
        }
      >
        {sessions('notes')}
      </div>
      <aside
        className="sf-dock-layer sf-dock-assistant sf-global-dock"
        data-active={assistantVisible}
        aria-hidden={!assistantVisible}
        inert={!assistantVisible}
        aria-label={t('AI Assistant')}
      >
        {sessions('assistant')}
      </aside>
    </div>
  );
}
