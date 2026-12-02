import { useEffect, useLayoutEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { translateError } from '../i18n';
import { migrateTheme, usePreferences } from '../i18n/preferences';
import type { Workspace } from '../domain/workspace';
import { applyAppearance } from '../platform/appearance';
import { appDocs } from '../platform/docs';
import { on } from '../platform/events';
import { getCurrentWindow, isTauri, listen } from '../platform/native';
import { radar } from '../platform/radar';
import type { ResearchBackend } from '../platform/research';
import { writeStorageJson } from '../platform/storage';
import { translationService } from '../platform/translation-window';
import { purgeExpiredNotes } from '../stores/notes';
import type { WorkspaceStore } from '../stores/workspace';
import { getFileRuntime, notifyFileRuntime, refreshProjectSessions } from '../editor/sessions';
import { installPaperService } from '../reader/paper-service';
import { watchAssistant } from '../features/assistant/notices';
import { listenDocsAgent } from '../features/docs/agent';
import { migrateNotes } from '../features/docs/migrate';
import { docsRuntime } from '../features/docs/runtime';
import { followBriefs } from '../features/recommendations/briefs';
import { noticeRenamedApp } from '../features/update/renamed-app';
import { startUpdateChecks } from '../features/update/updater';
import type { AppDialog } from './AppDialogs';
import type { UISession } from './session';

/**
 * Window-level lifecycle subscriptions: workspace loading, appearance/theme sync,
 * agent/document/note background bridges, update checks, and viewport resize tracking.
 */
export function useAppLifecycle({
  store,
  backend,
  windowMode,
  epoch,
  phase,
  data,
  sessionKey,
  ui,
  setUI,
  setDialog,
  openedProject,
  watchedProjectId,
}: {
  store: WorkspaceStore;
  backend: ResearchBackend;
  windowMode: 'main' | 'browser';
  epoch: number;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  data: Workspace | null;
  sessionKey: string;
  ui: UISession;
  setUI: Dispatch<SetStateAction<UISession>>;
  setDialog: Dispatch<SetStateAction<AppDialog>>;
  openedProject: string | undefined;
  watchedProjectId: string | null;
}) {
  const preferences = usePreferences();
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);

  useEffect(() => {
    // Inbox chats in the project center read attached PDFs too.
    if (windowMode === 'browser') return;
    return installPaperService((reason) => store.setState({ error: String(reason) }));
  }, [windowMode, store]);

  useEffect(() => (windowMode === 'main' ? startUpdateChecks() : undefined), [windowMode]);

  useEffect(() => {
    if (!epoch || store.getState().dirty) return;
    const runtime = getFileRuntime(backend);
    runtime.sessions.clear();
    runtime.tabs.clear();
    runtime.active.clear();
    notifyFileRuntime(backend);
  }, [epoch, backend, store]);

  // Files the AI wrote show up in open editors and file trees when its turn ends.
  useEffect(
    () =>
      on('capsio-agent-finished', (projectId) => void refreshProjectSessions(backend, projectId)),
    [backend],
  );

  useEffect(() => {
    void store.getState().load();
  }, [store]);

  // The AI's document tools are answered by this window.
  useEffect(() => listenDocsAgent(), []);

  useEffect(() => {
    writeStorageJson(sessionKey, ui);
  }, [ui, sessionKey]);

  useEffect(() => {
    if (!isTauri()) return;
    // The agent writes notes straight to disk; show them without waiting for the turn to end.
    const subscription = listen('notes-changed', () => void store.getState().refreshSaved());
    return () => {
      void subscription.then((stop) => stop());
    };
  }, [store]);

  // Notes kept in the recycle bin longer than 30 days are removed once data has loaded.
  useEffect(() => {
    if (phase === 'ready') void purgeExpiredNotes(store);
  }, [phase, store]);

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useLayoutEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      applyAppearance(preferences, media.matches);
      if (isTauri()) {
        void translationService({
          type: 'appearance',
          dark: preferences.theme === 'dark' || (preferences.theme === 'system' && media.matches),
        }).catch((reason) => store.setState({ error: translateError(String(reason)) }));
      }
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [preferences, store]);

  useEffect(() => {
    if (!isTauri() || windowMode === 'browser') return;
    void getCurrentWindow()
      .setTitle('Capsio')
      .catch(() => {});
  }, [windowMode]);

  useEffect(() => {
    if (!isTauri() || windowMode !== 'main') return;
    void noticeRenamedApp();
  }, [windowMode]);

  useEffect(() => {
    if (data) migrateTheme(data.settings.theme);
  }, [data]);

  useEffect(() => {
    if (!data) return;
    setUI((s) => {
      const invalidProject = s.projectId && !data.projects.some((p) => p.id === s.projectId);
      const invalidSpace =
        !['personal', '__teams__'].includes(s.space) && !data.teams.some((t) => t.id === s.space);
      return invalidProject || invalidSpace || (s.space === '__teams__' && data.teams.length > 0)
        ? {
            ...s,
            projectId: invalidProject ? null : s.projectId,
            space: invalidSpace
              ? 'personal'
              : s.space === '__teams__' && data.teams.length
                ? data.teams[0].id
                : s.space,
          }
        : s;
    });
  }, [data, setUI]);

  // A project's old notes become documents as soon as it opens, so search finds them.
  useEffect(() => {
    if (!openedProject) return;
    const docs = appDocs();
    void migrateNotes(store, docs, openedProject, docsRuntime(docs, openedProject)).catch(() => {});
  }, [openedProject, store]);

  // Recommendations follow the projects people open, and their briefs reach the notices.
  useEffect(() => {
    if (openedProject) void radar.visit(openedProject).catch(() => {});
  }, [openedProject]);
  useEffect(() => followBriefs(), []);

  // Notices are for what finished out of sight: another project, a closed assistant, or a
  // window in the tray.
  useEffect(() => {
    const watched =
      watchedProjectId && ui.dockOpen && ui.dock === 'assistant' ? watchedProjectId : null;
    const sync = () => watchAssistant(document.hidden ? null : watched);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [watchedProjectId, ui.dockOpen, ui.dock]);

  // The assistant or translation pane opens Settings when a model/account needs attention.
  useEffect(
    () =>
      on('capsio-open-settings', (section) => {
        if (
          section === 'account' ||
          section === 'about' ||
          section === 'data' ||
          section === 'models' ||
          section === 'translation'
        )
          setDialog({ kind: section });
      }),
    [setDialog],
  );

  return { windowWidth };
}
