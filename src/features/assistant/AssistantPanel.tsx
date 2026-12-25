import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import { ContextPanel } from '../../components/ai/ContextPanel';
import { Panel } from '../../components/layout/Panel';
import { Modal } from '../../components/Modal';
import { Menu } from '../../components/primitives/Menu';
import { t } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import {
  domainForWorkspace,
  engineSupports,
  nativeAgent,
  type AgentBackend,
  type AgentConnection,
  type AgentDomain,
} from '../../platform/agent';
import { canEditProject, officialModelProblem } from '../../platform/collaboration';
import { nativeCredentials, type CredentialBackend } from '../../platform/credentials';
import { emit, on, type AppEvents } from '../../platform/events';
import { isTauri } from '../../platform/native';
import type { ResearchBackend } from '../../platform/research';
import { codeContext } from '../../stores/code-context';
import { useWorkspaceStore } from '../../stores/context';
import { PERSONAL_SCOPE } from '../../stores/notes';
import { ModelSettingsDialog } from '../models';
import { getAgentRuntime } from './agent-runtime';
import { hasPendingWork, initialAgentSession } from './agent-session';
import { AssistantComposer, type ComposerCommand } from './AssistantComposer';
import { AssistantConversations, type AssistantMenu } from './AssistantConversations';
import { ChatOptionsMenu, ModelMenu, PermissionMenu } from './AssistantMenus';
import { AssistantEmptyState, AssistantNotices } from './AssistantNotices';
import { AssistantTranscript } from './AssistantTranscript';
import { getChatRuntime } from './chat-runtime';
import { asConversation, newConversation, type AISettings, type Conversation } from './model';
import { showConversation } from './notices';
import { asPermission } from './permissions';
import { useAssistantActions } from './useAssistantActions';
import { useAssistantCredentials } from './useAssistantCredentials';
import { useAssistantInputs } from './useAssistantInputs';
import { useAssistantModels } from './useAssistantModels';
import '../../components/ai/ai-panel.css';
import '../../components/ai/ai-messages.css';

interface Props {
  backend: ResearchBackend;
  scope: string;
  context: WorkContext;
  onDirtyChange?: (dirty: boolean) => void;
  /** Injected so tests can drive the engine without a desktop backend. */
  agent?: AgentBackend;
  /** Injected so tests can drive key storage without a desktop backend. */
  credentials?: CredentialBackend;
}

export function AssistantPanel({
  backend,
  scope,
  context,
  onDirtyChange,
  agent = nativeAgent,
  credentials = nativeCredentials,
}: Props) {
  const store = useWorkspaceStore();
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
    modelMeta: model?.modelMeta,
    fallbackProfileId: model?.fallbackProfileId,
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
  const [showContext, setShowContext] = useState(false);
  const [menu, setMenu] = useState<AssistantMenu | null>(null);
  const pinnedToBottom = useRef(true);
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
  }, [
    savedConversation,
    unsaved,
    localConversation,
    chatTask?.saveError,
    chatTask?.questionSaved,
    chatTask?.seed,
  ]);
  const runtime = getAgentRuntime(store, agent);
  useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const activeTask = runtime.get(scope, conversation.id);
  const goal = activeTask?.state.goal ?? null;
  const chatPending = !!chatTask?.pending;
  const agentState = activeTask?.state ?? initialAgentSession;
  const agentPending = !!activeTask && (activeTask.starting || hasPendingWork(agentState));
  const pending = agentPending || chatPending;
  const [newDomain, setNewDomain] = useState<AgentDomain | null>(null);
  const domain =
    conversation.agentDomain ??
    newDomain ??
    (scope === PERSONAL_SCOPE ? 'inbox' : (domainForWorkspace(context.workspace) ?? 'code'));
  const [prompt, updatePrompt] = useState('');
  const [permissionSaving, setPermissionSaving] = useState(false);
  const savingPermission = useRef(false);
  const [preparingContexts, setPreparingContexts] = useState<string[]>([]);
  const preparing = useRef(new Set<string>());
  const preparingContext = preparingContexts.includes(conversation.id);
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
  const canEditCode = canEditProject(
    data?.projects.find((project) => project.id === scope),
    'code',
  );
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

  const {
    officialEndpoint,
    officialModel,
    apiKey,
    keyStored,
    credentialsReady,
    needsModel,
    keyCache,
    savingKey,
    setCredential,
    safeError,
    recallKey,
    turnPoints,
    reconnectOfficial,
  } = useAssistantCredentials({
    settings,
    credentials,
    pending,
    onError: setError,
  });

  const {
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
  } = useAssistantModels({
    store,
    backend,
    credentials,
    scope,
    data,
    defaults: {
      settings: defaultSettings,
      selection: defaultSelection,
      profiles,
    },
    session: {
      settings,
      setSettings,
      conversation,
      savedConversation,
      setConversation,
      activeConversationId,
      draftChats,
    },
    auth: {
      apiKey,
      credentialsReady,
      officialEndpoint,
      recallKey,
      keyCache,
      savingKey,
      setCredential,
    },
    runtime: {
      busyRef,
      agentPending,
      chatPending,
      activeTask,
      chatTask,
    },
    ui: {
      safeError,
      setMenu,
      setError,
    },
  });

  const skillsAvailable =
    !!agent.skills &&
    !!agentProject &&
    (agent !== nativeAgent || isTauri()) &&
    engineSupports(settings.provider);

  const {
    attachments,
    setAttachments,
    attachmentReads,
    selectedSkills,
    setSelectedSkills,
    skillListing,
    loadSkills,
    attachImages,
    restoreInputs,
    turnPlace,
    captureContext,
  } = useAssistantInputs({
    scope,
    data,
    context,
    conversation,
    activeConversationId,
    agent,
    agentProject,
    domain,
    routesToAgent,
    skillsAvailable,
    selectedCodeRoot,
    selectedExperimentId,
    includeContext,
    safeError,
    setError,
  });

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
  const preferredPermission = data?.settings.defaultAgentPermission
    ? asPermission(data.settings.defaultAgentPermission)
    : 'ask';
  const permission = conversation.agentPermission ?? preferredPermission;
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

  const {
    choosePermission,
    saveConversation,
    runRequest,
    undoLastTurn,
    renameConversation,
    deleteConversation,
    send,
    setupWindowsSandbox,
    decideApproval,
    interruptAgent,
    steerAgent,
  } = useAssistantActions({
    store,
    backend,
    scope,
    agent,
    agentProject,
    domain,
    routesToAgent,
    settings,
    verification,
    apiKey,
    fallbackProfile,
    recallKey,
    credentialsReady,
    settingsBusy,
    agentConnection,
    defaultSelection,
    conversation,
    history,
    runtime,
    chatRuntime,
    activeTask,
    chatTask,
    agentState,
    agentPending,
    chatPending,
    selectedCodeRoot,
    selectedExperimentId,
    prompt,
    attachments,
    attachmentReads,
    selectedSkills,
    replacing,
    unsaved,
    needsReconnect,
    permission,
    permissionDisabled,
    conversationActionsDisabled,
    activeConversationId,
    busyRef,
    savingPermission,
    preparing,
    drafts,
    draftChats,
    pinnedToBottom,
    setMenu,
    setError,
    setBusy,
    setSandboxBusy,
    setPermissionSaving,
    setPreparingContexts,
    setUnsaved,
    setConversation,
    setPrompt,
    restorePrompt,
    setAttachments,
    setSelectedSkills,
    setReplacing,
    openSettings,
    safeError,
    captureContext,
    turnPlace,
  });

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
  useEffect(() => () => store.getState().setDirtySource(key, false), [store, key]);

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

  const sendRef = useRef(send);
  sendRef.current = send;
  const attachmentCountRef = useRef(attachments?.length ?? 0);
  attachmentCountRef.current = attachments?.length ?? 0;
  // Regenerate: the question is back in the composer; send it once React has it. A
  // question with neither text nor files stays in the composer as an edit instead of sending later.
  useEffect(() => {
    if (!submitReplacement.current || !replacing) return;
    submitReplacement.current = false;
    if (prompt.trim() || attachmentCountRef.current) void sendRef.current();
    else composerRef.current?.focus();
  }, [prompt, replacing]);
  // "继续" after an interrupted turn, the same way: the word goes in, then it is sent.
  useEffect(() => {
    if (!submitContinue.current || prompt !== t('继续')) return;
    submitContinue.current = false;
    void sendRef.current();
  }, [prompt]);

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
  const settingsCurrent =
    !selection ||
    (settings.provider === selection.settings.provider &&
      settings.endpoint === selection.settings.endpoint &&
      settings.model === selection.settings.model &&
      settings.serviceId === selection.settings.serviceId);
  const resumeTargetRef = useRef({ runtime, conversation, agentConnection });
  resumeTargetRef.current = { runtime, conversation, agentConnection };
  useEffect(() => {
    if (
      !needsReconnect ||
      !credentialsReady ||
      !settingsCurrent ||
      reconnected.current.has(conversation.id)
    )
      return;
    reconnected.current.add(conversation.id);
    const target = resumeTargetRef.current;
    void target.runtime.resume(target.conversation, target.agentConnection);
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
    const open = (detail: AppEvents['capsio-assistant-open-session']) => {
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
    return on('capsio-assistant-open-session', open);
  });
  // "Ask AI" on a passage or captured PDF region: pre-fills draft & optional image attachments.
  useEffect(() =>
    on('capsio-assistant-ask', (detail) => {
      if (detail?.scope !== scope) return;
      const current = drafts.current.get(activeConversationId.current)?.trim();
      setPrompt([current, detail.draft].filter(Boolean).join('\n\n'));
      if (detail.attachments?.length) {
        setAttachments((prev) => [...prev, ...detail.attachments!].slice(0, 4));
      }
      requestAnimationFrame(() => composerRef.current?.focus());
    }),
  );

  function runCommand(command: ComposerCommand) {
    if (command === 'context') setShowContext(true);
    else if (command === 'new') selectConversation('', '');
    else if (command === 'stop') void interruptAgent();
  }

  const selectConversationRef = useRef(selectConversation);
  selectConversationRef.current = selectConversation;
  useEffect(
    () =>
      on('capsio-new-conversation', () => {
        if (!document.querySelector('.sf-dock-session:not([hidden]) .sf-assistant-panel')) return;
        if (!conversationActionsDisabled) selectConversationRef.current('', '');
      }),
    [conversationActionsDisabled],
  );

  const shownError =
    chatTask?.saveError ||
    chatTask?.error ||
    activeTask?.saveError ||
    error ||
    agentState.error ||
    conversation.agentRun?.error;
  const officialProblem = officialModel ? officialModelProblem(shownError) : null;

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
        className={menu?.kind === 'models' ? 'sf-menu-model-picker' : undefined}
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
          <PermissionMenu
            permission={permission}
            disabled={permissionDisabled}
            onChoose={(value) => void choosePermission(value)}
          />
        ) : menu?.kind === 'models' ? (
          <ModelMenu
            verification={verification}
            sources={sources}
            listed={listed}
            currentSource={currentSource}
            model={settings.model}
            disabled={settingsBusy || busy}
            showEffort
            effort={effort}
            fast={fast}
            pinnedModels={pinnedModels}
            onBrowse={setBrowsing}
            onChoose={(source, value) => {
              setMenu(null);
              void chooseModel(source, value);
            }}
            onEffort={(value) => void chooseEffort(value)}
            onFast={(value) => void chooseFast(value)}
            onTogglePin={(sourceId, modelId) => void togglePin(sourceId, modelId)}
            onSettings={openSettings}
          />
        ) : (
          <ChatOptionsMenu
            domains={!!agentProject && agentProject !== PERSONAL_SCOPE}
            domain={domain}
            domainLocked={!!conversation.agentDomain || agentPending}
            onDomain={(option) => {
              setNewDomain(option);
              setMenu(null);
            }}
            onShowContext={() => {
              setMenu(null);
              setShowContext(true);
            }}
            onSettings={openSettings}
          />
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
          onProfileChange={handleProfileChange}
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
        onSaveToNote={
          context.workspace === 'literature' && context.resourceId
            ? (message) => {
                const heading = context.page
                  ? `### ${t('AI 笔记')}（${context.title}，${t('第 {page} 页', { page: context.page })}）`
                  : `### ${t('AI 笔记')}（${context.title}）`;
                emit('capsio-append-paper-note', {
                  projectId: scope,
                  paperId: context.resourceId,
                  markdown: `${heading}\n\n${message.text.trim()}`,
                });
              }
            : undefined
        }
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
          <AssistantEmptyState
            needsModel={needsModel}
            context={context}
            scope={scope}
            onStartWithAccount={() => void startWithAccount()}
            onOpenSettings={openSettings}
            onPickStarter={(text) => {
              setPrompt(text);
              composerRef.current?.focus();
            }}
          />
        }
      />
      <AssistantNotices
        conversation={conversation}
        context={context}
        domain={domain}
        agentProject={agentProject}
        canEditCode={canEditCode}
        settings={settings}
        verification={verification}
        hasVerifyModel={!!backend.verifyModel}
        settingsBusy={settingsBusy}
        credentialsReady={credentialsReady}
        busy={busy}
        unsaved={unsaved}
        prompt={prompt}
        replacing={replacing}
        submittingReplacement={submitReplacement.current}
        needsReconnect={needsReconnect}
        goal={goal}
        activeTask={activeTask}
        chatTask={chatTask}
        agentState={agentState}
        agentPending={agentPending}
        chatPending={chatPending}
        preparingContext={preparingContext}
        conversationActionsDisabled={conversationActionsDisabled}
        officialModel={officialModel}
        turnPoints={turnPoints}
        error={error}
        shownError={shownError}
        officialProblem={officialProblem}
        retry={retry}
        onResume={() => void runtime.resume(conversation, agentConnection)}
        onContinueTurn={continueTurn}
        onNewLiteratureChat={() =>
          selectConversation('', prompt, {
            agentDomain: 'literature',
            // A code chat's directory is not a literature folder; let the new chat bind its own.
            ...(domain === 'literature'
              ? { agentCwd: conversation.agentCwd ?? activeTask?.session.handle?.cwd }
              : {}),
            modelSelection: conversation.modelSelection,
          })
        }
        onReverify={() => void reverifyConnection()}
        onOpenSettings={openSettings}
        onReconnectOfficial={() =>
          void reconnectOfficial(() => chatRuntime.forget(scope, conversation.id))
        }
        onRetrySaveChat={async () => {
          if (chatTask && (await chatRuntime.retrySave(chatTask))) setUnsaved(false);
        }}
        onRetrySaveAgent={() => {
          if (activeTask) void runtime.retrySave(activeTask);
        }}
        onRetryRequest={(seed) => void runRequest(seed)}
        onSaveConversation={() => void saveConversation()}
        onKeepConversation={() => {
          chatRuntime.forget(scope, conversation.id);
          setError('');
        }}
        onCancelReplace={() => {
          setReplacing(null);
          setPrompt('');
          setAttachments([]);
          setSelectedSkills([]);
        }}
      />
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
        serviceId={currentServiceId}
        effort={effort}
        fast={fast}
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
