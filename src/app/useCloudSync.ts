import type { WorkspaceStore } from '../stores/workspace';
import { changedProjects, reconcileAccount, syncAccount } from '../features/projects/accountSync';
import { cloudStore, refreshCloud, useCloud } from '../features/projects/cloud';
import { on } from '../platform/events';
import { useEffect, useRef } from 'react';

/** The cloud project list and this account's projects across computers, kept current while the
 *  workspace is loaded. `openProject` is left for its own sync. */
export function useCloudSync(store: WorkspaceStore, ready: boolean, openProject: string | null) {
  // The project center keeps the cloud list fresh: on open, after sign-in changes,
  // when the window comes back into focus, and every minute.
  const cloud = useCloud();
  const cloudWatched = ready;
  useEffect(() => {
    if (!cloudWatched) return;
    let last = 0;
    const refresh = (force = false) => {
      if (!force && Date.now() - last < 20_000) return;
      last = Date.now();
      void refreshCloud(store.getState().data?.projects ?? []);
    };
    const forced = () => refresh(true);
    const focused = () => refresh();
    refresh(true);
    const stop = on('capsio-collaboration-state-changed', forced);
    window.addEventListener('focus', focused);
    const timer = window.setInterval(forced, 60_000);
    return () => {
      stop();
      window.removeEventListener('focus', focused);
      window.clearInterval(timer);
    };
  }, [cloudWatched, store]);
  // One account, the same projects on every computer: after each refresh this computer's
  // projects are linked to the account and mine from elsewhere added. A project changed on
  // another computer syncs at the next refresh; every five minutes (and right after linking)
  // all of them sync, which also sends what changed here in projects that are not open.
  const openProjectId = useRef<string | null>(null);
  openProjectId.current = openProject;
  const accountSyncedAt = useRef(0);
  useEffect(() => {
    if (!cloudWatched || !cloud.fetchedAt || !cloud.state?.authenticated || !cloud.reachable)
      return;
    let alive = true;
    const snapshot = cloudStore.getState();
    void reconcileAccount(store, snapshot).then((linked) => {
      if (!alive) return;
      const full = linked.length > 0 || Date.now() - accountSyncedAt.current >= 300_000;
      const changed = changedProjects(snapshot, store.getState().data?.projects ?? []);
      if (!full && !changed.length) return;
      if (full) accountSyncedAt.current = Date.now();
      void syncAccount(store, {
        skip: openProjectId.current,
        only: full ? undefined : changed,
        snapshot,
      });
    });
    return () => {
      alive = false;
    };
  }, [cloud.fetchedAt, cloud.reachable, cloud.state?.authenticated, cloudWatched, store]);
  return cloud;
}
