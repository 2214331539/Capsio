import type { Dispatch, RefObject, SetStateAction } from 'react';
import { toastUndo } from '../../components/feedback';
import { confirmAction } from '../../components/prompts';
import { t } from '../../i18n';
import type { AIProtocol, Entity, ModelProfile } from '../../domain/workspace';
import {
  engineSupports,
  type AgentBackend,
  type AgentConnection,
  type AgentDomain,
  type AgentSkillRef,
  type ApprovalDecision,
  type ApprovalRequest,
  type PermissionMode,
  type TurnPlace,
} from '../../platform/agent';
import { radar } from '../../platform/radar';
import type { ResearchBackend } from '../../platform/research';
import { getFileRuntime, reloadDirectorySessions } from '../../editor/sessions';
import type { WorkspaceStore } from '../../stores/workspace';
import type { AgentRuntime, AgentTask } from './agent-runtime';
import type { AgentSessionSnapshot } from './agent-session';
import type { AssistantMenu } from './AssistantConversations';
import type { ChatRuntime, ChatTask } from './chat-runtime';
import {
  asConversation,
  instructionsText,
  newConversation,
  persistConversation,
  requestMessages,
  type AISettings,
  type ChatAttachment,
  type ChatMessage,
  type ContextSnapshot,
  type Conversation,
} from './model';
import { undoTurn } from './undo';

/**
 * Encapsulates assistant conversation and turn actions: permission persistence,
 * chat & agent submission, undo/rename/delete, Windows sandbox setup, approvals,
 * interruption, and mid-turn steering.
 */
export function useAssistantActions({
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
}: {
  store: WorkspaceStore;
  backend: ResearchBackend;
  scope: string;
  agent: AgentBackend;
  agentProject: string | undefined;
  domain: AgentDomain;
  routesToAgent: boolean;
  settings: AISettings;
  verification: AISettings['verification'];
  apiKey: string;
  fallbackProfile?: ModelProfile | null;
  recallKey?: (provider: AIProtocol, endpoint: string, serviceId?: string) => Promise<string>;
  credentialsReady: boolean;
  settingsBusy: boolean;
  agentConnection: AgentConnection;
  defaultSelection: { profileId: string; settings: AISettings };
  conversation: Conversation;
  history: (Entity & { project: string })[];
  runtime: AgentRuntime;
  chatRuntime: ChatRuntime;
  activeTask: AgentTask | undefined;
  chatTask: ChatTask | undefined;
  agentState: AgentSessionSnapshot;
  agentPending: boolean;
  chatPending: boolean;
  selectedCodeRoot: string | undefined;
  selectedExperimentId: string | undefined;
  prompt: string;
  attachments: ChatAttachment[];
  attachmentReads: number;
  selectedSkills: AgentSkillRef[];
  replacing: string | null;
  unsaved: boolean;
  needsReconnect: boolean;
  permission: PermissionMode;
  permissionDisabled: boolean;
  conversationActionsDisabled: boolean;
  activeConversationId: RefObject<string>;
  busyRef: RefObject<boolean>;
  savingPermission: RefObject<boolean>;
  preparing: RefObject<Set<string>>;
  drafts: RefObject<Map<string, string>>;
  draftChats: RefObject<Map<string, Conversation>>;
  pinnedToBottom: RefObject<boolean>;
  setMenu: Dispatch<SetStateAction<AssistantMenu | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setSandboxBusy: Dispatch<SetStateAction<boolean>>;
  setPermissionSaving: Dispatch<SetStateAction<boolean>>;
  setPreparingContexts: Dispatch<SetStateAction<string[]>>;
  setUnsaved: Dispatch<SetStateAction<boolean>>;
  setConversation: Dispatch<SetStateAction<Conversation>>;
  setPrompt(value: string): void;
  restorePrompt(id: string, text: string): void;
  setAttachments(value: ChatAttachment[] | ((current: ChatAttachment[]) => ChatAttachment[])): void;
  setSelectedSkills: Dispatch<SetStateAction<AgentSkillRef[]>>;
  setReplacing: Dispatch<SetStateAction<string | null>>;
  openSettings(): void;
  safeError(reason: unknown): string;
  captureContext(boundRoot?: string): Promise<ContextSnapshot | undefined>;
  turnPlace(): TurnPlace | undefined;
}) {
  async function choosePermission(value: PermissionMode) {
    if (permissionDisabled || savingPermission.current) return;
    setMenu(null);
    if (value === permission) return;
    const id = conversation.id;
    savingPermission.current = true;
    setPermissionSaving(true);
    setError('');
    try {
      const saved = await store.getState().update((workspace) => {
        let entry = workspace.sessions.find((item) => item.id === id && item.project === scope);
        if (!entry) {
          entry = structuredClone(conversation);
          workspace.sessions.push(entry);
        }
        entry.agentPermission = value;
        workspace.settings.defaultAgentPermission = value;
      });
      if (!saved && activeConversationId.current === id)
        setError(store.getState().error ?? t('权限保存失败，请重试。'));
    } finally {
      savingPermission.current = false;
      setPermissionSaving(false);
    }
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
    let fallback:
      | { endpoint: string; provider: AIProtocol; model: string; apiKey?: string }
      | undefined;
    if (fallbackProfile) {
      const backupKey = recallKey
        ? await recallKey(
            fallbackProfile.provider,
            fallbackProfile.endpoint,
            fallbackProfile.serviceId,
          ).catch(() => '')
        : '';
      if (fallbackProfile.provider === 'ollama' || backupKey) {
        fallback = {
          endpoint: fallbackProfile.endpoint,
          provider: fallbackProfile.provider,
          model: fallbackProfile.model,
          ...(backupKey ? { apiKey: backupKey } : {}),
        };
      }
    }
    const effort = value.modelSelection?.effort;
    const fast = !!value.modelSelection?.fast;
    const sent = await chatRuntime.send(
      value,
      {
        endpoint: settings.endpoint,
        provider: settings.provider,
        model: settings.model,
        ...(apiKey ? { apiKey } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(fast ? { fast: true } : {}),
        ...(fallback ? { fallback } : {}),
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

  async function renameConversation(id: string, nextTitle: string): Promise<boolean> {
    if (conversationActionsDisabled) return false;
    const title = nextTitle.trim();
    if (!title) return false;
    const item = history.find((entry) => entry.id === id);
    const updatedAt = new Date().toISOString();
    if (!item) {
      if (activeConversationId.current !== id) return false;
      if (title === conversation.title) return true;
      setConversation((current) =>
        current.id === id ? { ...current, title, updatedAt } : current,
      );
      const draft = draftChats.current.get(id);
      if (draft) draftChats.current.set(id, { ...draft, title, updatedAt });
      return true;
    }
    if (title === String(item.title || '')) return true;
    const saved = await store.getState().update((workspace) => {
      const target = workspace.sessions.find((entry) => entry.id === id && entry.project === scope);
      if (target) {
        target.title = title;
        target.updatedAt = updatedAt;
      } else workspace.sessions.push({ ...asConversation(item), title, updatedAt });
    });
    if (!saved) {
      setError(store.getState().error || t('对话重命名失败，请重试。'));
      return false;
    }
    const draft = draftChats.current.get(id);
    if (draft) draftChats.current.set(id, { ...draft, title, updatedAt });
    if (activeConversationId.current === id)
      setConversation((current) => ({ ...current, title, updatedAt }));
    return true;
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
      const dirtyFiles = [...getFileRuntime(backend).sessions.values()].filter(
        (session) =>
          session.projectId === scope &&
          (session.workspaceRoot ?? '') === (boundRoot ?? '') &&
          session.getSnapshot().dirty,
      );
      if (dirtyFiles.length) {
        busyRef.current = true;
        setBusy(true);
        try {
          if (
            !(await confirmAction(
              t('运行前保存此项目的 {count} 个未保存文件？保存失败时不会启动。', {
                count: dirtyFiles.length,
              }),
            ))
          )
            return;
          for (const session of dirtyFiles)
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
      agentPermission: conversation.agentPermission ?? permission,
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
      title:
        conversation.messages.length ||
        (conversation.title.trim() && conversation.title !== t('新对话'))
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
      const dirtyFiles = [...getFileRuntime(backend).sessions.values()].filter(
        (file) =>
          file.projectId === scope && (!file.workspaceRoot || file.workspaceRoot === target),
      );
      if (
        dirtyFiles.some(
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

  return {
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
  };
}
