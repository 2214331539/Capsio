import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useStore } from 'zustand';
import { emptyWorkspace } from '../domain/workspace';
import type { WorkContext } from '../domain/context';
import type { WorkspaceBackend } from '../platform/desktop';
import type { ResearchBackend } from '../platform/research';
import { createWorkspaceStore } from '../stores/workspace';
import { GlobalDock } from './GlobalDock';
import { createNote } from '../stores/notes';
import { useWorkspaceStore, WorkspaceStoreProvider } from '../stores/context';

beforeAll(async () => {
  await Promise.all([
    import('../features/notes/NotesPanel'),
    import('../features/docs/DocsWorkspace'),
  ]);
});

afterEach(cleanup);

function Harness({
  context,
  tool,
  notesWorkspace = false,
  open = true,
}: {
  context: WorkContext;
  tool: 'notes' | 'assistant';
  notesWorkspace?: boolean;
  open?: boolean;
}) {
  // The application observes global save state; dock callbacks must not create a loop.
  const store = useWorkspaceStore();
  const state = useStore(store);
  return (
    <>
      <span>{state.dirty ? '有草稿' : '已同步'}</span>
      <GlobalDock
        backend={{ askAI: vi.fn() } as unknown as ResearchBackend}
        tool={tool}
        notesWorkspace={notesWorkspace}
        open={open}
        context={context}
        onClose={() => {}}
        onToolChange={() => {}}
        onDirtyChange={() => {}}
      />
    </>
  );
}

it('retains drafts across tool and project switches while hiding other project conversations', async () => {
  const data = emptyWorkspace();
  data.records.push(createNote('p1', '保留的笔记', '笔记正文'));
  const adapter: WorkspaceBackend = {
    load: async () => ({ workspace: data, directory: '', legacyAvailable: false }),
    save: async (value) => value,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const store = createWorkspaceStore(adapter);
  await store.getState().load();
  const user = userEvent.setup();
  const p1: WorkContext = { projectId: 'p1', workspace: 'overview', title: '项目一' };
  const p2: WorkContext = { projectId: 'p2', workspace: 'overview', title: '项目二' };
  const view = render(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p1} tool="assistant" />
    </WorkspaceStoreProvider>,
  );
  const header = screen.getByRole('group', { name: '辅助工具切换' });
  const input = screen.getByRole('textbox', { name: '向 AI 提问' });
  const chatLog = screen.getByRole('log', { name: '对话消息' });
  chatLog.scrollTop = 120;
  fireEvent.scroll(chatLog);
  await user.type(input, '项目一的草稿');
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p1} tool="notes" />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByRole('group', { name: '辅助工具切换' })).toBe(header);
  expect(screen.queryByRole('textbox', { name: '向 AI 提问' })).toBeNull();
  expect(input.isConnected).toBe(true);
  expect(input.closest('[inert]')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: /保留的笔记/ }));
  const noteInput = screen.getByLabelText('笔记正文');
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p1} tool="assistant" notesWorkspace />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByRole('group', { name: '辅助工具切换' })).toBe(header);
  expect(screen.getByLabelText('笔记正文')).toBe(noteInput);
  expect(screen.getByRole('textbox', { name: '向 AI 提问' })).toBe(input);
  expect(chatLog.scrollTop).toBe(120);
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p1} tool="notes" />
    </WorkspaceStoreProvider>,
  );
  expect(screen.getByLabelText('笔记正文')).toBe(noteInput);
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p1} tool="assistant" open={false} />
    </WorkspaceStoreProvider>,
  );
  expect(screen.queryByRole('textbox', { name: '向 AI 提问' })).toBeNull();
  expect(input.isConnected).toBe(true);
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p2} tool="assistant" />
    </WorkspaceStoreProvider>,
  );
  expect((screen.getByRole('textbox', { name: '向 AI 提问' }) as HTMLTextAreaElement).value).toBe(
    '',
  );
  await user.type(screen.getByRole('textbox', { name: '向 AI 提问' }), '项目二的草稿');
  view.rerender(
    <WorkspaceStoreProvider store={store}>
      <Harness context={p1} tool="assistant" />
    </WorkspaceStoreProvider>,
  );
  expect((screen.getByRole('textbox', { name: '向 AI 提问' }) as HTMLTextAreaElement).value).toBe(
    '项目一的草稿',
  );
  expect(store.getState().dirtySources['assistant:p1']).toBe(true);
  expect(store.getState().dirtySources['assistant:p2']).toBe(true);
});
