import { Paperclip, Settings2 } from 'lucide-react';
import { Button } from '../../components/primitives';
import { t } from '../../i18n';
import type { AgentDomain, PermissionMode } from '../../platform/agent';
import type { AgentGoal, AgentSession } from './agent-session';
import { PERMISSIONS } from './permissions';
export { ModelPicker as ModelMenu, type ModelSource } from './ModelPicker';

/** Who may run what in this chat, from its next task on. */
export function PermissionMenu({
  permission,
  disabled,
  onChoose,
}: {
  permission: PermissionMode;
  disabled: boolean;
  onChoose(value: PermissionMode): void;
}) {
  return (
    <>
      <div className="sf-ai-permission-note">
        {t('从下一个任务起生效，并记住为新对话的默认权限。')}
      </div>
      {PERMISSIONS.map((item) => (
        <Button
          key={item.id}
          role="menuitemradio"
          aria-checked={permission === item.id}
          variant="ghost"
          disabled={disabled}
          className="sf-ai-permission-option"
          data-permission={item.id}
          onClick={() => onChoose(item.id)}
        >
          <strong>{t(item.name)}</strong>
          <span>{t(item.detail)}</span>
        </Button>
      ))}
    </>
  );
}

/** A chat's options: what kind of task a new project chat is, its materials, model settings. */
export function ChatOptionsMenu({
  domains,
  domain,
  domainLocked,
  onDomain,
  onShowContext,
  onSettings,
}: {
  /** Offered only in a project, where a chat can work on literature or on code. */
  domains: boolean;
  domain: AgentDomain;
  domainLocked: boolean;
  onDomain(domain: 'literature' | 'code'): void;
  onShowContext(): void;
  onSettings(): void;
}) {
  return (
    <>
      {domains
        ? (['literature', 'code'] as const).map((option) => (
            <Button
              key={option}
              role="menuitemradio"
              aria-checked={domain === option}
              variant="ghost"
              disabled={domainLocked}
              onClick={() => onDomain(option)}
            >
              {option === 'literature' ? t('文献任务') : t('实验代码任务')}
            </Button>
          ))
        : null}
      <Button role="menuitem" variant="ghost" onClick={onShowContext}>
        <Paperclip size={14} />
        {t('查看当前材料')}
      </Button>
      <Button role="menuitem" variant="ghost" onClick={onSettings}>
        <Settings2 size={14} />
        {t('模型设置')}
      </Button>
    </>
  );
}

/** What a background goal is doing, in the words of its status bar. */
const goalStatus: Record<AgentGoal['status'], string> = {
  active: '后台目标进行中',
  paused: '后台目标已暂停',
  blocked: '后台目标需要你处理',
  usageLimited: '额度用完，后台目标已停',
  budgetLimited: '预算用完，后台目标已停',
  complete: '后台目标已完成',
};
const tokens = (value: number) =>
  value >= 1000 ? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k` : String(value);

/** A background goal's status bar: what it is after, what it has used, and how to stop it. */
export function GoalBar({
  goal,
  session,
}: {
  goal: AgentGoal;
  session: Pick<AgentSession, 'goal'> | undefined;
}) {
  return (
    <div className="sf-agent-goal" role="status" data-status={goal.status}>
      <span className="sf-agent-goal-dot" aria-hidden="true" />
      <span className="sf-agent-goal-text">
        <strong>{t(goalStatus[goal.status])}</strong>
        <span title={goal.objective}>{goal.objective}</span>
      </span>
      <span className="sf-agent-goal-meta">
        {t('已用 {tokens} token · {minutes} 分钟', {
          tokens:
            goal.tokenBudget !== null
              ? `${tokens(goal.tokensUsed)} / ${tokens(goal.tokenBudget)}`
              : tokens(goal.tokensUsed),
          minutes: Math.max(1, Math.round(goal.timeUsedSeconds / 60)),
        })}
      </span>
      {goal.status === 'active' ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void session?.goal('set', { status: 'paused' })}
        >
          {t('暂停')}
        </Button>
      ) : goal.status === 'paused' ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void session?.goal('set', { status: 'active' })}
        >
          {t('继续')}
        </Button>
      ) : null}
      <Button variant="ghost" size="sm" onClick={() => void session?.goal('clear')}>
        {goal.status === 'active' || goal.status === 'paused' ? t('结束') : t('关闭')}
      </Button>
    </div>
  );
}
