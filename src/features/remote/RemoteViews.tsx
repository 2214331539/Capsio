import { lazy, Suspense, type FormEvent, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronUp, KeyRound, Plug, RefreshCw, Server } from 'lucide-react';
import { Collapse, Spinner, StateLabel } from '../../components/feedback';
import { Button, Input } from '../../components/primitives';
import { Menu, type MenuAnchor } from '../../components/primitives/Menu';
import { PanelSash } from '../../components/workspace/PanelSash';
import { t } from '../../i18n';
import { storageKeys } from '../../domain/storage-keys';
import type { RemoteEntry } from '../../platform/remote';
import { writeStorage } from '../../platform/storage';
import type { TerminalInfo } from '../../stores/development';

const TerminalPanel = lazy(() =>
  import('../../components/workspace/TerminalPanel').then((module) => ({
    default: module.TerminalPanel,
  })),
);

export function RemoteConnectView({
  target,
  onTargetChange,
  password,
  onPasswordChange,
  asking,
  connecting,
  error,
  hasSidebarSlot,
  hostsBlock,
  onConnect,
}: {
  target: string;
  onTargetChange(value: string): void;
  password: string;
  onPasswordChange(value: string): void;
  asking: string | null;
  connecting: string | null;
  error: string;
  hasSidebarSlot: boolean;
  hostsBlock: ReactNode;
  onConnect(event?: FormEvent, chosen?: string, secret?: string): void;
}) {
  return (
    <div className="remote-connect">
      <div className="remote-connect-card">
        <span className="remote-connect-icon">
          <Server size={22} />
        </span>
        <h2>{t('连接云主机')}</h2>
        <p>{t('通过 SSH 打开主机上的文件夹，在这里浏览、编辑文件和使用终端。')}</p>
        <form className="remote-connect-form" onSubmit={(event) => onConnect(event)}>
          <Input
            aria-label={t('主机')}
            placeholder={t('用户名@主机，或 SSH 配置里的主机名')}
            value={target}
            disabled={!!connecting}
            onChange={(event) => onTargetChange(event.target.value)}
          />
          <Button type="submit" variant="primary" disabled={!!connecting || !target.trim()}>
            <Plug size={14} />
            {t('连接')}
          </Button>
        </form>
        {asking ? (
          <form
            className="remote-connect-form"
            onSubmit={(event) => onConnect(event, asking, password)}
          >
            <Input
              type="password"
              autoFocus
              aria-label={t('密码')}
              placeholder={t('{target} 的密码', { target: asking })}
              value={password}
              disabled={!!connecting}
              onChange={(event) => onPasswordChange(event.target.value)}
            />
            <Button type="submit" disabled={!!connecting || !password}>
              <KeyRound size={14} />
              {t('登录')}
            </Button>
          </form>
        ) : null}
        {connecting ? (
          <p className="remote-muted remote-connecting" role="status">
            <span className="remote-dot" data-state="connecting" aria-hidden />
            {t('正在连接 {target}…', { target: connecting })}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="error-text">
            {error}
          </p>
        ) : null}
        {/* With the sidebar showing the hosts, the center keeps only the form. */}
        {hasSidebarSlot ? null : <div className="remote-connect-hosts">{hostsBlock}</div>}
      </div>
    </div>
  );
}

export function RemoteLostBanner({
  lost,
  target,
  reconnecting,
  reconnectPassword,
  onPasswordChange,
  onReconnect,
}: {
  lost: boolean;
  target: string;
  reconnecting: boolean;
  reconnectPassword: string | null;
  onPasswordChange(value: string): void;
  onReconnect(secret?: string): void;
}) {
  return (
    <Collapse open={lost}>
      <div className="remote-lost" role="status">
        <span
          className="remote-dot"
          data-state={reconnecting ? 'connecting' : 'lost'}
          aria-hidden
        />
        <span className="remote-lost-text">
          {t('连接已断开')} · {target}
        </span>
        {reconnectPassword !== null ? (
          <form
            className="remote-lost-password"
            onSubmit={(event) => {
              event.preventDefault();
              onReconnect(reconnectPassword);
            }}
          >
            <Input
              type="password"
              autoFocus
              aria-label={t('密码')}
              placeholder={t('{target} 的密码', { target })}
              value={reconnectPassword}
              disabled={reconnecting}
              onChange={(event) => onPasswordChange(event.target.value)}
            />
            <Button type="submit" variant="primary" disabled={reconnecting || !reconnectPassword}>
              <KeyRound size={13} />
              {t('登录')}
            </Button>
          </form>
        ) : (
          <Button variant="primary" disabled={reconnecting} onClick={() => onReconnect()}>
            <StateLabel
              state={reconnecting ? 'busy' : 'idle'}
              labels={{
                idle: (
                  <>
                    <RefreshCw size={13} />
                    {t('重新连接')}
                  </>
                ),
                busy: (
                  <>
                    <Spinner />
                    {t('重新连接')}
                  </>
                ),
              }}
            />
          </Button>
        )}
      </div>
    </Collapse>
  );
}

export function RemoteBottomPanel({
  area,
  projectId,
  connectionId,
  terminals,
  terminalId,
  panelOpen,
  panelHeight,
  onTerminalId,
  onPanelOpen,
  onPanelHeight,
  onError,
  onCreateTerminal,
}: {
  area: RefObject<HTMLDivElement | null>;
  projectId: string;
  connectionId: string;
  terminals: TerminalInfo[];
  terminalId: string;
  panelOpen: boolean;
  panelHeight: number;
  onTerminalId(id: string): void;
  onPanelOpen(open: boolean): void;
  onPanelHeight(height: number): void;
  onError(message: string): void;
  onCreateTerminal(): Promise<TerminalInfo | null>;
}) {
  return (
    <div
      className={`sf-experiment-bottom${panelOpen ? '' : ' is-collapsed'}`}
      style={panelOpen ? { height: panelHeight } : undefined}
    >
      <PanelSash
        label={t('调整面板高度')}
        height={panelHeight}
        open={panelOpen}
        max={() => area.current?.clientHeight ?? 600}
        onResize={onPanelHeight}
        onOpen={onPanelOpen}
        onEnd={(height) => writeStorage(storageKeys.remotePanelHeight, String(height))}
      />
      <header>
        <div role="tablist" aria-label={t('面板')} className="sf-ide-panel-tabs">
          <Button
            variant="ghost"
            role="tab"
            aria-selected={panelOpen}
            onClick={() => (terminals.length ? onPanelOpen(true) : void onCreateTerminal())}
          >
            {t('终端')}
          </Button>
        </div>
        <span className="spacer" />
        <Button
          variant="ghost"
          iconOnly
          aria-label={t(panelOpen ? '收起面板' : '展开面板')}
          tooltip={t(panelOpen ? '收起面板' : '展开面板')}
          onClick={() => (terminals.length ? onPanelOpen(!panelOpen) : void onCreateTerminal())}
        >
          {panelOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </Button>
      </header>
      <div className="sf-terminal-container" hidden={!panelOpen}>
        {panelOpen && terminals.length ? (
          <Suspense fallback={<p>{t('正在读取…')}</p>}>
            <TerminalPanel
              projectId={projectId}
              experimentId={`remote:${connectionId}`}
              terminals={terminals}
              activeId={terminalId}
              onActive={onTerminalId}
              onError={onError}
              onCreate={onCreateTerminal}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
  );
}

export function RemoteFileMenu({
  menu,
  menuEntry,
  readOnly,
  onClose,
  onMake,
  onOpenFolder,
  onNewTerminal,
  onRename,
  onDelete,
}: {
  menu: { anchor: MenuAnchor; path: string } | null;
  menuEntry: RemoteEntry | undefined;
  readOnly: boolean;
  onClose(): void;
  onMake(directory: boolean, folder: string): void;
  onOpenFolder(path: string): void;
  onNewTerminal(path: string): void;
  onRename(path: string): void;
  onDelete(path: string): void;
}) {
  return (
    <Menu anchor={menu?.anchor ?? null} label={t('文件操作')} onClose={onClose}>
      {menu ? (
        <>
          {menuEntry?.kind === 'directory' && !readOnly ? (
            <>
              <Button
                role="menuitem"
                variant="ghost"
                onClick={() => {
                  onClose();
                  onMake(false, menu.path);
                }}
              >
                {t('新建文件…')}
              </Button>
              <Button
                role="menuitem"
                variant="ghost"
                onClick={() => {
                  onClose();
                  onMake(true, menu.path);
                }}
              >
                {t('新建文件夹…')}
              </Button>
              <div className="sf-menu-separator" role="separator" />
            </>
          ) : null}
          {menuEntry?.kind === 'directory' ? (
            <>
              <Button
                role="menuitem"
                variant="ghost"
                onClick={() => {
                  onClose();
                  onOpenFolder(menu.path);
                }}
              >
                {t('作为文件夹打开')}
              </Button>
              <Button
                role="menuitem"
                variant="ghost"
                onClick={() => {
                  onClose();
                  onNewTerminal(menu.path);
                }}
              >
                {t('在终端中打开')}
              </Button>
            </>
          ) : null}
          <Button
            role="menuitem"
            variant="ghost"
            onClick={() => {
              onClose();
              void navigator.clipboard?.writeText(menu.path);
            }}
          >
            {t('复制路径')}
          </Button>
          {!readOnly ? (
            <>
              <div className="sf-menu-separator" role="separator" />
              <Button
                role="menuitem"
                variant="ghost"
                onClick={(event) => {
                  event.stopPropagation();
                  onClose();
                  onRename(menu.path);
                }}
              >
                {t('重命名…')}
              </Button>
              <Button
                role="menuitem"
                variant="ghost"
                className="sf-menu-danger"
                onClick={() => {
                  onClose();
                  onDelete(menu.path);
                }}
              >
                {t('删除')}
              </Button>
            </>
          ) : null}
        </>
      ) : null}
    </Menu>
  );
}
