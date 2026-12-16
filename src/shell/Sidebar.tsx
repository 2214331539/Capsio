import {
  BookOpen,
  Bot,
  ChevronsUpDown,
  CircleHelp,
  Compass,
  FlaskConical,
  FolderClosed,
  Keyboard,
  LayoutGrid,
  LogOut,
  FileText,
  MessageSquare,
  PanelLeftOpen,
  PenLine,
  Server,
  Plus,
  Settings,
  UserRound,
  UsersRound,
  X,
} from 'lucide-react';
import { isTauri } from '../platform/native';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button, segmentThumb } from '../components/primitives';
import { Menu, type MenuAnchor } from '../components/primitives/Menu';
import { confirmAction } from '../components/prompts';
import { t } from '../i18n';
import { collaboration } from '../platform/collaboration';
import { browserCommand } from '../platform/browser-pane';
import { maskPhone } from '../domain/account';
import { accountLabel, forgetProfile, loadProfile, useProfile } from '../stores/profile';
import { useCloud } from '../stores/cloud';
import { coverTone, isTeamProject, type CenterPage } from '../features/projects/model';
import type { Project } from '../domain/workspace';
import type { WorkspaceId } from '../domain/context';
import './sidebar.css';
import { emit } from '../platform/events';

export type SettingsSection =
  'general' | 'models' | 'shortcuts' | 'collaboration' | 'account' | 'about';

const guideUrl = `https://github.com/2214331539/Capsio/blob/main/docs/${encodeURIComponent('使用说明')}/${encodeURIComponent('桌面使用说明')}.md`;
const issuesUrl = 'https://github.com/2214331539/Capsio/issues';

function openExternal(url: string) {
  if (isTauri()) void browserCommand({ op: 'external', address: url }).catch(() => {});
  else window.open(url, '_blank', 'noopener,noreferrer');
}

const roleNames: Record<string, string> = {
  owner: '所有者',
  editor: '编辑者',
  reviewer: '审阅者',
  viewer: '查看者',
};

export function ProjectMark({ project }: { project: Pick<Project, 'id' | 'color'> }) {
  return <span className="sf-mark" style={{ '--tone': coverTone(project) } as CSSProperties} />;
}

function anchorBelow(trigger: HTMLElement, placement: 'top' | 'bottom' = 'bottom'): MenuAnchor {
  const rect = trigger.getBoundingClientRect();
  return placement === 'top'
    ? { x: rect.left, y: rect.top - 6, placement, trigger }
    : { x: rect.left, y: rect.bottom + 4, trigger };
}

/** The account, settings and help in one menu; the same at both levels. */
export function SidebarFooter({
  onSettings,
  onFeedback,
  collapsed = false,
}: {
  onSettings(section: SettingsSection): void;
  onFeedback?(): void;
  collapsed?: boolean;
}) {
  const cloud = useCloud();
  const profile = useProfile();
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const signedIn = !!cloud.state?.authenticated;
  const phone = cloud.state?.phone ?? '';
  useEffect(() => {
    if (signedIn) void loadProfile();
  }, [signedIn]);
  const label = signedIn ? accountLabel(profile.name, phone) || t('已登录') : t('未登录');
  const go = (section: SettingsSection) => {
    setMenu(null);
    onSettings(section);
  };
  async function signOut() {
    setMenu(null);
    if (!(await confirmAction(t('退出登录后，云端项目会停止同步，本机的项目和文件会保留。'))))
      return;
    try {
      await collaboration.logout();
    } catch {
      // The refresh below shows whatever state is left.
    }
    forgetProfile();
    emit('capsio-collaboration-state-changed');
  }
  return (
    <div className="sf-side-foot">
      <button
        type="button"
        className="sf-account sf-button"
        data-tour="account"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-label={t('账号与设置')}
        title={collapsed ? label : undefined}
        onClick={(event) => setMenu(anchorBelow(event.currentTarget, 'top'))}
      >
        <span className="sf-avatar" aria-hidden="true">
          {profile.name ? [...profile.name][0] : <UserRound />}
        </span>
        <span className="sf-account-name">{label}</span>
        <ChevronsUpDown className="sf-account-caret" />
      </button>
      <Menu anchor={menu} label={t('账号与设置')} onClose={() => setMenu(null)}>
        {signedIn ? (
          <>
            <div className="sf-menu-heading">
              <strong>{label}</strong>
              {profile.name && phone ? <small>{maskPhone(phone)}</small> : null}
            </div>
            <div className="sf-menu-separator" role="separator" />
          </>
        ) : null}
        <Button role="menuitem" variant="ghost" onClick={() => go('general')}>
          <Settings />
          {t('设置')}
        </Button>
        <Button role="menuitem" variant="ghost" onClick={() => go('models')}>
          <Bot />
          {t('模型设置')}
        </Button>
        {signedIn ? (
          <Button role="menuitem" variant="ghost" onClick={() => go('account')}>
            <UserRound />
            {t('账号与订阅')}
          </Button>
        ) : null}
        <div className="sf-menu-separator" role="separator" />
        <Button role="menuitem" variant="ghost" onClick={() => openExternal(guideUrl)}>
          <BookOpen />
          {t('使用说明')}
        </Button>
        <Button
          role="menuitem"
          variant="ghost"
          onClick={() => {
            setMenu(null);
            emit('capsio-start-tour');
          }}
        >
          <Compass />
          {t('功能导览')}
        </Button>
        <Button role="menuitem" variant="ghost" onClick={() => go('shortcuts')}>
          <Keyboard />
          {t('快捷键')}
          <kbd>?</kbd>
        </Button>
        <Button
          role="menuitem"
          variant="ghost"
          onClick={() => {
            setMenu(null);
            if (onFeedback) onFeedback();
            else openExternal(issuesUrl);
          }}
        >
          <MessageSquare />
          {t('反馈问题')}
        </Button>
        <Button role="menuitem" variant="ghost" onClick={() => go('about')}>
          <CircleHelp />
          {t('关于 Capsio')}
        </Button>
        {signedIn ? (
          <>
            <div className="sf-menu-separator" role="separator" />
            <Button
              role="menuitem"
              variant="ghost"
              className="sf-menu-danger"
              onClick={() => void signOut()}
            >
              <LogOut />
              {t('退出登录')}
            </Button>
          </>
        ) : null}
      </Menu>
    </div>
  );
}

function NavItem({
  icon,
  label,
  current,
  count,
  alert,
  disabled,
  collapsed = false,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  current: boolean;
  count?: number;
  alert?: boolean;
  disabled?: boolean;
  collapsed?: boolean;
  onClick(): void;
}) {
  return (
    <Button
      variant="ghost"
      className="sf-nav-item"
      aria-current={current ? 'page' : undefined}
      tooltip={collapsed ? label : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span className="sf-nav-label">{label}</span>
      {alert ? <i className="sf-nav-dot" aria-label={t('有需要处理的事项')} /> : null}
      {count ? <span className="sf-nav-count">{count}</span> : null}
    </Button>
  );
}

/** The project center: the user's own projects and the team's. */
export function CenterNavigation({
  page,
  ready,
  teamAlert,
  collapsed = false,
  onPage,
  footer,
}: {
  page: CenterPage;
  ready: boolean;
  teamAlert: boolean;
  collapsed?: boolean;
  onPage(page: CenterPage): void;
  footer: ReactNode;
}) {
  return (
    <aside
      className="sf-sidebar"
      data-collapsed={collapsed ? 'true' : undefined}
      aria-label={t('项目中心导航')}
    >
      <nav ref={segmentThumb} className="sf-nav" aria-label={t('项目中心页面')}>
        <NavItem
          icon={<FolderClosed />}
          label={t('我的项目')}
          current={page === 'mine'}
          disabled={!ready}
          collapsed={collapsed}
          onClick={() => onPage('mine')}
        />
        <NavItem
          icon={<UsersRound />}
          label={t('团队项目')}
          current={page === 'team'}
          alert={teamAlert}
          disabled={!ready}
          collapsed={collapsed}
          onClick={() => onPage('team')}
        />
      </nav>
      {footer}
    </aside>
  );
}

export const projectModules = [
  { id: 'literature', label: '文献', icon: BookOpen },
  { id: 'notes', label: '文档', icon: FileText },
  { id: 'experiments', label: '实验', icon: FlaskConical },
  { id: 'writing', label: '写作', icon: PenLine },
  { id: 'remote', label: '云主机', icon: Server },
] as const satisfies readonly { id: WorkspaceId; label: string; icon: unknown }[];

/** Inside a project: the project switcher (also the way back to the project center), the modules and their resources. */
export function ProjectNavigation({
  project,
  projects,
  module,
  ready,
  collapsed = false,
  onExpand,
  onModule,
  onBack,
  onSwitch,
  onProjectSettings,
  onNewProject,
  onSlot,
  footer,
}: {
  project: Project;
  projects: Project[];
  module: WorkspaceId;
  ready: boolean;
  collapsed?: boolean;
  onExpand?(): void;
  onModule(id: WorkspaceId): void;
  onBack(page: CenterPage): void;
  onSwitch(id: string): void;
  onProjectSettings(): void;
  onNewProject(): void;
  onSlot(node: HTMLElement | null): void;
  footer: ReactNode;
}) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [peekOpen, setPeekOpen] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!collapsed) setPeekOpen(false);
  }, [collapsed, project.id]);
  useEffect(() => {
    if (!peekOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (asideRef.current?.contains(target) || drawerRef.current?.contains(target)) return;
      setPeekOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPeekOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [peekOpen]);
  const activeModuleLabel = projectModules.find((item) => item.id === module)?.label ?? '资源';
  const team = isTeamProject(project);
  const role = project.collaborationRole ? roleNames[project.collaborationRole] : '';
  const active = projects.filter((item) => !item.archived);
  const group = (label: string, items: Project[]) =>
    items.length ? (
      <>
        <div className="sf-menu-label">{label}</div>
        {items.map((item) => (
          <Button
            key={item.id}
            role="menuitemradio"
            aria-checked={item.id === project.id}
            variant="ghost"
            onClick={() => onSwitch(item.id)}
          >
            <ProjectMark project={item} />
            <span className="sf-menu-grow">{item.name}</span>
          </Button>
        ))}
      </>
    ) : null;
  return (
    <aside
      ref={asideRef}
      className="sf-sidebar"
      data-collapsed={collapsed ? 'true' : undefined}
      data-peek={collapsed && peekOpen ? 'true' : undefined}
      aria-label={t('工作区导航')}
    >
      <button
        type="button"
        className="sf-switcher sf-button"
        aria-label={t('切换项目')}
        title={collapsed ? project.name : undefined}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        disabled={!ready}
        onClick={(event) => setMenu(anchorBelow(event.currentTarget))}
      >
        <ProjectMark project={project} />
        <span className="sf-switcher-text">
          <strong>{project.name}</strong>
          {role ? <small>{t(role)}</small> : null}
        </span>
        <ChevronsUpDown className="sf-switcher-caret" />
      </button>
      <nav ref={segmentThumb} className="sf-nav" aria-label={t('一级导航')}>
        {projectModules.map(({ id, label, icon: Icon }) => (
          <NavItem
            key={id}
            icon={<Icon />}
            label={t(label)}
            current={module === id}
            disabled={!ready}
            collapsed={collapsed}
            onClick={() => {
              if (collapsed && module === id) setPeekOpen((open) => !open);
              else {
                setPeekOpen(false);
                onModule(id);
              }
            }}
          />
        ))}
      </nav>
      <div
        ref={drawerRef}
        className="sf-side-drawer"
        aria-label={
          collapsed && peekOpen
            ? t('{module}快速列表', { module: t(activeModuleLabel) })
            : undefined
        }
      >
        <div className="sf-side-drawer-head">
          <strong>{t(activeModuleLabel)}</strong>
          {onExpand ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('固定展开侧边栏')}
              tooltip={t('固定展开侧边栏')}
              onClick={() => {
                setPeekOpen(false);
                onExpand();
              }}
            >
              <PanelLeftOpen size={14} />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={t('收起快速列表')}
            onClick={() => setPeekOpen(false)}
          >
            <X size={14} />
          </Button>
        </div>
        <div className="sf-side-resources" ref={onSlot} />
      </div>
      {footer}
      <Menu anchor={menu} label={t('项目切换')} onClose={() => setMenu(null)}>
        {group(
          t('我的项目'),
          active.filter((item) => !isTeamProject(item)),
        )}
        {group(
          t('团队项目'),
          active.filter((item) => isTeamProject(item)),
        )}
        <div className="sf-menu-separator" role="separator" />
        <Button role="menuitem" variant="ghost" onClick={onProjectSettings}>
          <Settings />
          {t('项目设置')}
        </Button>
        <Button role="menuitem" variant="ghost" onClick={() => onBack(team ? 'team' : 'mine')}>
          <LayoutGrid />
          {t('项目中心')}
        </Button>
        <Button role="menuitem" variant="ghost" onClick={onNewProject}>
          <Plus />
          {t('新建项目')}
        </Button>
      </Menu>
    </aside>
  );
}
