import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { errorMessage } from '../../domain/errors';
import {
  nativeMobile,
  type MobileAppUpdateInfo,
  type MobileAuthSession,
  type MobileBackend,
  type MobileCacheStats,
  type MobileCloudProject,
  type MobileConflictStrategy,
  type MobileDocSummary,
  type MobileExperimentBoard,
  type MobileModelCatalog,
  type MobileOutboxItem,
  type MobilePaper,
  type MobilePendingShare,
  type MobileSyncSummary,
} from '../../platform/mobile';
import { readStorage, writeStorage } from '../../platform/storage';

const LAST_PROJECT_KEY = 'capsio.mobile.lastProjectId';
const WIFI_PRECACHE_KEY = 'capsio.mobile.wifiPrecache';

type NetworkInfo = { type?: string; saveData?: boolean };

/** Detects unmetered Wi-Fi / Ethernet when the Android WebView exposes Network Information API. */
export function isUnmeteredWifi(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & { connection?: NetworkInfo }).connection;
  if (!conn) return false;
  if (conn.saveData) return false;
  return conn.type === 'wifi' || conn.type === 'ethernet';
}

export type MobileContextValue = {
  backend: MobileBackend;
  session: MobileAuthSession | null;
  loading: boolean;
  syncing: boolean;
  precaching: boolean;
  error: string;
  notice: string;
  projects: MobileCloudProject[];
  activeProjectId: string | null;
  activeProject: MobileCloudProject | null;
  papers: MobilePaper[];
  docs: MobileDocSummary[];
  experiments: MobileExperimentBoard | null;
  cacheStats: MobileCacheStats | null;
  models: MobileModelCatalog | null;
  lastSync: MobileSyncSummary | null;
  outbox: MobileOutboxItem[];
  pendingShare: MobilePendingShare | null;
  updateInfo: MobileAppUpdateInfo | null;
  wifiPrecache: boolean;
  clearMessage(): void;
  setActiveProjectId(id: string): void;
  setWifiPrecache(enabled: boolean): void;
  refreshSession(): Promise<void>;
  onSignedIn(session: MobileAuthSession): Promise<void>;
  signOut(): Promise<void>;
  syncNow(projectOnly?: boolean): Promise<void>;
  refreshProjectContent(projectId?: string | null): Promise<void>;
  refreshCacheStats(): Promise<void>;
  refreshOutbox(): Promise<void>;
  flushOutboxNow(): Promise<void>;
  resolveConflict(outboxId: number, strategy: MobileConflictStrategy): Promise<void>;
  checkPendingShare(): Promise<void>;
  dismissPendingShare(): Promise<void>;
  runPrecache(force?: boolean): Promise<void>;
  checkForUpdates(silent?: boolean): Promise<MobileAppUpdateInfo | null>;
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
  const [precaching, setPrecaching] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [projects, setProjects] = useState<MobileCloudProject[]>([]);
  const [activeProjectId, setActiveProjectIdState] = useState<string | null>(() =>
    readStorage(LAST_PROJECT_KEY),
  );
  const [papers, setPapers] = useState<MobilePaper[]>([]);
  const [docs, setDocs] = useState<MobileDocSummary[]>([]);
  const [experiments, setExperiments] = useState<MobileExperimentBoard | null>(null);
  const [cacheStats, setCacheStats] = useState<MobileCacheStats | null>(null);
  const [models, setModels] = useState<MobileModelCatalog | null>(null);
  const [lastSync, setLastSync] = useState<MobileSyncSummary | null>(null);
  const [outbox, setOutbox] = useState<MobileOutboxItem[]>([]);
  const [pendingShare, setPendingShare] = useState<MobilePendingShare | null>(null);
  const [updateInfo, setUpdateInfo] = useState<MobileAppUpdateInfo | null>(null);
  const [wifiPrecache, setWifiPrecacheState] = useState<boolean>(
    () => readStorage(WIFI_PRECACHE_KEY) === '1',
  );
  const autoPrecachedProjects = useRef<Set<string>>(new Set());

  const clearMessage = useCallback(() => {
    setError('');
    setNotice('');
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2800);
    return () => clearTimeout(timer);
  }, [notice]);

  const setActiveProjectId = useCallback((id: string) => {
    setActiveProjectIdState(id);
    writeStorage(LAST_PROJECT_KEY, id);
  }, []);

  const setWifiPrecache = useCallback((enabled: boolean) => {
    setWifiPrecacheState(enabled);
    writeStorage(WIFI_PRECACHE_KEY, enabled ? '1' : '0');
  }, []);

  const refreshCacheStats = useCallback(async () => {
    try {
      setCacheStats(await backend.cacheStats());
    } catch {
      // Ignore cache telemetry failures on non-Tauri preview.
    }
  }, [backend]);

  const refreshOutbox = useCallback(async () => {
    try {
      setOutbox(await backend.outbox());
    } catch {
      // Ignore on preview environments without native backend.
    }
  }, [backend]);

  const checkPendingShare = useCallback(async () => {
    try {
      const share = await backend.takePendingShare();
      if (share) setPendingShare(share);
    } catch {
      // Ignore when no share payload or preview mode.
    }
  }, [backend]);

  const dismissPendingShare = useCallback(async () => {
    setPendingShare(null);
    try {
      await backend.dismissPendingShare();
    } catch {
      // Best-effort cleanup.
    }
  }, [backend]);

  const checkForUpdates = useCallback(
    async (silent = false) => {
      try {
        const info = await backend.checkUpdate();
        setUpdateInfo(info);
        if (!silent) {
          if (info.updateAvailable && info.latestVersion) {
            setNotice(`发现新版本 ${info.latestVersion}`);
          } else {
            setNotice(`当前已是最新版本（${info.currentVersion}）`);
          }
        }
        return info;
      } catch (reason) {
        if (!silent) setError(errorMessage(reason));
        return null;
      }
    },
    [backend],
  );

  const refreshProjectContent = useCallback(
    async (targetId?: string | null) => {
      const id = targetId ?? activeProjectId;
      if (!id) {
        setPapers([]);
        setDocs([]);
        setExperiments(null);
        return;
      }
      try {
        const [nextPapers, nextDocs, nextExp] = await Promise.all([
          backend.papers(id),
          backend.docs(id),
          backend.experiments(id).catch(() => ({ projectId: id, experiments: [], runs: [] })),
        ]);
        setPapers(nextPapers);
        setDocs(nextDocs);
        setExperiments(nextExp);
      } catch (reason) {
        setError(errorMessage(reason));
      }
    },
    [activeProjectId, backend],
  );

  const runPrecache = useCallback(
    async (force = false) => {
      if (!activeProjectId || precaching) return;
      if (!force && !isUnmeteredWifi()) return;
      setPrecaching(true);
      if (force) setError('');
      try {
        const outcome = await backend.precacheRecent(activeProjectId, 10, 120);
        await Promise.all([refreshProjectContent(activeProjectId), refreshCacheStats()]);
        if (force) {
          if (outcome.downloaded > 0) {
            const mb = (outcome.totalBytes / (1024 * 1024)).toFixed(1);
            setNotice(`已预缓存 ${outcome.downloaded} 篇最新论文（${mb} MB）`);
          } else if (outcome.alreadyCached > 0) {
            setNotice(`最近 ${outcome.alreadyCached} 篇论文均已缓存到本地`);
          } else {
            setNotice('当前项目暂无可预缓存的论文');
          }
        }
      } catch (reason) {
        if (force) setError(errorMessage(reason));
      } finally {
        setPrecaching(false);
      }
    },
    [activeProjectId, backend, precaching, refreshCacheStats, refreshProjectContent],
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
        await refreshOutbox();
        if (summary.errors.length > 0) {
          setError(summary.errors.join('；'));
        } else if ((summary.outboxConflicts ?? 0) > 0) {
          setError(`存在 ${summary.outboxConflicts} 项同步冲突，请点击处理。`);
        } else {
          const uploaded = summary.outboxPushed ?? 0;
          if (uploaded > 0 && summary.entitiesPulled > 0) {
            setNotice(`已上传 ${uploaded} 项离线修改，拉取 ${summary.entitiesPulled} 条更新`);
          } else if (uploaded > 0) {
            setNotice(`已同步上传 ${uploaded} 项离线修改`);
          } else {
            setNotice(
              summary.entitiesPulled > 0
                ? `已同步 ${summary.entitiesPulled} 条更新`
                : '已是最新内容',
            );
          }
        }
        if (
          wifiPrecache &&
          target &&
          isUnmeteredWifi() &&
          !autoPrecachedProjects.current.has(target)
        ) {
          autoPrecachedProjects.current.add(target);
          void backend
            .precacheRecent(target, 8, 120)
            .then(async () => {
              await Promise.all([refreshProjectContent(target), refreshCacheStats()]);
            })
            .catch(() => {});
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
      refreshOutbox,
      refreshProjectContent,
      syncing,
      wifiPrecache,
    ],
  );

  const flushOutboxNow = useCallback(async () => {
    setError('');
    try {
      const result = await backend.flushOutbox();
      await refreshOutbox();
      await refreshProjectContent();
      if (result.conflicts > 0) {
        setError(`仍有 ${result.conflicts} 项同步冲突需要手动确认。`);
      } else if (result.pushed + result.merged > 0) {
        setNotice(`已成功重推 ${result.pushed + result.merged} 项离线修改`);
      } else if (result.errors.length > 0) {
        setError(result.errors.join('；'));
      }
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, [backend, refreshOutbox, refreshProjectContent]);

  const resolveConflict = useCallback(
    async (outboxId: number, strategy: MobileConflictStrategy) => {
      setError('');
      try {
        await backend.resolveConflict(outboxId, strategy);
        await refreshOutbox();
        await refreshProjectContent();
        setNotice('冲突已解决并同步到云端');
      } catch (reason) {
        setError(errorMessage(reason));
        throw reason;
      }
    },
    [backend, refreshOutbox, refreshProjectContent],
  );

  const refreshSession = useCallback(async () => {
    setLoading(true);
    try {
      const next = await backend.session();
      setSession(next);
      if (next.authenticated) {
        const list = await loadCachedProjects();
        await Promise.all([refreshCacheStats(), refreshOutbox(), checkPendingShare()]);
        void checkForUpdates(true);
        if (list.length === 0) {
          void backend
            .syncAll()
            .then(async (summary) => {
              setLastSync(summary);
              const refreshed = await loadCachedProjects();
              await refreshProjectContent(refreshed[0]?.id ?? null);
              await Promise.all([refreshCacheStats(), refreshOutbox()]);
            })
            .catch(() => {});
        }
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, [
    backend,
    checkForUpdates,
    checkPendingShare,
    loadCachedProjects,
    refreshCacheStats,
    refreshOutbox,
    refreshProjectContent,
  ]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  useEffect(() => {
    if (session?.authenticated && activeProjectId) {
      void refreshProjectContent(activeProjectId);
    }
  }, [session?.authenticated, activeProjectId, refreshProjectContent]);

  // Auto-retry pending Outbox entries and trigger Wi-Fi pre-cache when connectivity returns.
  useEffect(() => {
    if (!session?.authenticated) return;
    const handleOnline = () => {
      void flushOutboxNow();
      if (wifiPrecache && isUnmeteredWifi()) {
        void runPrecache(false);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [flushOutboxNow, runPrecache, session?.authenticated, wifiPrecache]);

  // Detect incoming Android ACTION_SEND Share Intents immediately on event or resume.
  useEffect(() => {
    if (!session?.authenticated) return;
    const onShare = () => void checkPendingShare();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkPendingShare();
    };
    window.addEventListener('capsio-mobile-share', onShare);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('capsio-mobile-share', onShare);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [checkPendingShare, session?.authenticated]);

  const onSignedIn = useCallback(
    async (next: MobileAuthSession) => {
      setSession(next);
      setError('');
      setNotice('登录成功，正在同步云端项目…');
      await syncNow(false);
      await checkPendingShare();
      void checkForUpdates(true);
    },
    [checkForUpdates, checkPendingShare, syncNow],
  );

  const signOut = useCallback(async () => {
    setError('');
    const next = await backend.signOut();
    setSession(next);
    setProjects([]);
    setPapers([]);
    setDocs([]);
    setExperiments(null);
    setOutbox([]);
    setPendingShare(null);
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
      precaching,
      error,
      notice,
      projects,
      activeProjectId,
      activeProject,
      papers,
      docs,
      experiments,
      cacheStats,
      models,
      lastSync,
      outbox,
      pendingShare,
      updateInfo,
      wifiPrecache,
      clearMessage,
      setActiveProjectId,
      setWifiPrecache,
      refreshSession,
      onSignedIn,
      signOut,
      syncNow,
      refreshProjectContent,
      refreshCacheStats,
      refreshOutbox,
      flushOutboxNow,
      resolveConflict,
      checkPendingShare,
      dismissPendingShare,
      runPrecache,
      checkForUpdates,
      ensureModels,
    }),
    [
      backend,
      session,
      loading,
      syncing,
      precaching,
      error,
      notice,
      projects,
      activeProjectId,
      activeProject,
      papers,
      docs,
      experiments,
      cacheStats,
      models,
      lastSync,
      outbox,
      pendingShare,
      updateInfo,
      wifiPrecache,
      clearMessage,
      setActiveProjectId,
      setWifiPrecache,
      refreshSession,
      onSignedIn,
      signOut,
      syncNow,
      refreshProjectContent,
      refreshCacheStats,
      refreshOutbox,
      flushOutboxNow,
      resolveConflict,
      checkPendingShare,
      dismissPendingShare,
      runPrecache,
      checkForUpdates,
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
