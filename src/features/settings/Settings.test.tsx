import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsDialog } from './Settings';
import { createWorkspaceStore } from '../../stores/workspace';
import { emptyWorkspace } from '../../domain/workspace';
import type { WorkspaceBackend } from '../../platform/desktop';
import { usePreferences } from '../../i18n/preferences';
import { WorkspaceStoreProvider } from '../../stores/context';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function fixture() {
  const adapter: WorkspaceBackend = {
    load: async () => ({
      workspace: emptyWorkspace(),
      directory: 'test/data',
      legacyAvailable: false,
    }),
    save: vi.fn(async (value) => value),
    restore: async () => emptyWorkspace(),
    migrateLegacy: async () => emptyWorkspace(),
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const store = createWorkspaceStore(adapter);
  await store.getState().load();
  const close = vi.fn();
  function Host() {
    usePreferences();
    return (
      <WorkspaceStoreProvider store={store}>
        <SettingsDialog onClose={close} />
      </WorkspaceStoreProvider>
    );
  }
  render(<Host />);
  return { store, adapter, close, user: userEvent.setup() };
}

it('keeps one dialog when changing category or language, and links to the name and models', async () => {
  const { user } = await fixture();
  const dialog = screen.getByRole('dialog', { name: '设置' });
  await user.selectOptions(screen.getByRole('combobox', { name: '界面语言' }), 'en');
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBe(dialog);
  const nav = within(screen.getByRole('navigation', { name: 'Settings categories' }));
  await user.click(nav.getByRole('button', { name: 'Appearance' }));
  expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
  expect(screen.getByRole('radiogroup', { name: 'Palette' })).toBeTruthy();
  await user.click(nav.getByRole('button', { name: 'Data & backups' }));
  expect(screen.getByRole('button', { name: 'Import' })).toBeTruthy();
  await user.click(nav.getByRole('button', { name: 'General' }));
  await user.click(screen.getByRole('button', { name: 'Manage models' }));
  expect(nav.getByRole('button', { name: 'AI models' }).getAttribute('aria-current')).toBeTruthy();
});

it('schedules a storage move without replacing live data, and supports cancellation', async () => {
  const { user, store, adapter } = await fixture();
  adapter.storageLocation = vi.fn(async () => ({
    directory: 'F:/Capsio/CapsioData',
    pending: null,
    cleanup: [],
  }));
  adapter.scheduleStorage = vi.fn(async (directory) => ({
    directory: 'F:/Capsio/CapsioData',
    pending: directory,
    cleanup: [],
  }));
  adapter.cancelStorage = vi.fn(async () => ({
    directory: 'F:/Capsio/CapsioData',
    pending: null,
    cleanup: [],
  }));
  adapter.chooseDirectory = vi.fn(async () => 'D:/CapsioData');
  cleanup();
  render(
    <WorkspaceStoreProvider store={store}>
      <SettingsDialog onClose={vi.fn()} initialSection="data" />
    </WorkspaceStoreProvider>,
  );
  await waitFor(() => expect(screen.getByText('F:/Capsio/CapsioData')).toBeTruthy());
  const epoch = store.getState().epoch;
  await user.click(screen.getByRole('button', { name: '更改位置' }));
  expect(await screen.findByText('D:/CapsioData')).toBeTruthy();
  expect(adapter.scheduleStorage).toHaveBeenCalledWith('D:/CapsioData');
  expect(store.getState().directory).toBe('test/data');
  expect(store.getState().epoch).toBe(epoch);
  await user.click(screen.getByRole('button', { name: '取消迁移' }));
  await waitFor(() => expect(screen.queryByText('D:/CapsioData')).toBeNull());
  await act(async () => store.getState().setAgentTask('p1:chat', 'p1'));
  expect((screen.getByRole('button', { name: '更改位置' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  await expect(store.getState().changeStorage('D:/another')).rejects.toThrow(
    '请先保存内容并结束任务',
  );
});

it('reads MCP environment lines as KEY=value pairs', async () => {
  const { parseEnv } = await import('./McpServers');
  expect(parseEnv('TOKEN=a=b\n  # note\nPATH_X=/usr/bin\nbad line')).toEqual({
    TOKEN: 'a=b',
    PATH_X: '/usr/bin',
  });
});

it('uses another installation’s data after a restart and can undo it', async () => {
  const { user, store, adapter } = await fixture();
  const original = String.raw`\\?\D:\Capsio\CapsioData`;
  let directory = original;
  adapter.storageLocation = vi.fn(async () => ({ directory, pending: null, cleanup: [] }));
  adapter.scheduleStorage = vi.fn();
  adapter.cancelStorage = vi.fn();
  adapter.adoptStorage = vi.fn(async (next) => {
    directory = next;
    return { directory, pending: null, cleanup: [] };
  });
  adapter.chooseDirectory = vi.fn(async () => 'E:/OtherInstall/CapsioData');
  cleanup();
  render(
    <WorkspaceStoreProvider store={store}>
      <SettingsDialog onClose={vi.fn()} initialSection="data" />
    </WorkspaceStoreProvider>,
  );
  // The long-path prefix Windows uses internally is not shown.
  expect(await screen.findByText(String.raw`D:\Capsio\CapsioData`)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '选择数据目录' }));
  expect(adapter.adoptStorage).toHaveBeenCalledWith('E:/OtherInstall/CapsioData');
  expect(await screen.findByText('E:/OtherInstall/CapsioData')).toBeTruthy();
  expect(screen.getByText('重启后使用')).toBeTruthy();
  expect(screen.getByRole('button', { name: '立即重启' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(adapter.adoptStorage).toHaveBeenLastCalledWith(original);
  await waitFor(() => expect(screen.queryByText('重启后使用')).toBeNull());
  expect(adapter.scheduleStorage).not.toHaveBeenCalled();
});

it('sets a proxy for every connection, and only a plain http address', async () => {
  const { user, store } = await fixture();
  const nav = within(screen.getByRole('navigation', { name: '设置分类' }));
  await user.click(nav.getByRole('button', { name: '网络' }));
  const mode = screen.getByRole('combobox', { name: '代理' }) as HTMLSelectElement;
  expect(mode.value).toBe('system');
  await user.selectOptions(mode, 'manual');
  const address = screen.getByRole('textbox', { name: '代理地址' });
  await user.type(address, 'socks5://127.0.0.1:1080{Enter}');
  expect(screen.getByRole('alert').textContent).toContain('http://地址:端口');
  await user.clear(address);
  await user.type(address, 'http://127.0.0.1:7890/{Enter}');
  await waitFor(() =>
    expect(store.getState().data?.settings.network).toEqual({
      proxy: 'manual',
      proxyUrl: 'http://127.0.0.1:7890',
    }),
  );
  expect(screen.queryByRole('alert')).toBeNull();
  await user.selectOptions(mode, 'none');
  await waitFor(() => expect(store.getState().data?.settings.network).toEqual({ proxy: 'none' }));
  expect(screen.queryByRole('textbox', { name: '代理地址' })).toBeNull();
});

it('shows the browser extension setup guide on demand in General settings', async () => {
  const { user } = await fixture();
  expect(screen.getByText('浏览器插件（论文采集助手）')).toBeTruthy();
  expect(screen.queryByText(/extensions\/browser-connector/)).toBeNull();
  await user.click(screen.getByRole('button', { name: '安装说明' }));
  expect(screen.getByText(/extensions\/browser-connector/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '收起' }));
  expect(screen.queryByText(/extensions\/browser-connector/)).toBeNull();
});
