import type { ResearchBackend } from '../platform/research';
import type { WorkspaceStore } from '../stores/workspace';
import { cancelChats } from '../features/assistant/chat-runtime';
import { clearCodeRoot } from '../workspaces/experiments/code-context';
import { confirmAction } from '../components/prompts';
import { endBackgroundTasks } from '../workspaces/experiments/development';
import { flushDocs } from '../workspaces/docs/runtime';
import { flushPaperNotes, notesDirty, notesPending } from '../workspaces/literature/local-session';
import { getCurrentWindow, isTauri, listen } from '../platform/native';
import {
  getFileRuntime,
  hasPendingFileOperations,
  hasUnsavedFileChanges,
  invalidateProjectFileSessions,
} from '../editor/sessions';
import { hasActiveGoal, interruptAgents } from '../features/assistant/agent-runtime';
import { nativeLibrary, noteFiles } from '../platform/library';
import { setExitGuard } from '../features/update/updater';
import { t, translateError } from '../i18n';
import { useEffect } from 'react';

export function useCloseProtection(store: WorkspaceStore, backend: ResearchBackend) {
  useEffect(() => {
    const runtime = getFileRuntime(noteFiles(nativeLibrary));
    const sync = () =>
      store.getState().setDirtySource('paper-notes', notesDirty() || notesPending());
    runtime.listeners.add(sync);
    sync();
    return () => {
      runtime.listeners.delete(sync);
    };
  }, [store]);
  useEffect(() => {
    const runtime = getFileRuntime(backend);
    const update = () =>
      store
        .getState()
        .setDirtySource(
          'files',
          hasUnsavedFileChanges(backend) || hasPendingFileOperations(backend),
        );
    runtime.listeners.add(update);
    update();
    const unsubscribe = store.subscribe((next, previous) => {
      if (next.data === previous.data) return;
      for (const project of next.data?.projects ?? []) {
        const old = previous.data?.projects.find((value) => value.id === project.id);
        if (old && (old.path || old.repo || '') !== (project.path || project.repo || '')) {
          invalidateProjectFileSessions(backend, project.id);
          clearCodeRoot(project.id);
        }
      }
      for (const project of previous.data?.projects ?? [])
        if (!next.data?.projects.some((p) => p.id === project.id)) clearCodeRoot(project.id);
    });
    return () => {
      runtime.listeners.delete(update);
      unsubscribe();
    };
  }, [store, backend]);
  useEffect(() => {
    function beforeUnload(event: BeforeUnloadEvent) {
      if (
        store.getState().dirty ||
        store.getState().busy ||
        hasPendingFileOperations(backend) ||
        // The desktop app stops running tasks itself when it closes.
        (!isTauri() && Object.keys(store.getState().agentTasks).length)
      ) {
        event.preventDefault();
        event.returnValue = '';
      }
    }
    window.addEventListener('beforeunload', beforeUnload);
    let disposed = false;
    let closing = false;
    const cleanups: (() => void)[] = [];
    if (isTauri()) {
      // A save under way gets a few seconds to finish rather than keeping the window open.
      const settled = async () => {
        const deadline = Date.now() + 5000;
        while (
          (store.getState().busy || hasPendingFileOperations(backend)) &&
          Date.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 100));
        return !store.getState().busy && !hasPendingFileOperations(backend);
      };
      // Saves what can be saved and asks only about unsaved edits; true when the app may quit.
      // Like ChatGPT, running AI turns are stopped and kept, ready for "继续" next time, and
      // terminals, environment tasks and runs end without asking. Installing an update goes
      // through it too.
      const readyToExit = async (): Promise<boolean> => {
        if (closing) return false;
        closing = true;
        try {
          if (!(await settled())) {
            store.setState({ error: t('还有内容正在保存，请稍候再关闭。') });
            return false;
          }
          if (!(await flushPaperNotes())) {
            store.setState({ error: t('论文笔记尚未保存，请重试或处理冲突后退出。') });
            return false;
          }
          if (!(await flushDocs())) {
            store.setState({ error: t('文档尚未保存，请重试后退出。') });
            return false;
          }
          if (
            store.getState().dirty &&
            !(await confirmAction(t('仍有未保存的内容。确认放弃这些修改并退出？')))
          )
            return false;
          await Promise.all([interruptAgents(store), cancelChats(store)]);
          await endBackgroundTasks(store);
          // Interrupted turns save their state; let that land before the window goes.
          await settled();
          return true;
        } catch (error) {
          store.setState({ error: translateError(String(error)) });
          return false;
        } finally {
          closing = false;
        }
      };
      const requestClose = async () => {
        if (!(await readyToExit())) return;
        try {
          await getCurrentWindow().destroy();
        } catch (error) {
          store.setState({ error: translateError(String(error)) });
        }
      };
      setExitGuard(readyToExit);
      cleanups.push(() => setExitGuard(null));
      const register = (ready: Promise<() => void>) =>
        void ready
          .then((unlisten) => {
            if (disposed) unlisten();
            else cleanups.push(unlisten);
          })
          .catch((error) => store.setState({ error: translateError(String(error)) }));
      register(
        getCurrentWindow().onCloseRequested(async (event) => {
          event.preventDefault();
          // A background goal keeps working: the window goes to the tray, whose 退出 quits.
          if (hasActiveGoal(store)) {
            await getCurrentWindow().hide();
            return;
          }
          await requestClose();
        }),
      );
      // Only exits addressed to this window: a plain listen also hears ones sent to the other window.
      register(
        listen('capsio-exit-requested', () => void requestClose(), {
          target: getCurrentWindow().label,
        }),
      );
    }
    return () => {
      disposed = true;
      cleanups.forEach((unlisten) => unlisten());
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [store, backend]);
}
