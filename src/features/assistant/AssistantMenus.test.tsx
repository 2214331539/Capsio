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

it('renders Orca-style search, provider rail, pinned models, 5-level effort slider and Fast toggle', () => {
  const settingsA = {
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-5.2',
    provider: 'openai',
    serviceId: 'openai',
    modelMeta: { 'gpt-5.2': { name: 'GPT-5.2 · 2.0×', multiplier: '2.0×' } },
  } as ModelSource['settings'];
  const settingsB = {
    endpoint: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    provider: 'openai',
    serviceId: 'deepseek',
  } as ModelSource['settings'];
  const source: ModelSource = {
    id: 'p1',
    label: 'OpenAI',
    serviceId: 'openai',
    settings: settingsA,
    models: ['gpt-5.2', 'gpt-4.1'],
  };
  const other: ModelSource = {
    id: 'p2',
    label: 'DeepSeek',
    serviceId: 'deepseek',
    settings: settingsB,
    models: ['deepseek-chat'],
  };
  const onEffort = vi.fn();
  const onFast = vi.fn();
  const onTogglePin = vi.fn();
  const onChoose = vi.fn();
  render(
    <ModelMenu
      verification={undefined}
      sources={[source, other]}
      listed={source}
      currentSource="p1"
      model="gpt-5.2"
      disabled={false}
      showEffort
      effort="medium"
      fast={false}
      pinnedModels={['p1::gpt-4.1']}
      onBrowse={() => {}}
      onChoose={onChoose}
      onEffort={onEffort}
      onFast={onFast}
      onTogglePin={onTogglePin}
      onSettings={() => {}}
    />,
  );
  // Search sits above model list, and effort slider sits at bottom.
  const search = screen.getByRole('searchbox', { name: '搜索模型' });
  const sourcesGroup = screen.getByRole('radiogroup', { name: '模型来源' });
  const effort = screen.getByRole('radiogroup', { name: '思考深度' });
  const radios = screen.getAllByRole('menuitemradio');
  // Pinned model ('gpt-4.1') sorts ahead of unpinned 'gpt-5.2'.
  expect(radios[0].textContent).toContain('gpt-4.1');
  expect(radios[1].textContent).toContain('GPT-5.2');
  expect(radios[1].textContent).toContain('2.0×');
  expect(
    search.compareDocumentPosition(sourcesGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(radios[0].compareDocumentPosition(effort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // Cross-provider search finds models across all configured sources.
  fireEvent.change(search, { target: { value: 'deepseek' } });
  const match = screen.getByRole('menuitemradio', { name: /deepseek-chat/ });
  fireEvent.click(match);
  expect(onChoose).toHaveBeenLastCalledWith('p2', {
    ...settingsB,
    model: 'deepseek-chat',
    verification: undefined,
  });

  // 5-level stepped effort slider exposes xhigh & minimal, plus Fast toggle.
  fireEvent.click(screen.getByRole('radio', { name: '极高' }));
  expect(onEffort).toHaveBeenLastCalledWith('xhigh');
  fireEvent.click(screen.getByRole('button', { name: '极速模式' }));
  expect(onFast).toHaveBeenLastCalledWith(true);
});
