import { act, cleanup, render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { clearToasts } from '../../components/feedback';
import { LocalLiterature } from './LocalLiterature';
import { emptyWorkspace } from '../../domain/workspace';
import { createWorkspaceStore } from '../../stores/workspace';
import type { WorkspaceBackend } from '../../platform/desktop';
import type { ResearchBackend } from '../../platform/research';
import type { LibraryBackend, LibraryScan } from '../../platform/library';
import { browserCommand } from '../../platform/browser-pane';
import {
  emptyLocalSession,
  openLocalPdf,
  closeLocalTab,
  closeLocalNote,
  selectLocalTab,
  paperNote,
} from './local-session';
import { translationTab } from '../translation';
import { getFileRuntime } from '../../editor/sessions';
import { noteFiles } from '../../platform/library';
import type { WorkContext } from '../../domain/context';
import { WorkspaceStoreProvider } from '../../stores/context';

vi.mock('../../reader/PdfReader', () => ({
  default: ({ title, onContext }: { title: string; onContext(context: WorkContext): void }) => (
    <div aria-label="Test PDF">
      {title}
      <button
        aria-label="Test PDF selection"
        onClick={() =>
          onContext({
            workspace: 'literature',
            title,
            resourceId: 'a',
            page: 3,
            text: 'Page text',
            selection: 'Selected passage',
          })
        }
      >
        Select
      </button>
    </div>
  ),
}));
vi.mock('../../platform/browser-pane', () => ({
  browserCommand: vi.fn(async () => []),
  browserEvents: async () => () => {},
  browserLayout: async () => {},
  hideBrowsers: async () => {},
}));
afterEach(() => {
  cleanup();
  clearToasts();
  localStorage.clear();
});
async function fixture(requestedPaper?: string) {
  const data = emptyWorkspace();
  const project = {
    id: crypto.randomUUID(),
    name: 'Test library',
    question: '',
    createdAt: '',
    space: 'personal',
  };
  data.projects.push(project);
  const storage: WorkspaceBackend = {
    load: async () => ({ workspace: data, directory: '', legacyAvailable: false }),
    save: async (data) => data,
    restore: async () => data,
    migrateLegacy: async () => data,
    importWorkspace: async () => null,
    exportWorkspace: async () => true,
    chooseDirectory: async () => null,
  };
  const store = createWorkspaceStore(storage);
  await store.getState().load();
  const scan: LibraryScan = {
    root: 'F:/isolated',
    warnings: [],
    entries: [
      {
        path: 'a.pdf',
        name: 'a.pdf',
        directory: false,
        pdf: true,
        note: false,
        size: 10,
        paperId: 'a',
      },
      {
        path: 'a.notes.md',
        name: 'a.notes.md',
        directory: false,
        pdf: false,
        note: true,
        size: 10,
        paperId: 'a',
      },
      {
        path: 'b.pdf',
        name: 'b.pdf',
        directory: false,
        pdf: true,
        note: false,
        size: 10,
        paperId: 'b',
      },
      {
        path: 'notes.md',
        name: 'notes.md',
        directory: false,
        pdf: false,
        note: false,
        size: 18,
        paperId: null,
      },
    ],
    papers: [
      { id: 'a', path: 'a.pdf', notePath: 'a.notes.md', fingerprint: 'one' },
      { id: 'b', path: 'b.pdf', notePath: 'b.notes.md', fingerprint: 'two' },
    ],
  };
  const library: LibraryBackend = {
    choose: async () => scan,
    command: vi.fn(async () => scan),
    open: async (_p, path) => scan.papers.find((p) => p.path === path)!,
    pdf: async () => new Uint8Array(),
    readFile: vi.fn(async (_p, path) => ({
      path,
      content: '# Local notes\n\nOpened in Capsio.',
      version: 'v1',
    })),
    note: async () => ({ content: 'existing note', revision: 'v1' }),
    saveNote: vi.fn(async (_p, _id, content) => ({ content, revision: 'v2' })),
    external: vi.fn(async () => {}),
    importFile: vi.fn(async () => scan),
    changed: async () => () => {},
  };
  const backend: ResearchBackend = {
    listFiles: async () => [],
    readFile: vi.fn(),
    writeFile: vi.fn(),
    importPdf: async () => null,
    readPdf: async () => new Uint8Array(),
    gitStatus: async () => [],
    listModels: async () => [],
    testModel: async () => {},
    askAI: async () => '',
  };
  const onContext = vi.fn();
  function Host({
    requestedNewBrowser,
    onNewBrowserHandled,
  }: {
    requestedNewBrowser?: boolean;
    onNewBrowserHandled?: () => void;
  }) {
    return (
      <WorkspaceStoreProvider store={store}>
        <LocalLiterature
          project={project}
          backend={backend}
          library={library}
          requestedPaper={requestedPaper}
          requestedNewBrowser={requestedNewBrowser}
          onNewBrowserHandled={onNewBrowserHandled}
          width={240}
          onContext={onContext}
        />
      </WorkspaceStoreProvider>
    );
  }
  return { Host, library, project, scan, onContext, user: userEvent.setup() };
}
it('keeps the sidebar bounded and mounts the PDF in a separate flexible reading area', async () => {
  const style = document.createElement('style');
  style.textContent = readFileSync('src/features/literature/local-literature.css', 'utf8');
  document.head.append(style);
  try {
    const { Host, user } = await fixture();
    render(<Host />);
    await user.click(await screen.findByRole('treeitem', { name: 'a.pdf' }));
    const pdf = await screen.findByLabelText('Test PDF');
    const sidebar = screen.getByRole('complementary', { name: '本地文献目录' });
    const reader = screen.getByRole('tabpanel', { name: '文献呈现区' });
    expect(sidebar.contains(pdf)).toBe(false);
    expect(reader.contains(pdf)).toBe(true);
    expect(getComputedStyle(sidebar).flexGrow).toBe('0');
    expect(getComputedStyle(sidebar).flexShrink).toBe('0');
    expect(getComputedStyle(reader.closest('.local-library-center')!).flexGrow).toBe('1');
    expect(getComputedStyle(sidebar.parentElement!).flexDirection).toBe('row');
  } finally {
    style.remove();
  }
});
it('passes PDF page text and selection through to the global assistant', async () => {
  const { Host, onContext, user } = await fixture();
  render(<Host />);
  await user.click(await screen.findByRole('treeitem', { name: 'a.pdf' }));
  await user.click(await screen.findByRole('button', { name: 'Test PDF selection' }));
  expect(onContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 3, text: 'Page text', selection: 'Selected passage' }),
  );
});
it('updates an open Markdown tab and its reader when the file is renamed', async () => {
  const { Host, library, project, scan, user } = await fixture();
  render(<Host />);
  const file = await screen.findByRole('treeitem', { name: 'notes.md' });
  await user.click(file);
  await screen.findByRole('article', { name: 'Markdown 预览' });
  vi.mocked(library.command).mockResolvedValueOnce({
    ...scan,
    entries: scan.entries.map((entry) =>
      entry.path === 'notes.md' ? { ...entry, path: 'renamed.md', name: 'renamed.md' } : entry,
    ),
  });
  fireEvent.contextMenu(file);
  await user.click(await screen.findByRole('menuitem', { name: '重命名' }));
  // The name is edited where it stands in the tree, not in a dialog.
  expect(screen.queryByRole('dialog', { name: '重命名' })).toBeNull();
  const field = await screen.findByRole('textbox', { name: '名称' });
  await user.clear(field);
  await user.type(field, 'renamed.md{Enter}');
  await waitFor(() => expect(library.readFile).toHaveBeenCalledWith(project.id, 'renamed.md'));
  expect(screen.getByRole('tab', { name: 'renamed.md' })).toBeTruthy();
  expect(screen.queryByRole('tab', { name: 'notes.md' })).toBeNull();
});
it('renames in the tree with Enter, refuses a taken name inline and cancels with Escape', async () => {
  const { Host, library, project, scan, user } = await fixture();
  render(<Host />);
  const file = await screen.findByRole('treeitem', { name: 'notes.md' });
  await user.click(file);
  await screen.findByRole('article', { name: 'Markdown 预览' });
  await user.keyboard('{F2}');
  const field = await screen.findByRole('textbox', { name: '名称' });
  await user.clear(field);
  await user.type(field, 'a.pdf{Enter}');
  expect((await screen.findByRole('alert')).textContent).toContain('已存在');
  expect(library.command).not.toHaveBeenCalledWith(
    project.id,
    expect.objectContaining({ op: 'transfer' }),
  );
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '名称' })).toBeNull());
  expect(screen.getByRole('treeitem', { name: 'notes.md' })).toBeTruthy();
  expect(scan.entries.some((entry) => entry.path === 'notes.md')).toBe(true);
});
it('takes a rename back from the undo offer by moving the file to where it was', async () => {
  const { Host, library, project, scan, user } = await fixture();
  render(<Host />);
  await user.click(await screen.findByRole('treeitem', { name: 'notes.md' }));
  await screen.findByRole('article', { name: 'Markdown 预览' });
  vi.mocked(library.command).mockResolvedValueOnce({
    ...scan,
    entries: scan.entries.map((entry) =>
      entry.path === 'notes.md' ? { ...entry, path: 'renamed.md', name: 'renamed.md' } : entry,
    ),
  });
  await user.keyboard('{F2}');
  const field = await screen.findByRole('textbox', { name: '名称' });
  await user.clear(field);
  await user.type(field, 'renamed.md{Enter}');
  await screen.findByText('已重命名为“renamed.md”');
  vi.mocked(library.command).mockResolvedValueOnce(scan);
  await user.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(() =>
    expect(library.command).toHaveBeenLastCalledWith(project.id, {
      op: 'transfer',
      path: 'renamed.md',
      destination: 'notes.md',
      copy: false,
    }),
  );
  await waitFor(() => expect(screen.getByRole('treeitem', { name: 'notes.md' })).toBeTruthy());
});
it('ignores a Markdown response after switching to another document', async () => {
  const { Host, library, onContext, user } = await fixture();
  let resolve!: (value: { path: string; content: string; version: string }) => void;
  vi.mocked(library.readFile!).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render(<Host />);
  await user.click(await screen.findByRole('treeitem', { name: 'notes.md' }));
  await waitFor(() => expect(library.readFile).toHaveBeenCalled());
  await user.click(screen.getByRole('treeitem', { name: 'b.pdf' }));
  await screen.findByLabelText('Test PDF');
  await act(async () =>
    resolve({ path: 'notes.md', content: 'Stale Markdown response', version: 'v1' }),
  );
  expect(onContext).not.toHaveBeenCalledWith(
    expect.objectContaining({ text: 'Stale Markdown response' }),
  );
  expect(onContext).toHaveBeenLastCalledWith(expect.objectContaining({ resourceId: 'b' }));
});
it('closes PDF and note tabs only after a paired deletion succeeds', async () => {
  const { Host, library, scan, project, user } = await fixture();
  render(<Host />);
  const entry = await screen.findByRole('treeitem', { name: 'a.pdf' });
  await user.click(entry);
  expect(screen.queryByRole('textbox', { name: '论文笔记正文' })).toBeNull();
  fireEvent.contextMenu(entry);
  await user.click(await screen.findByRole('menuitem', { name: '打开论文笔记' }));
  await screen.findByRole('textbox', { name: '论文笔记正文' });
  vi.mocked(library.command).mockResolvedValueOnce({
    ...scan,
    entries: scan.entries.filter((e) => !['a.pdf', 'a.notes.md'].includes(e.path)),
    papers: scan.papers.filter((p) => p.id !== 'a'),
  });
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'a.pdf' }));
  await user.click(await screen.findByRole('menuitem', { name: '移入回收站' }));
  await user.click(
    within(await screen.findByRole('dialog', { name: '确认操作' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '论文笔记正文' })).toBeNull());
  expect(screen.queryByRole('tab', { name: 'a.pdf' })).toBeNull();
  expect(screen.queryByRole('treeitem', { name: 'a.notes.md' })).toBeNull();
  expect(screen.getByRole('treeitem', { name: 'b.pdf' })).toBeTruthy();
  expect(library.command).toHaveBeenCalledWith(project.id, { op: 'delete', path: 'a.pdf' });
  expect(getFileRuntime(noteFiles(library)).sessions.size).toBe(0);
});
it('offers deletion from PDF tabs and preserves notes on failure', async () => {
  const { Host, library, user } = await fixture();
  render(<Host />);
  const entry = await screen.findByRole('treeitem', { name: 'a.pdf' });
  await user.click(entry);
  fireEvent.contextMenu(entry);
  await user.click(await screen.findByRole('menuitem', { name: '打开论文笔记' }));
  await screen.findByRole('textbox', { name: '论文笔记正文' });
  vi.mocked(library.command).mockRejectedValueOnce(new Error('trash unavailable'));
  const tab = within(screen.getByRole('tablist', { name: '文献标签页' })).getByRole('tab', {
    name: 'a.pdf',
  });
  fireEvent.contextMenu(tab, { clientX: 100, clientY: 100 });
  await user.click(await screen.findByRole('menuitem', { name: '移入回收站' }));
  const dialog = await screen.findByRole('dialog', { name: '确认操作' });
  expect(within(dialog).getByText('将“a.pdf”及对应笔记移入系统回收站？')).toBeTruthy();
  await user.click(within(dialog).getByRole('button', { name: '确认' }));
  await screen.findByText('trash unavailable');
  expect(tab.isConnected).toBe(true);
  expect((screen.getByRole('textbox', { name: '论文笔记正文' }) as HTMLTextAreaElement).value).toBe(
    'existing note',
  );
  expect(getFileRuntime(noteFiles(library)).sessions.size).toBe(1);
});
it('opens a requested source only after its local binding is available', async () => {
  const { Host } = await fixture('b');
  render(<Host />);
  expect(
    await within(screen.getByRole('tablist', { name: '文献标签页' })).findByRole('tab', {
      name: 'b.pdf',
    }),
  ).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '论文笔记正文' })).toBeNull();
});

it('opens Markdown literature files in the center instead of launching an external app', async () => {
  const { Host, library, user } = await fixture();
  render(<Host />);
  await user.click(await screen.findByRole('treeitem', { name: 'notes.md' }));
  await screen.findByRole('article', { name: 'Markdown 预览' });
  expect(screen.getByText('Local notes')).toBeTruthy();
  expect(library.external).not.toHaveBeenCalled();
});

it('copies external files into the folder under the pointer', async () => {
  const { Host, library, scan, user } = await fixture();
  scan.entries.unshift({
    path: 'Reading',
    name: 'Reading',
    directory: true,
    pdf: false,
    note: false,
    size: 0,
    paperId: null,
  });
  render(<Host />);
  const folder = await screen.findByRole('treeitem', { name: 'Reading' });
  const file = new File(['%PDF-1.4 test'], '中文论文.pdf', { type: 'application/pdf' });
  const transfer = {
    types: ['Files'],
    files: [file],
    items: [{ webkitGetAsEntry: () => ({ isDirectory: false }) }],
    dropEffect: '',
  };
  fireEvent.dragOver(folder, { dataTransfer: transfer });
  expect(screen.getByText('复制到 Reading')).toBeTruthy();
  fireEvent.drop(folder, { dataTransfer: transfer });
  await waitFor(() =>
    expect(library.importFile).toHaveBeenCalledWith(expect.any(String), 'Reading', file),
  );
  await user.click(screen.getByRole('button', { name: '搜索文献' }));
  const search = screen.getByRole('textbox', { name: '搜索文献' });
  expect(search.closest('.library-root-toolbar')).not.toBeNull();
  expect(
    within(search.closest('.library-root-toolbar') as HTMLElement).queryAllByRole('button'),
  ).toHaveLength(0);
});

it('moves a Ctrl-selected bundle and keeps paired notes with their PDFs', async () => {
  const { Host, library, scan, project } = await fixture();
  scan.entries.unshift({
    path: 'Reading',
    name: 'Reading',
    directory: true,
    pdf: false,
    note: false,
    size: 0,
    paperId: null,
  });
  render(<Host />);
  const a = (await screen.findAllByRole('treeitem', { name: 'a.pdf' })).find(
    (item) => item.dataset.treeId === 'a.pdf',
  )!;
  const b = screen.getByRole('treeitem', { name: 'b.pdf' });
  fireEvent.click(a, { ctrlKey: true });
  fireEvent.click(b, { ctrlKey: true });
  expect(screen.getAllByRole('treeitem', { selected: true })).toHaveLength(2);
  expect(screen.queryByLabelText('Test PDF')).toBeNull();
  const transfer = { setData: vi.fn(), types: [], effectAllowed: '', dropEffect: '' };
  fireEvent.dragStart(a, { dataTransfer: transfer });
  fireEvent.drop(screen.getByRole('treeitem', { name: 'Reading' }), { dataTransfer: transfer });
  await waitFor(() =>
    expect(library.command).toHaveBeenCalledWith(project.id, {
      op: 'transfer',
      path: 'b.pdf',
      destination: 'Reading/b.pdf',
      copy: false,
    }),
  );
  expect(library.command).toHaveBeenCalledWith(project.id, {
    op: 'transfer',
    path: 'a.pdf',
    destination: 'Reading/a.pdf',
    copy: false,
  });
  expect(transfer.setData).toHaveBeenCalledWith(
    'application/x-capsio-library',
    '["a.pdf","b.pdf"]',
  );
  expect(screen.queryByRole('button', { name: '刷新' })).toBeNull();
  expect(screen.queryByRole('button', { name: '导入 PDF' })).toBeNull();
  expect(screen.queryByText('旧资料')).toBeNull();
});

it.each(['a.pdf', 'a.notes.md'])(
  'checks a conflicting %s before moving any file in a Shift-selected range',
  async (name) => {
    const { Host, library, scan } = await fixture();
    scan.entries.push({
      ...scan.entries[0],
      path: `Reading/${name}`,
      name,
      pdf: name.endsWith('.pdf'),
      note: name.endsWith('.notes.md'),
    });
    scan.entries.unshift({
      path: 'Reading',
      name: 'Reading',
      directory: true,
      pdf: false,
      note: false,
      size: 0,
      paperId: null,
    });
    render(<Host />);
    const a = (await screen.findAllByRole('treeitem', { name: 'a.pdf' })).find(
      (item) => item.dataset.treeId === 'a.pdf',
    )!;
    fireEvent.click(a, { ctrlKey: true });
    fireEvent.click(screen.getByRole('treeitem', { name: 'b.pdf' }), { shiftKey: true });
    const transfer = { setData: vi.fn(), types: [] };
    fireEvent.dragStart(a, { dataTransfer: transfer });
    fireEvent.drop(screen.getByRole('treeitem', { name: 'Reading' }), { dataTransfer: transfer });
    await screen.findByText(`目标文件已存在：Reading/${name}`);
    expect(
      vi.mocked(library.command).mock.calls.filter(([, operation]) => operation.op === 'transfer'),
    ).toHaveLength(0);
  },
);

it('highlights matching literature in place without hiding other folders, and supports stepping and clearing', async () => {
  const { Host, scan, user } = await fixture();
  scan.entries.unshift(entry('Reading', true));
  render(<Host />);
  await screen.findByRole('treeitem', { name: 'a.pdf' });
  await user.click(screen.getByRole('button', { name: '搜索文献' }));
  await user.type(screen.getByRole('textbox', { name: '搜索文献' }), 'a.pdf{Enter}');
  expect(screen.queryByRole('textbox', { name: '搜索文献' })).toBeNull();
  expect(screen.getByRole('button', { name: '新建文件夹' })).toBeTruthy();
  // Non-matching files and folders stay visible so the matched paper can be moved directly.
  const matched = screen.getByRole('treeitem', { name: 'a.pdf' });
  const other = screen.getByRole('treeitem', { name: 'b.pdf' });
  const folder = screen.getByRole('treeitem', { name: 'Reading' });
  expect(matched.getAttribute('data-search-match')).toBe('true');
  expect(matched.getAttribute('data-search-current')).toBe('true');
  expect(other.getAttribute('data-search-match')).toBeNull();
  expect(folder).toBeTruthy();
  expect(screen.getByRole('status', { name: '文献搜索结果' }).textContent).toContain('1/1');
  await user.click(screen.getByRole('button', { name: '搜索文献' }));
  expect((screen.getByRole('textbox', { name: '搜索文献' }) as HTMLInputElement).value).toBe(
    'a.pdf',
  );
  await user.click(screen.getByRole('complementary', { name: '本地文献目录' }));
  expect(screen.queryByRole('textbox', { name: '搜索文献' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '清除搜索' }));
  expect(
    screen.getByRole('treeitem', { name: 'a.pdf' }).getAttribute('data-search-match'),
  ).toBeNull();
  expect(screen.queryByRole('status', { name: '文献搜索结果' })).toBeNull();
});

it('allows mouse wheel scrolling while pointer-dragging a paper and moves it on release', async () => {
  const { Host, library, project, scan } = await fixture();
  scan.entries.unshift(entry('Reading', true));
  const { container } = render(<Host />);
  const paper = await screen.findByRole('treeitem', { name: 'a.pdf' });
  const folder = screen.getByRole('treeitem', { name: 'Reading' });
  const treeEl = container.querySelector('.local-file-tree') as HTMLDivElement;

  Object.defineProperty(treeEl, 'scrollHeight', { value: 1200, configurable: true });
  Object.defineProperty(treeEl, 'clientHeight', { value: 300, configurable: true });
  treeEl.scrollTop = 100;
  vi.spyOn(treeEl, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    right: 240,
    bottom: 300,
    width: 240,
    height: 300,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  const origElementsFromPoint = document.elementsFromPoint;
  document.elementsFromPoint = vi.fn(() => [folder, treeEl]);
  try {
    fireEvent.pointerDown(paper, { button: 0, clientX: 60, clientY: 120 });
    fireEvent.pointerMove(window, { clientX: 60, clientY: 140 });
    expect(document.body.classList.contains('is-library-pointer-dragging')).toBe(true);
    expect(within(treeEl).getByText('移动到 Reading')).toBeTruthy();

    fireEvent.wheel(window, { deltaY: 120, deltaMode: 0 });
    expect(treeEl.scrollTop).toBe(220);

    fireEvent.pointerUp(window, { clientX: 60, clientY: 140 });
    await waitFor(() =>
      expect(library.command).toHaveBeenCalledWith(project.id, {
        op: 'transfer',
        path: 'a.pdf',
        destination: 'Reading/a.pdf',
        copy: false,
      }),
    );
    expect(document.body.classList.contains('is-library-pointer-dragging')).toBe(false);
  } finally {
    document.elementsFromPoint = origElementsFromPoint;
  }
});

it('opens a visual folder picker from context menu Move-to and moves the paper into the chosen folder', async () => {
  const { Host, library, project, scan, user } = await fixture();
  scan.entries.unshift(entry('Reading', true));
  render(<Host />);
  const paper = await screen.findByRole('treeitem', { name: 'a.pdf' });
  fireEvent.contextMenu(paper);
  await user.click(await screen.findByRole('menuitem', { name: '移动到' }));
  const modal = await screen.findByRole('dialog', { name: '移动到文件夹' });
  await user.click(within(modal).getByRole('option', { name: /Reading/ }));
  await user.click(within(modal).getByRole('button', { name: '移动到“Reading”' }));
  await waitFor(() =>
    expect(library.command).toHaveBeenCalledWith(project.id, {
      op: 'transfer',
      path: 'a.pdf',
      destination: 'Reading/a.pdf',
      copy: false,
    }),
  );
});

it('rejects directory drops without starting a partial import', async () => {
  const { Host, library } = await fixture();
  render(<Host />);
  const entry = await screen.findByRole('treeitem', { name: 'a.pdf' });
  fireEvent.drop(entry, {
    dataTransfer: {
      types: ['Files'],
      files: [],
      items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }],
    },
  });
  await screen.findByRole('alert');
  expect(library.importFile).not.toHaveBeenCalled();
});
it('does not auto-open notes when clicking a paper and opens notes on demand via context menu', async () => {
  const { Host, user } = await fixture();
  render(<Host />);
  const entry = await screen.findByRole('treeitem', { name: 'a.pdf' });
  await user.click(entry);
  expect(
    await within(screen.getByRole('tablist', { name: '文献标签页' })).findByRole('tab', {
      name: 'a.pdf',
    }),
  ).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '论文笔记正文' })).toBeNull();
  fireEvent.contextMenu(entry);
  await user.click(await screen.findByRole('menuitem', { name: '打开论文笔记' }));
  await screen.findByRole('textbox', { name: '论文笔记正文' });
  const notes = within(screen.getByRole('tablist', { name: '论文笔记标签' }));
  await user.click(notes.getByRole('button', { name: '关闭 a.pdf' }));
  expect(screen.queryByRole('textbox', { name: '论文笔记正文' })).toBeNull();
  await user.click(
    within(screen.getByRole('tablist', { name: '文献标签页' })).getByRole('button', {
      name: '关闭 a.pdf',
    }),
  );
  await user.click(screen.getByRole('treeitem', { name: 'a.pdf' }));
  expect(
    await within(screen.getByRole('tablist', { name: '文献标签页' })).findByRole('tab', {
      name: 'a.pdf',
    }),
  ).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '论文笔记正文' })).toBeNull();
});
it('keeps failed note saves visible and blocks closing the note', async () => {
  const { Host, user, library } = await fixture();
  render(<Host />);
  const entry = await screen.findByRole('treeitem', { name: 'a.pdf' });
  await user.click(entry);
  fireEvent.contextMenu(entry);
  await user.click(await screen.findByRole('menuitem', { name: '打开论文笔记' }));
  const input = await screen.findByRole('textbox', { name: '论文笔记正文' });
  await user.type(input, ' draft');
  vi.mocked(library.saveNote).mockRejectedValue(new Error('external edit conflict'));
  await user.click(
    within(screen.getByRole('tablist', { name: '论文笔记标签' })).getByRole('button', {
      name: '关闭 a.pdf',
    }),
  );
  await waitFor(() => expect(library.saveNote).toHaveBeenCalled());
  expect((screen.getByRole('textbox', { name: '论文笔记正文' }) as HTMLTextAreaElement).value).toBe(
    'existing note draft',
  );
});
it('opens a real context menu and shows only the library in the sidebar', async () => {
  const { Host, user, library } = await fixture();
  render(<Host />);
  const entry = await screen.findByRole('treeitem', { name: 'a.pdf' });
  fireEvent.contextMenu(entry, { clientX: 100, clientY: 100 });
  await screen.findByRole('menuitem', { name: '打开论文笔记' });
  await user.click(screen.getByRole('menuitem', { name: '复制' }));
  expect(screen.queryByRole('button', { name: '订阅' })).toBeNull();
  expect(library.command).toHaveBeenCalledWith(expect.any(String), { op: 'scan' });
});
it('opens a new browser tab when the title bar asks for one', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(browserCommand).mockImplementation(async (request) =>
    request.op === 'open'
      ? ({ id: 'web-1', projectId: '', url: '', title: '' } as never)
      : ([] as never),
  );
  const { Host } = await fixture();
  const handled = vi.fn();
  render(<Host requestedNewBrowser onNewBrowserHandled={handled} />);
  expect(
    await within(screen.getByRole('tablist', { name: '文献标签页' })).findByRole('tab', {
      name: '浏览器新页',
    }),
  ).toBeTruthy();
  expect(handled).toHaveBeenCalledTimes(1);
  expect(browserCommand).toHaveBeenCalledWith(expect.objectContaining({ op: 'open' }));
  vi.mocked(browserCommand).mockImplementation(async () => [] as never);
  vi.unstubAllGlobals();
});
it('does not auto-open notes on PDF open, focuses an already-open note, and retains note buffers', async () => {
  let s = openLocalPdf(emptyLocalSession(), 'id', 'old.pdf');
  expect(s.notes).toEqual([]);
  expect(s.showNotes).toBe(false);
  expect(openLocalPdf(closeLocalTab(s, 'pdf:id'), 'id', 'renamed.pdf').notes).toEqual([]);
  s = { ...s, notes: ['other', 'id'], activeNote: 'other', showNotes: true };
  expect(openLocalPdf(s, 'id', 'renamed.pdf').activeNote).toBe('id');
  const { library, project } = await fixture();
  const session = paperNote(library, project.id, 'id');
  await session.load();
  session.edit('draft');
  expect(paperNote(library, project.id, 'id')).toBe(session);
  await session.save();
  expect(session.getSnapshot().dirty).toBe(false);
});

const entry = (path: string, directory = false) => ({
  path,
  name: path.split('/').at(-1)!,
  directory,
  pdf: false,
  note: false,
  size: directory ? 0 : 1,
  paperId: null,
});

it('lists folders before files, each in natural name order', async () => {
  const { Host, scan } = await fixture();
  scan.entries.push(
    entry('paper10.md'),
    entry('zeta', true),
    entry('paper2.md'),
    entry('Alpha', true),
  );
  render(<Host />);
  await screen.findByRole('treeitem', { name: 'Alpha' });
  const ids = screen.getAllByRole('treeitem').map((item) => item.dataset.treeId);
  expect(ids.slice(0, 2)).toEqual(['Alpha', 'zeta']);
  expect(ids.indexOf('paper2.md')).toBeLessThan(ids.indexOf('paper10.md'));
});

it('names a new folder in place after the existing folders and creates it on Enter', async () => {
  const { Host, library, project, scan, user } = await fixture();
  scan.entries.unshift(entry('Reading', true));
  render(<Host />);
  await screen.findByRole('treeitem', { name: 'Reading' });
  await user.click(screen.getByRole('button', { name: '新建文件夹' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  const input = screen.getByRole('textbox', { name: '文件夹名称' });
  expect(document.activeElement).toBe(input);
  expect(screen.getAllByRole('treeitem')[1]).toBe(input.closest('[role="treeitem"]'));
  await user.type(input, 'reading{Enter}');
  expect(screen.getByText('此位置已存在文件或文件夹“reading”。')).toBeTruthy();
  await user.clear(input);
  await user.type(input, 'Survey{Enter}');
  await waitFor(() =>
    expect(library.command).toHaveBeenCalledWith(project.id, { op: 'mkdir', path: 'Survey' }),
  );
  expect(screen.queryByRole('textbox', { name: '文件夹名称' })).toBeNull();
  expect(
    vi.mocked(library.command).mock.calls.filter(([, operation]) => operation.op === 'mkdir'),
  ).toHaveLength(1);
});

it('creates inside the selected folder until empty space is clicked, then at the root', async () => {
  const { Host, library, project, scan, user } = await fixture();
  scan.entries.unshift(entry('Reading', true));
  const { container } = render(<Host />);
  await user.click(await screen.findByRole('treeitem', { name: 'Reading' }));
  await user.click(screen.getByRole('button', { name: '新建文件夹' }));
  const nested = screen.getByRole('textbox', { name: '文件夹名称' });
  expect(nested.closest('[role="treeitem"]')!.getAttribute('aria-level')).toBe('2');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('textbox', { name: '文件夹名称' })).toBeNull();
  await user.click(container.querySelector('.local-file-tree')!);
  expect(screen.queryAllByRole('treeitem', { selected: true })).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '新建文件夹' }));
  const root = screen.getByRole('textbox', { name: '文件夹名称' });
  expect(root.closest('[role="treeitem"]')!.getAttribute('aria-level')).toBe('1');
  await user.type(root, 'Survey{Enter}');
  await waitFor(() =>
    expect(library.command).toHaveBeenCalledWith(project.id, { op: 'mkdir', path: 'Survey' }),
  );
});

it('puts quick actions on each paper row of the library table', async () => {
  const { Host, user } = await fixture();
  render(<Host />);
  const row = (await screen.findAllByRole('row')).find(
    (item) => item.getAttribute('data-library-row') === 'a.pdf',
  )!;
  expect(within(row).getByRole('button', { name: '全文翻译' })).toBeTruthy();
  expect(within(row).getByRole('button', { name: '更多' })).toBeTruthy();
  await user.click(within(row).getByRole('button', { name: '打开论文笔记' }));
  await screen.findByRole('textbox', { name: '论文笔记正文' });
  // A row action does not also open the paper.
  expect(
    within(screen.getByRole('tablist', { name: '文献标签页' })).queryByRole('tab', {
      name: 'a.pdf',
    }),
  ).toBeNull();
});

it('raises a batch bar for several selected files and trashes them after one confirmation', async () => {
  const { Host, library, project, user } = await fixture();
  render(<Host />);
  const bar = await screen.findByRole('toolbar', { name: '批量操作' });
  expect(bar.getAttribute('data-open')).toBe('false');
  const rows = await screen.findAllByRole('row');
  const named = (path: string) =>
    rows.find((item) => item.getAttribute('data-library-row') === path)!;
  await user.click(named('a.pdf'));
  await user.keyboard('{Control>}');
  await user.click(named('b.pdf'));
  await user.keyboard('{/Control}');
  expect(bar.getAttribute('data-open')).toBe('true');
  expect(within(bar).getByText('已选 2 项')).toBeTruthy();
  await user.click(within(bar).getByRole('button', { name: '移入回收站' }));
  await user.click(
    within(await screen.findByRole('dialog', { name: '确认操作' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() =>
    expect(library.command).toHaveBeenCalledWith(project.id, { op: 'delete', path: 'b.pdf' }),
  );
  expect(library.command).toHaveBeenCalledWith(project.id, { op: 'delete', path: 'a.pdf' });
});

it('says "松开导入" over the page while files are dragged in, and imports with a progress card', async () => {
  const { Host, library, project } = await fixture();
  const { container } = render(<Host />);
  await screen.findByRole('treeitem', { name: 'a.pdf' });
  const page = container.querySelector('.local-library')!;
  const overlay = container.querySelector('.library-drop-overlay')!;
  expect(overlay.getAttribute('data-open')).toBe('false');
  fireEvent.dragOver(page, { dataTransfer: { types: ['Files'] } });
  expect(overlay.getAttribute('data-open')).toBe('true');
  expect(within(overlay as HTMLElement).getByText('松开导入')).toBeTruthy();
  const file = new File(['%PDF'], 'new.pdf', { type: 'application/pdf' });
  fireEvent.drop(screen.getByRole('tabpanel', { name: '文献呈现区' }), {
    dataTransfer: { types: ['Files'], files: [file], items: [] },
  });
  expect(overlay.getAttribute('data-open')).toBe('false');
  await waitFor(() => expect(library.importFile).toHaveBeenCalledWith(project.id, '', file));
  expect(await screen.findByText('已导入 1 个文件')).toBeTruthy();
});

it('closes note tabs to the adjacent tab and auto-syncs right-pane translations when switching papers', () => {
  let s = emptyLocalSession();
  s = openLocalPdf(s, 'a', 'a.pdf');
  s = openLocalPdf(s, 'b', 'b.pdf');
  s = {
    ...s,
    notes: [translationTab('a'), translationTab('b'), 'a'],
    activeNote: translationTab('a'),
    showNotes: true,
  };
  // Closing the first note tab must activate the adjacent second tab (translationTab('b')), not the last ('a').
  const afterClose = closeLocalNote(s, translationTab('a'));
  expect(afterClose.activeNote).toBe(translationTab('b'));

  // Switching the left paper tab while a translation is active on the right auto-switches the right pane to that paper's translation.
  const synced = selectLocalTab(afterClose, 'pdf:a');
  expect(synced.active).toBe('pdf:a');
  expect(synced.activeNote).toBe(translationTab('a'));
  expect(synced.notes).toContain(translationTab('a'));
});

it('supports tab context menu close-others, Ctrl+W close, Ctrl+Shift+T reopen, and keeps Ctrl+F for the active PDF', async () => {
  const { Host, user } = await fixture();
  const findSpy = vi.fn();
  const onFind = (event: Event) => findSpy((event as CustomEvent).detail);
  window.addEventListener('capsio-pdf-find', onFind);
  try {
    render(<Host />);
    await user.click(await screen.findByRole('treeitem', { name: 'a.pdf' }));
    await user.click(screen.getByRole('treeitem', { name: 'b.pdf' }));
    const tablist = screen.getByRole('tablist', { name: '文献标签页' });
    expect(within(tablist).getByRole('tab', { name: 'a.pdf' })).toBeTruthy();
    expect(within(tablist).getByRole('tab', { name: 'b.pdf' })).toBeTruthy();

    // Right-click a.pdf tab -> Close others keeps only a.pdf.
    fireEvent.contextMenu(within(tablist).getByRole('tab', { name: 'a.pdf' }), {
      clientX: 120,
      clientY: 20,
    });
    await user.click(await screen.findByRole('menuitem', { name: '关闭其他标签' }));
    expect(within(tablist).queryByRole('tab', { name: 'b.pdf' })).toBeNull();
    expect(within(tablist).getByRole('tab', { name: 'a.pdf' })).toBeTruthy();

    // Ctrl+Shift+T reopens b.pdf.
    fireEvent.keyDown(within(tablist).getByRole('tab', { name: 'a.pdf' }), {
      key: 'T',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(within(tablist).getByRole('tab', { name: 'b.pdf' })).toBeTruthy();

    // Pressing Ctrl+F on the active PDF tab dispatches in-document find instead of opening sidebar search.
    fireEvent.keyDown(within(tablist).getByRole('tab', { name: 'b.pdf' }), {
      key: 'f',
      ctrlKey: true,
    });
    expect(findSpy).toHaveBeenCalledWith({ assetId: 'b' });
    expect(screen.queryByRole('textbox', { name: '搜索文献' })).toBeNull();

    // Ctrl+Shift+F still opens library search even while viewing a PDF.
    fireEvent.keyDown(within(tablist).getByRole('tab', { name: 'b.pdf' }), {
      key: 'F',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(screen.getByRole('textbox', { name: '搜索文献' })).toBeTruthy();

    // Ctrl+W closes the active tab (b.pdf) and selects adjacent a.pdf.
    fireEvent.keyDown(within(tablist).getByRole('tab', { name: 'b.pdf' }), {
      key: 'w',
      ctrlKey: true,
    });
    expect(within(tablist).queryByRole('tab', { name: 'b.pdf' })).toBeNull();
    expect(within(tablist).getByRole('tab', { name: 'a.pdf' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  } finally {
    window.removeEventListener('capsio-pdf-find', onFind);
  }
});
