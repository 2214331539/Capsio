import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PaperTranslation } from './PaperTranslation';
import type { TranslationEvent, TranslationStatus, Translator } from '../../platform/translator';

vi.mock('../../reader/PdfReader', () => ({
  default: ({ title }: { title: string }) => <div aria-label="Translated PDF">{title}</div>,
}));
const confirmed = vi.hoisted(() => ({ answer: true }));
vi.mock('../../components/prompts', () => ({
  confirmAction: vi.fn(async () => confirmed.answer),
}));

const paper = { id: 'a', path: 'a.pdf', notePath: 'a.notes.md', fingerprint: 'f'.repeat(64) };

function fakeEngine(initial: TranslationStatus) {
  let emit: ((event: TranslationEvent) => void) | undefined;
  const engine = {
    status: vi.fn(async () => initial),
    open: vi.fn(async () => initial),
    retranslate: vi.fn(async (): Promise<TranslationStatus> => ({ state: 'waiting', progress: 0 })),
    resume: vi.fn(async (): Promise<TranslationStatus> => ({ state: 'waiting', progress: 0 })),
    save: vi.fn(async () => true),
    reveal: vi.fn(async () => {}),
    pdf: vi.fn(async () => new Uint8Array()),
    events: vi.fn(async (callback: (event: TranslationEvent) => void) => {
      emit = callback;
      return () => {};
    }),
  };
  const send = (status: TranslationStatus) =>
    act(() => emit?.({ projectId: 'p', fingerprint: paper.fingerprint, status }));
  return { engine: engine as Translator & typeof engine, send };
}

afterEach(() => cleanup());

it('opening the pane asks for the paper, shows progress quietly, then the translation', async () => {
  const { engine, send } = fakeEngine({ state: 'waiting', progress: 0 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  expect(await screen.findByText('准备翻译…')).toBeTruthy();
  expect(engine.open).toHaveBeenCalledWith('p', 'a');
  // Nothing to press: no start, stop, retry or settings.
  expect(screen.queryByRole('button')).toBeNull();
  send({ state: 'translating', progress: 42.4 });
  expect(screen.getByText('正在翻译 42%')).toBeTruthy();
  expect(screen.getByRole('progressbar', { name: '翻译进度' }).getAttribute('aria-valuenow')).toBe(
    '42',
  );
  send({ state: 'done', progress: 100 });
  expect(await screen.findByLabelText('Translated PDF')).toBeTruthy();
  expect(screen.getByText('Paper（译文）')).toBeTruthy();
});

it('shows a translation that is already there', async () => {
  const { engine } = fakeEngine({ state: 'done', progress: 100 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  expect(await screen.findByLabelText('Translated PDF')).toBeTruthy();
});

it('offers split retranslation choices: cache-reusing gap fill and full clear-cache retranslate', async () => {
  const { engine } = fakeEngine({ state: 'done', progress: 100 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  const again = await screen.findByRole('button', { name: '重新翻译' });
  await act(async () => fireEvent.click(again));
  const fillGaps = await screen.findByRole('menuitem', { name: '补译遗漏段落（复用缓存）' });
  confirmed.answer = false;
  await act(async () => fireEvent.click(fillGaps));
  expect(engine.retranslate).not.toHaveBeenCalled();

  await act(async () => fireEvent.click(again));
  confirmed.answer = true;
  await act(async () =>
    fireEvent.click(await screen.findByRole('menuitem', { name: '补译遗漏段落（复用缓存）' })),
  );
  expect(engine.retranslate).toHaveBeenCalledWith('p', 'a');
  expect(await screen.findByText('准备翻译…')).toBeTruthy();

  cleanup();
  const second = fakeEngine({ state: 'done', progress: 100 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={second.engine} />);
  const again2 = await screen.findByRole('button', { name: '重新翻译' });
  await act(async () => fireEvent.click(again2));
  confirmed.answer = true;
  const clearCache = await screen.findByRole('menuitem', { name: '清空缓存重新翻译' });
  await act(async () => fireEvent.click(clearCache));
  expect(second.engine.retranslate).toHaveBeenCalledWith('p', 'a', { ignoreCache: true });
});

it('says where a waiting paper stands: its place in the queue, a pause and why, or a failure', async () => {
  const { engine, send } = fakeEngine({ state: 'waiting', progress: 0, ahead: 2 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  expect(await screen.findByText('排队中，前面还有 2 篇')).toBeTruthy();
  const prioritize = screen.getByRole('button', { name: '优先翻译这篇' });
  await act(async () => fireEvent.click(prioritize));
  expect(engine.open).toHaveBeenCalledTimes(2);
  send({ state: 'translating', progress: 18, stage: 'Parse Page Layout' });
  expect(screen.getByText('正在解析论文版面 18%')).toBeTruthy();
  send({ state: 'translating', progress: 65, stage: 'Translate Paragraphs' });
  expect(screen.getByText('正在翻译正文 65%')).toBeTruthy();
  send({ state: 'translating', progress: 92, stage: 'Save PDF' });
  expect(screen.getByText('正在合成译文 PDF 92%')).toBeTruthy();
  send({
    state: 'paused',
    progress: 0,
    reason: '请求太频繁，稍后自动继续',
    resumeIn: 125,
    pause: 'busy',
  });
  expect(screen.getByText('翻译暂停：请求太频繁，稍后自动继续')).toBeTruthy();
  expect(screen.getByText('3 分钟后自动重试')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查看用量' })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '立即重试' })));
  expect(engine.resume).toHaveBeenCalledWith('p', 'a');
  send({ state: 'failed', progress: 0, reason: '试了 3 次都没有翻译成功。' });
  expect(screen.getByText('这篇论文没能翻译出来')).toBeTruthy();
  expect(screen.getByRole('button', { name: '重新翻译' })).toBeTruthy();
});

it('a daily limit says when it continues and leads to the usage', async () => {
  const { engine, send } = fakeEngine({ state: 'waiting', progress: 0 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  await screen.findByText('准备翻译…');
  const opened = vi.fn();
  const listen = (event: Event) => opened((event as CustomEvent).detail);
  window.addEventListener('capsio-open-settings', listen);
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 1, 0, 0);
  send({
    state: 'paused',
    progress: 0,
    reason: '今天的官方模型用量已到单日上限，明天 0 点自动继续',
    resumeIn: Math.round((tomorrow.getTime() - Date.now()) / 1000),
    pause: 'daily',
  });
  expect(
    screen.getByText('翻译暂停：今天的官方模型用量已到单日上限，明天 0 点自动继续'),
  ).toBeTruthy();
  // Hours away, it says when by the clock instead of counting minutes.
  if (Date.now() < tomorrow.getTime() - 3_700_000)
    expect(screen.getByText('明天 00:01 自动继续')).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '查看用量' })));
  expect(opened).toHaveBeenCalledWith('account');
  expect(screen.getByRole('button', { name: '立即重试' })).toBeTruthy();
  window.removeEventListener('capsio-open-settings', listen);
});

it('exports a finished translation or shows where it is', async () => {
  const { engine } = fakeEngine({ state: 'done', progress: 100 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  const save = await screen.findByRole('button', { name: '导出 PDF' });
  await act(async () => fireEvent.click(save));
  expect(engine.save).toHaveBeenCalledWith('p', 'a', 'Paper（译文）');
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: '在文件管理器中显示' })),
  );
  expect(engine.reveal).toHaveBeenCalledWith('p', 'a');
});

it('keeps the reader hidden while translating and renders only once fully done', async () => {
  const { engine, send } = fakeEngine({ state: 'translating', progress: 15 });
  render(<PaperTranslation projectId="p" paper={paper} title="Paper" engine={engine} />);
  expect(await screen.findByText('正在翻译 15%')).toBeTruthy();
  expect(screen.queryByLabelText('Translated PDF')).toBeNull();

  send({ state: 'translating', progress: 85, stage: 'Save PDF' });
  expect(screen.getByText('正在合成译文 PDF 85%')).toBeTruthy();
  expect(screen.queryByLabelText('Translated PDF')).toBeNull();

  send({ state: 'done', progress: 100 });
  expect(await screen.findByLabelText('Translated PDF')).toBeTruthy();
  expect(await screen.findByRole('button', { name: '导出 PDF' })).toBeTruthy();
});
