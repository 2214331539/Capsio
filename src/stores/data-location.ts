import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import type { StorageLocation } from '../platform/desktop';
import { relaunch } from '../platform/updates';
import type { WorkspaceStore } from './workspace';

/** `D:\data` rather than the `\\?\D:\data` form Windows uses internally. */
const plainPath = (path: string) =>
  path.replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');

/**
 * Where this installation keeps its data, and the two ways to change it: move
 * into an empty folder, or use a folder that already holds Capsio data (from
 * another installation). Both take effect on the next start.
 */
export function useDataLocation(store: WorkspaceStore) {
  const state = useStore(store);
  const [location, setLocation] = useState<StorageLocation | null>(null);
  // The folder this window started with; an adopted folder only applies after a restart.
  const [current, setCurrent] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [changing, setChanging] = useState(false);
  const blocked = state.busy || state.dirty || changing || !!Object.keys(state.agentTasks).length;
  useEffect(() => {
    let disposed = false;
    void store
      .getState()
      .storageLocation()
      .then((value) => {
        if (disposed) return;
        setLocation(value);
        setCurrent(value?.directory ?? null);
      })
      .catch((reason) => {
        if (!disposed) setError(String(reason));
      });
    return () => {
      disposed = true;
    };
  }, [store]);
  async function change(mode: 'move' | 'adopt' | 'cancel') {
    if (blocked) return;
    setChanging(true);
    setError('');
    try {
      if (mode === 'cancel') {
        // A move is cancelled in place; an adopted folder is undone by adopting this one again.
        setLocation(
          await store
            .getState()
            .changeStorage(location?.pending ? null : current, !location?.pending),
        );
        return;
      }
      const directory = await state.chooseDirectory();
      if (!directory) return;
      setLocation(await store.getState().changeStorage(directory, mode === 'adopt'));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setChanging(false);
    }
  }
  const directory = plainPath(current ?? location?.directory ?? state.directory ?? '');
  const next =
    location?.pending ??
    (location && current && location.directory !== current ? location.directory : null);
  return {
    directory,
    /** Where the data will be from the next start: a move target or an adopted folder. */
    next: next ? plainPath(next) : null,
    moving: !!location?.pending,
    ready: !!location,
    blocked,
    error,
    change,
  };
}

export async function restartApp() {
  await relaunch();
}
