import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { emptyWorkspace } from '../../domain/workspace';
import { createWorkspaceStore } from '../../stores/workspace';
import { cloudStore } from '../../stores/cloud';
import { collaboration } from '../../platform/collaboration';
import type { WorkspaceBackend } from '../../platform/desktop';
import { WorkspaceStoreProvider } from '../../stores/context';
import { CollaborationPreferences } from './CollaborationPreferences';

beforeEach(() => {
  vi.spyOn(collaboration, 'status').mockResolvedValue({
    authenticated: true,
    enabled: true,
    clientId: 'd',
    endpoint: '',
    userId: 'u',
    phone: null,
  });
  vi.spyOn(collaboration, 'members').mockResolvedValue({
    members: [{ id: 'u', phone: '13800001234', role: 'owner' }],
  });
  vi.spyOn(collaboration, 'syncState').mockImplementation(async (id) => {
    const state = cloudStore.getState().sync[id];
    return (
      state ?? {
        lastSyncAt: null,
        lastError: null,
        conflicts: [],
        tracked: 0,
        pending: 0,
        paused: false,
        libraryRoot: null,
      }
    );
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  cloudStore.setState({ projects: [], members: {}, sync: {}, state: null });
});

it('shows personal synced projects alongside team projects and auto-opens the focused project sync modal', async () => {
  const store = createWorkspaceStore({} as WorkspaceBackend);
  const data = emptyWorkspace();
  data.projects = [
    {
      id: 'proj-proactive',
      name: 'Proactive',
      question: '',
      space: 'team',
      createdAt: '',
      collaborationRole: 'owner',
    },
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
    state: {
      authenticated: true,
      enabled: true,
      clientId: 'd',
      endpoint: '',
      userId: 'u',
      phone: null,
    },
    projects: [
      { id: 'proj-proactive', name: 'Proactive', role: 'owner' },
      { id: 'proj-memory', name: 'Agent Memory', role: 'owner' },
      { id: 'proj-mamba', name: 'Mamba 复现', role: 'owner' },
    ],
    members: {
      'proj-proactive': [
        { id: 'u', phone: '13800001234', role: 'owner' },
        { id: 'm2', phone: '18300002712', role: 'editor' },
      ],
      'proj-memory': [{ id: 'u', phone: '13800001234', role: 'owner' }],
      'proj-mamba': [{ id: 'u', phone: '13800001234', role: 'owner' }],
    },
    sync: {
      'proj-memory': {
        lastSyncAt: null,
        lastError: 'OSS 上传失败（HTTP 403 Forbidden）。',
        conflicts: [],
        tracked: 2,
        pending: 1,
        paused: false,
        libraryRoot: null,
      },
      'proj-mamba': {
        lastSyncAt: null,
        lastError: null,
        conflicts: [
          { domain: 'record', path: 'notes/plan.md', copy: 'copy', at: '2026-12-16T00:00:00Z' },
        ],
        tracked: 2,
        pending: 0,
        paused: false,
        libraryRoot: null,
      },
    },
  });

  render(
    <WorkspaceStoreProvider store={store}>
      <CollaborationPreferences focusProjectId="proj-mamba" />
    </WorkspaceStoreProvider>,
  );

  expect(screen.getByText('Proactive')).toBeTruthy();
  expect(screen.getByText('Agent Memory')).toBeTruthy();
  expect(screen.getByText('Mamba 复现')).toBeTruthy();
  expect(screen.getByText('OSS 上传失败（HTTP 403 Forbidden）。')).toBeTruthy();
  // Focusing Mamba 复现 automatically opens its sync details modal with the conflict path and Compare action.
  expect(await screen.findByRole('heading', { name: '共享「Mamba 复现」' })).toBeTruthy();
  expect(await screen.findByText('notes/plan.md')).toBeTruthy();
  expect(screen.getByRole('button', { name: '查看对比' })).toBeTruthy();
});
