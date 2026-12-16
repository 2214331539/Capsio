import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { RuntimesReport } from '../../platform/updates';

const mocks = vi.hoisted(() => ({
  getRuntimesStatus: vi.fn(),
  syncRuntimes: vi.fn(),
  onRuntimeProgress: vi.fn(async () => () => {}),
}));

vi.mock('../../platform/native', () => ({
  isTauri: () => true,
}));

vi.mock('../../platform/updates', () => ({
  getRuntimesStatus: mocks.getRuntimesStatus,
  syncRuntimes: mocks.syncRuntimes,
  onRuntimeProgress: mocks.onRuntimeProgress,
}));

import { RuntimesPanel } from './RuntimesPanel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const baseReport: RuntimesReport = {
  target: 'windows-x86_64',
  manifestUrl: 'https://capsio-download.oss-cn-hangzhou.aliyuncs.com/capsio/runtimes/manifest.json',
  runtimesDir: 'C:\\Users\\demo\\AppData\\Local\\com.capsio.desktop\\runtimes',
  remoteChecked: false,
  remoteError: null,
  items: [
    {
      id: 'codex',
      label: 'Codex Agent 引擎',
      source: 'managed',
      installedVersion: '0.158.0',
      installedStamp: '0.158.0',
      remoteVersion: null,
      remoteStamp: null,
      remoteSizeBytes: null,
      updateAvailable: false,
      missing: false,
    },
    {
      id: 'babeldoc',
      label: 'BabelDOC 全文翻译',
      source: 'managed',
      installedVersion: '0.6.2 (Python 3.11.15)',
      installedStamp: 'abc123',
      remoteVersion: null,
      remoteStamp: null,
      remoteSizeBytes: null,
      updateAvailable: false,
      missing: false,
    },
  ],
};

it('checks remote component updates and hot-updates only the outdated engine', async () => {
  const checkedReport: RuntimesReport = {
    ...baseReport,
    remoteChecked: true,
    items: [
      {
        ...baseReport.items[0],
        remoteVersion: '0.177.4',
        remoteStamp: '0.177.4',
        remoteSizeBytes: 105 * 1024 * 1024,
        updateAvailable: true,
      },
      {
        ...baseReport.items[1],
        remoteVersion: '0.6.2 (Python 3.11.15)',
        remoteStamp: 'abc123',
        remoteSizeBytes: 420 * 1024 * 1024,
        updateAvailable: false,
      },
    ],
  };
  const updatedReport: RuntimesReport = {
    ...checkedReport,
    items: [
      {
        ...checkedReport.items[0],
        installedVersion: '0.177.4',
        installedStamp: '0.177.4',
        updateAvailable: false,
      },
      checkedReport.items[1],
    ],
  };

  mocks.getRuntimesStatus.mockResolvedValueOnce(baseReport).mockResolvedValueOnce(checkedReport);
  mocks.syncRuntimes.mockResolvedValueOnce({
    updated: ['codex'],
    skipped: [],
    report: updatedReport,
  });

  const user = userEvent.setup();
  render(<RuntimesPanel />);

  expect(await screen.findByText('Codex Agent 引擎')).toBeTruthy();
  expect(screen.getByText('BabelDOC 全文翻译')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: '检查组件更新' }));
  expect(mocks.getRuntimesStatus).toHaveBeenLastCalledWith(true);

  const hotUpdateBtn = await screen.findByRole('button', { name: '热更新' });
  await user.click(hotUpdateBtn);
  expect(mocks.syncRuntimes).toHaveBeenCalledWith(['codex']);
  expect(await screen.findByText('当前：0.177.4')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '热更新' })).toBeNull();
});
