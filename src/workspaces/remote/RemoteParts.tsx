// The cloud host page's parts: the host list, the folder picker and the file editor.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { FolderOpen, Server } from 'lucide-react';
import { Button, Input } from '../../components/primitives';
import { Modal } from '../../components/Modal';
import { CodeEditor } from '../../editor/CodeEditor';
import type { FileSession } from '../../editor/sessions';
import { t } from '../../i18n';
import {
  expandHome,
  parentOf,
  remoteMessage,
  type RemoteApi,
  type RemoteConnection,
  type RemoteEntry,
  type RemoteHost,
} from '../../platform/remote';

/** A host connected to before, and the folder that was open on it. */
export type Recent = { target: string; folder?: string };

/** Hosts from `~/.ssh/config` and the ones typed before, to connect with one click. */
export function HostList({
  hosts,
  recent,
  busy,
  connecting,
  onPick,
}: {
  hosts: RemoteHost[];
  recent: Recent[];
  busy: boolean;
  connecting: string | null;
  onPick(target: string): void;
}) {
  const named = new Set(hosts.map((host) => host.alias));
  const typed = recent.filter((item) => !named.has(item.target));
  return (
    <>
      {hosts.length ? (
        <section className="remote-hosts">
          <h3>{t('SSH 配置里的主机')}</h3>
          {hosts.map((host) => (
            <button
              key={host.alias}
              type="button"
              className="remote-host"
              disabled={busy}
              onClick={() => onPick(host.alias)}
            >
              {connecting === host.alias ? (
                <span className="remote-dot" data-state="connecting" aria-hidden />
              ) : (
                <Server size={15} />
              )}
              <span>
                <strong>{host.alias}</strong>
                <small>
                  {[host.user, host.hostName].filter(Boolean).join('@')}
                  {host.port && host.port !== '22' ? `:${host.port}` : ''}
                </small>
              </span>
            </button>
          ))}
        </section>
      ) : null}
      {typed.length ? (
        <section className="remote-hosts">
          <h3>{t('最近连接')}</h3>
          {typed.map((item) => (
            <button
              key={item.target}
              type="button"
              className="remote-host"
              disabled={busy}
              onClick={() => onPick(item.target)}
            >
              {connecting === item.target ? (
                <span className="remote-dot" data-state="connecting" aria-hidden />
              ) : (
                <Server size={15} />
              )}
              <span>
                <strong>{item.target}</strong>
                {item.folder ? <small>{item.folder}</small> : null}
              </span>
            </button>
          ))}
        </section>
      ) : null}
    </>
  );
}

/** Pick a folder on the host: walk into folders, go up, or type a path. */
export function FolderPicker({
  api,
  connection,
  start,
  onPick,
  onClose,
}: {
  api: RemoteApi;
  connection: RemoteConnection;
  start: string;
  onPick(folder: string): void;
  onClose(): void;
}) {
  const [path, setPath] = useState(start);
  const [typed, setTyped] = useState(start);
  const [folders, setFolders] = useState<RemoteEntry[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setFolders(null);
    api
      .list(connection.id, path)
      .then((entries) => live && setFolders(entries.filter((e) => e.kind === 'directory')))
      .catch((reason) => live && setError(remoteMessage(reason)));
    return () => {
      live = false;
    };
  }, [api, connection.id, path]);
  async function go(next: string) {
    setError('');
    try {
      const resolved = await api.resolve(connection.id, expandHome(next.trim(), connection.home));
      setPath(resolved);
      setTyped(resolved);
    } catch (reason) {
      setError(remoteMessage(reason));
    }
  }
  return (
    <Modal title={t('打开文件夹')} className="remote-folder-dialog" onClose={onClose}>
      <form
        className="remote-folder-path"
        onSubmit={(event) => {
          event.preventDefault();
          void go(typed);
        }}
      >
        <Input
          aria-label={t('文件夹路径')}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
        <Button type="submit">{t('前往')}</Button>
      </form>
      <ul className="remote-folder-list" aria-label={t('文件夹')}>
        {path !== '/' ? (
          <li>
            <button type="button" onClick={() => void go(parentOf(path))}>
              <FolderOpen size={14} />
              ..
            </button>
          </li>
        ) : null}
        {folders === null ? (
          <li className="remote-muted">{t('正在读取…')}</li>
        ) : (
          folders.map((folder) => (
            <li key={folder.path}>
              <button
                type="button"
                onDoubleClick={() => void go(folder.path)}
                onClick={() => setTyped(folder.path)}
              >
                <FolderOpen size={14} />
                {folder.name}
              </button>
            </li>
          ))
        )}
      </ul>
      {error ? (
        <p role="alert" className="error-text remote-folder-error">
          {error}
        </p>
      ) : null}
      <footer className="dialog-footer remote-folder-footer">
        <span className="remote-muted">{path}</span>
        <Button
          variant="primary"
          onClick={() => onPick(typed.trim() === path ? path : typed.trim())}
        >
          {t('打开')}
        </Button>
      </footer>
    </Modal>
  );
}

export function RemoteEditor({
  session,
  readOnly,
  onSelection,
}: {
  session: FileSession;
  readOnly: boolean;
  onSelection(text: string): void;
}) {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => {
    void session.load();
  }, [session]);
  if (snapshot.phase === 'loading' || snapshot.phase === 'idle')
    return <p className="remote-muted remote-editor-state">{t('正在读取…')}</p>;
  if (snapshot.phase === 'error' && snapshot.content === '')
    return (
      <p role="alert" className="remote-editor-state error-text">
        {remoteMessage(snapshot.error)}
      </p>
    );
  return (
    <div className="remote-editor">
      {snapshot.error ? (
        <p role="alert" className="error-text remote-save-error">
          {remoteMessage(snapshot.error)}
        </p>
      ) : null}
      <CodeEditor session={session} readOnly={readOnly} onSelection={onSelection} />
    </div>
  );
}
