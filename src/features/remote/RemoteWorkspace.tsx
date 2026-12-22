import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import { FilePlus2, FileText, FolderOpen, SquareTerminal, X } from 'lucide-react';
import { Button } from '../../components/primitives';
import type { MenuAnchor } from '../../components/primitives/Menu';
import { confirmAction } from '../../components/prompts';
import { DocumentTabs } from '../../components/workspace/DocumentTabs';
import type { TreeItem } from '../../components/workspace/TreeView';
import { useActiveView } from '../../components/workspace/ViewTransition';
import { useSidebarSlot } from '../../components/layout/SidebarSlot';
import { getFileRuntime, getFileSession } from '../../editor/sessions';
import { t } from '../../i18n';
import type { Project } from '../../domain/workspace';
import type { WorkContext } from '../../domain/context';
import { storageKeys } from '../../domain/storage-keys';
import type { FileBackend } from '../../platform/research';
import { canEditProject } from '../../platform/collaboration';
import { readStorage, readStorageJson, writeStorageJson } from '../../platform/storage';
import { developmentStore } from '../../stores/development';
import {
  disconnected,
  expandHome,
  joinPath,
  nameOf,
  needsPassword,
  parentOf,
  remote,
  remoteMessage,
  type RemoteApi,
  type RemoteConnection,
  type RemoteEntry,
  type RemoteHost,
} from '../../platform/remote';
import '../../components/workspace/workbench.css';
import '../../components/workspace/files.css';
import './remote.css';
import { HostList, FolderPicker, RemoteEditor, type Recent } from './RemoteParts';
import { RemoteSidebar, type RemoteDraft } from './RemoteSidebar';
import {
  RemoteBottomPanel,
  RemoteConnectView,
  RemoteFileMenu,
  RemoteLostBanner,
} from './RemoteViews';

/** One project's connection, kept while the page is away so coming back finds it as left. */
type Place = {
  connection: RemoteConnection;
  /** Reads and writes through whichever connection the place has now, so open buffers survive a reconnect. */
  backend: FileBackend;
  /** The line dropped; everything stays on screen until the user reconnects. */
  lost?: boolean;
  folder: string;
  tabs: string[];
  active: string | null;
  expanded: string[];
};
const places = createStore<Record<string, Place | undefined>>(() => ({}));

function recentHosts(): Recent[] {
  const list = readStorageJson<unknown>(storageKeys.remoteRecent, []);
  return Array.isArray(list) ? list.filter((item) => typeof item?.target === 'string') : [];
}
function remember(target: string, folder?: string) {
  const list = [
    { target, folder },
    ...recentHosts().filter((item) => item.target !== target),
  ].slice(0, 8);
  writeStorageJson(storageKeys.remoteRecent, list);
}

function stableFiles(projectId: string, first: RemoteConnection, api: RemoteApi): FileBackend {
  const id = () => places.getState()[projectId]?.connection.id ?? first.id;
  return {
    readFile: (_project, path) => api.read(id(), path),
    writeFile: (_project, path, content, expected) => api.write(id(), path, content, expected),
  };
}

function patch(projectId: string, change: Partial<Place> | null) {
  places.setState((all) => {
    const current = all[projectId];
    if (change === null) return { ...all, [projectId]: undefined };
    if (!current) return all;
    return { ...all, [projectId]: { ...current, ...change } };
  });
}

/**
 * The cloud host page, like VS Code's Remote-SSH: connect to a host, browse a
 * folder on it in the sidebar, edit its files and open a terminal there.
 */
export function RemoteWorkspace({
  project,
  onContext,
  api = remote,
}: {
  project: Project;
  onContext(context: WorkContext): void;
  api?: RemoteApi;
}) {
  const slot = useSidebarSlot();
  const viewActive = useActiveView();
  const place = useStore(places, (all) => all[project.id]);
  const readOnly = !canEditProject(project, 'code');
  const [hosts, setHosts] = useState<RemoteHost[]>([]);
  const [recent, setRecent] = useState(recentHosts);
  const [target, setTarget] = useState(() => recentHosts()[0]?.target ?? '');
  const [password, setPassword] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [entries, setEntries] = useState<Record<string, RemoteEntry[] | 'loading' | undefined>>({});
  const [selected, setSelected] = useState<string | null>(null);
  // A new file or folder is named in place in the tree, as in the experiments page.
  const [draft, setDraft] = useState<RemoteDraft | null>(null);
  const [creating, setCreating] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectPassword, setReconnectPassword] = useState<string | null>(null);
  useEffect(() => setDraft(null), [place?.connection?.id, place?.folder]);
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; path: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelHeight, setPanelHeight] = useState(
    () => Number(readStorage(storageKeys.remotePanelHeight)) || 240,
  );
  const [terminalId, setTerminalId] = useState('');
  const area = useRef<HTMLDivElement>(null);
  const connection = place?.connection;
  const allTerminals = useStore(developmentStore, (s) => s.terminals);
  const terminals = allTerminals.filter(
    (info) => connection && info.experimentId === `remote:${connection.id}`,
  );
  const backend = place?.backend ?? null;
  const runtime = backend ? getFileRuntime(backend) : null;
  useSyncExternalStore(
    (listener) => {
      runtime?.listeners.add(listener);
      return () => runtime?.listeners.delete(listener);
    },
    () => runtime?.revision ?? 0,
  );
  useEffect(() => {
    void api
      .hosts()
      .then(setHosts)
      .catch(() => {});
  }, [api]);

  /** A call that finds the line dropped keeps the page as it is and offers to reconnect. */
  function fail(reason: unknown) {
    if (disconnected(reason) && connection) {
      patch(project.id, { lost: true });
      return;
    }
    setError(remoteMessage(reason));
  }

  /** Connects to the same host again, keeping the open files and the tree. */
  async function reconnect(secret?: string) {
    if (!place || reconnecting) return;
    setReconnecting(true);
    setError('');
    try {
      const made = await api.connect(place.connection.target, secret || undefined);
      patch(project.id, { connection: made, lost: false });
      setReconnectPassword(null);
    } catch (reason) {
      if (needsPassword(reason) && !secret) setReconnectPassword('');
      else setError(remoteMessage(reason));
    } finally {
      setReconnecting(false);
    }
  }

  /** `quiet`: a background refresh drops a folder that is gone without an error message;
   *  a lost connection still shows its banner. */
  async function load(path: string, quiet = false) {
    if (!connection) return;
    setEntries((all) => ({ ...all, [path]: all[path] ?? 'loading' }));
    try {
      const list = await api.list(connection.id, path);
      setEntries((all) => ({ ...all, [path]: list }));
    } catch (reason) {
      // A folder already listed stays on screen when reading it again fails.
      setEntries((all) => ({ ...all, [path]: Array.isArray(all[path]) ? all[path] : [] }));
      if (!quiet || disconnected(reason)) fail(reason);
    }
  }
  const placeRef = useRef(place);
  placeRef.current = place;
  const loadRef = useRef(load);
  loadRef.current = load;
  const placeConnectionId = place?.connection.id;
  const placeFolder = place?.folder;
  useEffect(() => {
    const current = placeRef.current;
    if (!current || !placeConnectionId || !placeFolder) return;
    setEntries({});
    void loadRef.current(placeFolder);
    for (const path of current.expanded) void loadRef.current(path);
    // A new connection or folder reads afresh; expanding reads on its own.
  }, [placeConnectionId, placeFolder]);
  // The server changes behind the tree (terminal commands, other tools). Open folders are read
  // again when the window comes back, when the pointer returns to the tree and every 15 s while
  // the page is visible; each listing is an SSH round trip, so not more often than every 3 s.
  const lastRefresh = useRef(0);
  const refreshTree = useRef(() => {});
  refreshTree.current = () => {
    if (!place || !viewActive || document.hidden || Date.now() - lastRefresh.current < 3000) return;
    lastRefresh.current = Date.now();
    void load(place.folder, true);
    for (const path of place.expanded) if (entries[path] !== undefined) void load(path, true);
  };
  useEffect(() => {
    if (!placeConnectionId || !placeFolder || !viewActive) return;
    const refresh = () => refreshTree.current();
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [placeConnectionId, placeFolder, viewActive]);

  async function connect(event?: FormEvent, chosen = target, secret?: string) {
    event?.preventDefault();
    const destination = chosen.trim();
    if (!destination) return;
    setError('');
    setConnecting(destination);
    try {
      const made = await api.connect(destination, secret || undefined);
      const last = recentHosts().find((item) => item.target === destination)?.folder;
      let folder = made.home;
      if (last) folder = await api.resolve(made.id, last).catch(() => made.home);
      places.setState((all) => ({
        ...all,
        [project.id]: {
          connection: made,
          backend: stableFiles(project.id, made, api),
          folder,
          tabs: [],
          active: null,
          expanded: [],
        },
      }));
      remember(destination, folder);
      setRecent(recentHosts());
      setAsking(null);
      setPassword('');
    } catch (reason) {
      if (needsPassword(reason) && !secret) {
        setAsking(destination);
      } else {
        setError(remoteMessage(reason));
      }
    } finally {
      setConnecting(null);
    }
  }

  function openFolder(folder: string) {
    if (!connection) return;
    patch(project.id, { folder, expanded: [] });
    remember(connection.target, folder);
    setRecent(recentHosts());
    setPicking(false);
  }

  function openFile(path: string) {
    if (!place) return;
    patch(project.id, {
      tabs: place.tabs.includes(path) ? place.tabs : [...place.tabs, path],
      active: path,
    });
  }

  async function closeTab(path: string) {
    if (!place || !backend) return;
    const session = getFileSession(backend, project.id, path);
    if (
      session.getSnapshot().dirty &&
      !(await confirmAction(t('放弃对 {name} 的修改？', { name: nameOf(path) })))
    )
      return;
    getFileRuntime(backend).sessions.delete(JSON.stringify([project.id, path, '']));
    const tabs = place.tabs.filter((tab) => tab !== path);
    patch(project.id, {
      tabs,
      active: place.active === path ? (tabs.at(-1) ?? null) : place.active,
    });
  }

  function toggle(path: string) {
    if (!place) return;
    const open = place.expanded.includes(path);
    patch(project.id, {
      expanded: open ? place.expanded.filter((p) => p !== path) : [...place.expanded, path],
    });
    if (!open && entries[path] === undefined) void load(path);
  }

  /** New items go into the selected folder, or the selected file's folder. */
  function targetFolder() {
    if (!place) return '';
    if (!selected) return place.folder;
    const entry = Object.values(entries)
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .find((item) => item.path === selected);
    return entry?.kind === 'directory' ? entry.path : parentOf(selected);
  }

  function make(directory: boolean, folder = targetFolder()) {
    if (!connection || !place || creating) return;
    if (folder !== place.folder && !place.expanded.includes(folder)) {
      patch(project.id, { expanded: [...place.expanded, folder] });
      if (entries[folder] === undefined) void load(folder);
    }
    setDraft({ kind: directory ? 'folder' : 'file', parent: folder, value: '' });
  }

  async function commitDraft() {
    if (!connection || !place || !draft || creating) return;
    if (draft.id) return commitRename({ ...draft, id: draft.id });
    const name = draft.value.trim();
    if (!name) return setDraft(null);
    if (name.includes('/') || name === '.' || name === '..')
      return setDraft({ ...draft, error: t('名称里不能有 /。') });
    const siblings = entries[draft.parent];
    if (Array.isArray(siblings) && siblings.some((item) => nameOf(item.path) === name))
      return setDraft({ ...draft, error: t('此位置已存在文件或文件夹“{name}”。', { name }) });
    const path = joinPath(draft.parent, name);
    setCreating(true);
    try {
      await api.create(connection.id, path, draft.kind === 'folder');
      await load(draft.parent);
      setDraft(null);
      if (draft.kind === 'file') openFile(path);
      setSelected(path);
    } catch (reason) {
      if (disconnected(reason)) {
        setDraft(null);
        fail(reason);
      } else setDraft({ ...draft, error: remoteMessage(reason) });
    } finally {
      setCreating(false);
    }
  }

  /** Renaming happens in the row itself, like a new file does. */
  function renameItem(path: string) {
    if (!connection || creating) return;
    const entry = Object.values(entries)
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .find((item) => item.path === path);
    setDraft({
      id: path,
      kind: entry?.kind === 'directory' ? 'folder' : 'file',
      parent: parentOf(path),
      value: nameOf(path),
    });
  }

  async function commitRename(current: RemoteDraft & { id: string }) {
    if (!connection || !place) return;
    const path = current.id;
    const name = current.value.trim();
    if (!name || name === nameOf(path)) return setDraft(null);
    if (name.includes('/') || name === '.' || name === '..')
      return setDraft({ ...current, error: t('名称里不能有 /。') });
    const siblings = entries[current.parent];
    if (Array.isArray(siblings) && siblings.some((item) => nameOf(item.path) === name))
      return setDraft({ ...current, error: t('此位置已存在文件或文件夹“{name}”。', { name }) });
    const next = joinPath(current.parent, name);
    // Open tabs and expanded folders inside a renamed folder follow it.
    const moved = (item: string) =>
      item === path ? next : item.startsWith(`${path}/`) ? next + item.slice(path.length) : item;
    setCreating(true);
    try {
      await api.rename(connection.id, path, next);
      await load(current.parent);
      setDraft(null);
      patch(project.id, {
        tabs: place.tabs.map(moved),
        active: place.active ? moved(place.active) : place.active,
        expanded: place.expanded.map(moved),
      });
      setSelected(next);
    } catch (reason) {
      if (disconnected(reason)) {
        setDraft(null);
        fail(reason);
      } else setDraft({ ...current, error: remoteMessage(reason) });
    } finally {
      setCreating(false);
    }
  }

  async function deleteItem(path: string) {
    if (!connection || !place) return;
    if (!(await confirmAction(t('从云主机上删除 {name}？不能撤销。', { name: nameOf(path) }))))
      return;
    try {
      await api.delete(connection.id, path);
      await load(parentOf(path));
      const gone = (tab: string) => tab === path || tab.startsWith(`${path}/`);
      const tabs = place.tabs.filter((tab) => !gone(tab));
      patch(project.id, {
        tabs,
        active: place.active && gone(place.active) ? (tabs.at(-1) ?? null) : place.active,
      });
    } catch (reason) {
      fail(reason);
    }
  }

  async function newTerminal(path?: string) {
    if (!connection || !place) return null;
    try {
      const info = await api.terminal(project.id, connection.id, path ?? place.folder);
      developmentStore.setState((data) => ({
        terminals: [...data.terminals.filter((item) => item.id !== info.id), info],
      }));
      setTerminalId(info.id);
      setPanelOpen(true);
      return info;
    } catch (reason) {
      fail(reason);
      return null;
    }
  }

  // The AI sees the open file (including its content) on the host.
  const onContextRef = useRef(onContext);
  onContextRef.current = onContext;
  const connectionId = connection?.id;
  const connectionTarget = connection?.target;
  const activeRemotePath = place?.active;
  const activeRemoteSession =
    backend && activeRemotePath ? getFileSession(backend, project.id, activeRemotePath) : null;
  const activeRemoteText = useSyncExternalStore(
    (listener) => activeRemoteSession?.subscribe(listener) ?? (() => {}),
    () => activeRemoteSession?.getSnapshot().content ?? '',
  );
  useEffect(() => {
    if (!viewActive || !connectionId || !connectionTarget) return;
    const excerpt = activeRemoteText ? activeRemoteText.slice(0, 12000) : undefined;
    onContextRef.current({
      projectId: project.id,
      workspace: 'remote',
      title: activeRemotePath ? nameOf(activeRemotePath) : connectionTarget,
      resourceId: activeRemotePath ?? undefined,
      path: activeRemotePath ?? undefined,
      text: excerpt,
    });
  }, [viewActive, connectionId, connectionTarget, activeRemotePath, activeRemoteText, project.id]);

  const items = (path: string): TreeItem[] => {
    const list = entries[path];
    // A double slash never names a real entry.
    if (list === 'loading') return [{ id: `${path}//loading`, label: t('正在读取…') }];
    return (list ?? []).map((entry) => ({
      id: entry.path,
      label: entry.name,
      tooltip: entry.link ? t('链接') : undefined,
      children: entry.kind === 'directory' ? items(entry.path) : undefined,
    }));
  };
  const expanded = new Set(place?.expanded ?? []);
  // Every folder the tree knows of that is not open.
  const collapsed: ReadonlySet<string> = new Set(
    Object.values(entries)
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .filter((entry) => entry.kind === 'directory' && !expanded.has(entry.path))
      .map((entry) => entry.path),
  );

  const hostsBlock = (
    <HostList
      hosts={hosts}
      recent={recent}
      busy={!!connecting}
      connecting={connecting}
      onPick={(chosen) => {
        setTarget(chosen);
        void connect(undefined, chosen);
      }}
    />
  );

  const side: ReactNode = (
    <RemoteSidebar
      connection={connection}
      folder={place?.folder}
      active={place?.active}
      lost={place?.lost}
      reconnecting={reconnecting}
      readOnly={readOnly}
      entries={entries}
      items={items}
      draft={draft}
      selected={selected}
      collapsed={collapsed}
      hostsBlock={hostsBlock}
      onMake={(directory) => void make(directory)}
      onPickFolder={() => setPicking(true)}
      onCollapseAll={() => patch(project.id, { expanded: [] })}
      onRefresh={() => {
        if (!place) return;
        void load(place.folder);
        for (const path of place.expanded) void load(path);
      }}
      onRefreshTree={() => refreshTree.current()}
      onSelect={setSelected}
      onRename={renameItem}
      onDraftChange={(value) =>
        setDraft((current) => (current ? { ...current, value, error: undefined } : null))
      }
      onCommitDraft={() => void commitDraft()}
      onCancelDraft={() => setDraft(null)}
      onToggle={toggle}
      onOpen={(id) => {
        setSelected(id);
        const entry = Object.values(entries)
          .flatMap((list) => (Array.isArray(list) ? list : []))
          .find((item) => item.path === id);
        if (!entry) return;
        if (entry.kind === 'directory') toggle(id);
        else openFile(id);
      }}
      onContextMenu={setMenu}
      onDisconnect={() => {
        if (!connection) return;
        void api.disconnect(connection.id).catch(() => {});
        setTarget(connection.target);
        patch(project.id, null);
      }}
    />
  );

  const menuEntry =
    menu &&
    Object.values(entries)
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .find((item) => item.path === menu.path);

  const session = activeRemoteSession;

  return (
    <div className="remote-workspace">
      {slot ? (viewActive ? createPortal(side, slot) : null) : side}
      {!place || !connection ? (
        <RemoteConnectView
          target={target}
          onTargetChange={(value) => {
            setTarget(value);
            setAsking(null);
          }}
          password={password}
          onPasswordChange={setPassword}
          asking={asking}
          connecting={connecting}
          error={error}
          hasSidebarSlot={!!slot}
          hostsBlock={hostsBlock}
          onConnect={(event, chosen, secret) => void connect(event, chosen, secret)}
        />
      ) : (
        <div className="sf-experiment-code remote-code" ref={area}>
          <div className="sf-experiment-editor remote-editor-area">
            <RemoteLostBanner
              lost={!!place.lost}
              target={connection.target}
              reconnecting={reconnecting}
              reconnectPassword={reconnectPassword}
              onPasswordChange={setReconnectPassword}
              onReconnect={(secret) => void reconnect(secret)}
            />
            {error ? (
              <div className="inline-error" role="alert">
                <span>{error}</span>
                <Button
                  variant="ghost"
                  iconOnly
                  aria-label={t('关闭提示')}
                  onClick={() => setError('')}
                >
                  <X size={13} />
                </Button>
              </div>
            ) : null}
            {place.tabs.length ? (
              <>
                <DocumentTabs
                  label={t('云主机文件')}
                  panelId="remote-editor-panel"
                  tabs={place.tabs.map((path) => {
                    const dirty = backend
                      ? getFileSession(backend, project.id, path).getSnapshot().dirty
                      : false;
                    return {
                      id: path,
                      title: `${nameOf(path)}${dirty ? ' ●' : ''}`,
                      icon: <FileText size={13} />,
                    };
                  })}
                  activeId={place.active}
                  onSelect={(id) => patch(project.id, { active: id })}
                  onClose={(id) => void closeTab(id)}
                  onReorder={(tabs) => patch(project.id, { tabs })}
                />
                <div id="remote-editor-panel" role="tabpanel" className="remote-editor-panel">
                  {session ? (
                    <RemoteEditor
                      key={session.path}
                      session={session}
                      readOnly={readOnly}
                      onSelection={(text) =>
                        onContext({
                          projectId: project.id,
                          workspace: 'remote',
                          title: nameOf(session.path),
                          resourceId: session.path,
                          path: session.path,
                          text: activeRemoteText ? activeRemoteText.slice(0, 12000) : undefined,
                          selection: text || undefined,
                        })
                      }
                    />
                  ) : null}
                </div>
              </>
            ) : (
              <div className="sf-ide-welcome remote-welcome">
                <h2>{nameOf(place.folder)}</h2>
                <p className="remote-muted">
                  {connection.target}:{place.folder}
                </p>
                <div className="sf-ide-welcome-actions">
                  <Button variant="ghost" onClick={() => setPicking(true)}>
                    <FolderOpen size={15} />
                    {t('打开文件夹…')}
                  </Button>
                  {!readOnly ? (
                    <Button variant="ghost" onClick={() => void make(false, place.folder)}>
                      <FilePlus2 size={15} />
                      {t('新建文件…')}
                    </Button>
                  ) : null}
                  <Button variant="ghost" onClick={() => void newTerminal()}>
                    <SquareTerminal size={15} />
                    {t('新建终端')}
                  </Button>
                </div>
              </div>
            )}
          </div>
          <RemoteBottomPanel
            area={area}
            projectId={project.id}
            connectionId={connection.id}
            terminals={terminals}
            terminalId={terminalId}
            panelOpen={panelOpen}
            panelHeight={panelHeight}
            onTerminalId={setTerminalId}
            onPanelOpen={setPanelOpen}
            onPanelHeight={setPanelHeight}
            onError={setError}
            onCreateTerminal={() => newTerminal()}
          />
        </div>
      )}
      <RemoteFileMenu
        menu={menu}
        menuEntry={menuEntry ?? undefined}
        readOnly={readOnly}
        onClose={() => setMenu(null)}
        onMake={(directory, folder) => void make(directory, folder)}
        onOpenFolder={openFolder}
        onNewTerminal={(path) => void newTerminal(path)}
        onRename={renameItem}
        onDelete={(path) => void deleteItem(path)}
      />
      {picking && place && connection ? (
        <FolderPicker
          api={api}
          connection={connection}
          start={place.folder}
          onPick={(folder) => {
            void api
              .resolve(connection.id, expandHome(folder, connection.home))
              .then(openFolder)
              .catch(fail);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </div>
  );
}
