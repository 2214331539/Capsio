import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { MobileBackend, MobilePaper } from '../platform/mobile';
import { MobileApp } from './MobileApp';
import { plainTextToTiptap, tiptapToPlainText } from './views/MobileDocuments';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const SAMPLE_PAPERS: MobilePaper[] = [
  {
    projectId: 'p1',
    path: 'Core/attention.pdf',
    folder: 'Core',
    filename: 'attention.pdf',
    fingerprint: 'a'.repeat(64),
    sizeBytes: 2_400_000,
    title: 'Attention Is All You Need',
    authors: ['Vaswani, Ashish', 'Shazeer, Noam'],
    year: '2017',
    venue: 'NeurIPS',
    doi: null,
    hasTranslation: true,
    translationSizeBytes: 2_800_000,
    hasNote: true,
    cachedOriginal: true,
    cachedTranslation: false,
    pinned: false,
    highlightCount: 2,
    updatedAt: '2026-12-04T00:00:00Z',
    progress: { page: 5, ratio: 0.4, mode: 'translation', updatedAt: 1000 },
  },
  {
    projectId: 'p1',
    path: 'Survey/rag.pdf',
    folder: 'Survey',
    filename: 'rag.pdf',
    fingerprint: 'b'.repeat(64),
    sizeBytes: 1_200_000,
    title: 'Retrieval-Augmented Generation Survey',
    authors: ['Gao, Yunfan'],
    year: '2024',
    venue: 'arXiv',
    doi: null,
    hasTranslation: false,
    translationSizeBytes: null,
    hasNote: false,
    cachedOriginal: false,
    cachedTranslation: false,
    pinned: false,
    highlightCount: 0,
    updatedAt: '2026-12-03T00:00:00Z',
    progress: null,
  },
];

function createMockBackend(authenticated = true): MobileBackend {
  let authed = authenticated;
  return {
    session: vi.fn(async () => ({
      clientId: 'mobile-1',
      endpoint: 'https://capsio.cloud',
      authenticated: authed,
      userId: authed ? 'u1' : null,
      phone: authed ? '13800138000' : null,
      name: authed ? '科研用户' : null,
    })),
    setEndpoint: vi.fn(async (endpoint) => ({
      clientId: 'mobile-1',
      endpoint,
      authenticated: authed,
      userId: authed ? 'u1' : null,
      phone: authed ? '13800138000' : null,
      name: null,
    })),
    sendCode: vi.fn(async () => {}),
    signInCode: vi.fn(async (phone) => {
      authed = true;
      return {
        clientId: 'mobile-1',
        endpoint: 'https://capsio.cloud',
        authenticated: true,
        userId: 'u1',
        phone,
        name: '科研用户',
      };
    }),
    signInPassword: vi.fn(async (phone) => {
      authed = true;
      return {
        clientId: 'mobile-1',
        endpoint: 'https://capsio.cloud',
        authenticated: true,
        userId: 'u1',
        phone,
        name: '科研用户',
      };
    }),
    register: vi.fn(),
    resetPassword: vi.fn(),
    signOut: vi.fn(async () => {
      authed = false;
      return {
        clientId: 'mobile-1',
        endpoint: 'https://capsio.cloud',
        authenticated: false,
        userId: null,
        phone: null,
        name: null,
      };
    }),
    profile: vi.fn(async () => ({
      id: 'u1',
      phone: '13800138000',
      name: '科研用户',
      hasPassword: true,
    })),
    syncAll: vi.fn(async () => ({
      projects: 1,
      entitiesPulled: 2,
      metadataCached: 2,
      syncedAt: '2026-12-04T04:00:00Z',
      errors: [],
    })),
    syncProject: vi.fn(async () => ({
      projects: 1,
      entitiesPulled: 0,
      metadataCached: 0,
      syncedAt: '2026-12-04T04:00:00Z',
      errors: [],
    })),
    projects: vi.fn(async () => [
      {
        id: 'p1',
        name: 'Diffusion Lab',
        role: 'owner',
        ownerId: 'u1',
        color: '#8ea3ba',
        description: 'Generative models',
        changeSeq: 12,
        cursor: 12,
        updatedAt: '2026-12-04T00:00:00Z',
        syncedAt: '2026-12-04T04:00:00Z',
      },
    ]),
    papers: vi.fn(async () => SAMPLE_PAPERS),
    docs: vi.fn(async () => [
      {
        projectId: 'p1',
        path: 'exp-plan.json',
        id: 'exp-plan',
        title: '实验周报',
        revision: 3,
        sizeBytes: 420,
        updatedAt: '2026-12-04T02:00:00Z',
      },
    ]),
    pdf: vi.fn(async () => new Uint8Array([37, 80, 68, 70, 45])),
    setPaperPinned: vi.fn(async () => {}),
    saveProgress: vi.fn(async () => {}),
    readNote: vi.fn(async () => ({
      projectId: 'p1',
      pdfPath: 'Core/attention.pdf',
      notePath: 'Core/attention.notes.md',
      content: '核心公式笔记',
      revision: 1,
    })),
    saveNote: vi.fn(async (_projectId, pdfPath, content) => ({
      projectId: 'p1',
      pdfPath,
      notePath: 'Core/attention.notes.md',
      content,
      revision: 2,
    })),
    readRecord: vi.fn(async () => ({ version: 1, annotations: [] })),
    saveRecord: vi.fn(async (_p, _f, rec) => rec),
    readDoc: vi.fn(async () => ({
      projectId: 'p1',
      path: 'exp-plan.json',
      title: '实验周报',
      revision: 3,
      content: {
        title: '实验周报',
        body: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '本周基线完成。' }] }],
        },
      },
    })),
    saveDoc: vi.fn(async (projectId, path, content) => ({
      projectId,
      path,
      title: String(content.title ?? '实验周报'),
      revision: 4,
      content,
    })),
    uploadPdf: vi.fn(async (projectId, _f, filename) => ({
      projectId,
      path: filename,
      fingerprint: 'c'.repeat(64),
      revision: 1,
    })),
    cacheStats: vi.fn(async () => ({
      totalBytes: 12 * 1024 * 1024,
      pinnedBytes: 4 * 1024 * 1024,
      itemCount: 3,
      limitBytes: 1024 ** 3,
    })),
    clearCache: vi.fn(async () => ({
      totalBytes: 4 * 1024 * 1024,
      pinnedBytes: 4 * 1024 * 1024,
      itemCount: 1,
      limitBytes: 1024 ** 3,
    })),
    listModels: vi.fn(async () => ({
      defaultModel: 'capsio-pro',
      models: [{ id: 'capsio-pro', name: 'Capsio Pro', available: true }],
    })),
    askAI: vi.fn(async (model) => ({
      model,
      content: 'Transformer 使用自注意力机制替代循环结构。',
    })),
    outbox: vi.fn(async () => []),
    flushOutbox: vi.fn(async () => ({
      pushed: 0,
      merged: 0,
      conflicts: 0,
      remaining: 0,
      errors: [],
    })),
    resolveConflict: vi.fn(async () => ({
      pushed: 1,
      merged: 1,
      conflicts: 0,
      remaining: 0,
      errors: [],
    })),
    importPaperUrl: vi.fn(async (projectId, folder, _rawInput) => ({
      projectId,
      path: folder ? `${folder}/arXiv-2401.12345.pdf` : 'arXiv-2401.12345.pdf',
      fingerprint: 'd'.repeat(64),
      revision: 1,
      sourceUrl: 'https://arxiv.org/abs/2401.12345',
      syncState: 'synced',
    })),
    takePendingShare: vi.fn(async () => null),
    dismissPendingShare: vi.fn(async () => {}),
    importSharedPdf: vi.fn(async (projectId, folder, _fileId, filename) => ({
      projectId,
      path: folder ? `${folder}/${filename}` : filename,
      fingerprint: 'e'.repeat(64),
      revision: 1,
      syncState: 'synced',
    })),
    experiments: vi.fn(async (projectId) => ({
      projectId,
      experiments: [
        {
          id: 'exp-1',
          projectId,
          name: '主干消融实验',
          purpose: '验证稀疏注意力吞吐',
          updatedAt: '2026-12-06T08:00:00Z',
          runCount: 2,
        },
      ],
      runs: [
        {
          id: 'run-1',
          projectId,
          experimentId: 'exp-1',
          name: 'epoch-30-sparse',
          status: 'completed',
          model: 'Qwen2.5-VL-7B',
          dataset: 'MementoBench',
          branch: 'main',
          gitCommit: '8abf357',
          exitCode: 0,
          metrics: [
            { name: 'accuracy', value: '0.892' },
            { name: 'fps', value: '24.5' },
          ],
          notes: '显存降低 31%',
          startedAt: '2026-12-06T07:00:00Z',
          endedAt: '2026-12-06T08:00:00Z',
          updatedAt: '2026-12-06T08:00:00Z',
        },
        {
          id: 'run-2',
          projectId,
          experimentId: 'exp-1',
          name: 'ablation-no-cache',
          status: 'running',
          model: 'Qwen2.5-VL-7B',
          dataset: 'MementoBench',
          branch: 'feat/cache',
          gitCommit: 'fcb13fa',
          exitCode: null,
          metrics: [],
          notes: null,
          startedAt: '2026-12-06T09:00:00Z',
          endedAt: null,
          updatedAt: '2026-12-06T09:00:00Z',
        },
      ],
    })),
    radarFeed: vi.fn(async (projectId, query) => ({
      projectId,
      query: query ?? 'streaming video memory',
      refreshedAt: '2026-12-06T09:00:00Z',
      items: [
        {
          id: 'arxiv:2602.01234',
          title: 'Proactive Memory for Long-Horizon Video',
          authors: ['Alice Zhang', 'Bob Li'],
          abstractText: 'A memory-efficient framework for streaming video reasoning.',
          published: '2026-02-10',
          venue: 'ICLR 2026',
          doi: '10.48550/arxiv.2602.01234',
          arxivId: '2602.01234',
          url: 'https://arxiv.org/abs/2602.01234',
          pdfUrl: 'https://arxiv.org/pdf/2602.01234.pdf',
          citations: 14,
          topic: 'Multimodal Video',
          saved: false,
        },
      ],
    })),
    dismissRadarPaper: vi.fn(async () => {}),
    saveRadarPaper: vi.fn(async (projectId, _f, _id, _url, title) => ({
      projectId,
      path: `${title ?? 'paper'}.pdf`,
      fingerprint: 'f'.repeat(64),
      revision: 1,
      syncState: 'synced',
    })),
    pinFolder: vi.fn(async () => ({
      total: 1,
      downloaded: 1,
      alreadyCached: 0,
      failed: 0,
      totalBytes: 2_400_000,
      errors: [],
    })),
    unpinFolder: vi.fn(async () => 1),
    precacheRecent: vi.fn(async () => ({
      total: 2,
      downloaded: 1,
      alreadyCached: 1,
      failed: 0,
      totalBytes: 1_200_000,
      errors: [],
    })),
    checkUpdate: vi.fn(async () => ({
      currentVersion: '0.6.0-alpha.6',
      latestVersion: '0.6.0-alpha.6',
      minimumVersion: null,
      updateAvailable: false,
      updateRequired: false,
      downloadUrl: null,
      releaseNotes: null,
      publishedAt: null,
      sha256: null,
      checkedAt: '2026-12-06T09:00:00Z',
    })),
    openExternalUrl: vi.fn(async () => {}),
  };
}

it('signs in with SMS code and syncs projects on phone viewport', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const backend = createMockBackend(false);
  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  await user.type(await screen.findByPlaceholderText('输入 11 位手机号'), '13800138000');
  await user.type(screen.getByPlaceholderText('6 位验证码'), '123456');
  await user.click(screen.getByRole('button', { name: '登录 Capsio' }));

  expect(await screen.findByText('Attention Is All You Need')).toBeTruthy();
  expect(backend.signInCode).toHaveBeenCalledWith('13800138000', '123456');
  expect(backend.syncAll).toHaveBeenCalled();
  expect(screen.getByRole('navigation', { name: '底部导航' })).toBeTruthy();
});

it('filters papers by translation/cache and adapts layout to tablet rail', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 });
  const backend = createMockBackend(true);
  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  expect(await screen.findByText('Attention Is All You Need')).toBeTruthy();
  expect(screen.getByText('Retrieval-Augmented Generation Survey')).toBeTruthy();
  expect(screen.getByRole('complementary', { name: '主导航' })).toBeTruthy();

  await user.click(screen.getByRole('button', { name: '含译文' }));
  expect(screen.getByText('Attention Is All You Need')).toBeTruthy();
  expect(screen.queryByText('Retrieval-Augmented Generation Survey')).toBeNull();

  await user.click(screen.getByRole('button', { name: '文档' }));
  await user.click(await screen.findByText('实验周报'));
  const textarea = await screen.findByRole('textbox', { name: '文档正文' });
  expect((textarea as HTMLTextAreaElement).value).toBe('本周基线完成。');
  await user.type(textarea, '\n\n新增消融实验');
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(backend.saveDoc).toHaveBeenCalled());
});

it('round-trips Tiptap document JSON cleanly for light mobile edits', () => {
  const original = {
    title: '实验计划',
    body: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '目标' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '降低翻译成本。' }] },
      ],
    },
  };
  const plain = tiptapToPlainText(original);
  expect(plain).toBe('## 目标\n\n降低翻译成本。');
  const next = plainTextToTiptap(original, '实验计划 v2', plain);
  expect(next.title).toBe('实验计划 v2');
  expect(tiptapToPlainText(next)).toBe('## 目标\n\n降低翻译成本。');
});

it('imports papers from arXiv/OpenReview links via the link import sheet', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const backend = createMockBackend(true);
  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  expect(await screen.findByText('Attention Is All You Need')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '通过链接导入论文' }));
  await user.type(screen.getByLabelText('论文链接'), 'https://arxiv.org/abs/2401.12345');
  await user.type(screen.getByLabelText('子文件夹'), 'Survey');
  await user.click(screen.getByRole('button', { name: '一键入库并同步到 PC' }));

  await waitFor(() =>
    expect(backend.importPaperUrl).toHaveBeenCalledWith(
      'p1',
      'Survey',
      'https://arxiv.org/abs/2401.12345',
      undefined,
    ),
  );
  expect(await screen.findByText('已入库并同步到云端')).toBeTruthy();
});

it('surfaces Android shared PDF intents and imports them into the selected project', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const backend = createMockBackend(true);
  vi.mocked(backend.takePendingShare).mockResolvedValueOnce({
    kind: 'pdf',
    fileId: 'share-uuid-1',
    filename: 'memento.pdf',
    sizeBytes: 3_145_728,
  });
  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  expect(await screen.findByText('导入分享的论文 PDF')).toBeTruthy();
  expect(screen.getByText('memento.pdf')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '一键入库并同步到 PC' }));

  await waitFor(() =>
    expect(backend.importSharedPdf).toHaveBeenCalledWith('p1', '', 'share-uuid-1', 'memento.pdf'),
  );
  expect(await screen.findByText('已入库并同步到云端')).toBeTruthy();
});

it('displays outbox sync conflicts and resolves them interactively', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const backend = createMockBackend(true);
  let resolved = false;
  vi.mocked(backend.outbox).mockImplementation(async () =>
    resolved
      ? []
      : [
          {
            id: 42,
            projectId: 'p1',
            domain: 'library',
            path: 'Core/attention.notes.md',
            contentType: 'text/markdown',
            baseRevision: 2,
            status: 'conflict',
            lastError: '同步冲突：远程内容已更新',
            attempts: 1,
            updatedAt: Date.now(),
            localPreview: '手机上新增的公式推导笔记',
            remotePreview: 'PC 端刚修改的总结',
          },
        ],
  );
  vi.mocked(backend.resolveConflict).mockImplementation(async () => {
    resolved = true;
    return { pushed: 1, merged: 1, conflicts: 0, remaining: 0, errors: [] };
  });

  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  const banner = await screen.findByText('有 1 项同步冲突等待处理，点此查看');
  await user.click(banner);
  expect(await screen.findByText('手机上新增的公式推导笔记')).toBeTruthy();
  expect(screen.getByText('PC 端刚修改的总结')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: '保留双方副本' }));
  await waitFor(() => expect(backend.resolveConflict).toHaveBeenCalledWith(42, 'keep_both'));
});

it('browses daily radar recommendations, saves papers, and inspects read-only experiment runs', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const backend = createMockBackend(true);
  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  expect(await screen.findByText('Attention Is All You Need')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '发现' }));

  expect(await screen.findByText('Proactive Memory for Long-Horizon Video')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '收藏入库' }));
  await waitFor(() =>
    expect(backend.saveRadarPaper).toHaveBeenCalledWith(
      'p1',
      '',
      'arxiv:2602.01234',
      'https://arxiv.org/pdf/2602.01234.pdf',
      'Proactive Memory for Long-Horizon Video',
    ),
  );

  await user.click(screen.getByRole('tab', { name: /实验看板/ }));
  expect(await screen.findByText('epoch-30-sparse')).toBeTruthy();
  expect(screen.getByText('0.892')).toBeTruthy();
  expect(screen.getByText('ablation-no-cache')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: '运行中' }));
  expect(screen.getByText('ablation-no-cache')).toBeTruthy();
  expect(screen.queryByText('epoch-30-sparse')).toBeNull();
});

it('caches entire folders offline, toggles Wi-Fi precache, and shows in-app APK update prompt', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const backend = createMockBackend(true);
  vi.mocked(backend.checkUpdate).mockResolvedValue({
    currentVersion: '0.6.0-alpha.6',
    latestVersion: '0.6.0-alpha.7',
    minimumVersion: null,
    updateAvailable: true,
    updateRequired: false,
    downloadUrl: 'https://capsio.cloud/downloads/Capsio_0.6.0-alpha.7_android_arm64_release.apk',
    releaseNotes: '新增每日推荐流与正式签名 Release APK',
    publishedAt: '2026-12-06T12:00:00Z',
    sha256: 'a'.repeat(64),
    checkedAt: '2026-12-06T12:05:00Z',
  });
  const user = userEvent.setup();
  render(<MobileApp backend={backend} />);

  expect(await screen.findByText(/发现 Capsio 新版本 0\.6\.0-alpha\.7/)).toBeTruthy();

  // Select Core folder and batch-pin it offline
  await user.click(await screen.findByRole('button', { name: 'Core' }));
  await user.click(screen.getByRole('button', { name: '整文件夹离线缓存' }));
  await waitFor(() => expect(backend.pinFolder).toHaveBeenCalledWith('p1', 'Core', true));

  // Switch to Profile: toggle Wi-Fi precache, run precache, and tap APK download
  await user.click(screen.getByRole('button', { name: '我的' }));
  const wifiSwitch = await screen.findByRole('checkbox', {
    name: '仅在 Wi-Fi 下自动预缓存最近论文',
  });
  await user.click(wifiSwitch);
  expect((wifiSwitch as HTMLInputElement).checked).toBe(true);

  await user.click(screen.getByRole('button', { name: '立即预缓存最近 10 篇论文' }));
  await waitFor(() => expect(backend.precacheRecent).toHaveBeenCalledWith('p1', 10, 120));

  await user.click(screen.getByRole('button', { name: '下载新版 APK' }));
  expect(backend.openExternalUrl).toHaveBeenCalledWith(
    'https://capsio.cloud/downloads/Capsio_0.6.0-alpha.7_android_arm64_release.apk',
  );
});

it('round-trips desktop Capsio Block[] documents without corrupting schema', () => {
  const pcDoc = {
    schema: 1,
    id: 'page-abc',
    title: '实验记录',
    parent: null,
    order: '2026-12-20T00:00:00Z',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    blocks: [
      { id: 'b1', type: 'heading', props: { level: 2 }, content: [{ text: '核心结论' }] },
      {
        id: 'b2',
        type: 'paragraph',
        content: [{ text: '公式 ' }, { type: 'math', latex: 'E=mc^2' }],
      },
      { id: 'b3', type: 'todo', props: { checked: true }, content: [{ text: '跑完消融实验' }] },
    ],
  };
  const md = tiptapToPlainText(pcDoc);
  expect(md).toContain('## 核心结论');
  expect(md).toContain('$E=mc^2$');
  expect(md).toContain('- [x] 跑完消融实验');

  const saved = plainTextToTiptap(pcDoc, '实验记录 v2', `${md}\n\n- 新增待办`);
  expect(saved.schema).toBe(1);
  expect(saved.title).toBe('实验记录 v2');
  expect(Array.isArray(saved.blocks)).toBe(true);
  expect((saved.blocks as { type: string }[]).map((b) => b.type)).toEqual([
    'heading',
    'paragraph',
    'todo',
    'bullet',
  ]);
  expect(saved.body).toBeUndefined();
});
