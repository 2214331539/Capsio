import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { TranslationModelPreferences } from './TranslationModelPreferences';
import { createWorkspaceStore } from '../../stores/workspace';
import { emptyWorkspace, type Workspace } from '../../domain/workspace';
import type { WorkspaceBackend } from '../../platform/desktop';
import type { ResearchBackend } from '../../platform/research';
import type { CredentialBackend } from '../../platform/credentials';
import { WorkspaceStoreProvider } from '../../stores/context';

vi.mock('../../platform/collaboration', () => ({
  collaboration: {
    status: vi.fn(async () => ({ endpoint: 'https://official.example' })),
    modelToken: vi.fn(async () => 'token'),
  },
}));

afterEach(cleanup);

async function setup() {
  const data = emptyWorkspace();
  data.settings.model = {
    provider: 'openai',
    serviceId: 'deepseek',
    endpoint: 'https://api.deepseek.com',
    model: 'deepseek-reasoner',
  };
  data.settings.modelProfiles = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      provider: 'openai',
      serviceId: 'deepseek',
      endpoint: 'https://api.deepseek.com',
      model: 'deepseek-reasoner',
    },
    {
      id: 'local',
      name: '本机 Ollama',
      provider: 'ollama',
      serviceId: 'ollama',
      endpoint: 'http://127.0.0.1:11434',
      model: 'qwen3',
    },
    {
      id: 'chatgpt-plan',
      name: 'ChatGPT',
      provider: 'chatgpt',
      serviceId: 'chatgpt',
      endpoint: '',
      model: 'gpt-5',
    },
  ];
  data.settings.defaultModelProfileId = 'deepseek';
  const store = createWorkspaceStore({
    load: async () => ({ workspace: data, directory: 'test', legacyAvailable: false }),
    save: vi.fn(async (value: Workspace) => value),
  } as unknown as WorkspaceBackend);
  await store.getState().load();
  const credentials: CredentialBackend = {
    load: vi.fn(async () => 'sk-stored'),
    save: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
  };
  const backend = {
    listModels: vi.fn(async () => [{ id: 'deepseek-chat', name: 'deepseek-chat' }]),
    testModel: vi.fn(),
    verifyModel: vi.fn(async () => ({ chat: true, agent: false })),
  } as unknown as ResearchBackend;
  render(
    <WorkspaceStoreProvider store={store}>
      <TranslationModelPreferences backend={backend} credentials={credentials} />
    </WorkspaceStoreProvider>,
  );
  return { store, credentials, backend, user: userEvent.setup() };
}

it('defaults to the configured AI model, excludes ChatGPT profiles, and switches cleanly', async () => {
  const { store, user } = await setup();
  const select = screen.getByRole('combobox', { name: '翻译模型' }) as HTMLSelectElement;
  expect(select.value).toBe('__default__');
  expect(screen.queryByRole('option', { name: /ChatGPT/ })).toBeNull();
  expect(screen.getByText('DeepSeek · deepseek-reasoner', { selector: 'p' })).toBeTruthy();

  await user.selectOptions(select, 'profile:local');
  await waitFor(() =>
    expect(store.getState().data?.settings.translationModel?.model).toBe('qwen3'),
  );
  // Default AI model stays unchanged.
  expect(store.getState().data?.settings.model.model).toBe('deepseek-reasoner');
  expect(store.getState().data?.settings.defaultModelProfileId).toBe('deepseek');

  await user.click(screen.getByRole('button', { name: '恢复跟随默认' }));
  await waitFor(() => expect(store.getState().data?.settings.translationModel).toBeUndefined());
});

it('configures an independent translation model without altering the default AI model', async () => {
  const { store, credentials, user } = await setup();
  await user.click(screen.getByRole('button', { name: '独立配置翻译模型' }));
  await waitFor(() =>
    expect((screen.getByLabelText('API 密钥') as HTMLInputElement).value).toBe('sk-stored'),
  );
  await user.click(screen.getByRole('button', { name: '测试连接' }));
  await user.click(await screen.findByRole('button', { name: '保存模型配置' }));
  await waitFor(() =>
    expect(store.getState().data?.settings.translationModel?.model).toBe('deepseek-chat'),
  );
  expect(credentials.save).toHaveBeenCalled();
  expect(store.getState().data?.settings.model.model).toBe('deepseek-reasoner');
  expect(store.getState().data?.settings.defaultModelProfileId).toBe('deepseek');
});

it('defaults auto-translation to new papers, shows BYOK cost tip, and saves policy changes', async () => {
  const { store, user } = await setup();
  const mode = screen.getByRole('combobox', { name: '后台自动翻译' }) as HTMLSelectElement;
  expect(mode.value).toBe('new');
  expect(screen.getByText(/提示：当前后台自动翻译正跟随自带密钥/)).toBeTruthy();

  await user.selectOptions(mode, 'open');
  await waitFor(() => expect(store.getState().data?.settings.translationAutoMode).toBe('open'));
  expect(screen.queryByText(/提示：当前后台自动翻译正跟随自带密钥/)).toBeNull();

  await user.selectOptions(mode, 'all');
  await waitFor(() => expect(store.getState().data?.settings.translationAutoMode).toBe('all'));

  const targetLang = screen.getByRole('combobox', { name: '目标翻译语言' }) as HTMLSelectElement;
  expect(targetLang.value).toBe('zh-CN');
  await user.selectOptions(targetLang, 'ja');
  await waitFor(() => expect(store.getState().data?.settings.translationTargetLang).toBe('ja'));
});
