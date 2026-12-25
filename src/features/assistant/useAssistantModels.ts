import { useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { confirmAction } from '../../components/prompts';
import { t } from '../../i18n';
import type { AIProtocol, ModelProfile, Workspace } from '../../domain/workspace';
import type { ReasoningEffort } from '../../platform/agent';
import { collaboration } from '../../platform/collaboration';
import { credentialSlot, type CredentialBackend } from '../../platform/credentials';
import type { ResearchBackend } from '../../platform/research';
import {
  buildModelSources,
  resolveFallbackProfile,
  togglePinnedModel,
} from '../../stores/models';
import type { WorkspaceStore } from '../../stores/workspace';
import {
  applyConnection,
  connectionProfile,
  removeConnection,
  serviceFor,
  storeConnectionKey,
} from '../models';
import type { AgentTask } from './agent-runtime';
import type { AssistantMenu } from './AssistantConversations';
import type { ChatTask } from './chat-runtime';
import { persistConversation, type AISettings, type Conversation } from './model';
import { openAccountSettings } from './OfficialModelNotice';

export interface AssistantModelsInput {
  store: WorkspaceStore;
  backend: ResearchBackend;
  credentials: CredentialBackend;
  scope: string;
  data: Workspace | null;
  defaults: {
    settings: AISettings;
    selection: { profileId: string; settings: AISettings };
    profiles: ModelProfile[];
  };
  session: {
    settings: AISettings;
    setSettings: Dispatch<SetStateAction<AISettings>>;
    conversation: Conversation;
    savedConversation: unknown;
    setConversation: Dispatch<SetStateAction<Conversation>>;
    activeConversationId: RefObject<string>;
    draftChats: RefObject<Map<string, Conversation>>;
  };
  auth: {
    apiKey: string;
    credentialsReady: boolean;
    officialEndpoint: string;
    recallKey(provider: AIProtocol, endpoint: string, serviceId?: string): Promise<string>;
    keyCache: RefObject<Map<string, string>>;
    savingKey: RefObject<boolean>;
    setCredential: Dispatch<SetStateAction<{ slot: string; key: string; stored: boolean }>>;
  };
  runtime: {
    busyRef: RefObject<boolean>;
    agentPending: boolean;
    chatPending: boolean;
    activeTask: AgentTask | undefined;
    chatTask: ChatTask | undefined;
  };
  ui: {
    safeError(reason: unknown): string;
    setMenu: Dispatch<SetStateAction<AssistantMenu | null>>;
    setError: Dispatch<SetStateAction<string>>;
  };
}

/**
 * Owns model selection, saved profiles, reasoning effort, Fast mode, pinned favorites,
 * failover resolution, verification re-checks, and the assistant's model configuration dialog.
 */
export function useAssistantModels({
  store,
  backend,
  credentials,
  scope,
  data,
  defaults,
  session,
  auth,
  runtime,
  ui,
}: AssistantModelsInput) {
  const { settings: defaultSettings, selection: defaultSelection, profiles } = defaults;
  const {
    settings,
    setSettings,
    conversation,
    savedConversation,
    setConversation,
    activeConversationId,
    draftChats,
  } = session;
  const {
    apiKey,
    credentialsReady,
    officialEndpoint,
    recallKey,
    keyCache,
    savingKey,
    setCredential,
  } = auth;
  const { busyRef, agentPending, chatPending, activeTask, chatTask } = runtime;
  const { safeError, setMenu, setError } = ui;

  const model = data?.settings.model;
  const verification =
    settings.verification?.model === settings.model &&
    (!settings.verification.endpoint ||
      credentialSlot(settings.provider, settings.endpoint) ===
        credentialSlot(
          settings.verification.provider ?? settings.provider,
          settings.verification.endpoint,
        ))
      ? settings.verification
      : undefined;

  const [editingProfileId, setEditingProfileId] = useState(defaultSelection.profileId);
  const [profileName, setProfileName] = useState('');
  const profileRecall = useRef(0);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsDraft, setSettingsDraft] = useState(settings);
  const [draftKey, setDraftKey] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [settingsBusy, setSettingsBusy] = useState(false);
  /** The model source the open menu lists; null is the conversation's own. */
  const [browsing, setBrowsing] = useState<string | null>(null);

  const recentModels = Array.isArray(model?.recentModels)
    ? model.recentModels.filter((value): value is string => typeof value === 'string').slice(0, 12)
    : [];
  const currentModels = [
    ...new Set([
      settings.model,
      ...(settings.modelCatalog ?? (model?.endpoint === settings.endpoint ? recentModels : [])),
    ]),
  ].filter(Boolean);

  const currentSource = conversation.modelSelection?.profileId ?? 'legacy';
  const currentServiceId = serviceFor(settings).id;
  const sources = buildModelSources({
    data,
    defaultSettings,
    defaultProfileId: defaultSelection.profileId,
    profiles,
    currentSource,
    settings,
    currentModels,
  });
  const listed = sources.find((source) => source.id === (browsing ?? currentSource)) ?? sources[0];
  const effort = conversation.modelSelection?.effort;
  const fast = !!conversation.modelSelection?.fast;
  const pinnedModels = Array.isArray(data?.settings.pinnedModels)
    ? data.settings.pinnedModels.filter((item): item is string => typeof item === 'string')
    : [];
  const fallbackProfile = resolveFallbackProfile(profiles, settings, currentSource);

  function openSettings() {
    ++profileRecall.current;
    setMenu(null);
    setSettingsDraft(
      settings.serviceId === 'capsio' && officialEndpoint
        ? { ...settings, endpoint: officialEndpoint }
        : settings,
    );
    setEditingProfileId(conversation.modelSelection?.profileId ?? 'legacy');
    setProfileName(
      profiles.find((profile) => profile.id === conversation.modelSelection?.profileId)?.name ??
        settings.serviceId ??
        t('模型配置'),
    );
    setDraftKey(apiKey);
    setSettingsError('');
    setShowSettings(true);
  }

  /** Signs in first if needed, then opens the model dialog on the official models. */
  async function startWithAccount() {
    const state = await collaboration.status().catch(() => null);
    if (!state?.authenticated) {
      openAccountSettings();
      return;
    }
    const endpoint = officialEndpoint || state.endpoint;
    const token = await recallKey('openai', endpoint, 'capsio').catch(() => '');
    openSettings();
    setSettingsDraft({
      ...settings,
      provider: 'openai',
      serviceId: 'capsio',
      endpoint,
      model: '',
      verification: undefined,
    });
    setProfileName(t('Capsio 官方模型'));
    setDraftKey(token);
  }

  async function handleProfileChange(profile: ModelProfile | null) {
    const ticket = ++profileRecall.current;
    if (!profile) {
      setEditingProfileId(crypto.randomUUID());
      setProfileName(t('新连接'));
      setSettingsDraft({
        provider: 'openai',
        serviceId: 'openai',
        endpoint: 'https://api.openai.com/v1',
        model: '',
      });
      setDraftKey('');
      setSettingsError('');
      return;
    }
    const nextSettings: AISettings = {
      endpoint: profile.endpoint,
      model: profile.model,
      provider: profile.provider,
      serviceId: profile.serviceId,
      modelCatalog: profile.modelCatalog,
      modelMeta: profile.modelMeta,
      fallbackProfileId: profile.fallbackProfileId,
      verification: profile.verification,
    };
    setEditingProfileId(profile.id);
    setProfileName(profile.name);
    setSettingsDraft(nextSettings);
    setDraftKey('');
    setSettingsError('');
    const recalled = await recallKey(
      profile.provider,
      profile.endpoint,
      profile.serviceId,
    ).catch(() => '');
    if (ticket === profileRecall.current) setDraftKey(recalled);
  }

  async function saveSettings(value: AISettings, keyValue: string) {
    if (busyRef.current || agentPending || chatPending) {
      setSettingsError(t('请等待当前回答完成后再切换模型。'));
      return;
    }
    const profile = connectionProfile(value, editingProfileId, profileName);
    setSettingsBusy(true);
    setSettingsError('');
    savingKey.current = true;
    try {
      await storeConnectionKey(value, keyValue, credentials);
    } catch (reason) {
      setSettingsBusy(false);
      setSettingsError(safeError(reason));
      return;
    } finally {
      savingKey.current = false;
    }
    const result = await store.getState().update((workspace) => {
      applyConnection(workspace, value, profile);
      const chat = workspace.sessions.find(
        (item) => item.id === conversation.id && item.project === scope,
      );
      if (chat) {
        chat.modelSelection = {
          ...(chat.modelSelection as Conversation['modelSelection']),
          profileId: profile.id,
          settings: value,
        };
      }
    });
    setSettingsBusy(false);
    if (result) {
      const stored = keyValue.trim();
      const slot = credentialSlot(value.provider, value.endpoint);
      keyCache.current.set(slot, stored);
      setSettings(value);
      setConversation((chat) => ({
        ...chat,
        modelSelection: {
          ...chat.modelSelection,
          profileId: profile.id,
          settings: value,
        },
      }));
      setCredential({ slot, key: stored, stored: !!stored });
      setShowSettings(false);
      setError('');
    } else if (showSettings) setSettingsError(store.getState().error ?? t('模型配置保存失败'));
    else setError(store.getState().error ?? t('模型配置保存失败'));
  }

  async function reverifyConnection() {
    if (!backend.verifyModel || settingsBusy || !credentialsReady || agentPending || chatPending)
      return;
    const connection = { ...settings };
    const matches = (value: AISettings) =>
      value.model === connection.model &&
      value.provider === connection.provider &&
      value.endpoint.trim().replace(/\/$/, '') === connection.endpoint.trim().replace(/\/$/, '');
    setSettingsBusy(true);
    setError('');
    try {
      const result = await backend.verifyModel({ ...connection, apiKey });
      const nextVerification = {
        ...result,
        model: connection.model,
        endpoint: connection.endpoint,
        provider: connection.provider,
        checkedAt: new Date().toISOString(),
      };
      const saved = await store.getState().update((workspace) => {
        const wsModel = workspace.settings.model;
        if (matches({ ...wsModel, provider: wsModel.provider ?? 'ollama' }))
          wsModel.verification = nextVerification;
        for (const profile of workspace.settings.modelProfiles ?? [])
          if (matches(profile)) profile.verification = nextVerification;
        for (const entity of workspace.sessions) {
          const chat = entity as Conversation;
          const tasks = store.getState().agentTasks;
          if (tasks[`${chat.project}:${chat.id}`] || tasks[`${chat.project}:${chat.id}:chat`])
            continue;
          if (chat.modelSelection && matches(chat.modelSelection.settings))
            chat.modelSelection.settings.verification = nextVerification;
        }
      });
      if (!saved) throw new Error(store.getState().error ?? t('模型配置保存失败'));
      for (const chat of draftChats.current.values())
        if (chat.modelSelection && matches(chat.modelSelection.settings))
          chat.modelSelection.settings.verification = nextVerification;
      setSettings((current) =>
        matches(current) ? { ...current, verification: nextVerification } : current,
      );
      setConversation((chat) =>
        chat.modelSelection && matches(chat.modelSelection.settings)
          ? {
              ...chat,
              modelSelection: {
                ...chat.modelSelection,
                settings: { ...chat.modelSelection.settings, verification: nextVerification },
              },
            }
          : chat,
      );
    } catch (reason) {
      setError(safeError(reason));
    } finally {
      setSettingsBusy(false);
    }
  }

  async function persistSelection(
    mutate: (
      current: NonNullable<Conversation['modelSelection']>,
    ) => NonNullable<Conversation['modelSelection']>,
    nextSettings?: AISettings,
  ) {
    if (agentPending || chatPending || settingsBusy || activeTask?.saving || chatTask?.saving)
      return;
    const base = conversation.modelSelection ?? {
      profileId: currentSource,
      settings: structuredClone(settings),
    };
    const next: Conversation = {
      ...conversation,
      modelSelection: mutate(base),
    };
    if (savedConversation && !(await persistConversation(store, next))) {
      if (activeConversationId.current === next.id)
        setError(store.getState().error ?? t('模型配置保存失败'));
      return;
    }
    if (activeConversationId.current !== next.id) return;
    setConversation(next);
    if (nextSettings) setSettings(nextSettings);
  }

  async function chooseModel(profileId: string, value: AISettings) {
    await persistSelection(
      (base) => ({
        profileId,
        settings: structuredClone(value),
        ...(base.effort ? { effort: base.effort } : {}),
        ...(base.fast ? { fast: true } : {}),
      }),
      value,
    );
  }

  /** How hard the model thinks in this conversation; undefined is the model's default. */
  async function chooseEffort(value: ReasoningEffort | undefined) {
    await persistSelection(({ effort: _previous, ...base }) =>
      value ? { ...base, effort: value } : base,
    );
  }

  /** Toggles Fast mode (suppress/minimize thinking) while preserving the user's effort slider level. */
  async function chooseFast(value: boolean) {
    await persistSelection(({ fast: _previous, ...base }) => (value ? { ...base, fast: true } : base));
  }

  async function togglePin(sourceId: string, modelId: string) {
    if (!(await togglePinnedModel(store, sourceId, modelId))) {
      setError(store.getState().error ?? t('保存常用模型失败'));
    }
  }

  async function deleteProfile(id: string) {
    if (!(await confirmAction(t('删除此连接配置？已有会话保留原配置。')))) return;
    const saved = await store.getState().update((workspace) => removeConnection(workspace, id));
    if (!saved) setSettingsError(store.getState().error ?? t('模型配置保存失败'));
  }

  return {
    verification,
    editingProfileId,
    profileName,
    setProfileName,
    profileRecall,
    showSettings,
    setShowSettings,
    settingsDraft,
    setSettingsDraft,
    draftKey,
    setDraftKey,
    settingsError,
    setSettingsError,
    settingsBusy,
    browsing,
    setBrowsing,
    currentSource,
    currentServiceId,
    sources,
    listed,
    effort,
    fast,
    pinnedModels,
    fallbackProfile,
    openSettings,
    startWithAccount,
    handleProfileChange,
    saveSettings,
    reverifyConnection,
    chooseModel,
    chooseEffort,
    chooseFast,
    togglePin,
    deleteProfile,
  };
}
