import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { errorMessage } from '../../domain/errors';
import {
  nativeMobile,
  type MobileAuthSession,
  type MobileBackend,
  type MobileCacheStats,
  type MobileCloudProject,
  type MobileDocSummary,
  type MobileModelCatalog,
  type MobilePaper,
  type MobileSyncSummary,
} from '../../platform/mobile';
import { readStorage, writeStorage } from '../../platform/storage';

const LAST_PROJECT_KEY = 'capsio.mobile.lastProjectId';

export type MobileContextValue = {
  backend: MobileBackend;
  session: MobileAuthSession | null;
  loading: boolean;
  syncing: boolean;
  error: string;
  notice: string;
  projects: MobileCloudProject[];
  activeProjectId: string | null;
  activeProject: MobileCloudProject | null;
  papers: MobilePaper[];
  docs: MobileDocSummary[];
  cacheStats: MobileCacheStats | null;
  models: MobileModelCatalog | null;
  lastSync: MobileSyncSummary | null;
  clearMessage(): void;
  setActiveProjectId(id: string): void;
  refreshSession(): Promise<void>;
  onSignedIn(session: MobileAuthSession): Promise<void>;
  signOut(): Promise<void>;
  syncNow(projectOnly?: boolean): Promise<void>;
  refreshProjectContent(projectId?: string | null): Promise<void>;
  refreshCacheStats(): Promise<void>;
  ensureModels(): Promise<MobileModelCatalog | null>;
};

const MobileContext = createContext<MobileContextValue | null>(null);

export function MobileProvider({
  backend = nativeMobile,
  children,
}: {
  backend?: MobileBackend;
  children: ReactNode;
}) {
  const [session, setSession] = useState<MobileAuthSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [projects, setProjects] = useState<MobileCloudProject[]>([]);
  const [activeProjectId, setActiveProjectIdState] = useState<string | null>(() =>
    readStorage(LAST_PROJECT_KEY),
  );
  const [papers, setPapers] = useState<MobilePaper[]>([]);
  const [docs, setDocs] = useState<MobileDocSummary[]>([]);
  const [cacheStats, setCacheStats] = useState<MobileCacheStats | null>(null);
  const [models, setModels] = useState<MobileModelCatalog | null>(null);
  const [lastSync, setLastSync] = useState<MobileSyncSummary | null>(null);

  const clearMessage = useCallback(() => {
    setError('');
    setNotice('');
  }, []);

  const setActiveProjectId = useCallback((id: string) => {
    setActiveProjectIdState(id);
    writeStorage(LAST_PROJECT_KEY, id);
  }, []);

  const refreshCacheStats = useCallback(async () => {
    try {
      setCacheStats(await backend.cacheStats());
    } catch {
      // Ignore cache telemetry failures on non-Tauri preview.
    }
  }, [backend]);

  const refreshProjectContent = useCallback(
    async (targetId?: string | null) => {
      const id = targetId ?? activeProjectId;
      if (!id) {
        setPapers([]);
        setDocs([]);
        return;
      }
      try {
        const [nextPapers, nextDocs] = await Promise.all([backend.papers(id), backend.docs(id)]);
        setPapers(nextPapers);
        setDocs(nextDocs);
      } catch (reason) {
        setError(errorMessage(reason));
      }
    },
    [activeProjectId, backend],
  );

  const loadCachedProjects = useCallback(async () => {
    const list = await backend.projects();
    setProjects(list);
    setActiveProjectIdState((prev) => {
      const matched = list.find((p) => p.id === prev)?.id;
      const chosen = matched ?? list[0]?.id ?? null;
      if (chosen) writeStorage(LAST_PROJECT_KEY, chosen);
      return chosen;
    });
    return list;
  }, [backend]);

  const syncNow = useCallback(
    async (projectOnly = false) => {
      if (syncing) return;
      setSyncing(true);
      setError('');
      try {
        const summary =
          projectOnly && activeProjectId
            ? await backend.syncProject(activeProjectId)
            : await backend.syncAll();
        setLastSync(summary);
        const list = await loadCachedProjects();
        const target = list.find((p) => p.id === activeProjectId)?.id ?? list[0]?.id ?? null;
        await refreshProjectContent(target);
        await refreshCacheStats();
        if (summary.errors.length > 0) {
          setError(summary.errors.join('；'));
        } else {
          setNotice(
            summary.entitiesPulled > 0 ? `已同步 ${summary.entitiesPulled} 条更新` : '已是最新内容',
          );
        }
      } catch (reason) {
        setError(errorMessage(reason));
      } finally {
        setSyncing(false);
      }
    },
    [
      activeProjectId,
      backend,
      loadCachedProjects,
      refreshCacheStats,
      refreshProjectContent,
      syncing,
    ],
  );

  const refreshSession = useCallback(async () => {
    setLoading(true);
    try {
      const next = await backend.session();
      setSession(next);
      if (next.authenticated) {
        const list = await loadCachedProjects();
        await refreshCacheStats();
        if (list.length === 0) {
          void backend
            .syncAll()
            .then(async (summary) => {
              setLastSync(summary);
              const refreshed = await loadCachedProjects();
              await refreshProjectContent(refreshed[0]?.id ?? null);
              await refreshCacheStats();
            })
            .catch(() => {});
        }
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, [backend, loadCachedProjects, refreshCacheStats, refreshProjectContent]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  useEffect(() => {
    if (session?.authenticated && activeProjectId) {
      void refreshProjectContent(activeProjectId);
    }
  }, [session?.authenticated, activeProjectId, refreshProjectContent]);

  const onSignedIn = useCallback(
    async (next: MobileAuthSession) => {
      setSession(next);
      setError('');
      setNotice('登录成功，正在同步云端项目…');
      await syncNow(false);
    },
    [syncNow],
  );

  const signOut = useCallback(async () => {
    setError('');
    const next = await backend.signOut();
    setSession(next);
    setProjects([]);
    setPapers([]);
    setDocs([]);
    setModels(null);
    setLastSync(null);
    setActiveProjectIdState(null);
  }, [backend]);

  const ensureModels = useCallback(async () => {
    if (models) return models;
    try {
      const catalog = await backend.listModels();
      setModels(catalog);
      return catalog;
    } catch (reason) {
      setError(errorMessage(reason));
      return null;
    }
  }, [backend, models]);

  const activeProject = useMemo(
    () => projects.find((project) => project.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const value = useMemo<MobileContextValue>(
    () => ({
      backend,
      session,
      loading,
      syncing,
      error,
      notice,
      projects,
      activeProjectId,
      activeProject,
      papers,
      docs,
      cacheStats,
      models,
      lastSync,
      clearMessage,
      setActiveProjectId,
      refreshSession,
      onSignedIn,
      signOut,
      syncNow,
      refreshProjectContent,
      refreshCacheStats,
      ensureModels,
    }),
    [
      backend,
      session,
      loading,
      syncing,
      error,
      notice,
      projects,
      activeProjectId,
      activeProject,
      papers,
      docs,
      cacheStats,
      models,
      lastSync,
      clearMessage,
      setActiveProjectId,
      refreshSession,
      onSignedIn,
      signOut,
      syncNow,
      refreshProjectContent,
      refreshCacheStats,
      ensureModels,
    ],
  );

  return <MobileContext.Provider value={value}>{children}</MobileContext.Provider>;
}

export function useMobileApp(): MobileContextValue {
  const ctx = useContext(MobileContext);
  if (!ctx) throw new Error('useMobileApp must be used inside MobileProvider');
  return ctx;
}
