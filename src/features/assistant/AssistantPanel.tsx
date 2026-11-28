import { canEditProject } from '../../platform/collaboration';
import { t, translateError } from '../../i18n';
import { isTauri } from '@tauri-apps/api/core';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import { Settings2, Paperclip } from 'lucide-react';
import { ContextPanel } from '../../components/ai/ContextPanel';
import { AssistantComposer, type ComposerCommand } from '../../components/ai/AssistantComposer';
import '../../components/ai/ai-panel.css';
import { Button } from '../../components/primitives';
import { ModelSettingsDialog } from './ModelSettingsDialog';
import { AssistantConversations, type AssistantMenu } from './AssistantConversations';
import { AssistantTranscript } from './AssistantTranscript';
import { undoTurn } from './undo';
import { getFileRuntime, reloadDirectorySessions } from '../../editor/sessions';
import { codeContext } from '../../workspaces/experiments/code-context';
import { experimentsFor } from '../../workspaces/experiments/catalog';
import { currentManuscript } from '../../workspaces/writing/manuscripts';
import { Menu } from '../../components/primitives/Menu';
import { PERSONAL_SCOPE } from '../notes/model';
import { Modal } from '../../components/Modal';
import { Panel } from '../../components/layout/Panel';
import { confirmAction, requestText } from '../../components/prompts';
import { toastUndo } from '../../components/feedback';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import {
  domainForWorkspace,
  engineSupports,
  nativeAgent,
  type AgentBackend,
  type AgentConnection,
  type AgentDomain,
  type ApprovalDecision,
  type ApprovalRequest,
  type AgentSkillListing,
  type AgentSkillRef,
  type PermissionMode,
  type TurnPlace,
} from '../../platform/agent';
import type { ResearchBackend } from '../../platform/research';
import {
  credentialSlot,
  nativeCredentials,
  type CredentialBackend,
} from '../../platform/credentials';
import { collaboration, officialModelProblem } from '../../platform/collaboration';
import { radar } from '../../platform/radar';
import { OfficialModelNotice, openAccountSettings } from './OfficialModelNotice';
import { startersFor } from './starters';
import type { WorkspaceStore } from '../../stores/workspace';
import type { AIProtocol } from '../../domain/workspace';
import { hasPendingWork, initialAgentSession, type AgentGoal } from './agent-session';
import { getAgentRuntime } from './agent-runtime';
import { getChatRuntime } from './chat-runtime';
import { readAttachment } from './attachments';
import {
  applyConnection,
  connectionKeyEvent,
  connectionProfile,
  removeConnection,
  storeConnectionKey,
} from './connections';
import { showConversation } from './notices';
import { serviceFor } from './providers';
import type { ReasoningEffort } from '../../platform/agent';
import {
  asConversation,
  freezeContext,
  newConversation,
  persistConversation,
  instructionsText,
  requestMessages,
  type AISettings,
  type ChatAttachment,
  type ChatMessage,
  type Conversation,
} from './model';
import { PERMISSIONS } from './permissions';

interface Props {
  store: WorkspaceStore;
  backend: ResearchBackend;
  scope: string;
  context: WorkContext;
  onDirtyChange?: (dirty: boolean) => void;
  /** Injected so tests can drive the engine without a desktop backend. */
  agent?: AgentBackend;
  /** Injected so tests can drive key storage without a desktop backend. */
  credentials?: CredentialBackend;
}

/** What a background goal is doing, in the words of its status bar. */
const goalStatus: Record<AgentGoal['status'], string> = {
  active: '后台目标进行中',
  paused: '后台目标已暂停',
  blocked: '后台目标需要你处理',
  usageLimited: '额度用完，后台目标已停',
  budgetLimited: '预算用完，后台目标已停',
  complete: '后台目标已完成',
};
const tokens = (value: number) =>
  value >= 1000 ? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k` : String(value);

export function AssistantPanel({
  store,
  backend,
  scope,
  context,
  onDirtyChange,
  agent = nativeAgent,
  credentials = nativeCredentials,
}: Props) {
  const data = useStore(store, (state) => state.data);
  const rememberedRoot = useStore(codeContext, (state) => state.roots[scope]);
  const rememberedExperiment = useStore(codeContext, (state) => state.experiments[scope]);
  // The code folder remembered from the experiments page may since have been archived or
  // removed; new conversations then use the project folder instead of failing on it.
  const staleCode =
    !!rememberedExperiment &&
    !!data?.experiments &&
    !data.experiments.some(
      (item) => item.id === rememberedExperiment && item.project === scope && !item.archived,
    );
  const selectedCodeRoot = staleCode ? undefined : rememberedRoot;
  const selectedExperimentId = staleCode ? undefined : rememberedExperiment;
  const model = data?.settings.model;
  const defaultSettings: AISettings = {
    endpoint: model?.endpoint ?? 'http://127.0.0.1:11434',
    model: model?.model ?? '',
    provider: model?.provider ?? 'ollama',
    serviceId: model?.serviceId,
    modelCatalog: model?.modelCatalog,
    verification: model?.verification,
  };
  const profiles = data?.settings.modelProfiles ?? [];
  const defaultSelection = {
    profileId: data?.settings.defaultModelProfileId ?? 'legacy',
    settings:
      profiles.find((profile) => profile.id === data?.settings.defaultModelProfileId) ??
      defaultSettings,
  };
  const [settings, setSettings] = useState<AISettings>(defaultSelection.settings);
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
  const [showContext, setShowContext] = useState(false);
  const [officialEndpoint, setOfficialEndpoint] = useState('');
  const [menu, setMenu] = useState<AssistantMenu | null>(null);
  /** The model source the open menu lists; null is the conversation's own. */
  const [browsing, setBrowsing] = useState<string | null>(null);
  const pinnedToBottom = useRef(true);

  const [credential, setCredential] = useState({ slot: '', key: '', stored: false });
  const selectedSlot = credentialSlot(settings.provider, settings.endpoint);
  const officialModel = settings.serviceId === 'capsio';
  // A key belongs to its endpoint even during an asynchronous session switch.
  const apiKey = credential.slot === selectedSlot ? credential.key : '';
  const keyStored = credential.slot === selectedSlot && credential.stored;
  const credentialsReady = officialModel
    ? credential.slot === selectedSlot && !!credential.key
    : credential.slot === selectedSlot ||
      settings.provider === 'ollama' ||
      settings.provider === 'chatgpt';
  // Nothing to answer with yet: no model chosen, or the official one while signed out.
  const needsModel =
    !settings.model.trim() ||
    !settings.endpoint.trim() ||
    (officialModel && credential.slot === selectedSlot && !credential.key);
  // Keys read back once per provider endpoint; a second open of the dialog must
  // not wait on the disk again.
  const keyCache = useRef(new Map<string, string>());
  const keyTicket = useRef(0);
  const savingKey = useRef(false);
  const [localConversation, setConversation] = useState<Conversation>(() => {
    const recent = data?.sessions
      .filter((item) => item.project === scope)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
    const chat = recent ? asConversation(recent) : newConversation(scope);
    return { ...chat, modelSelection: chat.modelSelection ?? structuredClone(defaultSelection) };
  });
  const activeConversationId = useRef(localConversation.id);
  activeConversationId.current = localConversation.id;
  const [unsaved, setUnsaved] = useState(false);
  const savedConversation = data?.sessions.find(
    (item) => item.project === scope && item.id === localConversation.id,
  );
  const chatRuntime = getChatRuntime(store, backend);
  useSyncExternalStore(chatRuntime.subscribe, chatRuntime.getSnapshot);
  const chatTask = chatRuntime.get(scope, localConversation.id);
  const conversation = useMemo(() => {
    if (chatTask?.saveError && !chatTask.questionSaved) return chatTask.seed;
    const chat =
      savedConversation && !unsaved ? asConversation(savedConversation) : localConversation;
    return { ...chat, modelSelection: chat.modelSelection ?? localConversation.modelSelection };
  }, [savedConversation, unsaved, localConversation, chatTask?.saveError, chatTask?.questionSaved]);
  const runtime = getAgentRuntime(store, agent);
  useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const activeTask = runtime.get(scope, conversation.id);
  const goal = activeTask?.state.goal ?? null;
  const chatPending = !!chatTask?.pending;
  const agentState = activeTask?.state ?? initialAgentSession;
  const agentPending = !!activeTask && (activeTask.starting || hasPendingWork(agentState));
  const [newDomain, setNewDomain] = useState<AgentDomain | null>(null);
  const domain =
    conversation.agentDomain ??
    newDomain ??
    (scope === PERSONAL_SCOPE ? 'inbox' : (domainForWorkspace(context.workspace) ?? 'code'));
  const [prompt, updatePrompt] = useState('');
  const [attachments, updateAttachments] = useState<NonNullable<ChatMessage['attachments']>>([]);
  const [selectedSkills, setSelectedSkills] = useState<AgentSkillRef[]>([]);
  const [permissionSaving, setPermissionSaving] = useState(false);
  const savingPermission = useRef(false);
  const skillCache = useRef(new Map<string, Promise<AgentSkillListing>>());
  const [skillListings, setSkillListings] = useState<
    Record<string, { loading: boolean; listing: AgentSkillListing }>
  >({});
  const attachmentValues = useRef(attachments);
  const pendingAttachments = useRef(0);
  function setAttachments(
    value: typeof attachments | ((current: typeof attachments) => typeof attachments),
  ) {
    // Reserve against the latest input, including drops before React renders.
    const next = typeof value === 'function' ? value(attachmentValues.current) : value;
    attachmentValues.current = next;
    updateAttachments(next);
  }
  const [attachmentReads, setAttachmentReads] = useState(0);
  const [preparingContexts, setPreparingContexts] = useState<string[]>([]);
  const preparing = useRef(new Set<string>());
  const preparingContext = preparingContexts.includes(conversation.id);
  const attachmentTicket = useRef(0);
  useEffect(
    () => () => {
      ++attachmentTicket.current;
    },
    [],
  );
  const drafts = useRef(new Map<string, string>());
  const draftChats = useRef(new Map<string, Conversation>());
  const [, refreshDrafts] = useState(0);
  function setPrompt(value: string) {
    drafts.current.set(activeConversationId.current, value);
    updatePrompt(value);
  }
  // Regenerate and edit ask a question again: it and everything after it are replaced.
  const [replacing, setReplacing] = useState<string | null>(null);
  const submitReplacement = useRef(false);
  const submitContinue = useRef(false);
  const reconnected = useRef(new Set<string>());
  function attachImages(files: File[]) {
    if (files.length + attachmentValues.current.length + pendingAttachments.current > 4) {
      setError(t('每条消息最多附带 4 个文件。'));
      return;
    }
    const conversationId = activeConversationId.current;
    const ticket = attachmentTicket.current;
    setError('');
    pendingAttachments.current += files.length;
    setAttachmentReads((count) => count + 1);
    // The agent gets attachments as files and reads all of them itself; quick chat gets their text.
    const read = async (file: File): Promise<ChatAttachment> => {
      if (
        !routesToAgent ||
        !agentProject ||
        !agent.saveAttachment ||
        file.type.startsWith('image/')
      )
        return readAttachment(file);
      const saved = await agent.saveAttachment(agentProject, conversationId, file);
      return {
        name: saved.name,
        mimeType: file.type || 'application/octet-stream',
        data: '',
        path: saved.path,
      };
    };
    void Promise.all(files.map(read))
      .then((next) => {
        if (ticket !== attachmentTicket.current || conversationId !== activeConversationId.current)
          return;
        setAttachments((current) => [...current, ...next]);
      })
      .catch((reason) => {
        if (ticket === attachmentTicket.current && conversationId === activeConversationId.current)
          setError(safeError(reason));
      })
      .finally(() => {
        if (ticket === attachmentTicket.current) {
          pendingAttachments.current -= files.length;
          setAttachmentReads((count) => count - 1);
        }
      });
  }
  function restorePrompt(id: string, text: string) {
    const restored = [text, drafts.current.get(id)].filter(Boolean).join('\n\n');
    drafts.current.set(id, restored);
    if (activeConversationId.current === id) updatePrompt(restored);
    refreshDrafts((revision) => revision + 1);
  }
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [includeContext, setIncludeContext] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const retry = chatTask?.error && !chatTask.saveError && !chatPending ? chatTask.seed : null;
  const busyRef = useRef(false);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  // Inbox chats run the agent too, in the inbox folder.
  const agentProject = context.projectId ?? (scope === PERSONAL_SCOPE ? PERSONAL_SCOPE : undefined);
  // One rule picks the mode and the composer shows it: inside a project with an
  // OpenAI-compatible connection the built-in agent answers; otherwise quick chat.
  const routesToAgent =
    (agent !== nativeAgent || isTauri()) &&
    !!agentProject &&
    canEditProject(
      data?.projects.find((project) => project.id === agentProject),
      'code',
    ) &&
    !!domain &&
    engineSupports(settings.provider);
  const agentConnection: AgentConnection = {
    endpoint: settings.endpoint,
    model: settings.model,
    provider: settings.provider,
    ...(apiKey ? { apiKey } : {}),
  };
  const savedHistory = (data?.sessions ?? []).filter((item) => item.project === scope);
  const history = [
    ...savedHistory,
    ...[...draftChats.current.values()].filter(
      (chat) => !savedHistory.some((saved) => saved.id === chat.id),
    ),
  ];
  const key = `assistant:${scope}`;
  const dirty =
    !!prompt.trim() ||
    !!attachments?.length ||
    !!selectedSkills.length ||
    attachmentReads > 0 ||
    [...drafts.current.values()].some((draft) => !!draft.trim()) ||
    unsaved;
  const conversationActionsDisabled =
    unsaved ||
    busy ||
    settingsBusy ||
    permissionSaving ||
    !!attachments?.length ||
    !!selectedSkills.length ||
    attachmentReads > 0;
  // Left running when the app closed, or holding an active goal the engine should go on with.
  const needsReconnect =
    (conversation.agentStatus === 'running' || conversation.agentGoal?.status === 'active') &&
    !activeTask;
  const permission = conversation.agentPermission ?? 'ask';
  const permissionDisabled =
    busy ||
    settingsBusy ||
    permissionSaving ||
    preparingContext ||
    sandboxBusy ||
    agentPending ||
    chatPending ||
    !!activeTask?.saving ||
    !!activeTask?.saveError ||
    !!chatTask?.saving ||
    !!chatTask?.saveError ||
    unsaved ||
    needsReconnect;
  const skillsAvailable =
    !!agent.skills &&
    !!agentProject &&
    (agent !== nativeAgent || isTauri()) &&
    engineSupports(settings.provider);
  const skillRoot = conversation.agentCwd ?? (domain === 'code' ? selectedCodeRoot : undefined);
  const skillKey = JSON.stringify([scope, conversation.id, domain, skillRoot]);
  const skillListing = skillListings[skillKey];
  const selection = conversation.modelSelection;
  useEffect(() => {
    if (selection) setSettings(selection.settings);
  }, [selection]);
  // Tells the notices which conversation of this project is on screen: a turn that ends in
  // another one of this project still needs its notice.
  useEffect(() => {
    showConversation(scope, conversation.id);
    return () => showConversation(scope, null);
  }, [scope, conversation.id]);
  useEffect(() => {
    store.getState().setDirtySource(key, dirty);
    onDirtyChange?.(dirty);
  }, [store, key, dirty, onDirtyChange]);
  const safeError = useCallback(
    (reason: unknown) => {
      const message = errorMessage(reason);
      return apiKey ? message.split(apiKey).join(t('[已隐藏密钥]')) : message;
    },
    [apiKey],
  );
  const loadSkills = useCallback(
    (refresh = false) => {
      if (!skillsAvailable || !agent.skills) return;
      const previous = skillCache.current.get(skillKey);
      if (previous && !refresh) return;
      setSkillListings((current) => ({
        ...current,
        [skillKey]: { loading: true, listing: { skills: [], errors: [] } },
      }));
      const request = agent.skills({
        projectId: scope,
        domain,
        conversationId: conversation.id,
        workspaceRoot: skillRoot,
      });
      skillCache.current.set(skillKey, request);
      void request
        .then((listing) => {
          if (skillCache.current.get(skillKey) === request)
            setSkillListings((current) => ({
              ...current,
              [skillKey]: { loading: false, listing },
            }));
        })
        .catch((reason) => {
          if (skillCache.current.get(skillKey) === request) {
            setSkillListings((current) => ({
              ...current,
              [skillKey]: { loading: false, listing: { skills: [], errors: [safeError(reason)] } },
            }));
          }
        });
    },
    [skillsAvailable, agent, skillKey, scope, domain, conversation.id, skillRoot, safeError],
  );
  const recallKey = useCallback(
    async (provider: AIProtocol, endpoint: string, serviceId?: string) => {
      const slot = credentialSlot(provider, endpoint);
      if (serviceId === 'capsio') {
        const token = await collaboration.modelToken();
        keyCache.current.set(slot, token);
        return token;
      }
      if (provider === 'chatgpt') return '';
      const remembered = keyCache.current.get(slot);
      if (remembered !== undefined) return remembered;
      if (credentials === nativeCredentials && !isTauri()) return '';
      const stored = (await credentials.load({ provider, endpoint: endpoint.trim() })) ?? '';
      keyCache.current.set(slot, stored);
      return stored;
    },
    [credentials],
  );
  // A saved key has to survive a restart, so fill the field from this machine
  // instead of asking for it again.
  useEffect(() => {
    const ticket = ++keyTicket.current;
    void recallKey(settings.provider, settings.endpoint, settings.serviceId)
      .then((stored) => {
        if (ticket === keyTicket.current)
          setCredential({ slot: selectedSlot, key: stored, stored: !!stored });
      })
      .catch((reason) => {
        if (ticket !== keyTicket.current) return;
        setCredential({ slot: selectedSlot, key: '', stored: false });
        setError(safeError(reason));
      });
    return () => {
      ++keyTicket.current;
    };
  }, [
    recallKey,
    settings.provider,
    settings.endpoint,
    settings.serviceId,
    selectedSlot,
    safeError,
  ]);
  // Settings or another panel saved a different key for an endpoint: read it again instead of
  // keeping the one this panel remembered.
  useEffect(() => {
    const changed = (event: Event) => {
      if (savingKey.current) return;
      const detail = (event as CustomEvent<{ provider: AIProtocol; endpoint: string }>).detail;
      const slot = credentialSlot(detail.provider, detail.endpoint);
      keyCache.current.delete(slot);
      if (slot !== selectedSlot || settings.serviceId === 'capsio') return;
      const ticket = ++keyTicket.current;
      void recallKey(settings.provider, settings.endpoint, settings.serviceId)
        .then((stored) => {
          if (ticket === keyTicket.current) setCredential({ slot, key: stored, stored: !!stored });
        })
        .catch(() => {
          /* The key is read again the next time the connection changes. */
        });
    };
    window.addEventListener(connectionKeyEvent, changed);
    return () => window.removeEventListener(connectionKeyEvent, changed);
  }, [recallKey, selectedSlot, settings.provider, settings.endpoint, settings.serviceId]);
  useEffect(() => {
    void collaboration
      .status()
      .then((current) => setOfficialEndpoint(current.endpoint))
      .catch((reason) => {
        if (isTauri()) setError(safeError(reason));
      });
  }, [safeError]);
  useEffect(() => () => store.getState().setDirtySource(key, false), [store, key]);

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
  function openMenu(kind: AssistantMenu['kind'], trigger: HTMLButtonElement) {
    const r = trigger.getBoundingClientRect();
    const upward = kind === 'models' || kind === 'permissions';
    if (kind === 'models') setBrowsing(null);
    setMenu({
      kind,
      anchor: {
        x: r.left,
        y: upward ? r.top - 6 : r.bottom + 4,
        placement: upward ? 'top' : 'bottom',
        trigger,
      },
    });
  }
  async function choosePermission(value: PermissionMode) {
    if (permissionDisabled || savingPermission.current) return;
    setMenu(null);
    if (value === permission) return;
    const id = conversation.id;
    savingPermission.current = true;
    setPermissionSaving(true);
    setError('');
    try {
      const saved = await store.getState().update((data) => {
        let entry = data.sessions.find((item) => item.id === id && item.project === scope);
        if (!entry) {
          entry = structuredClone(conversation);
          data.sessions.push(entry);
        }
        entry.agentPermission = value;
      });
      if (!saved && activeConversationId.current === id)
        setError(store.getState().error ?? t('权限保存失败，请重试。'));
    } finally {
      savingPermission.current = false;
      setPermissionSaving(false);
    }
  }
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
      const verification = {
        ...result,
        model: connection.model,
        endpoint: connection.endpoint,
        provider: connection.provider,
        checkedAt: new Date().toISOString(),
      };
      const saved = await store.getState().update((workspace) => {
        const model = workspace.settings.model;
        if (matches({ ...model, provider: model.provider ?? 'ollama' }))
          model.verification = verification;
        for (const profile of workspace.settings.modelProfiles ?? [])
          if (matches(profile)) profile.verification = verification;
        for (const entity of workspace.sessions) {
          const chat = entity as Conversation;
          const tasks = store.getState().agentTasks;
          if (tasks[`${chat.project}:${chat.id}`] || tasks[`${chat.project}:${chat.id}:chat`])
            continue;
          if (chat.modelSelection && matches(chat.modelSelection.settings))
            chat.modelSelection.settings.verification = verification;
        }
      });
      if (!saved) throw new Error(store.getState().error ?? t('模型配置保存失败'));
      for (const chat of draftChats.current.values())
        if (chat.modelSelection && matches(chat.modelSelection.settings))
          chat.modelSelection.settings.verification = verification;
      setSettings((current) => (matches(current) ? { ...current, verification } : current));
      setConversation((chat) =>
        chat.modelSelection && matches(chat.modelSelection.settings)
          ? {
              ...chat,
              modelSelection: {
                ...chat.modelSelection,
                settings: { ...chat.modelSelection.settings, verification },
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

  async function saveConversation(value = conversation) {
    const success = await persistConversation(store, value);
    setUnsaved(!success);
    if (!success) setError(store.getState().error || t('对话保存失败，内容仍保留在当前面板。'));
    else setError('');
    return success;
  }

  async function runRequest(value: Conversation, replaceFrom?: string) {
    setError('');
    // What Capsio knows of the user and the project; the chat works the same without it.
    const background = await radar.context(scope).catch(() => '');
    const sent = await chatRuntime.send(
      value,
      {
        endpoint: settings.endpoint,
        provider: settings.provider,
        model: settings.model,
        ...(apiKey ? { apiKey } : {}),
        messages: requestMessages(
          value,
          instructionsText(
            store.getState().data?.settings.assistantInstructions,
            store.getState().data?.projects.find((item) => item.id === scope)?.aiInstructions,
          ),
          background,
        ),
      },
      replaceFrom,
    );
    if (activeConversationId.current === value.id) {
      setUnsaved(!sent && !!chatRuntime.get(scope, value.id)?.saveError);
      if (!sent)
        setError(
          chatRuntime.get(scope, value.id)?.saveError ??
            t('当前输入尚未发送，请在任务结束后重试。'),
        );
    }
  }

  /** Puts the files the last turn changed back as they were. */
  async function undoLastTurn() {
    const run = conversation.agentRun;
    if (!run?.diff || run.undone) return;
    const count = run.files?.length ?? 0;
    if (!(await confirmAction(t('把这一轮 AI 改过的 {count} 个文件恢复原样？', { count })))) return;
    const id = conversation.id;
    try {
      const files = (run.files ?? []).map((file) => file.path);
      const { skipped } = await undoTurn(scope, run.diff, files, conversation.agentCwd);
      setError(skipped.length ? t('以下文件没能撤销：{files}', { files: skipped.join('、') }) : '');
    } catch (reason) {
      setError(safeError(reason));
      return;
    }
    const saved = await store.getState().update((workspace) => {
      const target = workspace.sessions.find((entry) => entry.id === id && entry.project === scope);
      if (target?.agentRun) target.agentRun = { ...target.agentRun, undone: true };
    });
    if (!saved) setError(store.getState().error || t('对话保存失败，内容仍保留在当前面板。'));
    if (activeConversationId.current === id)
      setConversation((current) =>
        current.agentRun
          ? { ...current, agentRun: { ...current.agentRun, undone: true } }
          : current,
      );
  }

  async function renameConversation(id: string) {
    if (conversationActionsDisabled) return;
    const item = history.find((entry) => entry.id === id);
    if (!item) return;
    const value = await requestText(t('重命名对话'), String(item.title || t('历史对话')));
    const title = value?.trim();
    if (!title) return;
    const updatedAt = new Date().toISOString();
    const saved = await store.getState().update((workspace) => {
      const target = workspace.sessions.find((entry) => entry.id === id && entry.project === scope);
      if (target) {
        target.title = title;
        target.updatedAt = updatedAt;
      } else workspace.sessions.push({ ...asConversation(item), title, updatedAt });
    });
    if (!saved) {
      setError(store.getState().error || t('对话重命名失败，请重试。'));
      return;
    }
    const draft = draftChats.current.get(id);
    if (draft) draftChats.current.set(id, { ...draft, title, updatedAt });
    if (activeConversationId.current === id)
      setConversation((current) => ({ ...current, title, updatedAt }));
  }

  async function deleteConversation(id: string) {
    if (conversationActionsDisabled) return;
    const item = history.find((entry) => entry.id === id);
    if (!item) return;
    const targetTask = runtime.get(scope, id);
    const targetChat = chatRuntime.get(scope, id);
    if (targetChat && (targetChat.pending || targetChat.saving || targetChat.saveError)) {
      setError(t('请先中止并等待此会话任务结束。'));
      return;
    }
    if (targetTask && (runtime.pending(targetTask) || targetTask.saveError)) {
      setError(t('请先中止并等待此会话任务结束。'));
      return;
    }
    const name = String(item.title || t('历史对话'));
    // Taken out of the history at once; the record is kept to put back until the offer lapses.
    const kept = structuredClone(item);
    let saved = false;
    try {
      saved = await runtime.deleteConversation(scope, id);
    } catch (reason) {
      setError(safeError(reason));
      return;
    }
    if (!saved) {
      setError(store.getState().error || t('对话删除失败，请重试。'));
      return;
    }
    toastUndo(t('已删除对话“{name}”', { name }), async () => {
      const restored = await store.getState().update((workspace) => {
        if (!workspace.sessions.some((entry) => entry.id === id && entry.project === scope))
          workspace.sessions.push(kept);
      });
      if (!restored) throw new Error(store.getState().error || t('对话恢复失败，请重试。'));
    });
    drafts.current.delete(id);
    chatRuntime.forget(scope, id);
    draftChats.current.delete(id);
    // `conversation` is from before the awaits above; the open one may have changed since.
    if (activeConversationId.current !== id) return;
    const next = { ...newConversation(scope), modelSelection: structuredClone(defaultSelection) };
    activeConversationId.current = next.id;
    setConversation(next);
    setPrompt('');
    setError('');
  }

  /** Run the prompt through the built-in engine instead of a single request. */
  async function sendToAgent() {
    const text = prompt.trim();
    if (!agentProject) {
      setError(t('个人收集箱没有可操作的目录，请先进入一个项目。'));
      return;
    }
    if (!domain) {
      setError(t('当前页面没有可操作的目录，请进入文献库或项目文件后再让 Agent 执行。'));
      return;
    }
    if (!engineSupports(settings.provider)) {
      setError(t('内置 Agent 引擎使用 OpenAI Responses 协议，暂不支持该服务商的原始协议。'));
      return;
    }
    if (!settings.model.trim() || !settings.endpoint.trim()) {
      openSettings();
      return;
    }
    setError('');
    const sendingId = conversation.id;
    const boundRoot = conversation.agentCwd ?? (domain === 'code' ? selectedCodeRoot : undefined);
    if (domain === 'code') {
      const drafts = [...getFileRuntime(backend).sessions.values()].filter(
        (session) =>
          session.projectId === scope &&
          (session.workspaceRoot ?? '') === (boundRoot ?? '') &&
          session.getSnapshot().dirty,
      );
      if (drafts.length) {
        busyRef.current = true;
        setBusy(true);
        try {
          if (
            !(await confirmAction(
              t('运行前保存此项目的 {count} 个未保存文件？保存失败时不会启动。', {
                count: drafts.length,
              }),
            ))
          )
            return;
          for (const session of drafts)
            if (!(await session.save())) {
              setError(t('文件保存失败，请处理冲突后再运行。'));
              return;
            }
        } catch (reason) {
          setError(safeError(reason));
          return;
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }
    }
    if (activeConversationId.current !== sendingId) return;
    const submittedAttachments = attachments ?? [];
    const submittedSkills = selectedSkills;
    const snapshot = await captureContext(boundRoot);
    if (activeConversationId.current !== sendingId) return;
    const cleared = drafts.current.get(sendingId)?.trim() === text;
    if (cleared) setPrompt('');
    pinnedToBottom.current = true;
    const root = snapshot?.workspaceRoot ?? boundRoot;
    const seed = {
      ...conversation,
      ...(root ? { agentCwd: root } : {}),
      ...(domain === 'code'
        ? { experimentId: conversation.experimentId ?? selectedExperimentId }
        : {}),
    };
    const sent = await runtime.send(
      seed,
      domain,
      agentConnection,
      text,
      snapshot,
      submittedAttachments,
      submittedSkills,
      turnPlace(),
      replacing ?? undefined,
    );
    if (sent !== false && activeConversationId.current === sendingId) setReplacing(null);
    if (sent === false) {
      if (cleared) restorePrompt(sendingId, text);
      if (activeConversationId.current === sendingId) {
        setError(store.getState().error ?? t('当前输入尚未发送，请在任务结束后重试。'));
      }
    } else if (activeConversationId.current === sendingId) {
      setAttachments((current) => current?.filter((item) => !submittedAttachments.includes(item)));
      setSelectedSkills((current) => current.filter((item) => !submittedSkills.includes(item)));
    }
  }

  /** The page this message is sent from; the turn works in that page's folder. */
  function turnPlace(): TurnPlace | undefined {
    if (scope === PERSONAL_SCOPE || context.projectId !== scope || context.workspace === 'projects')
      return undefined;
    const experiments = experimentsFor(data, scope).filter((item) => !item.archived);
    const chosen = context.experimentId ?? selectedExperimentId;
    const experiment = experiments.find((item) => item.id === chosen) ?? experiments[0];
    const manuscript =
      context.workspace === 'writing'
        ? currentManuscript(data?.projects.find((item) => item.id === scope))
        : null;
    const path = !includeContext
      ? undefined
      : context.workspace === 'literature'
        ? context.paperPath
        : context.path;
    return {
      page: context.workspace,
      ...(experiment ? { experimentId: experiment.id } : {}),
      ...(manuscript ? { manuscriptId: manuscript.id } : {}),
      ...(path ? { path } : {}),
    };
  }

  async function captureContext(boundRoot?: string) {
    if (!includeContext) return undefined;
    const matches = context.browser
      ? context.projectId === scope
      : (!context.experimentId ||
          !conversation.experimentId ||
          context.experimentId === conversation.experimentId) &&
        (!context.workspaceRoot || !boundRoot || context.workspaceRoot === boundRoot) &&
        (!domainForWorkspace(context.workspace) ||
          domainForWorkspace(context.workspace) === domain ||
          // Code chats can read papers too, so the open paper stays in their context.
          (domain === 'code' && context.workspace === 'literature'));
    if (!matches && !context.browser && context.projectId === scope) {
      // A page outside this chat's folder is still described; the turn works in its folder
      // (see turnPlace) and the agent reads the files itself.
      const page = { ...context };
      delete page.workspaceRoot;
      delete page.experimentId;
      return freezeContext(page);
    }
    const visible = matches ? freezeContext(context) : undefined;
    if (!agent.context || !agentProject || (agent === nativeAgent && !isTauri())) return visible;
    const discovered = await agent.context({
      projectId: scope,
      domain,
      conversationId: conversation.id,
      workspaceRoot: boundRoot,
      ...(visible ? { path: visible.path, resourceId: visible.resourceId } : {}),
    });
    return {
      ...(visible ??
        freezeContext({
          workspace:
            domain === 'code' ? 'experiments' : domain === 'inbox' ? 'projects' : 'literature',
          title: t('当前会话工作区'),
          projectId: scope,
        })),
      workspaceRoot: discovered.root,
      materials: discovered.materials,
      warnings: discovered.warnings,
    };
  }

  async function send() {
    const sendingId = conversation.id;
    if (preparing.current.has(sendingId)) return;
    preparing.current.add(sendingId);
    setPreparingContexts([...preparing.current]);
    try {
      await submitMessage();
    } catch (reason) {
      if (activeConversationId.current === sendingId) setError(safeError(reason));
    } finally {
      preparing.current.delete(sendingId);
      setPreparingContexts([...preparing.current]);
    }
  }

  async function submitMessage() {
    if (
      (!prompt.trim() && !attachments?.length) ||
      busyRef.current ||
      settingsBusy ||
      savingPermission.current ||
      attachmentReads > 0 ||
      !credentialsReady ||
      agentPending ||
      chatPending ||
      chatTask?.saving ||
      chatTask?.saveError ||
      activeTask?.saving ||
      activeTask?.saveError ||
      needsReconnect
    )
      return;
    // The question (only the user's words) tells the recommendations what they care about.
    void radar.note(scope, prompt).catch(() => {});
    // The global assistant automatically uses the local harness whenever the
    // current page has a project root and the configured provider speaks an
    // OpenAI-shaped protocol. Users should describe the outcome; they should
    // not have to choose a transport mode before every request.
    // Conversations that began in the translation popup also move to the agent once
    // they continue inside a project, so they can read whole papers.
    if (routesToAgent) {
      await sendToAgent();
      return;
    }
    if (unsaved) return;
    if (selectedSkills.length) {
      setError(t('技能需要内置 Agent 执行，当前连接仅支持聊天。请更换连接或移除技能。'));
      return;
    }
    if (verification && !verification.chat) {
      setError(t('此连接未通过聊天验证，请进入项目使用 Agent 或更换模型。'));
      return;
    }
    // A ChatGPT sign-in only works through the agent; without this the settings just reopened.
    if (settings.provider === 'chatgpt') {
      setError(t('ChatGPT 账号只能通过 Agent 使用：请在可以编辑的项目里提问，或换一个模型。'));
      return;
    }
    if (
      !settings.model.trim() ||
      !settings.endpoint.trim() ||
      (settings.provider !== 'ollama' && !apiKey)
    ) {
      openSettings();
      return;
    }
    const sendingId = conversation.id;
    const submittedAttachments = attachments ?? [];
    const snapshot = await captureContext(
      conversation.agentCwd ?? (domain === 'code' ? selectedCodeRoot : undefined),
    );
    if (activeConversationId.current !== sendingId) return;
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      text: prompt.trim(),
      createdAt: new Date().toISOString(),
      ...(snapshot ? { context: snapshot } : {}),
      ...(attachments?.length ? { attachments: structuredClone(attachments) } : {}),
    };
    pinnedToBottom.current = true;
    const next: Conversation = {
      ...conversation,
      ...(snapshot?.workspaceRoot ? { agentCwd: snapshot.workspaceRoot, agentDomain: domain } : {}),
      title: conversation.messages.length
        ? conversation.title
        : prompt.trim().slice(0, 36) || submittedAttachments[0]?.name || t('新对话'),
      messages: [
        ...(replacing && conversation.messages.some((item) => item.id === replacing)
          ? conversation.messages.slice(
              0,
              conversation.messages.findIndex((item) => item.id === replacing),
            )
          : conversation.messages),
        message,
      ],
      context: [...conversation.context, ...(snapshot ? [snapshot] : [])],
      updatedAt: new Date().toISOString(),
    };
    setConversation(next);
    if (drafts.current.get(sendingId)?.trim() === message.text) setPrompt('');
    setAttachments((current) => current?.filter((item) => !submittedAttachments.includes(item)));
    setReplacing(null);
    await runRequest(next, replacing ?? undefined);
  }
  // Regenerate: the question is back in the composer; send it once React has it. A
  // question with neither text nor files stays in the composer as an edit instead of sending later.
  useEffect(() => {
    if (!submitReplacement.current || !replacing) return;
    submitReplacement.current = false;
    if (prompt.trim() || attachments?.length) void send();
    else composerRef.current?.focus();
  }, [prompt, replacing]);
  // "继续" after an interrupted turn, the same way: the word goes in, then it is sent.
  useEffect(() => {
    if (!submitContinue.current || prompt !== t('继续')) return;
    submitContinue.current = false;
    void send();
  }, [prompt]);
  /** A question asked again comes back with the files and skills it was sent with. */
  function restoreInputs(message: ChatMessage) {
    setAttachments(message.attachments ? structuredClone(message.attachments) : []);
    setSelectedSkills(message.skills ? structuredClone(message.skills) : []);
  }
  function continueTurn() {
    if (prompt === t('继续')) {
      void send();
      return;
    }
    submitContinue.current = true;
    setPrompt(t('继续'));
  }
  // A turn left running when the app closed is read back once, without sending anything, so
  // the conversation is usable again at once instead of waiting for "恢复连接".
  // `settings` follows the conversation's model a render later, so wait until it does: the
  // connection and key above are those of the conversation that was open before.
  const settingsCurrent =
    !selection ||
    (settings.provider === selection.settings.provider &&
      settings.endpoint === selection.settings.endpoint &&
      settings.model === selection.settings.model &&
      settings.serviceId === selection.settings.serviceId);
  useEffect(() => {
    if (
      !needsReconnect ||
      !credentialsReady ||
      !settingsCurrent ||
      reconnected.current.has(conversation.id)
    )
      return;
    reconnected.current.add(conversation.id);
    void runtime.resume(conversation, agentConnection);
  }, [needsReconnect, credentialsReady, settingsCurrent, conversation.id]);

  function selectConversation(
    id: string,
    currentPrompt = prompt,
    binding?: Pick<Conversation, 'agentDomain' | 'agentCwd' | 'modelSelection'>,
  ) {
    if (conversationActionsDisabled) return;
    pinnedToBottom.current = true;
    setReplacing(null);
    const existing = store
      .getState()
      .data?.sessions.find((item) => item.id === id && item.project === scope);
    drafts.current.set(conversation.id, currentPrompt);
    draftChats.current.set(conversation.id, conversation);
    const next = existing
      ? asConversation(existing)
      : (draftChats.current.get(id) ?? {
          ...newConversation(scope),
          modelSelection: structuredClone(defaultSelection),
          ...binding,
        });
    next.modelSelection ??= structuredClone(defaultSelection);
    activeConversationId.current = next.id;
    setConversation(next);
    setPrompt(drafts.current.get(next.id) ?? '');
    setAttachments([]);
    setSelectedSkills([]);
    setNewDomain(null);
    setError('');
  }

  useEffect(() => {
    const open = (event: Event) => {
      const detail = (
        event as CustomEvent<{ scope: string; id: string; draft: string; accept(): void }>
      ).detail;
      if (detail.scope !== scope || conversationActionsDisabled) return;
      const target = store
        .getState()
        .data?.sessions.find((chat) => chat.id === detail.id && chat.project === scope);
      if (!target) return;
      selectConversation(detail.id);
      setSettings(asConversation(target).modelSelection?.settings ?? defaultSelection.settings);
      if (detail.draft)
        setPrompt([drafts.current.get(detail.id), detail.draft].filter(Boolean).join('\n\n'));
      detail.accept();
      requestAnimationFrame(() => composerRef.current?.focus());
    };
    window.addEventListener('capsio-assistant-open-session', open);
    return () => window.removeEventListener('capsio-assistant-open-session', open);
  });
  // "Ask AI" on a passage: the question starts with it, ready to finish and send.
  useEffect(() => {
    const ask = (event: Event) => {
      const detail = (event as CustomEvent<{ scope: string; draft: string }>).detail;
      if (detail?.scope !== scope) return;
      const current = drafts.current.get(activeConversationId.current)?.trim();
      setPrompt([current, detail.draft].filter(Boolean).join('\n\n'));
      requestAnimationFrame(() => composerRef.current?.focus());
    };
    window.addEventListener('capsio-assistant-ask', ask);
    return () => window.removeEventListener('capsio-assistant-ask', ask);
  });

  async function setupWindowsSandbox() {
    if (!agentProject || !domain || !agent.setupSandbox) return;
    setSandboxBusy(true);
    setError('');
    try {
      const result = await agent.setupSandbox(agentProject, domain, agentConnection);
      // A setup request may start an elevated helper. Reopen the Codex thread
      // after the user completes that flow so it picks up the new sandbox.
      if (activeTask && !runtime.pending(activeTask)) await runtime.remove(scope, conversation.id);
      if (result.status === 'setupCompleted') {
        setError(t('Windows 沙箱配置已完成，请再次发送任务。'));
      } else if (result.started) {
        setError(t('Windows 沙箱配置未完成，请检查系统权限后重试。'));
      } else {
        setError(t('Windows 沙箱配置没有启动，请重试或查看系统权限设置。'));
      }
    } catch (reason) {
      setError(safeError(reason));
    } finally {
      setSandboxBusy(false);
    }
  }

  async function decideApproval(approval: ApprovalRequest, decision: ApprovalDecision) {
    if (approval.method === 'capsio/git/requestApproval' && decision === 'accept') {
      const params = approval.params as {
        cwd?: string;
        request?: { kind?: string; target?: string };
      };
      const target =
        params.request?.kind === 'worktree-remove' ? params.request.target : params.cwd;
      const drafts = [...getFileRuntime(backend).sessions.values()].filter(
        (file) =>
          file.projectId === scope && (!file.workspaceRoot || file.workspaceRoot === target),
      );
      if (
        drafts.some(
          (file) =>
            file.getSnapshot().dirty || ['loading', 'saving'].includes(file.getSnapshot().phase),
        )
      ) {
        setError(t('此目录有未保存或正在读写的文件，请先保存后再批准 Git 操作。'));
        return;
      }
    }
    await activeTask?.session.decide(approval, decision);
    if (approval.method === 'capsio/git/requestApproval')
      await reloadDirectorySessions(backend, scope, agentState.cwd ?? undefined);
  }

  async function interruptAgent() {
    if (chatTask?.pending) {
      await chatRuntime.cancel(chatTask);
      return;
    }
    const session = activeTask?.session;
    if (!session) return;
    setError('');
    if (!(await session.interrupt())) setError(session.state.error ?? t('中止任务失败，请重试。'));
  }
  async function steerAgent() {
    const text = prompt.trim();
    if (!activeTask || !text || activeTask.steering) return;
    const id = conversation.id;
    setPrompt('');
    if (!(await runtime.steer(activeTask, text))) {
      restorePrompt(id, text);
      if (activeConversationId.current === id) {
        setError(activeTask.session.state.error ?? t('补充指令未发送，请重试。'));
      }
    }
  }
  function runCommand(command: ComposerCommand) {
    if (command === 'context') setShowContext(true);
    else if (command === 'new') selectConversation('', '');
    else if (command === 'stop') void interruptAgent();
  }

  useEffect(() => {
    const onNewConversation = () => {
      if (!document.querySelector('.sf-dock-session:not([hidden]) .sf-assistant-panel')) return;
      if (!conversationActionsDisabled) selectConversation('', '');
    };
    window.addEventListener('capsio-new-conversation', onNewConversation);
    return () => window.removeEventListener('capsio-new-conversation', onNewConversation);
  }, [conversationActionsDisabled, selectConversation]);

  // Points a turn on the official models used: the balance before and after it.
  // Turns running at the same time in other conversations are counted together.
  const pending = agentPending || chatPending;
  const [turnPoints, setTurnPoints] = useState<{
    before: number | null;
    spent?: number;
    left?: number;
  }>({
    before: null,
  });
  const wasPending = useRef(false);
  useEffect(() => {
    if (!officialModel || !isTauri() || pending === wasPending.current) return;
    wasPending.current = pending;
    let alive = true;
    void collaboration
      .billing()
      .then(({ balance }) => {
        if (!alive) return;
        setTurnPoints((current) =>
          pending
            ? { before: balance }
            : current.before === null
              ? { before: null, left: balance }
              : { before: null, spent: Math.max(0, current.before - balance), left: balance },
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pending, officialModel]);
  const shownError =
    chatTask?.saveError ||
    chatTask?.error ||
    activeTask?.saveError ||
    error ||
    agentState.error ||
    conversation.agentRun?.error;
  const officialProblem = officialModel ? officialModelProblem(shownError) : null;
  async function reconnectOfficial() {
    try {
      const token = await collaboration.modelToken(true);
      keyCache.current.set(selectedSlot, token);
      setCredential({ slot: selectedSlot, key: token, stored: true });
      chatRuntime.forget(scope, conversation.id);
      setError('');
    } catch (reason) {
      setError(safeError(reason));
    }
  }

  return (
    <Panel
      className="sf-assistant-panel sf-project-assistant"
      role="region"
      aria-label={t('AI 助手内容')}
    >
      <AssistantConversations
        scope={scope}
        conversation={conversation}
        history={history}
        runtime={runtime}
        chatRuntime={chatRuntime}
        disabled={conversationActionsDisabled}
        menu={menu}
        onOpenMenu={openMenu}
        onCloseMenu={() => setMenu(null)}
        onSelect={selectConversation}
        onRename={renameConversation}
        onDelete={deleteConversation}
      />
      <Menu
        anchor={menu && menu.kind !== 'sessions' ? menu.anchor : null}
        label={
          menu?.kind === 'models'
            ? t('选择模型')
            : menu?.kind === 'permissions'
              ? t('执行权限')
              : t('对话选项')
        }
        onClose={() => setMenu(null)}
      >
        {menu?.kind === 'permissions' ? (
          <>
            <div className="sf-ai-permission-note">{t('只影响这个对话，从下一个任务起生效。')}</div>
            {PERMISSIONS.map((item) => (
              <Button
                key={item.id}
                role="menuitemradio"
                aria-checked={permission === item.id}
                variant="ghost"
                disabled={permissionDisabled}
                className="sf-ai-permission-option"
                data-permission={item.id}
                onClick={() => void choosePermission(item.id)}
              >
                <strong>{t(item.name)}</strong>
                <span>{t(item.detail)}</span>
              </Button>
            ))}
          </>
        ) : menu?.kind === 'models' ? (
          <>
            {verification ? (
              <div className="sf-ai-model-verification" role="status">
                {verification.agent ? t('Agent 工具验证通过') : t('Agent 连接验证未通过')}
              </div>
            ) : null}
            {/* Choosing a source only changes the list below; the menu stays open. */}
            {sources.length > 1 ? (
              <div className="sf-ai-model-sources" role="radiogroup" aria-label={t('模型来源')}>
                {sources.map((source) => (
                  <button
                    key={source.id}
                    type="button"
                    role="radio"
                    aria-checked={source.id === listed.id}
                    className="sf-ai-model-source"
                    onClick={() => setBrowsing(source.id)}
                  >
                    {source.label}
                  </button>
                ))}
              </div>
            ) : null}
            {listed.models.map((name) => (
              <Button
                key={name}
                role="menuitemradio"
                aria-checked={listed.id === currentSource && name === settings.model}
                variant="ghost"
                disabled={settingsBusy || busy}
                onClick={() => {
                  setMenu(null);
                  void chooseModel(listed.id, {
                    ...listed.settings,
                    model: name,
                    verification:
                      listed.settings.verification?.model === name
                        ? listed.settings.verification
                        : undefined,
                  });
                }}
              >
                <span className="sf-ai-model-option">{name}</span>
              </Button>
            ))}
            {routesToAgent ? (
              <div className="sf-ai-model-effort" role="radiogroup" aria-label={t('思考深度')}>
                <span>{t('思考深度')}</span>
                {([undefined, 'low', 'medium', 'high'] as const).map((value) => (
                  <button
                    key={value ?? 'auto'}
                    type="button"
                    role="radio"
                    aria-checked={effort === value}
                    disabled={settingsBusy || busy}
                    onClick={() => void chooseEffort(value)}
                  >
                    {value ? { low: t('低'), medium: t('中'), high: t('高') }[value] : t('自动')}
                  </button>
                ))}
              </div>
            ) : null}
            <Button role="menuitem" variant="ghost" onClick={openSettings}>
              <Settings2 size={14} />
              {t('配置其他模型')}
            </Button>
          </>
        ) : (
          <>
            {agentProject && agentProject !== PERSONAL_SCOPE
              ? (['literature', 'code'] as const).map((option) => (
                  <Button
                    key={option}
                    role="menuitemradio"
                    aria-checked={domain === option}
                    variant="ghost"
                    disabled={!!conversation.agentDomain || agentPending}
                    onClick={() => {
                      setNewDomain(option);
                      setMenu(null);
                    }}
                  >
                    {option === 'literature' ? t('文献任务') : t('实验代码任务')}
                  </Button>
                ))
              : null}
            <Button
              role="menuitem"
              variant="ghost"
              onClick={() => {
                setMenu(null);
                setShowContext(true);
              }}
            >
              <Paperclip size={14} />
              {t('查看当前材料')}
            </Button>
            <Button role="menuitem" variant="ghost" onClick={openSettings}>
              <Settings2 size={14} />
              {t('模型设置')}
            </Button>
          </>
        )}
      </Menu>
      {showContext && (
        <Modal
          title={t('当前材料')}
          className="sf-ai-context-dialog"
          onClose={() => setShowContext(false)}
        >
          <ContextPanel
            context={context}
            projectName={data?.projects.find((project) => project.id === scope)?.name}
            includeContext={includeContext}
            lastContext={
              [...conversation.messages].reverse().find((message) => message.context)?.context
            }
            onIncludeContextChange={setIncludeContext}
            actionDisabledReason={
              busy || unsaved || retry
                ? t('等待当前请求或保存完成')
                : prompt.length > 0
                  ? t('先发送或清空当前草稿')
                  : undefined
            }
            onAction={(value) => {
              if (prompt.length || busy || unsaved || retry) return;
              setShowContext(false);
              setPrompt(value);
              requestAnimationFrame(() => composerRef.current?.focus());
            }}
          />
        </Modal>
      )}
      {showSettings && (
        <ModelSettingsDialog
          backend={backend}
          loadKey={(value) => recallKey(value.provider, value.endpoint, value.serviceId)}
          value={settingsDraft}
          profiles={profiles}
          profileId={editingProfileId}
          profileName={profileName}
          onNameChange={setProfileName}
          onProfileChange={async (profile) => {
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
          }}
          onDeleteProfile={deleteProfile}
          apiKey={draftKey}
          keyStored={keyStored}
          error={settingsError}
          saving={settingsBusy}
          requestBusy={busy || agentPending || chatPending}
          onChange={(value) => {
            setSettingsDraft(value);
            setSettingsError('');
          }}
          onKeyChange={(value) => {
            profileRecall.current++;
            setDraftKey(value);
          }}
          onSave={saveSettings}
          onClose={() => {
            ++profileRecall.current;
            setShowSettings(false);
          }}
          officialEndpoint={officialEndpoint}
        />
      )}
      <AssistantTranscript
        scope={scope}
        conversation={conversation}
        onRegenerate={(message) => {
          setReplacing(message.id);
          setPrompt(message.text);
          restoreInputs(message);
          submitReplacement.current = true;
        }}
        onEdit={(message) => {
          setReplacing(message.id);
          setPrompt(message.text);
          restoreInputs(message);
          composerRef.current?.focus();
        }}
        onUndo={undoLastTurn}
        activeTask={activeTask}
        chatTask={chatTask}
        agentPending={agentPending}
        busy={busy}
        sandboxBusy={sandboxBusy}
        pinnedToBottom={pinnedToBottom}
        onSetupSandbox={agent.setupSandbox ? () => void setupWindowsSandbox() : undefined}
        onDecide={decideApproval}
        empty={
          needsModel ? (
            <div className="sf-ai-start">
              <span>{t('选一个模型就能开始。')}</span>
              <Button variant="primary" size="sm" onClick={() => void startWithAccount()}>
                {t('用 Capsio 账号开始')}
              </Button>
              <Button variant="ghost" size="sm" onClick={openSettings}>
                {t('用自己的模型')}
              </Button>
            </div>
          ) : (
            <div className="sf-ai-start">
              <span>{t('提问，或描述要完成的任务')}</span>
              <div className="sf-ai-starters">
                {startersFor(context, scope === PERSONAL_SCOPE).map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="sf-ai-starter"
                    onClick={() => {
                      setPrompt(text);
                      composerRef.current?.focus();
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>
          )
        }
      />
      {needsReconnect ? (
        <div className="sf-agent-sandbox-notice" role="status">
          <span>{t('上次任务没有正常结束。恢复后读取已有结果，不会重发。')}</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void runtime.resume(conversation, agentConnection)}
          >
            {t('恢复连接')}
          </Button>
        </div>
      ) : null}
      {goal ? (
        <div className="sf-agent-goal" role="status" data-status={goal.status}>
          <span className="sf-agent-goal-dot" aria-hidden="true" />
          <span className="sf-agent-goal-text">
            <strong>{t(goalStatus[goal.status])}</strong>
            <span title={goal.objective}>{goal.objective}</span>
          </span>
          <span className="sf-agent-goal-meta">
            {t('已用 {tokens} token · {minutes} 分钟', {
              tokens:
                goal.tokenBudget !== null
                  ? `${tokens(goal.tokensUsed)} / ${tokens(goal.tokenBudget)}`
                  : tokens(goal.tokensUsed),
              minutes: Math.max(1, Math.round(goal.timeUsedSeconds / 60)),
            })}
          </span>
          {goal.status === 'active' ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void activeTask?.session.goal('set', { status: 'paused' })}
            >
              {t('暂停')}
            </Button>
          ) : goal.status === 'paused' ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void activeTask?.session.goal('set', { status: 'active' })}
            >
              {t('继续')}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={() => void activeTask?.session.goal('clear')}>
            {goal.status === 'active' || goal.status === 'paused' ? t('结束') : t('关闭')}
          </Button>
        </div>
      ) : null}
      {conversation.agentStatus === 'interrupted' && !agentPending && !needsReconnect ? (
        <div className="sf-agent-sandbox-notice" role="status">
          <span>{t('任务已中止。')}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={!!prompt.trim() && prompt !== t('继续')}
            onClick={continueTurn}
          >
            {t('继续')}
          </Button>
        </div>
      ) : null}
      {conversation.chatRun?.status === 'running' && !chatTask ? (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('上次回答连接已断开，可以继续提问。')}
        </div>
      ) : null}
      {activeTask?.session.handle?.browserTools === false ? (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('这个旧对话不能用浏览器，新建对话后可以。')}
        </div>
      ) : null}
      {activeTask?.session.handle?.paperTools === false &&
      (domain === 'literature' || context.workspace === 'literature') ? (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('这个旧对话不能读论文，新建对话后可以读全文。')}
          <Button
            variant="ghost"
            size="sm"
            disabled={conversationActionsDisabled}
            onClick={() =>
              selectConversation('', prompt, {
                agentDomain: 'literature',
                // A code chat's directory is not a literature folder; let the new chat bind its own.
                ...(domain === 'literature'
                  ? { agentCwd: conversation.agentCwd ?? activeTask.session.handle?.cwd }
                  : {}),
                modelSelection: conversation.modelSelection,
              })
            }
          >
            {t('新建会话')}
          </Button>
        </div>
      ) : null}
      {agentProject && verification && !verification.agent ? (
        <div className="sf-agent-sandbox-notice sf-agent-verification-notice" role="status">
          <span>
            {engineSupports(settings.provider)
              ? t('Agent 验证未通过，发送时仍会尝试 Agent。')
              : t('这个连接不支持 Agent，请换用 OpenAI 兼容的连接。')}
            {verification.agentError && <small>{translateError(verification.agentError)}</small>}
          </span>
          {backend.verifyModel && (
            <Button
              variant="ghost"
              size="sm"
              disabled={settingsBusy || !credentialsReady || agentPending || chatPending}
              onClick={() => void reverifyConnection()}
            >
              {settingsBusy ? t('正在验证…') : t('重新验证')}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={openSettings}>
            {t('模型设置')}
          </Button>
        </div>
      ) : null}
      {!canEditProject(
        data?.projects.find((p) => p.id === scope),
        'code',
      ) && (
        <div className="sf-agent-sandbox-notice" role="status">
          {t('当前项目角色仅允许问答，不能使用 Agent 修改文件或执行命令。')}
        </div>
      )}
      {activeTask?.saving ? (
        <div className="sf-ai-task-status" role="status">
          {t('正在保存结果…')}
        </div>
      ) : null}
      {preparingContext && !agentPending && !chatPending ? (
        <div className="sf-ai-task-status" role="status">
          {t('正在准备材料…')}
        </div>
      ) : null}
      {officialModel && !pending && turnPoints.left !== undefined && !officialProblem ? (
        <div className="sf-official-usage" role="status">
          {turnPoints.spent !== undefined
            ? t('本轮 {spent} 点 · 剩余 {left} 点', {
                spent: turnPoints.spent.toLocaleString('en-US'),
                left: turnPoints.left.toLocaleString('en-US'),
              })
            : t('官方模型剩余 {left} 点', { left: turnPoints.left.toLocaleString('en-US') })}
        </div>
      ) : null}
      {error ||
      chatTask?.error ||
      chatTask?.saveError ||
      agentState.error ||
      activeTask?.saveError ||
      (!activeTask && conversation.agentRun?.error) ? (
        <div className="sf-aux-error" role="alert">
          {officialProblem ? (
            <OfficialModelNotice
              problem={officialProblem}
              onChooseModel={openSettings}
              onReconnect={() => void reconnectOfficial()}
            />
          ) : (
            translateError(shownError)
          )}
          <div>
            {chatTask?.saveError ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={async () => {
                  if (await chatRuntime.retrySave(chatTask)) setUnsaved(false);
                }}
              >
                {t('重试保存对话')}
              </Button>
            ) : null}
            {activeTask?.saveError ? (
              <Button variant="ghost" size="sm" onClick={() => void runtime.retrySave(activeTask)}>
                {t('重试保存对话')}
              </Button>
            ) : null}
            {retry ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void runRequest(retry)}
              >
                {t('重试本次请求')}
              </Button>
            ) : null}
            {unsaved && !retry ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void saveConversation()}
              >
                {t('重试保存对话')}
              </Button>
            ) : null}
            {retry && !unsaved ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => {
                  chatRuntime.forget(scope, conversation.id);
                  setError('');
                }}
              >
                {t('保留对话，继续提问')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {replacing && !submitReplacement.current ? (
        <div className="sf-ai-replacing" role="status">
          <span>{t('正在修改这条问题，发送后会替换它和之后的回答。')}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setReplacing(null);
              setPrompt('');
              setAttachments([]);
              setSelectedSkills([]);
            }}
          >
            {t('取消')}
          </Button>
        </div>
      ) : null}
      <AssistantComposer
        inputRef={composerRef}
        prompt={prompt}
        disabled={
          settingsBusy ||
          permissionSaving ||
          (preparingContext && !agentPending && !chatPending) ||
          attachmentReads > 0 ||
          !credentialsReady ||
          unsaved ||
          !!chatTask?.saving ||
          !!chatTask?.saveError ||
          !!activeTask?.saving ||
          !!activeTask?.saveError ||
          !!activeTask?.steering ||
          needsReconnect
        }
        isBusy={busy || agentPending || chatPending}
        canInterrupt={
          (agentPending && !!agentState.turnId && agentState.phase !== 'stopping') ||
          (chatPending && !!backend.streamAI && !chatTask.stopping)
        }
        canSteer={
          !!agent.steer && !!agentState.turnId && ['running', 'waiting'].includes(agentState.phase)
        }
        onSteer={() => void steerAgent()}
        model={settings.model}
        source={
          sources.length > 1
            ? sources.find((source) => source.id === currentSource)?.label
            : undefined
        }
        endpoint={settings.endpoint}
        onPromptChange={setPrompt}
        attachments={attachments ?? []}
        onAttach={attachImages}
        onRemoveAttachment={(index) =>
          setAttachments((current) => (current ?? []).filter((_, item) => item !== index))
        }
        onSend={() => void send()}
        onInterrupt={() => void interruptAgent()}
        modelMenuOpen={menu?.kind === 'models'}
        onModelMenu={(event) => openMenu('models', event.currentTarget)}
        mode={routesToAgent ? 'agent' : 'chat'}
        permission={permission}
        permissionDisabled={permissionDisabled}
        permissionMenuOpen={menu?.kind === 'permissions'}
        onPermissionMenu={(trigger) => openMenu('permissions', trigger)}
        onCommand={runCommand}
        canNewConversation={!conversationActionsDisabled}
        skillsAvailable={skillsAvailable}
        skills={skillListing?.listing.skills ?? []}
        skillsLoading={skillListing?.loading ?? false}
        skillsErrors={skillListing?.listing.errors ?? []}
        onSkillsOpen={loadSkills}
        onSkillsRefresh={() => loadSkills(true)}
        selectedSkills={selectedSkills}
        shortcuts={data?.settings.shortcuts}
        onSelectSkill={(skill) =>
          setSelectedSkills((current) =>
            current.length < 4 && !current.some((item) => item.path === skill.path)
              ? [...current, skill]
              : current,
          )
        }
        onRemoveSkill={(index) =>
          setSelectedSkills((current) => current.filter((_, item) => item !== index))
        }
      />
    </Panel>
  );
}
