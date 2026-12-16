import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../app/App';
import { emptyWorkspace } from '../domain/workspace';
import { createWorkspaceStore } from '../stores/workspace';
import type { WorkspaceBackend } from '../platform/desktop';
import { browserResearch } from '../platform/browser';
import { resetBrowserDocs } from '../platform/docs';
import { resetDocsRuntimes } from '../features/docs/runtime';
import { preferenceKey, getPreferences, setPreferences } from './preferences';
import { t, translateError } from './index';
import catalog from './messages.json';

beforeAll(async () => {
  await Promise.all([
    import('../features/docs/DocsWorkspace'),
    import('../features/literature/LocalLiterature'),
  ]);
});

let systemChanged: (() => void) | undefined;
let systemDark = false;
beforeEach(() => {
  localStorage.clear();
  systemDark = false;
  window.matchMedia = vi.fn().mockReturnValue({
    get matches() {
      return systemDark;
    },
    addEventListener: (_event: string, callback: () => void) => {
      systemChanged = callback;
    },
    removeEventListener: () => {
      systemChanged = undefined;
    },
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  document.documentElement.lang = 'zh-CN';
});

function fixture() {
  const data = emptyWorkspace();
  data.projects.push({
    id: 'p',
    name: 'Notes',
    question: '未保存',
    space: 'personal',
    createdAt: '',
  });
  data.records.push({
    id: 'n',
    project: 'p',
    title: 'Saved research',
    body: '原始材料',
    type: 'note',
    status: 'draft',
    createdAt: '',
    updatedAt: '',
  });
  data.papers.push({ id: 'paper', title: 'Original paper', projects: ['p'], status: '未读' });
  const backend: WorkspaceBackend = {
    load: async () => ({ workspace: data, directory: '', legacyAvailable: false }),
    save: vi.fn(async (next) => next),
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  return { store: createWorkspaceStore(backend), backend, data };
}

const titlebar = () => screen.getByRole('button', { name: '回到项目中心' }).closest('header')!;

it('switches both appearance and language immediately without saving or translating research data', async () => {
  const { store, backend } = fixture();
  const user = userEvent.setup();
  render(<App store={store} backend={browserResearch} />);
  await screen.findByRole('button', { name: /^Notes/ });
  expect(within(titlebar()).queryByRole('button', { name: '全局搜索' })).toBeNull();
  expect(within(titlebar()).queryByRole('button', { name: '切换为英文' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '账号与设置' }));
  await user.click(screen.getByRole('menuitem', { name: '设置' }));
  await user.click(
    within(screen.getByRole('navigation', { name: '设置分类' })).getByRole('button', {
      name: '外观',
    }),
  );
  await user.click(screen.getByRole('radio', { name: '夜' }));
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  await user.click(
    within(screen.getByRole('navigation', { name: '设置分类' })).getByRole('button', {
      name: '通用',
    }),
  );
  await user.selectOptions(screen.getByRole('combobox', { name: '界面语言' }), 'en');
  expect(document.documentElement.lang).toBe('en');
  expect(screen.getAllByRole('button', { name: 'New project' }).length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: /^Notes/ })).toBeTruthy();
  expect(backend.save).not.toHaveBeenCalled();
  expect(store.getState().data?.projects[0]).toMatchObject({ name: 'Notes', question: '未保存' });
  expect(JSON.parse(localStorage.getItem(preferenceKey)!)).toEqual({
    language: 'en',
    theme: 'dark',
    palette: 'graphite',
  });
  await user.click(
    within(screen.getByRole('navigation', { name: 'Settings categories' })).getByRole('button', {
      name: 'Appearance',
    }),
  );
  await user.click(screen.getByRole('radio', { name: 'System' }));
  expect(document.documentElement.classList.contains('dark')).toBe(false);
  act(() => {
    systemDark = true;
    systemChanged?.();
  });
  expect(document.documentElement.classList.contains('dark')).toBe(true);
});

it('keeps a document being edited while switching language and keeps status values stable', async () => {
  resetBrowserDocs();
  resetDocsRuntimes();
  const { store } = fixture();
  const user = userEvent.setup();
  render(<App store={store} backend={browserResearch} />);
  await user.click(await screen.findByRole('button', { name: /^Notes/ }));
  await user.click(
    within(screen.getByRole('navigation', { name: '一级导航' })).getByRole('button', {
      name: '文档',
    }),
  );
  // The old note is now a document.
  const cards = await screen.findAllByRole('button', { name: /Saved research/ }, { timeout: 4000 });
  await user.click(cards[0]);
  await user.type(await screen.findByRole('textbox', { name: '页面标题' }), ' draft');
  act(() => setPreferences({ language: 'en' }));
  expect((screen.getByRole('textbox', { name: 'Page title' }) as HTMLTextAreaElement).value).toBe(
    'Saved research draft',
  );
  await user.click(
    within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('button', {
      name: 'Literature',
    }),
  );
  expect(screen.getByRole('complementary', { name: 'Local literature directory' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'New folder' })).toBeTruthy();
  expect(store.getState().data?.papers[0].status).toBe('未读');
  await user.click(
    within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('button', {
      name: 'Docs',
    }),
  );
  expect(
    ((await screen.findByRole('textbox', { name: 'Page title' })) as HTMLTextAreaElement).value,
  ).toBe('Saved research draft');
});

it('receives a preference change from another window and restores it on mount', async () => {
  const { store } = fixture();
  render(<App store={store} backend={browserResearch} />);
  await screen.findByRole('button', { name: /^Notes/ });
  act(() => {
    localStorage.setItem(preferenceKey, JSON.stringify({ language: 'en', theme: 'dark' }));
    window.dispatchEvent(new StorageEvent('storage', { key: preferenceKey }));
  });
  await waitFor(() => expect(document.documentElement.lang).toBe('en'));
  expect(screen.getAllByRole('button', { name: 'New project' }).length).toBeGreaterThan(0);
  cleanup();
  render(<App store={fixture().store} backend={browserResearch} />);
  await screen.findAllByRole('button', { name: 'New project' });
  expect(document.documentElement.classList.contains('dark')).toBe(true);
});

it('falls back safely for corrupt preferences and localizes parameterized backend errors', () => {
  localStorage.setItem(preferenceKey, '{broken');
  expect(getPreferences()).toEqual({ language: 'zh-CN', theme: 'system', palette: 'graphite' });
  setPreferences({ language: 'en' });
  expect(translateError('服务返回 HTTP 401，请检查服务地址、模型名称和访问凭据。')).toBe(
    'Service returned HTTP 401. Check the endpoint, model name and credentials.',
  );
  expect(translateError('文件操作失败：Access denied')).toBe(
    'File operation failed: Access denied',
  );
  expect(translateError('Custom provider detail')).toBe('Custom provider detail');
  expect(t('{count} 篇文献', { count: 12 })).toBe('12 papers');
});

it('preserves all placeholders in both languages', () => {
  for (const [key, pair] of Object.entries(catalog)) {
    const parameters = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((item) => item[1]).sort();
    expect(parameters(pair[1]), key).toEqual(parameters(pair[0]));
    expect(pair[0].length).toBeGreaterThan(0);
    expect(pair[1].length).toBeGreaterThan(0);
  }
});
