import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptyWorkspace, type Workspace } from '../domain/workspace';
import { createWorkspaceStore } from '../stores/workspace';
import type { WorkspaceBackend } from '../platform/desktop';
import { App } from './App';

it('retains a dock wider than 760px and adapts its bounds when the window shrinks', async () => {
  vi.stubGlobal('innerWidth', 1920);
  try {
    const initial = emptyWorkspace();
    initial.projects.push({
      id: 'wide-dock',
      name: 'Wide dock',
      question: '',
      space: 'personal',
      createdAt: '2026-10-07',
    });
    localStorage.setItem(
      'capsio.ui.v2',
      JSON.stringify({
        version: 2,
        projectId: 'wide-dock',
        space: 'personal',
        locations: {},
        dock: 'notes',
        dockOpen: true,
        leftWidth: 240,
        rightWidth: 1000,
      }),
    );
    const adapter: WorkspaceBackend = {
      load: async () => ({ workspace: initial, directory: 'test/data', legacyAvailable: false }),
      save: async (value) => value,
      restore: async () => initial,
      migrateLegacy: async () => initial,
      importWorkspace: async () => null,
      exportWorkspace: async () => true,
      chooseDirectory: async () => null,
    };
    render(<App store={createWorkspaceStore(adapter)} />);
    const handle = await screen.findByRole('separator', { name: '调整辅助栏宽度' });
    expect(handle.getAttribute('aria-valuenow')).toBe('1000');
    expect(Number(handle.getAttribute('aria-valuemax'))).toBeGreaterThan(1000);
    handle.focus();
    await userEvent.setup().keyboard('{ArrowLeft}');
    expect(handle.getAttribute('aria-valuenow')).toBe('1016');
    vi.stubGlobal('innerWidth', 1024);
    act(() => window.dispatchEvent(new Event('resize')));
    expect(Number(handle.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(656);
    expect(Number(handle.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(
      Number(handle.getAttribute('aria-valuemax')),
    );
    expect(screen.getByRole('complementary', { name: '全局辅助工具' })).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

beforeAll(() => {
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
});

it('locks form fields while persistence is pending so late input cannot be lost', async () => {
  let complete!: () => void;
  const adapter: WorkspaceBackend = {
    load: async () => ({
      workspace: emptyWorkspace(),
      directory: 'test/data',
      legacyAvailable: false,
    }),
    save: (value) =>
      new Promise((resolve) => {
        complete = () => resolve(value);
      }),
    restore: async () => emptyWorkspace(),
    migrateLegacy: async () => emptyWorkspace(),
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const store = createWorkspaceStore(adapter);
  const user = userEvent.setup();
  render(<App store={store} />);
  await screen.findByText('还没有项目');
  await user.click(screen.getAllByRole('button', { name: /新建项目/ })[0]);
  await user.type(screen.getByLabelText('项目名称'), '延迟保存');
  await user.keyboard('{Control>}k{/Control}');
  expect(screen.getByRole('dialog', { name: '新建项目' })).toBeTruthy();
  expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('延迟保存');
  await user.click(screen.getByRole('button', { name: '下一步' }));
  await user.click(screen.getByRole('button', { name: '创建项目' }));
  expect((screen.getByLabelText('代码目录') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '上一步' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '关闭弹窗' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  await act(async () => complete());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(store.getState().data?.projects[0].name).toBe('延迟保存');
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('creates a project, retains failed form edits, and retries into the real store', async () => {
  let disk: Workspace | null = null;
  const save = vi.fn(async (value: Workspace) => {
    disk = structuredClone(value);
    return value;
  });
  save.mockRejectedValueOnce(new Error('测试写入失败'));
  const adapter: WorkspaceBackend = {
    load: async () => ({ workspace: disk, directory: 'test/data', legacyAvailable: false }),
    save,
    restore: async () => emptyWorkspace(),
    migrateLegacy: async () => emptyWorkspace(),
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => 'F:\\research',
  };
  const store = createWorkspaceStore(adapter);
  const user = userEvent.setup();
  render(<App store={store} />);
  await screen.findByText('还没有项目');
  await user.click(screen.getAllByRole('button', { name: /新建项目/ })[0]);
  await user.type(screen.getByLabelText('项目名称'), '迁移验证项目');
  await user.type(screen.getByLabelText('研究问题'), '数据是否完整？');
  await user.click(screen.getByRole('button', { name: '下一步' }));
  await user.click(screen.getByRole('button', { name: '创建项目' }));
  await screen.findByText('测试写入失败');
  await user.click(screen.getByRole('button', { name: '上一步' }));
  expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('迁移验证项目');
  expect(store.getState().data?.projects).toHaveLength(0);
  expect(store.getState().dirty).toBe(true);
  await user.click(screen.getByRole('button', { name: '下一步' }));
  await user.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(store.getState().data?.projects[0].question).toBe('数据是否完整？');
  expect(store.getState().dirty).toBe(false);
  // Creating opens the project; go back to the project center.
  await user.click(await screen.findByRole('button', { name: '回到项目中心' }));
  await user.click(
    within(screen.getByRole('complementary', { name: '项目中心导航' })).getByRole('button', {
      name: /我的项目/,
    }),
  );
  await user.click(screen.getByRole('button', { name: '项目操作 迁移验证项目' }));
  await user.click(screen.getByRole('menuitem', { name: '归档' }));
  await waitFor(() => expect(store.getState().data?.projects[0].archived).toBe(true));
  // Archived projects leave the default list and stay reachable under 已归档.
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: '项目操作 迁移验证项目' })).toBeNull(),
  );
  await user.click(screen.getByRole('button', { name: /已归档/ }));
  await user.click(await screen.findByRole('button', { name: '项目操作 迁移验证项目' }));
  await screen.findByRole('menuitem', { name: '恢复' });
});

it.each([
  ['restore', '恢复备份'],
  ['importWorkspace', '导入'],
] as const)(
  '%s replaces the workspace while the app is open and later saves start from the replacement',
  async (kind, action) => {
    const initial = emptyWorkspace();
    initial.projects.push({
      id: 'restore-project',
      name: '恢复测试项目',
      question: '',
      space: 'personal',
      createdAt: '2026-09-23',
    });
    initial.records.push({
      id: 'same-note',
      project: 'restore-project',
      title: '同 ID 笔记',
      body: '恢复前的旧正文',
      type: 'note',
      status: 'draft',
      createdAt: '2026-09-23',
      updatedAt: '2026-09-23',
    });
    const replacement = structuredClone(initial);
    replacement.revision = 20;
    replacement.records[0].body = '恢复后的权威正文';
    let disk = structuredClone(initial);
    const replace = vi.fn(async () => {
      disk = structuredClone(replacement);
      return structuredClone(disk);
    });
    const save = vi.fn(async (value: Workspace, expectedRevision: number) => {
      expect(expectedRevision).toBe(disk.revision);
      disk = structuredClone(value);
      return structuredClone(disk);
    });
    const adapter: WorkspaceBackend = {
      load: async () => ({
        workspace: structuredClone(disk),
        directory: 'test/data',
        legacyAvailable: false,
      }),
      save,
      restore: kind === 'restore' ? replace : async () => structuredClone(disk),
      migrateLegacy: async () => structuredClone(disk),
      importWorkspace: kind === 'importWorkspace' ? replace : async () => null,
      exportWorkspace: async () => true,
      chooseDirectory: async () => null,
    };
    localStorage.setItem(
      'capsio.ui.v1',
      JSON.stringify({
        version: 1,
        projectId: 'restore-project',
        space: 'personal',
        locations: {},
        dock: 'notes',
        dockOpen: true,
        leftWidth: 240,
        rightWidth: 340,
      }),
    );
    const store = createWorkspaceStore(adapter);
    const user = userEvent.setup();
    render(<App store={store} />);
    // The project's old note moves into documents as the project opens.
    await waitFor(() =>
      expect((disk.records[0] as { migratedTo?: string }).migratedTo).toBe('note-same-note'),
    );
    await waitFor(() => expect(store.getState().dirty).toBe(false));
    const savesBefore = save.mock.calls.length;

    await user.click(screen.getByRole('button', { name: '账号与设置' }));
    await user.click(screen.getByRole('menuitem', { name: '设置' }));
    await user.click(screen.getByRole('button', { name: '数据与备份' }));
    await user.click(
      within(screen.getByRole('dialog', { name: '设置' })).getByRole('button', { name: action }),
    );
    await user.click(
      within(await screen.findByRole('dialog', { name: '确认操作' })).getByRole('button', {
        name: '确认',
      }),
    );
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    await waitFor(() => expect(store.getState().busy).toBe(false));
    expect(store.getState().data?.records[0].body).toBe('恢复后的权威正文');
    await user.click(screen.getByRole('button', { name: '关闭弹窗' }));

    // The next save builds on the replacement.
    await act(async () => {
      await store.getState().update((data) => {
        data.projects[0].question = '恢复之后的修改';
      });
    });
    await waitFor(() => expect(save.mock.calls.length).toBeGreaterThan(savesBefore));
    expect(disk.records[0]).toMatchObject({ id: 'same-note', body: '恢复后的权威正文' });
    expect(disk.projects[0].question).toBe('恢复之后的修改');
    expect(JSON.stringify(save.mock.calls.slice(savesBefore))).not.toContain('恢复前的旧正文');
  },
);

it('collapses the left sidebar into an icon rail when compressed without closing workspace content', async () => {
  const initial = emptyWorkspace();
  initial.projects.push({
    id: 'rail-project',
    name: 'Rail Project',
    question: '',
    space: 'personal',
    createdAt: '2026-10-07',
  });
  localStorage.setItem(
    'capsio.ui.v2',
    JSON.stringify({
      version: 2,
      projectId: 'rail-project',
      space: 'personal',
      locations: {},
      dock: 'assistant',
      dockOpen: false,
      sidebarWidth: 232,
      leftWidth: 240,
      rightWidth: 340,
    }),
  );
  const adapter: WorkspaceBackend = {
    load: async () => ({ workspace: initial, directory: 'test/data', legacyAvailable: false }),
    save: async (value) => value,
    restore: async () => initial,
    migrateLegacy: async () => initial,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const user = userEvent.setup();
  render(<App store={createWorkspaceStore(adapter)} />);
  const sidebar = await screen.findByRole('complementary', { name: '工作区导航' });
  const sash = screen.getByRole('separator', { name: '调整侧边栏宽度' });
  expect(sidebar.getAttribute('data-collapsed')).toBeNull();
  expect(sash.getAttribute('aria-valuenow')).toBe('232');

  // Compressing past the collapse threshold turns the sidebar into an icon rail instead of unmounting it.
  sash.focus();
  for (let i = 0; i < 8; i++) await user.keyboard('{ArrowLeft}');
  expect(
    screen.getByRole('complementary', { name: '工作区导航' }).getAttribute('data-collapsed'),
  ).toBe('true');
  expect(sash.getAttribute('aria-valuenow')).toBe('52');
  // Icon buttons remain reachable in rail mode; clicking the active module opens the quick drawer,
  // Escape closes it, and Home expands the sidebar again.
  const litBtn = screen.getByRole('button', { name: '文献' });
  expect(litBtn).toBeTruthy();
  expect(screen.getByRole('button', { name: '账号与设置' })).toBeTruthy();
  await user.click(litBtn);
  expect(screen.getByRole('complementary', { name: '工作区导航' }).getAttribute('data-peek')).toBe(
    'true',
  );
  await user.keyboard('{Escape}');
  expect(
    screen.getByRole('complementary', { name: '工作区导航' }).getAttribute('data-peek'),
  ).toBeNull();
  sash.focus();
  await user.keyboard('{Home}');
  expect(
    screen.getByRole('complementary', { name: '工作区导航' }).getAttribute('data-collapsed'),
  ).toBeNull();
});

it('opens the in-app AutoBug feedback modal directly from the sidebar account menu', async () => {
  const adapter: WorkspaceBackend = {
    load: async () => ({
      workspace: emptyWorkspace(),
      directory: 'test/data',
      legacyAvailable: false,
    }),
    save: async (value) => value,
    restore: async () => emptyWorkspace(),
    migrateLegacy: async () => emptyWorkspace(),
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const user = userEvent.setup();
  render(<App store={createWorkspaceStore(adapter)} />);
  const trigger = await screen.findByRole('button', { name: '账号与设置' });
  await user.click(trigger);
  await user.click(screen.getByRole('menuitem', { name: '反馈问题' }));
  expect(await screen.findByRole('dialog', { name: '反馈问题与建议' })).toBeTruthy();
});
