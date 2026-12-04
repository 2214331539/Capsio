import { t } from '../../i18n';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptyWorkspace, type Workspace } from '../../domain/workspace';
import type { WorkContext } from '../../domain/context';
import type { WorkspaceBackend } from '../../platform/desktop';
import type { ResearchBackend } from '../../platform/research';
import { createWorkspaceStore } from '../../stores/workspace';
import { clearToasts } from '../../components/feedback';
import { AssistantPanel } from './AssistantPanel';
import { getAgentRuntime } from './agent-runtime';
import type { AgentBackend, AgentEvent } from '../../platform/agent';
import type { CredentialSlot } from '../../platform/credentials';
import { asConversation, freezeContext, newConversation, requestMessages } from './model';
import { WorkspaceStoreProvider } from '../../stores/context';

afterEach(cleanup);

it('opens the same translation session without sending or overwriting another project draft', async () => {
  const data = emptyWorkspace();
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  });
  await store.getState().load();
  const backend = {} as ResearchBackend;
  render(
    <>
      <WorkspaceStoreProvider store={store}>
        <AssistantPanel backend={backend} scope="p1" context={context} />
      </WorkspaceStoreProvider>
      <WorkspaceStoreProvider store={store}>
        <AssistantPanel backend={backend} scope="p2" context={{ ...context, projectId: 'p2' }} />
      </WorkspaceStoreProvider>
    </>,
  );
  const [first, second] = screen.getAllByLabelText('向 AI 提问') as HTMLTextAreaElement[];
  fireEvent.change(first, { target: { value: 'Existing draft' } });
  fireEvent.change(second, { target: { value: 'Other project draft' } });
  await act(async () => {
    await store.getState().update((data) =>
      data.sessions.push({
        ...newConversation('p1'),
        id: 'translation-session',
        title: '翻译问答',
        translationContext: { source: 'Original', translation: 'Translated', explanation: '' },
        messages: [
          { id: 'question', role: 'user', text: 'Earlier question', createdAt: '' },
          { id: 'answer', role: 'assistant', text: 'Earlier answer', createdAt: '' },
        ],
      }),
    );
  });
  const accept = vi.fn();
  act(() =>
    window.dispatchEvent(
      new CustomEvent('capsio-assistant-open-session', {
        detail: { scope: 'p1', id: 'translation-session', draft: 'Follow-up draft', accept },
      }),
    ),
  );
  expect(accept).toHaveBeenCalledOnce();
  expect(first.value).toBe('Follow-up draft');
  expect(screen.getByText('Earlier answer')).toBeTruthy();
  expect(store.getState().data!.sessions).toHaveLength(1);
  expect(second.value).toBe('Other project draft');
});

it('offers the Capsio account when no model is chosen yet', async () => {
  const data = emptyWorkspace();
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  });
  await store.getState().load();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={{} as ResearchBackend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByRole('button', { name: '用 Capsio 账号开始' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '用自己的模型' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '总结这篇论文' })).toBeNull();
});

it('starts a paper-tools upgrade chat in the old literature root after navigating to code', async () => {
  const data = emptyWorkspace();
  data.projects.push({ id: 'p1', name: 'project', question: '', createdAt: '', space: 'personal' });
  data.settings.model.model = 'fixture';
  data.settings.model.verification = {
    model: 'fixture',
    checkedAt: 'old',
    chat: true,
    agent: false,
    agentError: 'HTTP 400',
  };
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const agent: AgentBackend = {
    status: vi.fn(),
    handshake: vi.fn(),
    domains: vi.fn(async () => []),
    context: vi.fn(async (request) => ({
      root: request.workspaceRoot ?? 'C:/papers',
      materials: [],
      warnings: [],
    })),
    startThread: vi.fn(async (projectId, domain, connection, options) => ({
      threadId: options.conversationId,
      conversationId: options.conversationId,
      projectId,
      domain,
      cwd: options.workspaceRoot ?? 'C:/papers',
      model: connection.model,
      modelProvider: 'capsio',
      instructionSources: [],
      paperTools: false,
    })),
    startTurn: vi.fn(async () => ({ turnId: 'turn1', status: 'completed', events: [] })),
    events: vi.fn(async () => []),
    respond: vi.fn(),
    interrupt: vi.fn(),
    release: vi.fn(),
  };
  const runtime = getAgentRuntime(store, agent);
  const props = { store, backend: {} as ResearchBackend, agent, scope: 'p1', context };
  const view = render(
    <WorkspaceStoreProvider store={props.store}>
      <AssistantPanel {...props} />
    </WorkspaceStoreProvider>,
  );
  const user = userEvent.setup();
  try {
    await user.type(screen.getByLabelText('向 AI 提问'), 'read paper');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('这个旧对话不能读论文，新建对话后可以读全文。');
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '新建会话' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    view.rerender(
      <WorkspaceStoreProvider store={props.store}>
        <AssistantPanel {...props} context={{ ...context, workspace: 'experiments' }} />
      </WorkspaceStoreProvider>,
    );
    await user.click(screen.getByRole('button', { name: '新建会话' }));
    await user.type(screen.getByLabelText('向 AI 提问'), 'read again');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(agent.startThread).toHaveBeenCalledTimes(2));
    expect(vi.mocked(agent.startThread).mock.calls[1]).toEqual([
      'p1',
      'literature',
      expect.anything(),
      expect.objectContaining({ workspaceRoot: 'C:/papers' }),
    ]);
  } finally {
    await act(async () => runtime.dispose());
  }
});
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});
const context: WorkContext = {
  projectId: 'p1',
  workspace: 'literature',
  resourceId: 'paper1',
  title: '论文一',
  selection: '独立的原始结论',
};

it('captures a bounded context snapshot and keeps historical materials attached to their own messages', () => {
  const source = { ...context, text: 'a'.repeat(15000) };
  const snapshot = freezeContext(source);
  source.title = '另一篇文章';
  source.selection = '被替换的材料';
  expect(snapshot.title).toBe('论文一');
  expect(snapshot.text).toHaveLength(12000);
  const conversation = newConversation('p1');
  conversation.messages.push({
    id: 'm',
    role: 'user',
    text: '解释',
    context: snapshot,
    createdAt: '',
  });
  expect(requestMessages(conversation)[1].content).toContain('独立的原始结论');
  expect(requestMessages(conversation)[1].content).not.toContain('被替换的材料');
});

it('preserves sent context after navigation and copies either message without hidden context or creating notes', async () => {
  const data = emptyWorkspace();
  data.settings.model = { endpoint: 'http://localhost:11434', model: 'test-model' };
  data.sessions.push({
    id: 'other',
    project: 'p2',
    title: '项目二对话',
    context: [],
    messages: [],
    updatedAt: '',
  });
  const persistence: WorkspaceBackend = {
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const store = createWorkspaceStore(persistence);
  await store.getState().load();
  let answer!: (value: string) => void;
  const askAI = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        answer = resolve;
      }),
  );
  const backend = { askAI } as unknown as ResearchBackend;
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, 'writeText');
  const view = render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  expect(screen.queryByText('项目二对话')).toBeNull();
  await user.type(screen.getByLabelText('向 AI 提问'), '这个结论是什么？');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledTimes(1));
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={backend}
        scope="p1"
        context={{ ...context, title: '论文二', resourceId: 'paper2', selection: '不同结论' }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(askAI.mock.calls[0]?.length).toBe(1);
  await act(async () => answer('这是基于原文的分析。'));
  await screen.findByText('这是基于原文的分析。');
  const messages = within(screen.getByRole('log', { name: '对话消息' }));
  expect(messages.queryByText('你')).toBeNull();
  expect(messages.queryByText('AI 助手')).toBeNull();
  expect(messages.queryByRole('button', { name: '保存为笔记' })).toBeNull();
  for (const [role, text] of [
    ['用户消息', '这个结论是什么？'],
    ['助手消息', '这是基于原文的分析。'],
  ]) {
    await user.click(
      within(messages.getByRole('article', { name: role })).getByRole('button', {
        name: '复制消息',
      }),
    );
    expect(copy).toHaveBeenLastCalledWith(text);
  }
  expect(store.getState().data?.records).toHaveLength(0);
  const stored = store.getState().data!.sessions.find((item) => item.project === 'p1');
  expect(stored?.context).toEqual([expect.objectContaining({ title: '论文一' })]);
});

it('preserves a new draft typed while the previous question is being saved', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'test-model';
  let completeSave!: () => void;
  const save = vi.fn(async (value: Workspace) => value);
  save.mockImplementationOnce(
    (value) =>
      new Promise((resolve) => {
        completeSave = () => resolve(value);
      }),
  );
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const askAI = vi.fn(async () => 'Saved answer');
  const backend = { askAI } as unknown as ResearchBackend;
  const user = userEvent.setup();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  const input = screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement;
  await user.type(input, 'First question');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(completeSave).toBeTypeOf('function'));
  expect(input.value).toBe('');
  expect(input.disabled).toBe(false);
  await user.type(input, 'Next question');
  await act(async () => completeSave());
  await screen.findByText('Saved answer');
  expect(input.value).toBe('Next question');
  expect(askAI).toHaveBeenCalledTimes(1);
});

it('reports service failures explicitly and keeps the saved question available for retry', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'test-model';
  const persistence: WorkspaceBackend = {
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const store = createWorkspaceStore(persistence);
  await store.getState().load();
  const backend = {
    askAI: vi.fn(async () => {
      throw new Error('模型服务连接失败');
    }),
  } as unknown as ResearchBackend;
  const user = userEvent.setup();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  await user.type(screen.getByLabelText('向 AI 提问'), '解释一下');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('模型服务连接失败');
  expect(screen.getByRole('button', { name: '重试本次请求' })).toBeTruthy();
  expect(store.getState().data!.sessions[0].messages).toHaveLength(1);
  expect(screen.queryByText('这是基于原文的分析。')).toBeNull();
});

/** Permission controls belong to the agent; quick chat hides them. */
const agentStub = (): AgentBackend => ({
  status: vi.fn(),
  handshake: vi.fn(),
  domains: vi.fn(async () => []),
  context: vi.fn(async () => ({ root: 'C:/papers', materials: [], warnings: [] })),
  startThread: vi.fn(),
  startTurn: vi.fn(),
  events: vi.fn(async () => []),
  respond: vi.fn(),
  interrupt: vi.fn(),
  release: vi.fn(),
});

async function actionHarness(model = 'test-model', withAgent = false) {
  const data = emptyWorkspace();
  data.settings.model.model = model;
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value) => value,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  });
  await store.getState().load();
  const askAI = vi.fn(async () => '回答');
  const listModels = vi.fn(async () =>
    ['other-model', 'test-chat', 'test-model'].map((id) => ({ id, name: id })),
  );
  const testModel = vi.fn(async () => {});
  const backend = { askAI, listModels, testModel } as unknown as ResearchBackend;
  const view = render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={backend}
        scope="p1"
        context={context}
        {...(withAgent ? { agent: agentStub() } : {})}
      />
    </WorkspaceStoreProvider>,
  );
  return { store, backend, askAI, listModels, testModel, view, user: userEvent.setup() };
}

it('persists permissions per chat, opens the same selector via slash, and remembers the last chosen default for new chats', async () => {
  const { store, backend, user, view, askAI } = await actionHarness('test-model', true);
  const input = screen.getByLabelText('向 AI 提问');
  await user.type(input, '/permission');
  await user.keyboard('{Enter}');
  await user.click(screen.getByRole('menuitemradio', { name: /^完全访问/ }));
  await waitFor(() => expect(store.getState().data?.sessions[0]?.agentPermission).toBe('full'));
  expect(store.getState().data?.settings.defaultAgentPermission).toBe('full');
  expect(screen.getByRole('button', { name: '执行权限' }).textContent).toContain('完全访问');
  expect(askAI).not.toHaveBeenCalled();
  const first = store.getState().data!.sessions[0];
  await user.click(screen.getByRole('button', { name: '新建 AI 对话' }));
  expect(screen.getByRole('button', { name: '执行权限' }).textContent).toContain('完全访问');
  await user.click(screen.getByRole('button', { name: '执行权限' }));
  await user.click(screen.getByRole('menuitemradio', { name: /^询问/ }));
  await waitFor(() => expect(store.getState().data?.settings.defaultAgentPermission).toBe('ask'));
  expect(screen.getByRole('button', { name: '执行权限' }).textContent).toContain('询问');
  await user.click(screen.getByRole('button', { name: '当前 AI 对话' }));
  const history = screen.getByRole('menu', { name: '历史对话' });
  const historyItems = within(history).getAllByRole('menuitemradio');
  expect(historyItems).toHaveLength(2);
  // History is newest-first: index 0 is the second chat ('ask'), index 1 is the first chat ('full').
  await user.click(historyItems[1]);
  expect(screen.getByRole('button', { name: '执行权限' }).textContent).toContain('完全访问');
  view.unmount();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} agent={agentStub()} />
    </WorkspaceStoreProvider>,
  );
  expect(
    store.getState().data?.sessions.find((chat) => chat.id === first.id)?.agentPermission,
  ).toBe('full');
});

it('keeps ask permission when saving full access fails', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'test-model';
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'fixture', legacyAvailable: false }),
    save: async () => {
      throw new Error('disk full');
    },
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={{} as ResearchBackend}
        scope="p1"
        context={context}
        agent={agentStub()}
      />
    </WorkspaceStoreProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '执行权限' }));
  await user.click(screen.getByRole('menuitemradio', { name: /^完全访问/ }));
  await screen.findByText('disk full');
  expect(screen.getByRole('button', { name: '执行权限' }).textContent).toContain('询问');
  expect(store.getState().data?.sessions).toHaveLength(0);
});

it('context actions prepare and focus a question without sending or overwriting a draft', async () => {
  const { store, askAI, user } = await actionHarness();
  const composer = screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement;
  expect(screen.queryByRole('button', { name: t('Explain') })).toBeNull();
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '查看当前材料' }));
  await user.click(screen.getByRole('button', { name: t('Explain') }));
  expect(composer.value).toBe('请解释当前材料中的关键概念与结论。');
  await waitFor(() => expect(document.activeElement).toBe(composer));
  expect(askAI).not.toHaveBeenCalled();
  expect(store.getState().data?.sessions).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '查看当前材料' }));
  const summarize = screen.getByRole('button', {
    name: t('Summarize'),
  }) as HTMLButtonElement;
  expect(summarize.disabled).toBe(true);
  await user.click(summarize);
  expect(composer.value).toBe('请解释当前材料中的关键概念与结论。');
  await user.click(screen.getByRole('button', { name: '关闭弹窗' }));
  await user.clear(composer);
  await user.type(composer, '请保留我的问题');
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '查看当前材料' }));
  await user.click(screen.getByRole('button', { name: t('Explain') }));
  expect(composer.value).toBe('请保留我的问题');
  expect(askAI).not.toHaveBeenCalled();
});

it('context actions require attached material and match the current workspace', async () => {
  const { store, backend, askAI, view, user } = await actionHarness();
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '查看当前材料' }));
  const disabled = (name: string) =>
    (screen.getByRole('button', { name }) as HTMLButtonElement).disabled;
  expect(disabled(t('Explain'))).toBe(false);
  expect(disabled(t('Improve writing'))).toBe(true);
  expect(disabled(t('Analyze experiment'))).toBe(true);
  await user.click(screen.getByLabelText('发送时附带当前材料'));
  expect(disabled(t('Explain'))).toBe(true);
  await user.click(screen.getByLabelText('发送时附带当前材料'));
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={backend}
        scope="p1"
        context={{ ...context, workspace: 'writing', text: '论文草稿', selection: undefined }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(disabled(t('Improve writing'))).toBe(false);
  expect(disabled(t('Analyze experiment'))).toBe(true);
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={backend}
        scope="p1"
        context={{ ...context, workspace: 'experiments', text: '运行结果', selection: undefined }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(disabled(t('Improve writing'))).toBe(true);
  expect(disabled(t('Analyze experiment'))).toBe(false);
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={backend}
        scope="p1"
        context={{ ...context, workspace: 'experiments', selection: undefined }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(disabled(t('Explain'))).toBe(true);
  expect(disabled(t('Summarize'))).toBe(true);
  expect(disabled(t('Analyze experiment'))).toBe(true);
  expect(askAI).not.toHaveBeenCalled();
});
it('supports chat keyboard shortcuts without submitting Chinese IME composition', async () => {
  const { askAI, user } = await actionHarness();
  const input = screen.getByLabelText('向 AI 提问');
  await user.type(input, '第一行');
  await user.keyboard('{Shift>}{Enter}{/Shift}');
  await user.type(input, '第二行');
  expect((input as HTMLTextAreaElement).value).toBe('第一行\n第二行');
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(askAI).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(askAI).toHaveBeenCalledTimes(1));
  await screen.findByText('回答');
});
it('switches configured models from the capsule and cancels unsaved configuration without losing a chat draft', async () => {
  const { store, user } = await actionHarness();
  const input = screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement;
  await user.type(input, '保留草稿');
  await user.click(screen.getByRole('button', { name: '选择模型' }));
  await user.click(screen.getByRole('menuitem', { name: '配置其他模型' }));
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '选择模型' }), 'other-model');
  await user.click(screen.getByRole('button', { name: '关闭弹窗' }));
  expect(screen.getByRole('button', { name: '选择模型' }).textContent).toMatch(/test-model$/);
  await user.click(screen.getByRole('button', { name: '选择模型' }));
  await user.click(screen.getByRole('menuitem', { name: '配置其他模型' }));
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '选择模型' }), 'other-model');
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(input.value).toBe('保留草稿');
  await user.click(screen.getByRole('button', { name: '选择模型' }));
  await user.click(
    within(screen.getByRole('menu', { name: '选择模型' })).getByRole('menuitemradio', {
      name: 'test-model',
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '选择模型' }).textContent).toMatch(/test-model$/),
  );
  expect(store.getState().data?.settings.model.model).toBe('other-model');
  expect(store.getState().data?.settings.model.recentModels).toEqual(['other-model', 'test-model']);
  expect(input.value).toBe('保留草稿');
});

it('binds model choices to each chat and preserves them after remount without changing the default', async () => {
  const { store, backend, user, view } = await actionHarness();
  const a = { ...newConversation('p1'), title: 'Conversation A' };
  const b = { ...newConversation('p1'), title: 'Conversation B' };
  const profile = {
    id: 'service-b',
    name: 'Service B',
    provider: 'ollama' as const,
    endpoint: 'http://localhost:11500',
    model: 'second-model',
  };
  await act(async () => {
    await store.getState().update((data) => {
      data.sessions.push(a, b);
      data.settings.modelProfiles = [profile];
    });
  });
  async function select(title: string) {
    await user.click(screen.getByRole('button', { name: '当前 AI 对话' }));
    await user.click(screen.getByRole('menuitemradio', { name: title }));
  }
  await select('Conversation A');
  await user.click(screen.getByRole('button', { name: '选择模型' }));
  // Picking a source lists its models, and only those; the menu stays open.
  const menu = screen.getByRole('menu', { name: '选择模型' });
  await user.click(within(menu).getByRole('radio', { name: 'Service B' }));
  expect(within(menu).queryByRole('menuitemradio', { name: 'test-model' })).toBeNull();
  await user.click(within(menu).getByRole('menuitemradio', { name: 'second-model' }));
  await waitFor(() =>
    expect(
      store.getState().data?.sessions.find((chat) => chat.id === a.id)?.modelSelection,
    ).toEqual(expect.objectContaining({ profileId: 'service-b' })),
  );
  await select('Conversation B');
  expect(screen.getByRole('button', { name: '选择模型' }).textContent).toMatch(/test-model$/);
  await select('Conversation A');
  expect(screen.getByRole('button', { name: '选择模型' }).textContent).toBe(
    'Service B · second-model',
  );
  expect(store.getState().data?.settings.model.model).toBe('test-model');
  await user.type(screen.getByLabelText('向 AI 提问'), 'Save my selection');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('回答');
  view.unmount();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByRole('button', { name: '选择模型' }).textContent).toBe(
    'Service B · second-model',
  );
});

it('keeps the composer editable and allows another ordinary chat while streaming', async () => {
  const { store, user, view } = await actionHarness();
  const calls: {
    delta(text: string): void;
    resolve(value: { text: string; interrupted: boolean }): void;
  }[] = [];
  const backend = {
    streamAI: vi.fn((_request, delta) => {
      let resolve!: (value: { text: string; interrupted: boolean }) => void;
      const result = new Promise<{ text: string; interrupted: boolean }>((done) => {
        resolve = done;
      });
      calls.push({ delta, resolve });
      return {
        result,
        cancel: async () => {
          resolve({ text: '部分回答', interrupted: true });
        },
      };
    }),
  } as unknown as ResearchBackend;
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  await user.type(screen.getByLabelText('向 AI 提问'), 'Question A');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => {
    calls[0].delta('部分回答');
  });
  await screen.findByText('部分回答');
  await user.type(screen.getByLabelText('向 AI 提问'), 'Next draft A');
  await user.click(screen.getByRole('button', { name: '新建 AI 对话' }));
  await user.type(screen.getByLabelText('向 AI 提问'), 'Question B');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(calls).toHaveLength(2));
  await user.click(screen.getByRole('button', { name: /^Question A.*运行中/ }));
  expect((screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement).value).toBe('Next draft A');
  await user.click(screen.getByRole('button', { name: '中止任务' }));
  await waitFor(() =>
    expect(
      store.getState().data?.sessions.find((chat) => chat.title === 'Question A')?.chatRun,
    ).toEqual(expect.objectContaining({ status: 'interrupted' })),
  );
  await act(async () => {
    calls[1].resolve({ text: 'Answer B', interrupted: false });
  });
  await waitFor(() => expect(Object.keys(store.getState().agentTasks)).toHaveLength(0));
});

it('allows Stop to be retried after a cancellation failure without losing the next draft', async () => {
  const { store, user, view } = await actionHarness();
  let finish!: (value: { text: string; interrupted: boolean }) => void;
  const cancel = vi.fn(async () => {
    finish({ text: '已保留的回答', interrupted: true });
  });
  cancel.mockRejectedValueOnce(new Error('cancel IPC failed'));
  const backend = {
    streamAI: vi.fn((_request, delta) => {
      delta('已保留的回答');
      return {
        result: new Promise<{ text: string; interrupted: boolean }>((resolve) => {
          finish = resolve;
        }),
        cancel,
      };
    }),
  } as unknown as ResearchBackend;
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  await user.type(screen.getByLabelText('向 AI 提问'), 'Question');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('已保留的回答');
  await user.type(screen.getByLabelText('向 AI 提问'), 'Keep my next draft');
  await user.click(screen.getByRole('button', { name: '中止任务' }));
  await screen.findByText('中止任务失败，请重试。');
  expect((screen.getByRole('button', { name: '中止任务' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  await user.click(screen.getByRole('button', { name: '中止任务' }));
  await screen.findByRole('button', { name: '发送' });
  expect(cancel).toHaveBeenCalledTimes(2);
  expect((screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement).value).toBe(
    'Keep my next draft',
  );
  expect(screen.queryByText('中止任务失败，请重试。')).toBeNull();
  expect(screen.queryByRole('button', { name: '重试本次请求' })).toBeNull();
  expect(store.getState().data?.sessions[0].chatRun).toMatchObject({
    status: 'interrupted',
    error: null,
  });
});

it('records failed Agent verification without claiming the service is chat-only', async () => {
  const { store, backend, user } = await actionHarness();
  backend.verifyModel = vi.fn(async () => ({
    chat: true,
    agent: false,
    agentError: 'Responses unsupported',
  }));
  await user.click(screen.getByRole('button', { name: '选择模型' }));
  await user.click(screen.getByRole('menuitem', { name: '配置其他模型' }));
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(store.getState().data?.settings.modelProfiles?.[0].verification).toEqual(
    expect.objectContaining({ chat: true, agent: false }),
  );
  await user.click(screen.getByRole('button', { name: '选择模型' }));
  expect(
    screen
      .getAllByRole('status')
      .some((status) => status.textContent?.includes('Agent 连接验证未通过')),
  ).toBe(true);
});

it('reverifies a failed connection without changing chat roots, models or histories', async () => {
  const { store, backend, user, view } = await actionHarness();
  view.unmount();
  const settings = {
    ...store.getState().data!.settings.model,
    provider: 'ollama' as const,
    verification: {
      model: 'test-model',
      checkedAt: 'old',
      chat: true,
      agent: false,
      agentError: 'HTTP 400',
    },
  };
  const different = { ...settings, model: 'another-model' };
  await store.getState().update((data) => {
    data.settings.model = settings;
    data.settings.modelProfiles = [{ ...settings, id: 'legacy', name: 'Local' }];
    data.sessions = [settings, different].map((value, i) => ({
      ...newConversation('p1'),
      id: `old-${i}`,
      updatedAt: i ? '2026-01-01' : '2026-10-22',
      agentCwd: 'C:/papers',
      modelSelection: { profileId: 'legacy', settings: value },
    }));
  });
  backend.verifyModel = vi.fn(async () => ({ chat: true, agent: true }));
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  await user.click(screen.getByRole('button', { name: '重新验证' }));
  await waitFor(() => expect(store.getState().data?.settings.model.verification?.agent).toBe(true));
  const chats = store.getState().data!.sessions as ReturnType<typeof newConversation>[];
  expect(chats[0].modelSelection?.settings.verification?.agent).toBe(true);
  expect(chats[0].agentCwd).toBe('C:/papers');
  expect(chats[0].messages).toEqual([]);
  expect(chats[1].modelSelection?.settings.model).toBe('another-model');
  expect(chats[1].modelSelection?.settings.verification?.agent).toBe(false);
  expect(screen.queryByRole('button', { name: '重新验证' })).toBeNull();
});

it('can verify a manually supplied model without requiring a model-list endpoint', async () => {
  const { user, backend, listModels, store } = await actionHarness('');
  backend.verifyModel = vi.fn(async () => ({ chat: false, agent: true }));
  await user.type(screen.getByLabelText('向 AI 提问'), 'draft');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await user.click(screen.getByLabelText('手动填写模型 ID'));
  await user.type(screen.getByLabelText('模型 ID'), ' responses-only-model ');
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(listModels).not.toHaveBeenCalled();
  expect(backend.verifyModel).toHaveBeenCalledWith(
    expect.objectContaining({ model: 'responses-only-model' }),
  );
  expect(store.getState().data?.settings.modelProfiles?.[0].verification?.agent).toBe(true);
  expect((screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement).value).toBe('draft');
});

it('renames and deletes a saved conversation inline from its context menu and header', async () => {
  const { store, user, askAI } = await actionHarness();
  const composer = screen.getByLabelText('向 AI 提问');
  await user.type(composer, '需要重命名的问题');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  await screen.findByText('回答');

  await user.click(screen.getByRole('button', { name: '当前 AI 对话' }));
  const historyItem = screen.getByRole('menuitemradio', { name: '需要重命名的问题' });
  historyItem.focus();
  await user.keyboard('{Shift>}{F10}{/Shift}');
  await user.click(screen.getByRole('menuitem', { name: '重命名对话' }));
  // Renaming happens inline inside the history list without popping up a modal dialog.
  expect(screen.queryByRole('dialog', { name: '重命名对话' })).toBeNull();
  const renameInput = await screen.findByRole('textbox', { name: '重命名对话' });
  expect((renameInput as HTMLInputElement).value).toBe('需要重命名的问题');
  await user.clear(renameInput);
  await user.type(renameInput, '已重命名的会话');
  fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: true });
  expect(store.getState().data?.sessions[0]?.title).toBe('需要重命名的问题');
  await user.keyboard('{Enter}');
  await waitFor(() => expect(store.getState().data?.sessions[0]?.title).toBe('已重命名的会话'));

  // Double-clicking the header title edits in place too; Escape cancels without saving.
  const headerButton = screen.getByRole('button', { name: '当前 AI 对话' });
  await user.dblClick(headerButton);
  expect(screen.queryByRole('dialog', { name: '重命名对话' })).toBeNull();
  const headerInput = await screen.findByRole('textbox', { name: '重命名对话' });
  await user.clear(headerInput);
  await user.type(headerInput, '放弃的标题');
  await user.keyboard('{Escape}');
  expect(store.getState().data?.sessions[0]?.title).toBe('已重命名的会话');

  await user.dblClick(screen.getByRole('button', { name: '当前 AI 对话' }));
  const secondInput = await screen.findByRole('textbox', { name: '重命名对话' });
  await user.clear(secondInput);
  await user.type(secondInput, '双击改名后的会话{Enter}');
  await waitFor(() => expect(store.getState().data?.sessions[0]?.title).toBe('双击改名后的会话'));

  await user.click(screen.getByRole('button', { name: '当前 AI 对话' }));
  const renamedItem = screen.getByRole('menuitemradio', { name: '双击改名后的会话' });
  fireEvent.contextMenu(renamedItem);
  await user.click(screen.getByRole('menuitem', { name: '删除对话' }));
  // A conversation can be put back, so it goes at once and offers to undo instead of asking.
  expect(screen.queryByRole('dialog', { name: '确认操作' })).toBeNull();
  await waitFor(() => expect(store.getState().data?.sessions).toHaveLength(0));
  expect(screen.queryByText('需要重命名的问题')).toBeNull();
  await screen.findByText('已删除对话“双击改名后的会话”');
  await user.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(() => expect(store.getState().data?.sessions).toHaveLength(1));
  expect(store.getState().data?.sessions[0]?.title).toBe('双击改名后的会话');
  clearToasts();
});

it('opens provider settings for an unconfigured chat and preserves the question through cancel and save', async () => {
  const { store, user, askAI } = await actionHarness('');
  const composer = screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement;
  await user.type(composer, '保留这个问题');
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog', { name: '模型设置' });
  const settingsNavigation = within(screen.getByRole('navigation', { name: '模型设置导航' }));
  expect(settingsNavigation.getAllByRole('button')).toHaveLength(2);
  expect(settingsNavigation.getByRole('button', { name: '模型配置' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('textbox', { name: '模型名称' })).toBeNull();
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'openai');
  expect(screen.getByRole('dialog', { name: '模型设置' })).toBe(dialog);
  expect((screen.getByLabelText('服务地址') as HTMLInputElement).value).toBe(
    'https://api.openai.com/v1',
  );
  await user.type(screen.getByLabelText('API 密钥'), 'test-only-secret');
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(composer.value).toBe('保留这个问题');
  expect(store.getState().data?.settings.model.model).toBe('');
  expect(askAI).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '发送' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'openai');
  expect((screen.getByLabelText('API 密钥') as HTMLInputElement).value).toBe('');
  await user.type(screen.getByLabelText('API 密钥'), 'test-only-secret');
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '选择模型' }), 'test-chat');
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(composer.value).toBe('保留这个问题');
  expect(askAI).not.toHaveBeenCalled();
  expect(store.getState().data?.settings.model.model).toBe('test-chat');
  expect(JSON.stringify(store.getState().data)).not.toContain('test-only-secret');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  expect(askAI.mock.calls[0]).toEqual([
    expect.objectContaining({ provider: 'openai', model: 'test-chat', apiKey: 'test-only-secret' }),
  ]);
});

it('requires a successful chat probe before saving a public model catalog, retaining the key and draft on failure', async () => {
  const { user, store, testModel, listModels, askAI } = await actionHarness('');
  testModel.mockRejectedValueOnce(new Error('测试密钥 denied-test-secret 无权访问'));
  await user.type(screen.getByLabelText('向 AI 提问'), '不要发送我的研究材料');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'openrouter');
  const save = () => screen.getByRole('button', { name: '保存模型配置' }) as HTMLButtonElement;
  expect(save().disabled).toBe(true);
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  expect(listModels).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText('API 密钥'), 'denied-test-secret');
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.click(save());
  expect((await screen.findByRole('alert')).textContent).toContain('[已隐藏密钥]');
  expect(screen.getByRole('alert').textContent).not.toContain('denied-test-secret');
  expect(store.getState().data?.settings.model.model).toBe('');
  expect((screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement).value).toBe(
    '不要发送我的研究材料',
  );
  expect(askAI).not.toHaveBeenCalled();
  expect(testModel.mock.calls[0]).toEqual([
    expect.objectContaining({ model: 'other-model', apiKey: 'denied-test-secret' }),
  ]);
  await user.click(save());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(store.getState().data?.settings.model.modelCatalog).toEqual([
    'other-model',
    'test-chat',
    'test-model',
  ]);
});

it('ignores stale model discovery after changing providers and invalidates results when credentials change', async () => {
  const { user, listModels } = await actionHarness('');
  let finish!: (value: { id: string; name: string }[]) => void;
  listModels.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await user.type(screen.getByLabelText('向 AI 提问'), '问题');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'deepseek');
  await act(async () => finish([{ id: 'stale-model', name: 'Stale model' }]));
  expect(screen.queryByRole('option', { name: 'Stale model' })).toBeNull();
  expect((screen.getByLabelText('服务地址') as HTMLInputElement).value).toBe(
    'https://api.deepseek.com/v1',
  );
  await user.type(screen.getByLabelText('API 密钥'), 'test-key');
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  const save = () => screen.getByRole('button', { name: '保存模型配置' }) as HTMLButtonElement;
  expect(save().disabled).toBe(false);
  await user.type(screen.getByLabelText('API 密钥'), 'changed');
  expect(save().disabled).toBe(true);
  expect(screen.queryByRole('option', { name: 'other-model' })).toBeNull();
});

it('supports custom provider protocols and returns no invented models for an empty catalog', async () => {
  const { user, listModels } = await actionHarness('');
  listModels.mockResolvedValueOnce([]);
  await user.type(screen.getByLabelText('向 AI 提问'), '问题');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'custom');
  await user.selectOptions(screen.getByRole('combobox', { name: '接口协议' }), 'gemini');
  await user.type(screen.getByLabelText('服务地址'), 'https://example.com/gateway/v1beta');
  await user.type(screen.getByLabelText('API 密钥'), 'test-only-key');
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  expect((await screen.findByRole('alert')).textContent).toBe('服务未返回可选的聊天模型。');
  expect(listModels).toHaveBeenCalledWith({
    endpoint: 'https://example.com/gateway/v1beta',
    apiKey: 'test-only-key',
    provider: 'gemini',
  });
  expect((screen.getByRole('button', { name: '保存模型配置' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it('routes a workspace prompt through the harness without a mode toggle', async () => {
  const data = emptyWorkspace();
  data.projects.push({
    id: 'p1',
    name: '项目一',
    question: '',
    createdAt: new Date().toISOString(),
    space: 'personal',
  });
  data.settings.model.model = 'test-model';
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();

  const startThread = vi.fn(async () => ({ threadId: 't1', sandbox: 'readOnly' }));
  const startTurn = vi.fn(async () => ({ turnId: 'turn-1', status: 'completed', events: [] }));
  const setupSandbox = vi.fn(async () => ({ started: true, status: 'setupStarted' }));
  const agent = {
    status: vi.fn(),
    handshake: vi.fn(),
    domains: vi.fn(),
    startThread,
    setupSandbox,
    startTurn,
    events: vi.fn(async () => []),
    respond: vi.fn(),
  } as never;
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={{} as ResearchBackend} agent={agent} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  expect(screen.queryByRole('button', { name: '切换到 Agent 模式' })).toBeNull();
  expect(screen.getByText('提问，或描述要完成的任务')).toBeTruthy();
  // A way to begin on this page goes into the composer for editing, not straight out.
  await userEvent.setup().click(screen.getByRole('button', { name: '比较两篇论文的方法' }));
  expect((screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement).value).toBe(
    '比较两篇论文的方法',
  );
  await userEvent.setup().clear(screen.getByLabelText('向 AI 提问'));
  await userEvent.setup().type(screen.getByLabelText('向 AI 提问'), '读取当前项目');
  await userEvent.setup().click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(startThread).toHaveBeenCalledOnce());
  expect(startTurn).toHaveBeenCalledOnce();
  const setup = await screen.findByRole('button', { name: '配置 Windows 沙箱' });
  await userEvent.setup().click(setup);
  await waitFor(() => expect(setupSandbox).toHaveBeenCalledOnce());
  await userEvent.setup().click(screen.getByRole('button', { name: '新建 AI 对话' }));
  expect(screen.queryByText('读取当前项目')).toBeNull();
  await userEvent.setup().click(screen.getByRole('button', { name: '当前 AI 对话' }));
  expect(screen.getByRole('menuitemradio', { name: '读取当前项目' })).toBeTruthy();
});

async function keyHarness(load: (slot: CredentialSlot) => Promise<string | null>) {
  const data = emptyWorkspace();
  data.settings.model = {
    endpoint: 'https://api.example.com/v1',
    model: 'test-model',
    provider: 'openai',
  };
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const askAI = vi.fn(async () => '回答');
  const listModels = vi.fn(async () => [{ id: 'test-chat', name: 'test-chat' }]);
  const credentials = {
    save: vi.fn(async () => undefined),
    load: vi.fn(load),
    clear: vi.fn(async () => undefined),
  };
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={
          {
            askAI,
            listModels,
            testModel: vi.fn(async () => undefined),
          } as unknown as ResearchBackend
        }
        scope="p1"
        context={context}
        credentials={credentials}
      />
    </WorkspaceStoreProvider>,
  );
  return { store, askAI, listModels, credentials, user: userEvent.setup() };
}

it('recalls the key filed for this endpoint instead of asking for it again', async () => {
  const { askAI, credentials, user } = await keyHarness(async () => 'stored-secret');
  await waitFor(() =>
    expect(credentials.load).toHaveBeenCalledWith({
      provider: 'openai',
      endpoint: 'https://api.example.com/v1',
    }),
  );
  await user.type(screen.getByLabelText('向 AI 提问'), '解释这个结论');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  expect(askAI.mock.calls[0]).toEqual([
    expect.objectContaining({ provider: 'openai', model: 'test-model', apiKey: 'stored-secret' }),
  ]);
  // The settings dialog must show the recalled key rather than an empty field.
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '模型设置' }));
  expect((screen.getByLabelText('API 密钥') as HTMLInputElement).value).toBe('stored-secret');
  expect(screen.getByText('已读取本机保存的密钥。')).toBeTruthy();
});

it('files a saved key against its own endpoint so another service cannot pick it up', async () => {
  const { credentials, listModels, user } = await keyHarness(async () => null);
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '模型设置' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'deepseek');
  await user.type(screen.getByLabelText('API 密钥'), 'deepseek-key');
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await waitFor(() => expect(listModels).toHaveBeenCalledOnce());
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  // The slot is the protocol plus the endpoint, so the DeepSeek key can never be
  // offered on the OpenAI endpoint the panel started with.
  expect(credentials.save).toHaveBeenCalledWith(
    { provider: 'openai', endpoint: 'https://api.deepseek.com/v1' },
    'deepseek-key',
  );
  expect(credentials.save).not.toHaveBeenCalledWith(
    expect.objectContaining({ endpoint: 'https://api.example.com/v1' }),
    'deepseek-key',
  );
});

it('never sends the previous endpoint key while a new conversation key is loading', async () => {
  let resolveKey!: (key: string) => void;
  const secondKey = new Promise<string>((resolve) => {
    resolveKey = resolve;
  });
  const { store, askAI, credentials, user } = await keyHarness(async ({ endpoint }) =>
    endpoint === 'https://api.example.com/v1' ? 'first-secret' : secondKey,
  );
  await user.type(screen.getByLabelText('向 AI 提问'), '会话一');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  await act(async () => {
    await store.getState().update((workspace) => {
      workspace.sessions.push({
        id: 'second-endpoint-chat',
        project: 'p1',
        title: '另一个服务',
        messages: [],
        context: [],
        updatedAt: '',
        modelSelection: {
          profileId: 'second',
          settings: {
            provider: 'openai',
            endpoint: 'https://second.example/v1',
            model: 'second-model',
          },
        },
      });
    });
  });
  await user.click(screen.getByRole('button', { name: '当前 AI 对话' }));
  await user.click(screen.getByRole('menuitemradio', { name: '另一个服务' }));
  await waitFor(() =>
    expect(credentials.load).toHaveBeenCalledWith({
      provider: 'openai',
      endpoint: 'https://second.example/v1',
    }),
  );
  await user.type(screen.getByLabelText('向 AI 提问'), '第二个问题');
  expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(screen.getByLabelText('向 AI 提问'), { key: 'Enter' });
  expect(askAI).toHaveBeenCalledOnce();
  await act(async () => resolveKey('second-secret'));
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledTimes(2));
  expect(askAI.mock.calls[1]).toEqual([
    expect.objectContaining({ endpoint: 'https://second.example/v1', apiKey: 'second-secret' }),
  ]);
});

it('shows a credential read failure instead of pretending the machine has no saved key', async () => {
  await keyHarness(async () => {
    throw new Error('凭据文件无法读取');
  });
  expect(await screen.findByText('凭据文件无法读取')).toBeTruthy();
});

it('keeps a manually entered key when an earlier provider read finishes late', async () => {
  let resolveKey!: (key: string) => void;
  const pending = new Promise<string>((resolve) => {
    resolveKey = resolve;
  });
  const { user } = await keyHarness(async ({ endpoint }) =>
    endpoint === 'https://api.example.com/v1' ? 'first-secret' : pending,
  );
  await user.click(screen.getByRole('button', { name: '对话选项' }));
  await user.click(screen.getByRole('menuitem', { name: '模型设置' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '模型提供方' }), 'deepseek');
  await user.type(screen.getByLabelText('API 密钥'), 'manually-entered-key');
  await act(async () => resolveKey('stale-provider-key'));
  expect((screen.getByLabelText('API 密钥') as HTMLInputElement).value).toBe(
    'manually-entered-key',
  );
});

it('accepts pasted and dropped images without attachment buttons and sends their previews', async () => {
  const { askAI, user } = await actionHarness();
  const input = screen.getByLabelText('向 AI 提问');
  expect(screen.queryByRole('button', { name: '添加图片' })).toBeNull();
  expect(screen.queryByRole('button', { name: '查看当前材料' })).toBeNull();
  const image = new File(['image-data'], 'pasted.png', { type: 'image/png' });
  const plainPaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(plainPaste, 'clipboardData', { value: { files: [] } });
  fireEvent(input, plainPaste);
  expect(plainPaste.defaultPrevented).toBe(false);
  fireEvent.paste(input, { clipboardData: { files: [image] } });
  await screen.findByText('pasted.png');
  const dropped = new File(['dropped-image'], 'dropped.jpg', { type: 'image/jpeg' });
  fireEvent.drop(input.closest('form')!, { dataTransfer: { files: [dropped] } });
  await screen.findByText('dropped.jpg');
  await user.click(screen.getAllByRole('button', { name: '移除图片' })[0]);
  expect(screen.queryByText('pasted.png')).toBeNull();
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  expect(askAI.mock.calls[0]).toEqual([
    expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            { type: 'image', mimeType: 'image/jpeg', data: btoa('dropped-image') },
          ]),
        }),
      ]),
    }),
  ]);
});

it('blocks sending and conversation changes while an image is still being read', async () => {
  const { askAI, user } = await actionHarness();
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(() => {});
  await user.type(screen.getByLabelText('向 AI 提问'), '描述图片');
  fireEvent.paste(screen.getByLabelText('向 AI 提问'), {
    clipboardData: { files: [new File(['x'], 'pending.png', { type: 'image/png' })] },
  });
  expect(read).toHaveBeenCalledOnce();
  expect((screen.getByRole('button', { name: '新建 AI 对话' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.keyDown(screen.getByLabelText('向 AI 提问'), { key: 'Enter' });
  expect(askAI).not.toHaveBeenCalled();
  read.mockRestore();
});

it('counts pending drops toward the file limit without losing already accepted attachments', async () => {
  await actionHarness();
  const readers: FileReader[] = [];
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
    this: FileReader,
  ) {
    readers.push(this);
  });
  try {
    const input = screen.getByLabelText('向 AI 提问');
    const files = Array.from(
      { length: 3 },
      (_, i) => new File(['x'], `${i}.png`, { type: 'image/png' }),
    );
    fireEvent.paste(input, { clipboardData: { files } });
    fireEvent.paste(input, { clipboardData: { files: files.slice(0, 2) } });
    expect(readers).toHaveLength(3);
    expect(screen.getByText('每条消息最多附带 4 个文件。')).toBeTruthy();
    await act(async () => {
      for (const reader of readers) {
        Object.defineProperty(reader, 'result', { value: 'data:image/png;base64,eA==' });
        reader.onload?.call(reader, new ProgressEvent('load') as ProgressEvent<FileReader>);
      }
    });
    for (const file of files) expect(screen.getByText(file.name)).toBeTruthy();
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  } finally {
    read.mockRestore();
  }
});

it('creates parallel chats, keeps the first binding after navigation, and saves background results after unmount', async () => {
  const data = emptyWorkspace();
  data.projects.push({
    id: 'p1',
    name: '研究项目',
    question: '',
    createdAt: '',
    space: 'personal',
  });
  data.settings.model.model = 'test-model';
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const events = new Map<string, AgentEvent[]>();
  const agent: AgentBackend = {
    skills: vi.fn(async () => ({
      skills: [
        {
          name: 'paper-review',
          path: 'C:/literature/.agents/skills/paper-review/SKILL.md',
          description: 'Review a paper',
          enabled: true,
        },
      ],
      errors: [],
    })),
    context: vi.fn(async ({ domain }) => ({
      root: 'C:/' + domain,
      materials: [{ path: 'README.md', title: 'README', text: `${domain} fixture` }],
      warnings: [],
    })),
    status: vi.fn(),
    handshake: vi.fn(),
    domains: vi.fn(async () => []),
    startThread: vi.fn(async (projectId, domain, connection, { conversationId }) => ({
      threadId: conversationId,
      conversationId,
      domain,
      projectId,
      cwd: 'C:/' + domain,
      model: connection.model,
      modelProvider: 'capsio',
      instructionSources: [],
    })),
    startTurn: vi.fn(async (request) => ({
      turnId: 'turn-' + request.conversationId,
      status: 'inProgress',
      events: [],
    })),
    events: vi.fn(async (_p, _d, id) => events.get(id)?.splice(0) ?? []),
    respond: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    steer: vi.fn(async (request) => ({ turnId: request.expectedTurnId })),
    release: vi.fn(async () => {}),
  };
  const runtime = getAgentRuntime(store, agent);
  const props = { store, backend: {} as ResearchBackend, agent, scope: 'p1', context };
  const view = render(
    <WorkspaceStoreProvider store={props.store}>
      <AssistantPanel {...props} />
    </WorkspaceStoreProvider>,
  );
  const user = userEvent.setup();
  try {
    const commandInput = screen.getByLabelText('向 AI 提问');
    await user.type(commandInput, '/skills');
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('option', { name: /paper-review/ }));
    expect(agent.skills).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', domain: 'literature' }),
    );
    fireEvent.paste(screen.getByLabelText('向 AI 提问'), {
      clipboardData: { files: [new File(['image'], 'agent.png', { type: 'image/png' })] },
    });
    await screen.findByText('agent.png');
    await user.type(screen.getByLabelText('向 AI 提问'), '任务 A');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(agent.startTurn).toHaveBeenCalledTimes(1));
    const first = vi.mocked(agent.startTurn).mock.calls[0][0];
    expect(first.domain).toBe('literature');
    expect(first.images).toEqual([{ mimeType: 'image/png', data: btoa('image') }]);
    expect(first.skills).toEqual([
      { name: 'paper-review', path: 'C:/literature/.agents/skills/paper-review/SKILL.md' },
    ]);
    expect((screen.getByRole('button', { name: '执行权限' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(first.text).toContain('literature fixture');
    const input = screen.getByLabelText('向 AI 提问') as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    await user.type(input, 'A 的后续草稿');
    await user.click(screen.getByRole('button', { name: '新建 AI 对话' }));
    expect(input.value).toBe('');
    await user.click(screen.getByRole('button', { name: '对话选项' }));
    await user.click(screen.getByRole('menuitemradio', { name: '实验代码任务' }));
    await user.type(screen.getByLabelText('向 AI 提问'), '任务 B');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(agent.startTurn).toHaveBeenCalledTimes(2));
    const second = vi.mocked(agent.startTurn).mock.calls[1][0];
    expect(second.conversationId).not.toBe(first.conversationId);
    expect(second.domain).toBe('code');
    await user.click(screen.getByRole('button', { name: /任务 A/ }));
    expect(input.value).toBe('A 的后续草稿');
    await user.clear(input);
    await user.type(input, '保持原目录');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(agent.steer).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: first.conversationId,
          expectedTurnId: 'turn-' + first.conversationId,
          text: '保持原目录',
        }),
      ),
    );
    expect(agent.interrupt).not.toHaveBeenCalled();
    view.rerender(
      <WorkspaceStoreProvider store={props.store}>
        <AssistantPanel {...props} context={{ ...context, workspace: 'experiments' }} />
      </WorkspaceStoreProvider>,
    );
    expect(screen.queryByRole('combobox', { name: '执行工作区' })).toBeNull();
    expect(view.container.querySelector('.sf-ai-binding')).toBeNull();
    await user.click(screen.getByRole('button', { name: '对话选项' }));
    const bound = screen.getByRole('menuitemradio', { name: '文献任务' });
    expect(bound.getAttribute('aria-checked')).toBe('true');
    expect((bound as HTMLButtonElement).disabled).toBe(true);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '中止任务' }));
    expect(agent.interrupt).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: first.conversationId }),
    );
    view.unmount();
    for (const [request, text, status] of [
      [first, 'A 停止', 'interrupted'],
      [second, 'B 完成', 'completed'],
    ] as const)
      events.set(request.conversationId, [
        {
          kind: 'notification',
          method: 'turn/completed',
          params: {
            threadId: request.threadId,
            turn: {
              id: 'turn-' + request.conversationId,
              status,
              items: [{ id: 'answer', type: 'agentMessage', text }],
            },
          },
        },
      ]);
    await act(async () => {
      await runtime.poll();
    });
    await waitFor(() => expect(Object.keys(store.getState().agentTasks)).toHaveLength(0));
    expect(
      store.getState().data!.sessions.find((item) => item.id === first.conversationId)?.agentStatus,
    ).toBe('interrupted');
    expect(
      store.getState().data!.sessions.find((item) => item.id === second.conversationId)
        ?.agentStatus,
    ).toBe('completed');
    expect(JSON.stringify(store.getState().data!.sessions)).toContain('B 完成');
  } finally {
    runtime.dispose();
  }
});

it('continues a translation chat with the agent inside a project and shows the mode', async () => {
  const data = emptyWorkspace();
  data.projects.push({ id: 'p1', name: 'project', question: '', createdAt: '', space: 'personal' });
  data.settings.model.model = 'fixture';
  data.sessions.push({
    ...newConversation('p1'),
    id: 'translation-session',
    title: '翻译问答',
    translationContext: { source: 'Original', translation: 'Translated', explanation: '' },
    messages: [{ id: 'q', role: 'user', text: 'Earlier question', createdAt: '' }],
  });
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const agent: AgentBackend = {
    ...agentStub(),
    startThread: vi.fn(async (projectId, domain, connection, options) => ({
      threadId: options.conversationId,
      conversationId: options.conversationId,
      projectId,
      domain,
      cwd: 'C:/papers',
      model: connection.model,
      modelProvider: 'capsio',
      instructionSources: [],
      paperTools: true,
    })),
    startTurn: vi.fn(async () => ({ turnId: 'turn1', status: 'completed', events: [] })),
  };
  const runtime = getAgentRuntime(store, agent);
  const askAI = vi.fn(async () => '不应走快速问答');
  const backend = { askAI } as unknown as ResearchBackend;
  const view = render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel backend={backend} agent={agent} scope="p1" context={context} />
    </WorkspaceStoreProvider>,
  );
  try {
    expect(screen.getByText('Agent')).toBeTruthy();
    act(() =>
      window.dispatchEvent(
        new CustomEvent('capsio-assistant-open-session', {
          detail: { scope: 'p1', id: 'translation-session', draft: '总结全文', accept: vi.fn() },
        }),
      ),
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(agent.startThread).toHaveBeenCalled());
    expect(askAI).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    await act(async () => runtime.dispose());
  }
  // Outside a project the same panel answers with quick chat and says so.
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={backend}
        scope="__inbox__"
        context={{ workspace: 'projects', title: '收集箱' }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByText('快速问答')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '执行权限' })).toBeNull();
});

it('runs the agent in the inbox and gives it attached files by path', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'fixture';
  data.settings.model.provider = 'openai';
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const saveAttachment = vi.fn(async (_project: string, _conversation: string, file: File) => ({
    path: `C:/data/agent/attachments/__inbox__/c1/${file.name}`,
    name: file.name,
  }));
  const agent: AgentBackend = { ...agentStub(), saveAttachment };
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={{ askAI: vi.fn() } as unknown as ResearchBackend}
        agent={agent}
        scope="__inbox__"
        context={{ workspace: 'projects', title: '收集箱' }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByText('Agent')).toBeTruthy();
  const input = screen.getByLabelText('向 AI 提问');
  fireEvent.drop(input, {
    dataTransfer: { files: [new File(['%PDF-1.7'], 'paper.pdf', { type: 'application/pdf' })] },
  });
  await waitFor(() =>
    expect(saveAttachment).toHaveBeenCalledWith('__inbox__', expect.any(String), expect.any(File)),
  );
  expect(await screen.findByText('paper.pdf')).toBeTruthy();
});

it('tells every turn which page it is sent from, also in a chat started on another page', async () => {
  const data = emptyWorkspace();
  data.projects.push({
    id: 'p1',
    name: 'project',
    question: '',
    createdAt: '',
    space: 'personal',
    manuscripts: [
      {
        id: 'm1',
        name: 'Paper',
        folder: 'paper',
        main: 'main.tex',
        compiler: 'pdflatex',
        engine: 'auto',
        autoCompile: true,
        writePdf: false,
      },
    ],
  });
  data.settings.model.model = 'fixture';
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const agent: AgentBackend = {
    status: vi.fn(),
    handshake: vi.fn(),
    domains: vi.fn(async () => []),
    context: vi.fn(async (request) => ({
      root: request.workspaceRoot ?? 'C:/papers',
      materials: [],
      warnings: [],
    })),
    startThread: vi.fn(async (projectId, domain, connection, options) => ({
      threadId: options.conversationId,
      conversationId: options.conversationId,
      projectId,
      domain,
      cwd: options.workspaceRoot ?? 'C:/papers',
      model: connection.model,
      modelProvider: 'capsio',
      instructionSources: [],
      paperTools: true,
    })),
    startTurn: vi.fn(async () => ({ turnId: 'turn1', status: 'completed', events: [] })),
    events: vi.fn(async () => []),
    respond: vi.fn(),
    interrupt: vi.fn(),
    release: vi.fn(),
  };
  const runtime = getAgentRuntime(store, agent);
  const props = { store, backend: {} as ResearchBackend, agent, scope: 'p1', context };
  const view = render(
    <WorkspaceStoreProvider store={props.store}>
      <AssistantPanel {...props} />
    </WorkspaceStoreProvider>,
  );
  const user = userEvent.setup();
  try {
    await user.type(screen.getByLabelText('向 AI 提问'), 'read paper');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(agent.startTurn).toHaveBeenCalledTimes(1));
    expect(vi.mocked(agent.startTurn).mock.calls[0][0]).toMatchObject({
      domain: 'literature',
      place: { page: 'literature', experimentId: 'p1' },
    });
    await waitFor(() => expect(store.getState().data!.sessions[0].agentStatus).toBe('completed'));
    view.rerender(
      <WorkspaceStoreProvider store={props.store}>
        <AssistantPanel
          {...props}
          context={{
            projectId: 'p1',
            workspace: 'writing',
            title: 'main.tex',
            path: 'paper/main.tex',
            text: '\documentclass{article}',
          }}
        />
      </WorkspaceStoreProvider>,
    );
    await user.type(screen.getByLabelText('向 AI 提问'), 'write the introduction');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(agent.startTurn).toHaveBeenCalledTimes(2));
    const second = vi.mocked(agent.startTurn).mock.calls[1][0];
    expect(second.domain).toBe('literature');
    expect(second.place).toEqual({
      page: 'writing',
      experimentId: 'p1',
      manuscriptId: 'm1',
      path: 'paper/main.tex',
    });
    expect(second.text).toContain('paper/main.tex');
    expect(second.text).not.toContain('当前会话工作区');
  } finally {
    await act(async () => runtime.dispose());
  }
});

it('offers 继续 after an interrupted turn and sends it', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'fixture';
  data.settings.model.provider = 'openai';
  data.sessions.push({
    id: 'stopped',
    project: '__inbox__',
    title: '跑实验',
    context: [],
    messages: [{ id: 'm1', role: 'user', text: '跑实验', createdAt: '' }],
    updatedAt: '',
    agentDomain: 'inbox',
    agentStatus: 'interrupted',
  } as never);
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const agent = agentStub();
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={{ askAI: vi.fn() } as unknown as ResearchBackend}
        agent={agent}
        scope="__inbox__"
        context={{ workspace: 'projects', title: '收集箱' }}
      />
    </WorkspaceStoreProvider>,
  );
  expect(await screen.findByText('任务已中止。')).toBeTruthy();
  await userEvent.setup().click(screen.getByRole('button', { name: '继续' }));
  await waitFor(() => expect(agent.startThread).toHaveBeenCalled());
});

it('asks a question again with its files and replaces the saved exchange', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'test-model';
  data.sessions.push({
    id: 'c1',
    project: 'p1',
    title: '带文件的问题',
    context: [],
    updatedAt: '2026-01-02',
    messages: [
      {
        id: 'q1',
        role: 'user',
        text: '读这个文件',
        createdAt: '',
        attachments: [
          { name: 'notes.md', mimeType: 'text/markdown', data: '', text: 'FILE-BODY-TEXT' },
        ],
      },
      { id: 'a1', role: 'assistant', text: '旧回答', createdAt: '' },
    ],
  } as never);
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const askAI = vi.fn(async (..._args: unknown[]) => '新回答');
  render(
    <WorkspaceStoreProvider store={store}>
      <AssistantPanel
        backend={{ askAI } as unknown as ResearchBackend}
        scope="p1"
        context={context}
      />
    </WorkspaceStoreProvider>,
  );
  await screen.findByText('旧回答');
  await userEvent.setup().click(screen.getByRole('button', { name: '重新生成' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  const request = JSON.stringify((askAI.mock.calls[0][0] as { messages: unknown }).messages);
  expect(request).toContain('FILE-BODY-TEXT');
  expect(request).not.toContain('旧回答');
  await screen.findByText('新回答');
  const messages = asConversation(store.getState().data!.sessions[0]).messages;
  expect(messages.map((message) => message.text)).toEqual(['读这个文件', '新回答']);
  expect(messages[0].attachments?.[0]).toMatchObject({ name: 'notes.md', text: 'FILE-BODY-TEXT' });
});

it('reconnects an interrupted turn with the model of the conversation that was opened', async () => {
  const data = emptyWorkspace();
  data.settings.model.model = 'model-a';
  const selection = (profileId: string, endpoint: string, model: string) => ({
    profileId,
    settings: { provider: 'ollama' as const, endpoint, model },
  });
  data.sessions.push(
    ...([
      {
        id: 'a',
        project: 'p1',
        title: '会话甲',
        context: [],
        updatedAt: '2026-01-02',
        messages: [{ id: 'ma', role: 'user', text: '甲', createdAt: '' }],
        modelSelection: selection('legacy', 'http://localhost:11434', 'model-a'),
      },
      {
        id: 'b',
        project: 'p1',
        title: '会话乙',
        context: [],
        updatedAt: '2026-01-01',
        messages: [{ id: 'mb', role: 'user', text: '乙', createdAt: '' }],
        agentDomain: 'code',
        agentStatus: 'running',
        modelSelection: selection('other', 'http://localhost:11500', 'model-b'),
      },
    ] as never[]),
  );
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: async (value: Workspace) => value,
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const agent = {
    ...agentStub(),
    startThread: vi.fn(async (projectId, domain, connection, options) => ({
      threadId: options.conversationId,
      conversationId: options.conversationId,
      projectId,
      domain,
      cwd: 'C:/p1',
      model: connection.model,
      modelProvider: 'capsio',
      instructionSources: [],
    })),
  } as AgentBackend;
  const runtime = getAgentRuntime(store, agent);
  try {
    render(
      <WorkspaceStoreProvider store={store}>
        <AssistantPanel
          backend={{ askAI: vi.fn() } as unknown as ResearchBackend}
          agent={agent}
          scope="p1"
          context={context}
        />
      </WorkspaceStoreProvider>,
    );
    const user = userEvent.setup();
    await screen.findByText('甲');
    await user.click(screen.getByRole('button', { name: '当前 AI 对话' }));
    await user.click(screen.getByRole('menuitemradio', { name: '会话乙' }));
    await waitFor(() => expect(agent.startThread).toHaveBeenCalled());
    expect(vi.mocked(agent.startThread).mock.calls[0][2]).toMatchObject({
      model: 'model-b',
      endpoint: 'http://localhost:11500',
    });
  } finally {
    await act(async () => runtime.dispose());
  }
});

it('reads a key again when another panel or Settings saved a new one for the endpoint', async () => {
  let stored = 'old-secret';
  const { askAI, credentials, user } = await keyHarness(async () => stored);
  await waitFor(() => expect(credentials.load).toHaveBeenCalled());
  const loads = credentials.load.mock.calls.length;
  stored = 'new-secret';
  act(() => {
    window.dispatchEvent(
      new CustomEvent('capsio-connection-key-changed', {
        detail: { provider: 'openai', endpoint: 'https://api.example.com/v1/' },
      }),
    );
  });
  await waitFor(() => expect(credentials.load.mock.calls.length).toBeGreaterThan(loads));
  await user.type(screen.getByLabelText('向 AI 提问'), '解释这个结论');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(askAI).toHaveBeenCalledOnce());
  expect(askAI.mock.calls[0]).toEqual([expect.objectContaining({ apiKey: 'new-secret' })]);
});
