import { Modal } from '../../components/Modal';
import { ContextPanel } from '../../components/ai/ContextPanel';
import { Menu } from '../../components/primitives/Menu';
import { t } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import type { ModelProfile } from '../../domain/workspace';
import type { ResearchBackend } from '../../platform/research';
import type { AgentDomain, PermissionMode, ReasoningEffort } from '../../platform/agent';
import { PERSONAL_SCOPE } from '../../stores/notes';
import { ModelSettingsDialog } from '../models';
import type { AssistantMenu } from './AssistantConversations';
import { ChatOptionsMenu, ModelMenu, PermissionMenu, type ModelSource } from './AssistantMenus';
import type { AISettings, Conversation } from './model';

interface AssistantOverlaysProps {
  menu: AssistantMenu | null;
  onCloseMenu: () => void;
  permission: PermissionMode;
  permissionDisabled: boolean;
  onChoosePermission: (value: PermissionMode) => void;
  verification: AISettings['verification'];
  sources: ModelSource[];
  listed: ModelSource;
  currentSource: string;
  model: string;
  modelMenuDisabled: boolean;
  effort: ReasoningEffort | undefined;
  fast: boolean;
  pinnedModels: readonly string[];
  onBrowse: (id: string) => void;
  onChooseModel: (source: string, value: AISettings) => void;
  onEffort: (value: ReasoningEffort | undefined) => void;
  onFast: (value: boolean) => void;
  onTogglePin: (sourceId: string, modelId: string) => void;
  onOpenSettings: () => void;
  agentProject: string | undefined;
  domain: AgentDomain;
  domainLocked: boolean;
  onSelectDomain: (option: 'literature' | 'code') => void;
  showContext: boolean;
  onShowContext: (open: boolean) => void;
  context: WorkContext;
  projectName: string | undefined;
  includeContext: boolean;
  conversation: Conversation;
  onIncludeContextChange: (value: boolean) => void;
  actionDisabledReason: string | undefined;
  onContextAction: (value: string) => void;
  showSettings: boolean;
  backend: ResearchBackend;
  loadKey: (value: AISettings) => Promise<string>;
  settingsDraft: AISettings;
  profiles: ModelProfile[];
  editingProfileId: string;
  profileName: string;
  onProfileNameChange: (name: string) => void;
  onProfileChange: (profile: ModelProfile | null) => Promise<void>;
  onDeleteProfile: (id: string) => Promise<void>;
  draftKey: string;
  keyStored: boolean;
  settingsError: string;
  settingsBusy: boolean;
  requestBusy: boolean;
  onSettingsDraftChange: (value: AISettings) => void;
  onDraftKeyChange: (value: string) => void;
  onSaveSettings: (value: AISettings, key: string) => Promise<void>;
  onCloseSettings: () => void;
  officialEndpoint: string;
}

/** Popover menus, current-context dialog, and model settings dialog for AssistantPanel. */
export function AssistantOverlays(props: AssistantOverlaysProps) {
  const { menu } = props;
  return (
    <>
      <Menu
        anchor={menu && menu.kind !== 'sessions' ? menu.anchor : null}
        className={menu?.kind === 'models' ? 'sf-menu-model-picker' : undefined}
        label={
          menu?.kind === 'models'
            ? t('选择模型')
            : menu?.kind === 'permissions'
              ? t('执行权限')
              : t('对话选项')
        }
        onClose={props.onCloseMenu}
      >
        {menu?.kind === 'permissions' ? (
          <PermissionMenu
            permission={props.permission}
            disabled={props.permissionDisabled}
            onChoose={props.onChoosePermission}
          />
        ) : menu?.kind === 'models' ? (
          <ModelMenu
            verification={props.verification}
            sources={props.sources}
            listed={props.listed}
            currentSource={props.currentSource}
            model={props.model}
            disabled={props.modelMenuDisabled}
            showEffort
            effort={props.effort}
            fast={props.fast}
            pinnedModels={props.pinnedModels}
            onBrowse={props.onBrowse}
            onChoose={(source, value) => {
              props.onCloseMenu();
              props.onChooseModel(source, value);
            }}
            onEffort={props.onEffort}
            onFast={props.onFast}
            onTogglePin={props.onTogglePin}
            onSettings={props.onOpenSettings}
          />
        ) : (
          <ChatOptionsMenu
            domains={!!props.agentProject && props.agentProject !== PERSONAL_SCOPE}
            domain={props.domain}
            domainLocked={props.domainLocked}
            onDomain={(option) => {
              props.onSelectDomain(option);
              props.onCloseMenu();
            }}
            onShowContext={() => {
              props.onCloseMenu();
              props.onShowContext(true);
            }}
            onSettings={props.onOpenSettings}
          />
        )}
      </Menu>
      {props.showContext && (
        <Modal
          title={t('当前材料')}
          className="sf-ai-context-dialog"
          onClose={() => props.onShowContext(false)}
        >
          <ContextPanel
            context={props.context}
            projectName={props.projectName}
            includeContext={props.includeContext}
            lastContext={
              [...props.conversation.messages].reverse().find((message) => message.context)?.context
            }
            onIncludeContextChange={props.onIncludeContextChange}
            actionDisabledReason={props.actionDisabledReason}
            onAction={props.onContextAction}
          />
        </Modal>
      )}
      {props.showSettings && (
        <ModelSettingsDialog
          backend={props.backend}
          loadKey={props.loadKey}
          value={props.settingsDraft}
          profiles={props.profiles}
          profileId={props.editingProfileId}
          profileName={props.profileName}
          onNameChange={props.onProfileNameChange}
          onProfileChange={props.onProfileChange}
          onDeleteProfile={props.onDeleteProfile}
          apiKey={props.draftKey}
          keyStored={props.keyStored}
          error={props.settingsError}
          saving={props.settingsBusy}
          requestBusy={props.requestBusy}
          onChange={props.onSettingsDraftChange}
          onKeyChange={props.onDraftKeyChange}
          onSave={props.onSaveSettings}
          onClose={props.onCloseSettings}
          officialEndpoint={props.officialEndpoint}
        />
      )}
    </>
  );
}
