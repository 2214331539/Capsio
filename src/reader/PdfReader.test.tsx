import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { PdfBackend } from '../platform/research';
import { clearToasts } from '../components/feedback';
import PdfReader from './PdfReader';

const links = vi.hoisted(() => ({
  annotations: new Map<number, Record<string, unknown>[]>(),
  getDestination: vi.fn(async () => [{ num: 3, gen: 0 }, { name: 'XYZ' }, 120, 300, null]),
  getPageIndex: vi.fn(async () => 1),
  getOutline: vi.fn<() => Promise<unknown[] | null>>(async () => null),
  render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
  textLayerError: null as Error | null,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', async (importOriginal) => {
  vi.stubGlobal('DOMMatrix', class {});
  const actual = await importOriginal<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>();
  function viewport(scale: number) {
    return {
      width: 600 * scale,
      height: 800 * scale,
      viewBox: [0, 0, 600, 800],
      rotation: 0,
      rawDims: { pageX: 0, pageY: 0, pageWidth: 600, pageHeight: 800 },
      clone: () => viewport(scale),
      convertToViewportPoint: (x: number, y: number) => [x * scale, (800 - y) * scale],
    };
  }
  return {
    ...actual,
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 2,
        pagesMapper: { pagesNumber: 2 },
        getDestination: links.getDestination,
        getOutline: links.getOutline,
        getPageIndex: links.getPageIndex,
        cachedPageNumber: () => null,
        getPage: async (page: number) => ({
          view: [0, 0, 600, 800],
          getViewport: ({ scale }: { scale: number }) => viewport(scale),
          getAnnotations: async () => links.annotations.get(page) ?? [],
          render: links.render,
          getTextContent: async () => ({ items: [{ str: 'Research text' }] }),
        }),
      }),
      destroy: async () => {},
    }),
    TextLayer: class {
      render = async () => {
        if (links.textLayerError) throw links.textLayerError;
      };
      cancel = () => {};
    },
  };
});
beforeEach(() => {
  links.annotations.clear();
  links.textLayerError = null;
  links.getDestination.mockClear();
  links.getPageIndex.mockClear();
  links.getOutline.mockReset().mockResolvedValue(null);
  links.render
    .mockReset()
    .mockImplementation(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
});
beforeAll(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});
afterAll(() => vi.unstubAllGlobals());

function annotation(id: string, target: Record<string, unknown>) {
  return {
    id,
    annotationType: 2,
    rotation: 0,
    rect: [20, 700, 160, 720],
    borderStyle: { width: 0, style: 1, dashArray: [] },
    ...target,
  };
}

function setup() {
  const backend: PdfBackend = {
    readPdf: vi.fn(async () => new Uint8Array([1])),
  };
  const context = vi.fn();
  return {
    backend,
    context,
    reader: (
      <PdfReader
        assetId="asset"
        title="Paper"
        projectId="p"
        paperId="paper"
        backend={backend}
        onContext={context}
        onTool={() => {}}
        compact
      />
    ),
  };
}

it('keeps the painted page during slow zooms and ignores a superseded render', async () => {
  const { reader, context } = setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  const original = host.container.querySelector('canvas');
  let finishOld!: () => void;
  let finishNew!: () => void;
  const cancelled = vi.fn();
  links.render.mockImplementationOnce(() => ({
    promise: new Promise<void>((resolve) => {
      finishOld = resolve;
    }),
    cancel: cancelled,
  }));
  fireEvent.click(screen.getByRole('button', { name: '放大 PDF' }));
  await waitFor(() => expect(finishOld).toBeTypeOf('function'));
  expect(host.container.querySelector('canvas')).toBe(original);
  expect(host.container.querySelector('.pdf-page-frame')?.getAttribute('style')).toContain(
    'scale(1.15)',
  );
  expect(host.container.querySelector('.pdf-loading')).toBeNull();
  links.render.mockImplementationOnce(() => ({
    promise: new Promise<void>((resolve) => {
      finishNew = resolve;
    }),
    cancel: vi.fn(),
  }));
  fireEvent.click(screen.getByRole('button', { name: '放大 PDF' }));
  await waitFor(() => expect(finishNew).toBeTypeOf('function'));
  expect(cancelled).toHaveBeenCalledOnce();
  await act(async () => finishNew());
  const latest = host.container.querySelector('canvas');
  expect(latest).not.toBe(original);
  expect(latest?.style.width).toBe('780px');
  await act(async () => finishOld());
  expect(host.container.querySelector('canvas')).toBe(latest);
});

it('keeps the PDF page visible when the supplemental text layer fails', async () => {
  links.textLayerError = new Error('text layer unavailable');
  const { reader, context } = setup();
  const host = render(reader);

  await waitFor(() => expect(host.container.querySelector('.pdf-page-frame')).not.toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(host.container.querySelector('.pdf-page-frame canvas')).not.toBeNull();
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
});

it('restores page, zoom and scroll when a document tab is remounted', async () => {
  const { reader, context } = setup();
  const user = userEvent.setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  await user.click(screen.getByRole('button', { name: '下一页' }));
  await user.click(screen.getByRole('button', { name: '放大 PDF' }));
  await waitFor(() =>
    expect(context.mock.lastCall?.[0]).toMatchObject({ page: 2, text: 'Research text' }),
  );
  const scroll = host.container.querySelector('.pdf-scroll')!;
  fireEvent.scroll(scroll, { target: { scrollTop: 124, scrollLeft: 31 } });
  host.unmount();
  context.mockClear();
  const next = render(reader);
  await waitFor(() =>
    expect(context.mock.lastCall?.[0]).toMatchObject({ page: 2, text: 'Research text' }),
  );
  expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe('2');
  expect(screen.getByText('115%')).toBeTruthy();
  expect(next.container.querySelector('.pdf-scroll')?.scrollTop).toBe(124);
  expect(next.container.querySelector('.pdf-scroll')?.scrollLeft).toBe(31);
});

it('honors a note-source page target instead of a cached tab position', async () => {
  const { reader, context } = setup();
  const user = userEvent.setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  await user.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(context.mock.lastCall?.[0].page).toBe(2));
  host.unmount();
  localStorage.setItem('capsio.reader.asset', '1');
  context.mockClear();
  render(reader);
  await waitFor(() =>
    expect(context.mock.lastCall?.[0]).toMatchObject({ page: 1, text: 'Research text' }),
  );
  expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe('1');
});

it('scrolls across pages, switches mode at the current page and follows source links without rereading the PDF', async () => {
  const { reader, context, backend } = setup();
  const user = userEvent.setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  await user.click(screen.getByRole('button', { name: '切换为连续滚动' }));
  const pages = host.container.querySelectorAll<HTMLElement>('[data-pdf-page]');
  expect(pages).toHaveLength(2);
  Object.defineProperty(pages[0], 'offsetTop', { value: 24 });
  Object.defineProperty(pages[1], 'offsetTop', { value: 844 });
  const scroll = host.container.querySelector('.pdf-scroll')!;
  Object.defineProperty(scroll, 'clientHeight', { value: 600 });
  fireEvent.scroll(scroll, { target: { scrollTop: 900 } });
  await waitFor(() =>
    expect(context.mock.lastCall?.[0]).toMatchObject({ page: 2, text: 'Research text' }),
  );
  await user.click(screen.getByRole('button', { name: '切换为分页阅览' }));
  expect(host.container.querySelectorAll('[data-pdf-page]')).toHaveLength(1);
  expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe('2');
  expect(scroll.scrollTop).toBe(56);
  await user.click(screen.getByRole('button', { name: '切换为连续滚动' }));
  fireEvent(window, new CustomEvent('capsio-pdf-page', { detail: { paperId: 'paper', page: 1 } }));
  await waitFor(() =>
    expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe('1'),
  );
  expect(backend.readPdf).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem('capsio.reader.mode')).toBe('continuous');
});

it('renders web links with PDF.js and opens them without navigating the application', async () => {
  links.annotations.set(1, [
    annotation('web', {
      url: 'https://doi.org/10.1234/example',
      borderColor: new Uint8ClampedArray([0, 255, 0]),
      borderStyle: { width: 1, style: 1, dashArray: [] },
    }),
  ]);
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const { reader } = setup();
  render(reader);
  const link = await screen.findByRole('link', { name: 'https://doi.org/10.1234/example' });
  expect(link.closest('.annotationLayer')).not.toBeNull();
  const section = link.closest('section');
  expect(section?.style.left).toBe(`${(100 * 20) / 600}%`);
  expect(section?.classList.contains('hasBorder')).toBe(false);
  expect(section?.style.borderColor).toBe('');
  expect(section?.style.borderWidth).toBe('');
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  fireEvent(link, event);
  expect(event.defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith(
    'https://doi.org/10.1234/example',
    '_blank',
    'noopener,noreferrer',
  );
  open.mockRestore();
});

it.each(['paged', 'continuous'])(
  'follows named document links to the referenced location in %s mode',
  async (mode) => {
    links.annotations.set(1, [annotation('internal', { dest: 'References' })]);
    const { reader, backend } = setup();
    const user = userEvent.setup();
    const host = render(reader);
    await screen.findByRole('link', { name: '跳转至文档位置' });
    if (mode === 'continuous') {
      await user.click(screen.getByRole('button', { name: '切换为连续滚动' }));
      Object.defineProperty(host.container.querySelector('[data-pdf-page="2"]'), 'offsetTop', {
        value: 844,
      });
    }
    await user.click(await screen.findByRole('link', { name: '跳转至文档位置' }));
    await waitFor(() =>
      expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe(
        '2',
      ),
    );
    await waitFor(() =>
      expect(host.container.querySelector('.pdf-scroll')?.scrollTop).toBe(
        mode === 'continuous' ? 1344 : 500,
      ),
    );
    expect(links.getDestination).toHaveBeenCalledWith('References');
    expect(links.getPageIndex).toHaveBeenCalledWith({ num: 3, gen: 0 });
    expect(backend.readPdf).toHaveBeenCalledTimes(1);
  },
);

it('follows same-page links and keeps subsequent manual scroll positions', async () => {
  links.annotations.set(1, [
    annotation('same-page', { dest: [0, { name: 'XYZ' }, null, 400, null] }),
  ]);
  const { reader, context } = setup();
  const user = userEvent.setup();
  const host = render(reader);
  await user.click(await screen.findByRole('link', { name: '跳转至文档位置' }));
  const scroll = host.container.querySelector('.pdf-scroll')!;
  await waitFor(() => expect(scroll.scrollTop).toBe(400));
  fireEvent.scroll(scroll, { target: { scrollTop: 123, scrollLeft: 0 } });
  host.unmount();
  context.mockClear();
  const next = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  expect(next.container.querySelector('.pdf-scroll')?.scrollTop).toBe(123);
});

it('keeps unsupported URI and PDF script actions from leaving the reader', async () => {
  links.annotations.set(1, [
    annotation('script-url', { url: 'javascript:alert(1)' }),
    annotation('local-file', { url: 'file:///C:/test.exe' }),
    annotation('script-action', { actions: { Action: ['app.alert("test")'] } }),
  ]);
  const { reader, context } = setup();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  expect(host.container.querySelectorAll('.annotationLayer a[href]')).toHaveLength(0);
  expect(open).not.toHaveBeenCalled();
  open.mockRestore();
});

it('zooms with Ctrl + wheel, preserves the reading anchor and leaves ordinary scrolling alone', async () => {
  const { reader, context } = setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  const scroll = host.container.querySelector('.pdf-scroll')!;
  fireEvent.scroll(scroll, { target: { scrollTop: 120, scrollLeft: 0 } });
  const normal = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
  fireEvent(scroll, normal);
  expect(normal.defaultPrevented).toBe(false);
  expect(screen.getByText('100%')).toBeTruthy();
  const zoom = new WheelEvent('wheel', {
    ctrlKey: true,
    deltaY: -100,
    clientY: 100,
    bubbles: true,
    cancelable: true,
  });
  fireEvent(scroll, zoom);
  expect(zoom.defaultPrevented).toBe(true);
  await waitFor(() => expect(screen.getByText('122%')).toBeTruthy());
  await waitFor(() => expect(scroll.scrollTop).toBeCloseTo(168.62));
  await act(async () => {
    for (let i = 0; i < 20; i++) fireEvent.wheel(scroll, { ctrlKey: true, deltaY: -100 });
  });
  await waitFor(() => expect(screen.getByText('350%')).toBeTruthy());
  await act(async () => {
    for (let i = 0; i < 20; i++) fireEvent.wheel(scroll, { ctrlKey: true, deltaY: 100 });
  });
  await waitFor(() => expect(screen.getByText('50%')).toBeTruthy());
});

it('opens a persistent directory, searches collapsed sections and navigates while pinned', async () => {
  links.getOutline.mockResolvedValue([
    {
      title: 'Introduction',
      dest: [0, { name: 'FitH' }, 800],
      items: [{ title: 'Motivation', dest: [0, { name: 'FitH' }, 650], items: [] }],
    },
    { title: 'Methods', dest: [1, { name: 'FitH' }, 700], items: [] },
  ]);
  const { reader, context } = setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));
  fireEvent.click(screen.getByRole('button', { name: '打开标题目录' }));
  await screen.findByRole('button', { name: 'Motivation' });
  fireEvent.click(screen.getByRole('button', { name: '展开或收起 Introduction' }));
  expect(screen.queryByRole('button', { name: 'Motivation' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索标题' }), {
    target: { value: 'motivation' },
  });
  expect(screen.getByRole('button', { name: 'Motivation' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索标题' }), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '固定目录' }));
  expect(host.container.querySelector('.pdf-outline-dock.is-pinned')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Methods' }));
  await waitFor(() => expect(context.mock.lastCall?.[0].page).toBe(2));
  expect(screen.getByRole('complementary', { name: 'PDF 标题目录' })).toBeTruthy();
  // Unpinning closes the docked outline.
  fireEvent.click(screen.getByRole('button', { name: '固定目录' }));
  expect(host.container.querySelector('.pdf-outline-dock.is-pinned')).toBeNull();
});

it('says it returned to the last page when a paper is opened again, and offers the first page', async () => {
  localStorage.setItem('capsio.reader.resumed', '2');
  const user = userEvent.setup();
  const context = vi.fn();
  const backend: PdfBackend = { readPdf: vi.fn(async () => new Uint8Array([1])) };
  const paper = (
    <PdfReader
      assetId="resumed"
      title="Paper"
      projectId="p"
      paperId="resumed"
      backend={backend}
      onContext={context}
      onTool={() => {}}
      compact
    />
  );
  const view = render(paper);
  await screen.findByText('已回到上次读到的第 2 页');
  expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe('2');
  await user.click(screen.getByRole('button', { name: '从头开始' }));
  await waitFor(() =>
    expect((screen.getByRole('spinbutton', { name: '页码' }) as HTMLInputElement).value).toBe('1'),
  );
  // Said once per paper and session: opening it again does not repeat it.
  view.unmount();
  clearToasts();
  localStorage.setItem('capsio.reader.resumed', '2');
  render(paper);
  await waitFor(() => expect(context).toHaveBeenCalled());
  expect(screen.queryByText('已回到上次读到的第 2 页')).toBeNull();
  clearToasts();
});

it('renames a PDF outline heading inline without opening a prompt dialog', async () => {
  const user = userEvent.setup();
  links.getOutline.mockResolvedValue([
    {
      title: '1 Introduction',
      dest: [{ num: 1, gen: 0 }, { name: 'XYZ' }, 0, 700, null],
      items: [],
    },
    { title: '2 Methods', dest: [{ num: 2, gen: 0 }, { name: 'XYZ' }, 0, 700, null], items: [] },
  ]);
  const backend: PdfBackend = { readPdf: vi.fn(async () => new Uint8Array([1])) };
  render(
    <PdfReader
      assetId="outline-inline"
      title="Paper"
      projectId="p"
      paperId="outline-inline"
      backend={backend}
      onContext={vi.fn()}
      onTool={() => {}}
      compact
    />,
  );
  await user.click(await screen.findByRole('button', { name: '打开标题目录' }));
  const heading = await screen.findByRole('button', { name: '1 Introduction' });
  fireEvent.contextMenu(heading);
  await user.click(await screen.findByRole('menuitem', { name: '重命名标题' }));
  expect(screen.queryByRole('dialog', { name: '重命名标题' })).toBeNull();
  const input = await screen.findByRole('textbox', { name: '重命名标题' });
  await user.clear(input);
  await user.type(input, '1 引言{Enter}');
  await screen.findByRole('button', { name: '1 引言' });
});

it('deletes a highlight at once and puts it back from the undo offer, saving both ways', async () => {
  const user = userEvent.setup();
  const mark = {
    id: 'h1',
    kind: 'highlight' as const,
    page: 0,
    rects: [[10, 10, 100, 22]] as [number, number, number, number][],
    text: 'Research text',
    comment: '',
    color: '#ffd400',
  };
  const originalCss = globalThis.CSS;
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Element.prototype.scrollIntoView = vi.fn();
  const save = vi.fn(async (record: object) => record);
  const record = { load: async () => ({ version: 1, annotations: [mark] }), save };
  const backend: PdfBackend = { readPdf: vi.fn(async () => new Uint8Array([1])) };
  render(
    <PdfReader
      assetId="marked"
      title="Paper"
      projectId="p"
      paperId="marked"
      backend={backend}
      onContext={vi.fn()}
      onTool={() => {}}
      record={record}
      compact
    />,
  );
  await user.click(await screen.findByRole('button', { name: '批注列表' }));
  await user.click(await screen.findByRole('button', { name: /Research text/ }));
  // The note opened from the list; the list has a delete button of its own too.
  const note = await screen.findByRole('dialog', { name: '批注' });
  await user.click(within(note).getByRole('button', { name: '删除批注' }));
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ annotations: [] })),
  );
  await user.click(await screen.findByRole('button', { name: '撤销' }));
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ annotations: [mark] })),
  );
  clearToasts();
  vi.stubGlobal('CSS', originalCss);
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

it('opens the in-document PDF find bar with Ctrl+F, counts matches, and cycles reading tint', async () => {
  const user = userEvent.setup();
  const { reader, context } = setup();
  const host = render(reader);
  await waitFor(() => expect(context.mock.lastCall?.[0].text).toBe('Research text'));

  const root = host.container.querySelector('.pdf-reader')!;
  fireEvent.keyDown(root, { key: 'f', ctrlKey: true });
  const input = await screen.findByRole('textbox', { name: '在 PDF 中查找' });
  await user.type(input, 'Research');
  await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy());
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('textbox', { name: '在 PDF 中查找' })).toBeNull();

  // Eye-comfort page tint cycles default -> sepia -> dark -> default and persists.
  const tintBtn = screen.getByRole('button', { name: /页面色调/ });
  expect(root.getAttribute('data-tint')).toBeNull();
  await user.click(tintBtn);
  expect(root.getAttribute('data-tint')).toBe('sepia');
  await user.click(screen.getByRole('button', { name: /页面色调/ }));
  expect(root.getAttribute('data-tint')).toBe('dark');
  await user.click(screen.getByRole('button', { name: /页面色调/ }));
  expect(root.getAttribute('data-tint')).toBeNull();
});
