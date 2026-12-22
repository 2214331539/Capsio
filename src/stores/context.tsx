import { createContext, useContext, type ReactNode } from 'react';
import type { WorkspaceStore } from './workspace';

const WorkspaceStoreContext = createContext<WorkspaceStore | null>(null);

/** Gives every component below it the window's workspace store. The app sets one up; tests set
 *  up their own. */
export function WorkspaceStoreProvider({
  store,
  children,
}: {
  store: WorkspaceStore;
  children: ReactNode;
}) {
  return <WorkspaceStoreContext.Provider value={store}>{children}</WorkspaceStoreContext.Provider>;
}

/** The workspace store of the window this component is in. */
export function useWorkspaceStore(): WorkspaceStore {
  const store = useContext(WorkspaceStoreContext);
  if (!store) throw new Error('useWorkspaceStore must be used below a WorkspaceStoreProvider.');
  return store;
}

/** Optional workspace store lookup for reusable components mounted outside a provider (e.g. isolated tests). */
export function useOptionalWorkspaceStore(): WorkspaceStore | null {
  return useContext(WorkspaceStoreContext);
}
