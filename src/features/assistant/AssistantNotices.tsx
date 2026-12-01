import { Button } from '../../components/primitives';
import { t, translateError } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import { engineSupports, type AgentDomain } from '../../platform/agent';
import type { OfficialModelProblem } from '../../platform/collaboration';
import { PERSONAL_SCOPE } from '../../stores/notes';
import type { AgentTask } from './agent-runtime';
import type { AgentGoal, AgentSessionSnapshot } from './agent-session';
import { GoalBar } from './AssistantMenus';
import type { ChatTask } from './chat-runtime';
import type { AISettings, Conversation } from './model';
import { OfficialModelNotice } from './OfficialModelNotice';
import { startersFor } from './starters';

export function AssistantEmptyState({
  needsModel,
  context,
  scope,
  onStartWithAccount,
  onOpenSettings,
  onPickStarter,
}: {
  needsModel: boolean;
  context: WorkContext;
  scope: string;
  onStartWithAccount(): void;
  onOpenSettings(): void;
  onPickStarter(text: string): void;
}) {
  if (needsModel) {
    return (
      <div className="sf-ai-start">
        <span>{t('选一个模型就能开始。')}</span>
        <Button variant="primary" size="sm" onClick={onStartWithAccount}>
          {t('用 Capsio 账号开始')}
        </Button>
        <Button variant="ghost" size="sm" onClick={onOpenSettings}>
          {t('用自己的模型')}
        </Button>
      </div>
    );
  }
  return (
    <div className="sf-ai-start">
      <span>{t('提问，或描述要完成的任务')}</span>
      <div className="sf-ai-starters">
        {startersFor(context, scope === PERSONAL_SCOPE).map((text) => (
          <button
            key={text}
            type="button"
            className="sf-ai-starter"
            onClick={() => onPickStarter(text)}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

export function AssistantNotices({
  conversation,
  context,
  domain,
  agentProject,
  canEditCode,
  settings,
  verification,
  hasVerifyModel,
  settingsBusy,
  credentialsReady,
  busy,
  unsaved,
  prompt,
  replacing,
  submittingReplacement,
  needsReconnect,
  goal,
  activeTask,
  chatTask,
  agentState,
  agentPending,
  chatPending,
  preparingContext,
  conversationActionsDisabled,
  officialModel,
  turnPoints,
  error,
  shownError,
  officialProblem,
  retry,
  onResume,
  onContinueTurn,
  onNewLiteratureChat,
  onReverify,
  onOpenSettings,
  onReconnectOfficial,
  onRetrySaveChat,
  onRetrySaveAgent,
  onRetryRequest,
  onSaveConversation,
  onKeepConversation,
  onCancelReplace,
}: {
  conversation: Conversation;
  context: WorkContext;
  domain: AgentDomain;
  agentProject: string | undefined;
  canEditCode: boolean;
  settings: AISettings;
  verification: AISettings['verification'];
  hasVerifyModel: boolean;
  settingsBusy: boolean;
  credentialsReady: boolean;
  busy: boolean;
  unsaved: boolean;
  prompt: string;
  replacing: string | null;
  submittingReplacement: boolean;
  needsReconnect: boolean;
  goal: AgentGoal | null;
  activeTask: AgentTask | undefined;
  chatTask: ChatTask | undefined;
  agentState: AgentSessionSnapshot;
  agentPending: boolean;
  chatPending: boolean;
  preparingContext: boolean;
  conversationActionsDisabled: boolean;
  officialModel: boolean;
  turnPoints: { before: number | null; spent?: number; left?: number };
  error: string;
  shownError: string | null | undefined;
  officialProblem: OfficialModelProblem | null;
  retry: Conversation | null;
  onResume(): void;
  onContinueTurn(): void;
  onNewLiteratureChat(): void;
  onReverify(): void;
  onOpenSettings(): void;
  onReconnectOfficial(): void;
  onRetrySaveChat(): void;
  onRetrySaveAgent(): void;
  onRetryRequest(seed: Conversation): void;
  onSaveConversation(): void;
  onKeepConversation(): void;
  onCancelReplace(): void;
}) {
  const pending = agentPending || chatPending;
  const hasErrorBanner = !!(
    error ||
    chatTask?.error ||
    chatTask?.saveError ||
    agentState.error ||
    activeTask?.saveError ||
    (!activeTask && conversation.agentRun?.error)
  );
  return (
    <>
      {needsReconnect ? (
        <div className="sf-agent-sandbox-notice" role="status">
          <span>{t('上次任务没有正常结束。恢复后读取已有结果，不会重发。')}</span>
          <Button variant="secondary" size="sm" onClick={onResume}>
            {t('恢复连接')}
          </Button>
        </div>
      ) : null}
      {goal ? <GoalBar goal={goal} session={activeTask?.session} /> : null}
      {conversation.agentStatus === 'interrupted' && !agentPending && !needsReconnect ? (
        <div className="sf-agent-sandbox-notice" role="status">
          <span>{t('任务已中止。')}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={!!prompt.trim() && prompt !== t('继续')}
            onClick={onContinueTurn}
          >
            {t('继续')}
          </Button>
        </div>
      ) : null}
      {conversation.chatRun?.status === 'running' && !chatTask ? (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('上次回答连接已断开，可以继续提问。')}
        </div>
      ) : null}
      {activeTask?.session.handle?.browserTools === false ? (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('这个旧对话不能用浏览器，新建对话后可以。')}
        </div>
      ) : null}
      {activeTask?.session.handle?.paperTools === false &&
      (domain === 'literature' || context.workspace === 'literature') ? (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('这个旧对话不能读论文，新建对话后可以读全文。')}
          <Button
            variant="ghost"
            size="sm"
            disabled={conversationActionsDisabled}
            onClick={onNewLiteratureChat}
          >
            {t('新建会话')}
          </Button>
        </div>
      ) : null}
      {agentProject && verification && !verification.agent ? (
        <div className="sf-agent-sandbox-notice sf-agent-verification-notice" role="status">
          <span>
            {engineSupports(settings.provider)
              ? t('Agent 验证未通过，发送时仍会尝试 Agent。')
              : t('这个连接不支持 Agent，请换用 OpenAI 兼容的连接。')}
            {verification.agentError && <small>{translateError(verification.agentError)}</small>}
          </span>
          {hasVerifyModel && (
            <Button
              variant="ghost"
              size="sm"
              disabled={settingsBusy || !credentialsReady || agentPending || chatPending}
              onClick={onReverify}
            >
              {settingsBusy ? t('正在验证…') : t('重新验证')}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onOpenSettings}>
            {t('模型设置')}
          </Button>
        </div>
      ) : null}
      {!canEditCode && (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('当前项目角色仅允许问答，不能使用 Agent 修改文件或执行命令。')}
        </div>
      )}
      {activeTask?.saving ? (
        <div className="sf-ai-task-status" role="status">
          {t('正在保存结果…')}
        </div>
      ) : null}
      {preparingContext && !agentPending && !chatPending ? (
        <div className="sf-ai-task-status" role="status">
          {t('正在准备材料…')}
        </div>
      ) : null}
      {officialModel && !pending && turnPoints.left !== undefined && !officialProblem ? (
        <div className="sf-official-usage" role="status">
          {turnPoints.spent !== undefined
            ? t('本轮 {spent} 点 · 剩余 {left} 点', {
                spent: turnPoints.spent.toLocaleString('en-US'),
                left: turnPoints.left.toLocaleString('en-US'),
              })
            : t('官方模型剩余 {left} 点', { left: turnPoints.left.toLocaleString('en-US') })}
        </div>
      ) : null}
      {hasErrorBanner ? (
        <div className="sf-aux-error" role="alert">
          {officialProblem ? (
            <OfficialModelNotice
              problem={officialProblem}
              onChooseModel={onOpenSettings}
              onReconnect={onReconnectOfficial}
            />
          ) : (
            translateError(shownError)
          )}
          <div>
            {chatTask?.saveError ? (
              <Button variant="ghost" size="sm" onClick={onRetrySaveChat}>
                {t('重试保存对话')}
              </Button>
            ) : null}
            {activeTask?.saveError ? (
              <Button variant="ghost" size="sm" onClick={onRetrySaveAgent}>
                {t('重试保存对话')}
              </Button>
            ) : null}
            {retry ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => onRetryRequest(retry)}
              >
                {t('重试本次请求')}
              </Button>
            ) : null}
            {unsaved && !retry ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={onSaveConversation}>
                {t('重试保存对话')}
              </Button>
            ) : null}
            {retry && !unsaved ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={onKeepConversation}>
                {t('保留对话，继续提问')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {replacing && !submittingReplacement ? (
        <div className="sf-ai-replacing" role="status">
          <span>{t('正在修改这条问题，发送后会替换它和之后的回答。')}</span>
          <Button variant="ghost" size="sm" onClick={onCancelReplace}>
            {t('取消')}
          </Button>
        </div>
      ) : null}
    </>
  );
}
