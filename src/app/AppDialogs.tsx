import type { Dispatch, SetStateAction } from 'react';
import {
  Bot,
  Cpu,
  Keyboard,
  MessageSquare,
  MessageSquarePlus,
  PanelLeft,
  Settings,
} from 'lucide-react';
import { t } from '../i18n';
import type { Project, Workspace } from '../domain/workspace';
import { emit } from '../platform/events';
import type { ResearchBackend } from '../platform/research';
import { enabledKeys } from '../platform/shortcuts';
import { UpgradeHost } from '../features/account/Upgrade';
import { NewProjectWizard, type NewProjectMode } from '../features/projects/NewProjectWizard';
import { ShareProjectDialog } from '../features/projects/ProjectDialogs';
import { ProjectForm } from '../features/projects/ProjectForm';
import { SearchDialog, type SearchTarget } from '../features/search/SearchDialog';
import { FeedbackModal } from '../features/settings/FeedbackModal';
import { SettingsDialog } from '../features/settings/Settings';

export type AppDialog =
  | { kind: 'project'; project?: Project; mode?: NewProjectMode }
  | { kind: 'collaboration'; projectId?: string }
  | {
      kind:
        | 'data'
        | 'profile'
        | 'search'
        | 'about'
        | 'shortcuts'
        | 'models'
        | 'translation'
        | 'account'
        | 'feedback';
    }
  | null;

export const settingsSection = {
  profile: 'general',
  data: 'data',
  about: 'about',
  collaboration: 'collaboration',
  shortcuts: 'shortcuts',
  models: 'models',
  translation: 'translation',
  account: 'account',
} as const;

export function AppDialogs({
  dialog,
  setDialog,
  sharing,
  setSharing,
  backend,
  data,
  project,
  sidebarOpen,
  setSidebarOpen,
  openProject,
  goToTarget,
  toggleTool,
  openTool,
}: {
  dialog: AppDialog;
  setDialog: Dispatch<SetStateAction<AppDialog>>;
  sharing: string | null;
  setSharing: Dispatch<SetStateAction<string | null>>;
  backend: ResearchBackend;
  data: Workspace | null;
  project: Project | undefined;
  sidebarOpen: boolean;
  setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  openProject(id: string): void;
  goToTarget(target: SearchTarget): void;
  toggleTool(tool: 'assistant' | 'notes'): void;
  openTool(tool: 'assistant' | 'notes'): void;
}) {
  return (
    <>
      <UpgradeHost />
      {dialog?.kind === 'project' && dialog.project ? (
        <ProjectForm project={dialog.project} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'project' && !dialog.project ? (
        <NewProjectWizard
          mode={dialog.mode ?? 'personal'}
          onClose={() => setDialog(null)}
          onCreated={(id) => {
            setDialog(null);
            openProject(id);
          }}
        />
      ) : null}
      {dialog?.kind === 'feedback' ? <FeedbackModal onClose={() => setDialog(null)} /> : null}
      {dialog && dialog.kind in settingsSection ? (
        <SettingsDialog
          backend={backend}
          initialSection={settingsSection[dialog.kind as keyof typeof settingsSection]}
          {...(dialog.kind === 'collaboration' && dialog.projectId
            ? { focusProjectId: dialog.projectId }
            : {})}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'search' && data ? (
        <SearchDialog
          onClose={() => setDialog(null)}
          onNavigate={goToTarget}
          {...(project ? { projectId: project.id } : {})}
          commands={[
            ...(project
              ? [
                  {
                    id: 'assistant',
                    label: t('打开或关闭 AI 助手'),
                    Icon: Bot,
                    keys: enabledKeys(data?.settings.shortcuts, 'app.openAssistant'),
                    run: () => toggleTool('assistant'),
                  },
                  {
                    id: 'conversation',
                    label: t('新对话'),
                    Icon: MessageSquarePlus,
                    keys: enabledKeys(data?.settings.shortcuts, 'app.newConversation'),
                    run: () => {
                      openTool('assistant');
                      emit('capsio-new-conversation');
                    },
                  },
                ]
              : []),
            {
              id: 'sidebar',
              label: sidebarOpen ? t('隐藏侧边栏') : t('显示侧边栏'),
              Icon: PanelLeft,
              keys: 'Mod+\\',
              run: () => setSidebarOpen((open) => !open),
            },
            {
              id: 'settings',
              label: t('设置'),
              Icon: Settings,
              run: () => setDialog({ kind: 'profile' }),
            },
            {
              id: 'models',
              label: t('模型设置'),
              Icon: Cpu,
              run: () => setDialog({ kind: 'models' }),
            },
            {
              id: 'shortcuts',
              label: t('快捷键'),
              Icon: Keyboard,
              keys: '?',
              run: () => setDialog({ kind: 'shortcuts' }),
            },
            {
              id: 'feedback',
              label: t('反馈问题'),
              Icon: MessageSquare,
              run: () => setDialog({ kind: 'feedback' }),
            },
          ]}
        />
      ) : null}
      {sharing && data ? (
        <ShareProjectDialog
          projectId={sharing}
          onClose={() => setSharing(null)}
          onShared={() => setSharing(null)}
        />
      ) : null}
    </>
  );
}
