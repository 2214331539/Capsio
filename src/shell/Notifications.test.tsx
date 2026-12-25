import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyWorkspace } from '../domain/workspace';
import { createWorkspaceStore } from '../stores/workspace';
import { cloudStore } from '../stores/cloud';
import type { WorkspaceBackend } from '../platform/desktop';
import { Notifications } from './Notifications';
import { WorkspaceStoreProvider } from '../stores/context';

afterEach(() => {
  cleanup();
  cloudStore.setState({ projects: [], members: {}, sync: {}, state: null });
});

it("leads to the open project's recommendations, with nothing new as well", () => {
  const store = createWorkspaceStore({} as WorkspaceBackend);
  store.setState({ data: emptyWorkspace() });
  const opened = vi.fn();
  const listen = (event: Event) => opened((event as CustomEvent).detail);
  window.addEventListener('capsio-open-recommendations', listen);
  render(
    <WorkspaceStoreProvider store={store}>
      <Notifications
        projectId="p"
        onOpenRemote={async () => {}}
        onOpenSource={() => {}}
        onSyncSettings={() => {}}
      />
    </WorkspaceStoreProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '通知' }));
  expect(screen.getByText('没有需要处理的事项')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '推荐' }));
  expect(opened).toHaveBeenCalledWith({ projectId: 'p', item: undefined });
  window.removeEventListener('capsio-open-recommendations', listen);
});

it('passes the target projectId when clicking 查看 on a sync error or conflict notification', () => {
  const store = createWorkspaceStore({} as WorkspaceBackend);
  const data = emptyWorkspace();
  data.projects = [
    {
      id: 'proj-memory',
      name: 'Agent Memory',
      question: '',
      space: 'personal',
      createdAt: '',
      collaborationRole: 'owner',
    },
    {
      id: 'proj-mamba',
      name: 'Mamba 复现',
      question: '',
      space: 'personal',
      createdAt: '',
      collaborationRole: 'owner',
    },
  ];
  store.setState({ data });
  cloudStore.setState({
    sync: {
      'proj-memory': {
        lastSyncAt: null,
        lastError: 'OSS 上传失败（HTTP 403 Forbidden）。',
        conflicts: [],
        tracked: 1,
        pending: 1,
        paused: false,
        libraryRoot: null,
      },
      'proj-mamba': {
        lastSyncAt: null,
        lastError: null,
        conflicts: [
          { domain: 'record', path: 'note.json', copy: 'copy', at: '2026-12-16T00:00:00Z' },
        ],
        tracked: 1,
        pending: 0,
        paused: false,
        libraryRoot: null,
      },
    },
  });
  const onSyncSettings = vi.fn();
  render(
    <WorkspaceStoreProvider store={store}>
      <Notifications
        projectId="proj-proactive"
        onOpenRemote={async () => {}}
        onOpenSource={() => {}}
        onSyncSettings={onSyncSettings}
      />
    </WorkspaceStoreProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '通知（2）' }));
  expect(screen.getByText('「Agent Memory」部分文件待续传')).toBeTruthy();
  expect(screen.getByText('部分文件正在等待继续传输，网络恢复后会自动完成。')).toBeTruthy();
  expect(screen.queryByText(/HTTP 403/)).toBeNull();
  const buttons = screen.getAllByRole('button', { name: '查看' });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[0]);
  expect(onSyncSettings).toHaveBeenLastCalledWith('proj-memory');

  fireEvent.click(screen.getByRole('button', { name: '通知（2）' }));
  fireEvent.click(screen.getAllByRole('button', { name: '查看' })[1]);
  expect(onSyncSettings).toHaveBeenLastCalledWith('proj-mamba');
});
