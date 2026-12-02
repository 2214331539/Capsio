import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GoalBar, ModelMenu, type ModelSource } from './AssistantMenus';
import type { AgentGoal, AgentSession } from './agent-session';

afterEach(cleanup);

const goal = (status: AgentGoal['status']): AgentGoal =>
  ({
    status,
    objective: '整理实验结果',
    tokensUsed: 12_500,
    tokenBudget: 50_000,
    timeUsedSeconds: 150,
  }) as AgentGoal;

it('shows what a background goal is after and what it has used', () => {
  render(<GoalBar goal={goal('active')} session={undefined} />);
  expect(screen.getByText('后台目标进行中')).toBeTruthy();
  expect(screen.getByText('整理实验结果')).toBeTruthy();
  expect(screen.getByText('已用 13k / 50k token · 3 分钟')).toBeTruthy();
});

it('pauses, resumes and ends a goal through its session', () => {
  const goalCalls = vi.fn(async (..._args: unknown[]) => undefined);
  const session = { goal: goalCalls } as unknown as Pick<AgentSession, 'goal'>;
  const { rerender } = render(<GoalBar goal={goal('active')} session={session} />);
  fireEvent.click(screen.getByRole('button', { name: '暂停' }));
  expect(goalCalls).toHaveBeenLastCalledWith('set', { status: 'paused' });
  fireEvent.click(screen.getByRole('button', { name: '结束' }));
  expect(goalCalls).toHaveBeenLastCalledWith('clear');

  rerender(<GoalBar goal={goal('paused')} session={session} />);
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  expect(goalCalls).toHaveBeenLastCalledWith('set', { status: 'active' });

  rerender(<GoalBar goal={goal('complete')} session={session} />);
  expect(screen.queryByRole('button', { name: '暂停' })).toBeNull();
  expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy();
});

it('keeps a verification only with the model it was made for', () => {
  const settings = {
    endpoint: 'https://api.example.com/v1',
    model: 'a',
    provider: 'openai',
    verification: { model: 'a', agent: true },
  } as ModelSource['settings'];
  const source: ModelSource = { id: 'p1', label: 'Example', settings, models: ['a', 'b'] };
  const onChoose = vi.fn();
  render(
    <ModelMenu
      verification={undefined}
      sources={[source]}
      listed={source}
      currentSource="p1"
      model="a"
      disabled={false}
      showEffort={false}
      effort={undefined}
      onBrowse={() => {}}
      onChoose={onChoose}
      onEffort={() => {}}
      onSettings={() => {}}
    />,
  );
  fireEvent.click(screen.getByText('a'));
  expect(onChoose).toHaveBeenLastCalledWith('p1', { ...settings, model: 'a' });
  fireEvent.click(screen.getByText('b'));
  expect(onChoose).toHaveBeenLastCalledWith('p1', {
    ...settings,
    model: 'b',
    verification: undefined,
  });
});

it('renders model configuration and thinking depth above the model list', () => {
  const settings = {
    endpoint: 'https://api.example.com/v1',
    model: 'a',
    provider: 'openai',
  } as ModelSource['settings'];
  const source: ModelSource = { id: 'p1', label: 'Official', settings, models: ['a', 'b'] };
  const other: ModelSource = { id: 'p2', label: 'ChatGPT', settings, models: ['c'] };
  render(
    <ModelMenu
      verification={undefined}
      sources={[source, other]}
      listed={source}
      currentSource="p1"
      model="a"
      disabled={false}
      showEffort
      effort="medium"
      onBrowse={() => {}}
      onChoose={() => {}}
      onEffort={() => {}}
      onSettings={() => {}}
    />,
  );
  const config = screen.getByRole('menuitem', { name: '配置其他模型' });
  const effort = screen.getByRole('radiogroup', { name: '思考深度' });
  const sourcesGroup = screen.getByRole('radiogroup', { name: '模型来源' });
  const firstModel = screen.getByRole('menuitemradio', { name: 'a' });
  expect(config.compareDocumentPosition(effort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    effort.compareDocumentPosition(sourcesGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    sourcesGroup.compareDocumentPosition(firstModel) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});
