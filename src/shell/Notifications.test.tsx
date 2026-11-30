import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyWorkspace } from '../domain/workspace';
import { createWorkspaceStore } from '../stores/workspace';
import type { WorkspaceBackend } from '../platform/desktop';
import { Notifications } from './Notifications';
import { WorkspaceStoreProvider } from '../stores/context';

afterEach(cleanup);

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
