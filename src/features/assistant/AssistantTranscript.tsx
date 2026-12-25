import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { isTauri } from '../../platform/native';
import { ArrowDown, LoaderCircle } from 'lucide-react';
import { Mascot, type MascotMood } from '../../components/ai/Mascot';
import { ApprovalCard } from '../../components/ai/ApprovalCard';
import { ChatMessageView } from './ChatMessageView';
import { Button } from '../../components/primitives';
import type { ApprovalDecision, ApprovalRequest } from '../../platform/agent';
import { t } from '../../i18n';
import { initialAgentSession, type AgentSessionSnapshot } from './agent-session';
import type { AgentTask } from './agent-runtime';
import type { ChatTask } from './chat-runtime';
import type { ChatMessage, Conversation } from './model';
import { AssistantRuns } from './AssistantRuns';
import { TurnFiles, TurnProcess } from './TurnDetails';
import { ConversationRail, messageAnchor } from './ConversationRail';
import { locateFile, nativeResearch } from '../../platform/research';
import { emit } from '../../platform/events';

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};
const imageType = (path: string) =>
  IMAGE_TYPES[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream';

const GAP = 30 * 60_000;

/** "今天 13:54" above a message that starts a new stretch of the conversation. */
export function timeStamp(createdAt: string, previous?: string, now = new Date()) {
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return '';
  if (previous) {
    const before = new Date(previous);
    if (
      !Number.isNaN(before.getTime()) &&
      at.getTime() - before.getTime() < GAP &&
      at.toDateString() === before.toDateString()
    )
      return '';
  }
  const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (at.toDateString() === now.toDateString()) return t('今天 {time}', { time });
  if (at.toDateString() === yesterday.toDateString()) return t('昨天 {time}', { time });
  return t('{month} 月 {day} 日 {time}', {
    month: at.getMonth() + 1,
    day: at.getDate(),
    time,
  });
}

/** The mascot's face for what the turn is really doing: waiting on an approval, running a step,
 *  thinking, then done or failed. Nothing before the first turn and after an interruption. */
export function agentMood(state: AgentSessionSnapshot, pending: boolean): MascotMood | undefined {
  if (state.approvals.length) return 'waiting';
  if (pending) {
    if (state.operations.some((op) => op.status === 'inProgress')) return 'working';
    return state.thinkingSince && state.thoughtMs === null ? 'thinking' : 'working';
  }
  if (state.outcome === 'failed' || state.error) return 'error';
  if (state.outcome === 'completed') return 'done';
  return undefined;
}

interface Props {
  scope: string;
  conversation: Conversation;
  activeTask?: AgentTask;
  chatTask?: ChatTask;
  agentPending: boolean;
  busy: boolean;
  sandboxBusy: boolean;
  pinnedToBottom: RefObject<boolean>;
  onSetupSandbox?: () => void;
  onDecide(approval: ApprovalRequest, decision: ApprovalDecision): Promise<void>;
  /** Ask the last question again, or put it back in the composer to change it. */
  onRegenerate?(message: ChatMessage): void;
  onEdit?(message: ChatMessage): void;
  /** Save an assistant reply into the active paper's note. */
  onSaveToNote?(message: ChatMessage): void;
  /** Put the files the last turn changed back as they were. */
  onUndo?(): Promise<void>;
  /** What an empty conversation offers under the mascot. */
  empty?: ReactNode;
}

/** Message rendering owns scroll-following, while task actions stay in the panel. */
export function AssistantTranscript({
  scope,
  conversation,
  activeTask,
  chatTask,
  agentPending,
  busy,
  sandboxBusy,
  pinnedToBottom,
  onSetupSandbox,
  onDecide,
  onRegenerate,
  onEdit,
  onSaveToNote,
  onUndo,
  empty,
}: Props) {
  const messagesRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const agentState = activeTask?.state ?? initialAgentSession;
  // The page opens over the current module (App), so the answer stays in view.
  const openLink = useCallback(
    (url: string) => emit('capsio-preview-url', { projectId: scope, url }),
    [scope],
  );
  const onOpenLink = isTauri() && scope !== '__inbox__' ? openLink : undefined;
  const local = isTauri() && scope !== '__inbox__';
  const onOpenFile = useCallback(
    (path: string) => emit('capsio-preview-file', { projectId: scope, path }),
    [scope],
  );
  const loadImage = useCallback(
    async (path: string) => {
      const located = await locateFile(scope, path);
      if (!located || !nativeResearch.readBinary) return null;
      const bytes = await nativeResearch.readBinary(scope, located.path, located.root);
      return new Blob([new Uint8Array(bytes)], { type: imageType(path) });
    },
    [scope],
  );
  const messages = conversation.messages;
  const chatPending = !!chatTask?.pending;
  // Only the last exchange can be asked again, and only when nothing is running.
  const lastQuestion = messages.map((item) => item.role).lastIndexOf('user');
  const lastAnswer = messages.length - 1;
  const idle = !agentPending && !chatPending && !busy && lastQuestion >= 0;
  // The saved run belongs to the last question when it started after it was asked.
  const run = conversation.agentRun;
  const savedRun =
    !activeTask &&
    run &&
    lastQuestion >= 0 &&
    messages[lastAnswer]?.role === 'assistant' &&
    Date.parse(run.startedAt) >= Date.parse(messages[lastQuestion].createdAt) - 60_000
      ? run
      : undefined;
  const operations = activeTask?.state.operations ?? [];
  // An approval stays on the page after it is answered, folded into one line of result, until
  // the next question is asked.
  const asked = useRef({ turn: '', items: new Map<string, ApprovalRequest>() });
  const askedApprovals = asked.current;
  if (askedApprovals.turn !== `${conversation.id}:${lastQuestion}`) {
    askedApprovals.turn = `${conversation.id}:${lastQuestion}`;
    askedApprovals.items.clear();
  }
  for (const approval of agentState.approvals)
    askedApprovals.items.set(String(approval.id), approval);
  const pendingApprovals = new Set(agentState.approvals.map((approval) => String(approval.id)));
  // What the Agent is doing right now, e.g. "搜索网页：…".
  const current = [...operations].reverse().find((op) => op.status === 'inProgress');
  const marks = useMemo(
    () => messages.filter((item) => item.role === 'user').map(({ id, text }) => ({ id, text })),
    [messages],
  );
  const autoScrollTimer = useRef(0);
  const pinFrameRef = useRef<number | null>(null);
  const latestMessagesRef = useRef(messages);
  latestMessagesRef.current = messages;
  const isStreaming = agentPending || chatPending;
  const flushPinBottom = useCallback(() => {
    const pane = messagesRef.current;
    if (!pane || !pinnedToBottom.current) return;
    const target = Math.max(0, pane.scrollHeight - pane.clientHeight);
    if (target <= 0 || Math.abs(pane.scrollTop - target) <= 1) return;
    pane.dataset.autoScrolling = 'true';
    pane.scrollTop = target;
    window.clearTimeout(autoScrollTimer.current);
    // Keep the flag long enough for WebView2/Chromium's deferred scroll event to fire.
    autoScrollTimer.current = window.setTimeout(() => {
      delete pane.dataset.autoScrolling;
    }, 140);
  }, [messagesRef, pinnedToBottom]);
  const pinBottom = useCallback(() => {
    if (!pinnedToBottom.current) return;
    if (pinFrameRef.current !== null) return;
    pinFrameRef.current = requestAnimationFrame(() => {
      pinFrameRef.current = null;
      flushPinBottom();
    });
  }, [flushPinBottom, pinnedToBottom]);
  useEffect(() => {
    const pane = messagesRef.current;
    return () => {
      if (pinFrameRef.current !== null) cancelAnimationFrame(pinFrameRef.current);
      window.clearTimeout(autoScrollTimer.current);
      if (pane) delete pane.dataset.autoScrolling;
    };
  }, [messagesRef]);
  // Immediately yield auto-scroll the moment the user scrolls upward with mouse wheel or touch.
  useEffect(() => {
    const pane = messagesRef.current;
    if (!pane) return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && pinnedToBottom.current) {
        pinnedToBottom.current = false;
        setAtBottom(false);
      }
    };
    pane.addEventListener('wheel', onWheel, { passive: true });
    return () => pane.removeEventListener('wheel', onWheel);
  }, [pinnedToBottom]);
  useEffect(() => {
    pinBottom();
  }, [
    messages.length,
    conversation.id,
    agentState.agentText,
    agentPending,
    busy,
    chatTask?.text,
    pinBottom,
  ]);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !transcriptRef.current) return;
    const observer = new ResizeObserver(() => {
      pinBottom();
    });
    observer.observe(transcriptRef.current);
    return () => observer.disconnect();
  }, [pinBottom]);
  const toBottom = () => {
    const pane = messagesRef.current;
    if (!pane) return;
    pinnedToBottom.current = true;
    setAtBottom(true);
    pane.scrollTo({ top: pane.scrollHeight, behavior: 'smooth' });
  };
  const lastQuestionMessage = lastQuestion >= 0 ? messages[lastQuestion] : undefined;
  const handleRegenerateLast = useCallback(() => {
    if (lastQuestionMessage) onRegenerate?.(lastQuestionMessage);
  }, [onRegenerate, lastQuestionMessage]);
  const handleEditLast = useCallback(() => {
    if (lastQuestionMessage) onEdit?.(lastQuestionMessage);
  }, [onEdit, lastQuestionMessage]);
  const handleSaveMessage = useCallback(
    (id: string) => {
      const target = latestMessagesRef.current.find((item) => item.id === id);
      if (target) onSaveToNote?.(target);
    },
    [onSaveToNote],
  );
  const view = (message: ChatMessage, index: number) => (
    <ChatMessageView
      messageId={message.id}
      anchor={message.role === 'user' ? messageAnchor(message.id) : undefined}
      onRegenerate={
        onRegenerate && idle && message.role === 'assistant' && index === lastAnswer
          ? handleRegenerateLast
          : undefined
      }
      onEdit={
        onEdit && idle && message.role === 'user' && index === lastQuestion
          ? handleEditLast
          : undefined
      }
      onSaveMessage={onSaveToNote && message.role === 'assistant' ? handleSaveMessage : undefined}
      role={message.role}
      text={message.text}
      attachments={message.attachments}
      skills={message.skills}
      onOpenLink={onOpenLink}
      onOpenFile={local ? onOpenFile : undefined}
      loadImage={local ? loadImage : undefined}
    />
  );

  return (
    <div className="sf-chat-frame">
      <div
        ref={messagesRef}
        className="sf-chat-messages sf-aux-scroll"
        data-streaming={isStreaming ? 'true' : undefined}
        role="log"
        aria-label={t('对话消息')}
        aria-live="polite"
        onScroll={(event) => {
          const pane = event.currentTarget;
          if (pane.dataset.autoScrolling === 'true') return;
          const bottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
          pinnedToBottom.current = bottom;
          setAtBottom((prev) => (prev === bottom ? prev : bottom));
        }}
      >
        <div className="sf-chat-transcript" ref={transcriptRef}>
          <AssistantRuns key={conversation.id} projectId={scope} conversationId={conversation.id} />
          {!messages.length ? (
            <div className="sf-ai-conversation-empty">
              <Mascot size={56} mood="greeting" shadow />
              {empty ?? t('提问，或直接描述要在当前工作区完成的任务')}
            </div>
          ) : (
            messages.map((message, index) => {
              const stamp = timeStamp(message.createdAt, messages[index - 1]?.createdAt);
              const answered = savedRun && index === lastAnswer;
              return (
                <Fragment key={message.id}>
                  {stamp ? <div className="sf-chat-stamp">{stamp}</div> : null}
                  {answered ? (
                    <TurnProcess
                      running={false}
                      startedAt={savedRun.startedAt}
                      completedAt={savedRun.completedAt}
                      reasoning={savedRun.reasoning}
                      plan={savedRun.plan ?? []}
                      operations={savedRun.operations}
                      diff={savedRun.diff}
                    />
                  ) : null}
                  {view(message, index)}
                  {answered ? (
                    <TurnFiles
                      files={savedRun.files ?? []}
                      cwd={conversation.agentCwd}
                      onOpen={local ? onOpenFile : undefined}
                      undone={savedRun.undone}
                      onUndo={
                        local && idle && savedRun.diff && !savedRun.diffCut ? onUndo : undefined
                      }
                    />
                  ) : null}
                </Fragment>
              );
            })
          )}
          {activeTask ? (
            <TurnProcess
              running={agentPending}
              mood={agentMood(agentState, agentPending)}
              status={
                agentState.approvals.length
                  ? t('等待审批')
                  : agentState.phase === 'stopping'
                    ? t('正在中止…')
                    : activeTask.starting
                      ? t('正在连接 Agent…')
                      : (current?.label ??
                        (agentState.thinkingSince && agentState.thoughtMs === null
                          ? t('正在思考…')
                          : undefined))
              }
              startedAt={activeTask.startedAt}
              reasoning={agentState.reasoning}
              plan={agentState.plan}
              operations={operations}
              diff={agentState.diff}
            />
          ) : null}
          {agentState.agentText &&
          !messages.some((message) => message.id === activeTask?.answerId) ? (
            <ChatMessageView
              role="assistant"
              text={agentState.agentText}
              streaming={agentPending}
              onOpenLink={onOpenLink}
              onOpenFile={local ? onOpenFile : undefined}
              loadImage={local ? loadImage : undefined}
            />
          ) : null}
          {activeTask ? (
            <TurnFiles
              files={agentState.files}
              cwd={agentState.cwd}
              onOpen={local ? onOpenFile : undefined}
            />
          ) : null}
          {chatTask?.text && !messages.some((message) => message.id === chatTask.answerId) ? (
            <ChatMessageView
              role="assistant"
              text={chatTask.text}
              streaming={chatPending}
              onOpenLink={onOpenLink}
              onOpenFile={local ? onOpenFile : undefined}
              loadImage={local ? loadImage : undefined}
            />
          ) : null}
          {chatPending && (!chatTask?.text || chatTask.stopping) ? (
            <div className="sf-ai-progress is-shimmer" role="status">
              <Mascot size={18} mood="thinking" />
              <span>{chatTask.stopping ? t('正在中止…') : t('正在回答…')}</span>
            </div>
          ) : null}
          {agentState.sandbox === 'readOnly' && conversation.agentPermission !== 'readonly' ? (
            <div className="sf-agent-sandbox-notice" role="status">
              <span>
                {t(
                  '当前 Windows 沙箱尚未配置，Agent 目前只能读取工作区。需要修改、删除或运行文件时，请先完成配置。',
                )}
              </span>
              {onSetupSandbox ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={sandboxBusy || busy || agentPending || !!activeTask?.saving}
                  onClick={onSetupSandbox}
                >
                  {sandboxBusy ? t('正在配置…') : t('配置 Windows 沙箱')}
                </Button>
              ) : null}
            </div>
          ) : null}
          {agentState.unsupportedRequests.length ? (
            <div role="alert" className="sf-aux-error">
              {t('此任务需要当前界面尚未支持的交互，请中止后重试。')}
              <code>{agentState.unsupportedRequests.join(', ')}</code>
            </div>
          ) : null}
          {[...askedApprovals.items.values()].map((approval) => (
            <ApprovalCard
              key={String(approval.id)}
              event={approval}
              busy={busy}
              resolved={!pendingApprovals.has(String(approval.id))}
              onDecide={(decision) => onDecide(approval, decision)}
            />
          ))}
          {busy && !agentPending ? (
            <div className="sf-ai-progress" role="status">
              <LoaderCircle className="sf-ai-spinner" size={14} aria-hidden="true" />
              {t('正在处理…')}
            </div>
          ) : null}
        </div>
      </div>
      <ConversationRail marks={marks} pane={messagesRef} />
      {!atBottom ? (
        <button
          type="button"
          className="sf-chat-to-bottom"
          aria-label={t('回到最新')}
          onClick={toBottom}
        >
          <ArrowDown size={15} />
        </button>
      ) : null}
    </div>
  );
}
