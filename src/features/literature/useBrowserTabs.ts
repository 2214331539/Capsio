import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import { browserCommand, browserEvents, type BrowserTab } from '../../platform/browser-pane';
import type { LocalSession } from './local-session';

/**
 * Syncs native browser tabs belonging to this project with the literature session:
 * listens for newly created web tabs and restores persisted tabs after reload.
 */
export function useBrowserTabs({
  projectId,
  currentSession,
  setSession,
  onError,
}: {
  projectId: string;
  currentSession: RefObject<LocalSession>;
  setSession: Dispatch<SetStateAction<LocalSession>>;
  onError(message: string): void;
}) {
  useEffect(() => {
    const listener = browserEvents('browser-created', (tab) => {
      if (tab.projectId !== projectId) return;
      setSession((s) => ({
        ...s,
        tabs: [
          ...s.tabs.filter((existing) => existing.id !== tab.id),
          { id: tab.id, kind: 'web', title: tab.title || t('浏览器新页'), url: tab.url },
        ],
        active: tab.background ? s.active : tab.id,
      }));
    });
    let cancelled = false;
    void browserCommand<BrowserTab[]>({ op: 'snapshot' })
      .then(async (current) => {
        if (cancelled) return;
        const discovered = current.filter((tab) => tab.projectId === projectId);
        setSession((s) => ({
          ...s,
          tabs: [
            ...s.tabs,
            ...discovered
              .filter((tab) => !s.tabs.some((old) => old.id === tab.id))
              .map((tab) => ({
                id: tab.id,
                kind: 'web' as const,
                title: tab.title || t('浏览器新页'),
                url: tab.url,
              })),
          ],
        }));
        for (const old of currentSession.current.tabs.filter((tab) => tab.kind === 'web')) {
          if (cancelled || current.some((tab) => tab.id === old.id)) continue;
          const next = await browserCommand<BrowserTab>({ op: 'open', project_id: projectId });
          if (cancelled) {
            await browserCommand({ op: 'close', id: next.id });
            return;
          }
          setSession((s) => ({
            ...s,
            tabs: s.tabs.map((tab) => (tab.id === old.id ? { ...tab, id: next.id } : tab)),
            active: s.active === old.id ? next.id : s.active,
          }));
        }
      })
      .catch((e) => {
        if (!cancelled) onError(errorMessage(e));
      });
    return () => {
      cancelled = true;
      void listener.then((stop) => stop());
    };
  }, [projectId, currentSession, setSession, onError]);
}
