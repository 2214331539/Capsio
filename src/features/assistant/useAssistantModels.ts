import { useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { confirmAction } from '../../components/prompts';
import { t } from '../../i18n';
import type { AIProtocol, ModelProfile, Workspace } from '../../domain/workspace';
import type { ReasoningEffort } from '../../platform/agent';
import { collaboration } from '../../platform/collaboration';
import { credentialSlot, type CredentialBackend } from '../../platform/credentials';
import type { ResearchBackend } from '../../platform/research';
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

/**
 * Owns model selection, saved profiles, reasoning effort, verification re-checks,
 * and the assistant's model configuration dialog state.
 */
export function useAssistantModels({
  store,
  backend,
  credentials,
  scope,
  data,
  defaultSettings,
  defaultSelection,
  profiles,
  settings,
  setSettings,
  conversation,
  savedConversation,
  setConversation,
  activeConversationId,
  draftChats,
  apiKey,
  credentialsReady,
  officialEndpoint,
  recallKey,
  keyCache,
  savingKey,
  setCredential,
  safeError,
  busyRef,
  agentPending,
  chatPending,
  activeTask,
  chatTask,
  setMenu,
  setError,
}: {
  store: WorkspaceStore;
  backend: ResearchBackend;
  credentials: CredentialBackend;
  scope: string;
  data: Workspace | null;
  defaultSettings: AISettings;
  defaultSelection: { profileId: string; settings: AISettings };
  profiles: ModelProfile[];
  settings: AISettings;
  setSettings: Dispatch<SetStateAction<AISettings>>;
  conversation: Conversation;
  savedConversation: unknown;
  setConversation: Dispatch<SetStateAction<Conversation>>;
  activeConversationId: RefObject<string>;
  draftChats: RefObject<Map<string, Conversation>>;
  apiKey: string;
  credentialsReady: boolean;
  officialEndpoint: string;
  recallKey(provider: AIProtocol, endpoint: string, serviceId?: string): Promise<string>;
  keyCache: RefObject<Map<string, string>>;
  savingKey: RefObject<boolean>;
  setCredential: Dispatch<SetStateAction<{ slot: string; key: string; stored: boolean }>>;
  safeError(reason: unknown): string;
  busyRef: RefObject<boolean>;
  agentPending: boolean;
  chatPending: boolean;
  activeTask: AgentTask | undefined;
  chatTask: ChatTask | undefined;
  setMenu: Dispatch<SetStateAction<AssistantMenu | null>>;
  setError: Dispatch<SetStateAction<string>>;
}) {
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
  const models = [
    ...new Set([
      settings.model,
      ...(settings.modelCatalog ?? (model?.endpoint === settings.endpoint ? recentModels : [])),
    ]),
  ].filter(Boolean);

  // Where models come from: the official models, a ChatGPT account, or one of the user's own
  // services. The model menu lists one source at a time, so it is always clear which one a
  // conversation uses.
  const sourceLabel = (value: AISettings & { name?: string }) => {
    const service = serviceFor(value);
    if (service.id === 'capsio') return t('官方');
    if (service.id === 'chatgpt') return 'ChatGPT';
    return value.name || t(service.name);
  };
  const currentSource = conversation.modelSelection?.profileId ?? 'legacy';
  const sources = [
    // The workspace default when it is not a saved connection (settings from before them).
    ...(defaultSelection.profileId === 'legacy' &&
    currentSource !== 'legacy' &&
    defaultSettings.model
      ? [
          {
            id: 'legacy',
            label: sourceLabel(defaultSettings),
            settings: defaultSettings,
            models: [
              ...new Set([
                defaultSettings.model,
                ...(defaultSettings.modelCatalog ?? recentModels),
              ]),
            ].filter(Boolean),
          },
        ]
      : []),
    ...(profiles.some((profile) => profile.id === currentSource)
      ? []
      : [{ id: currentSource, label: sourceLabel(settings), settings, models }]),
    ...profiles.map((profile) =>
      profile.id === currentSource
        ? { id: profile.id, label: sourceLabel(profile), settings, models }
        : {
            id: profile.id,
            label: sourceLabel(profile),
            settings: profile as AISettings,
            models: [...new Set([profile.model, ...(profile.modelCatalog ?? [])])].filter(Boolean),
          },
    ),
  ];
  const listed = sources.find((source) => source.id === (browsing ?? currentSource)) ?? sources[0];
  const effort = conversation.modelSelection?.effort;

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
    const next = profile ?? { ...defaultSettings, model: '', modelCatalog: undefined };
    setEditingProfileId(profile?.id ?? crypto.randomUUID());
    setProfileName(profile?.name ?? t('新连接'));
    setSettingsDraft(next);
    setDraftKey('');
    try {
      const stored = await recallKey(next.provider, next.endpoint, next.serviceId);
      if (ticket === profileRecall.current) setDraftKey(stored);
    } catch (reason) {
      if (ticket === profileRecall.current) setSettingsError(safeError(reason));
    }
  }

  async function saveSettings(value = settingsDraft, keyValue = draftKey) {
    if (
      settingsBusy ||
      busyRef.current ||
      agentPending ||
      chatPending ||
      activeTask?.saving ||
      chatTask?.saving
    )
      return;
    value = { ...value, endpoint: value.endpoint.trim(), model: value.model.trim() };
    if (!value.endpoint || !value.model) {
      setSettingsError(t('请先填写模型名称与服务地址。'));
      return;
    }
    setSettingsBusy(true);
    const profile = connectionProfile(value, editingProfileId, profileName);
    try {
      // This panel records the key itself below; only the other panels need the event.
      savingKey.current = true;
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
      if (chat) chat.modelSelection = { profileId: profile.id, settings: value };
    });
    setSettingsBusy(false);
    if (result) {
      const stored = keyValue.trim();
      const slot = credentialSlot(value.provider, value.endpoint);
      // Remember before the effect above runs, so the panel cannot restore the
      // previous key for this endpoint.
      keyCache.current.set(slot, stored);
      setSettings(value);
      setConversation((chat) => ({
        ...chat,
        modelSelection: { profileId: profile.id, settings: value },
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

  async function chooseModel(profileId: string, value: AISettings) {
    if (agentPending || chatPending || settingsBusy || activeTask?.saving || chatTask?.saving)
      return;
    const next = {
      ...conversation,
      modelSelection: {
        profileId,
        settings: structuredClone(value),
        ...(conversation.modelSelection?.effort
          ? { effort: conversation.modelSelection.effort }
          : {}),
      },
    };
    if (savedConversation && !(await persistConversation(store, next))) {
      if (activeConversationId.current === next.id)
        setError(store.getState().error ?? t('模型配置保存失败'));
      return;
    }
    // The user may have opened another conversation while this one was saved.
    if (activeConversationId.current !== next.id) return;
    setConversation(next);
    setSettings(value);
  }

  /** How hard the model thinks in this conversation; undefined is the model's default. */
  async function chooseEffort(value: ReasoningEffort | undefined) {
    if (agentPending || chatPending || settingsBusy || activeTask?.saving || chatTask?.saving)
      return;
    const { effort: _previous, ...selection } = conversation.modelSelection ?? {
      profileId: currentSource,
      settings: structuredClone(settings),
    };
    const next = {
      ...conversation,
      modelSelection: value ? { ...selection, effort: value } : selection,
    };
    if (savedConversation && !(await persistConversation(store, next))) {
      if (activeConversationId.current === next.id)
        setError(store.getState().error ?? t('模型配置保存失败'));
      return;
    }
    if (activeConversationId.current !== next.id) return;
    setConversation(next);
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
    sources,
    listed,
    effort,
    openSettings,
    startWithAccount,
    handleProfileChange,
    saveSettings,
    reverifyConnection,
    chooseModel,
    chooseEffort,
    deleteProfile,
  };
}
