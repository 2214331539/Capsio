import { invoke, isTauri } from '@tauri-apps/api/core';
import type { WorkContext, WorkspaceId } from '../domain/context';
import type { AIProtocol } from '../domain/workspace';

/**
 * Operation domains. A domain is a permission boundary defined by a root
 * directory, so it deliberately does not match navigation entries: Experiments and Paper share the project root.
 */
/** The inbox domain belongs to chats outside any project. */
export type AgentDomain = 'literature' | 'code' | 'inbox';
export type PermissionMode = 'readonly' | 'ask' | 'auto' | 'full';
/** How hard the model thinks before answering, as the engine names it; unset is the model's default. */
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
/** Where a turn is sent from; the native side turns it into the folder the turn works in. */
export type TurnPlace = {
  page: WorkspaceId;
  experimentId?: string;
  manuscriptId?: string;
  /** The open file, as the page names it. */
  path?: string;
};
export interface AgentSkillRef {
  name: string;
  path: string;
}
export interface AgentSkill extends AgentSkillRef {
  description: string;
  enabled: boolean;
}
export interface AgentSkillListing {
  skills: AgentSkill[];
  errors: string[];
}

export interface EngineStatus {
  available: boolean;
  enginePath: string | null;
  version: string | null;
}

export interface EngineHandshake {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

export interface DomainBinding {
  domain: AgentDomain;
  root: string | null;
  available: boolean;
  reason: string | null;
}

export interface ThreadHandle {
  paperTools?: boolean;
  browserTools?: boolean;
  experimentId?: string | null;
  threadId: string;
  conversationId: string;
  domain: AgentDomain;
  projectId: string;
  cwd: string;
  model: string;
  modelProvider: string;
  /** Instruction files the engine actually loaded, such as an `AGENTS.md`. */
  instructionSources: string[];
  /** Effective Codex sandbox. `readOnly` means Windows setup is pending. */
  sandbox?: string;
  turns?: AgentTurnRecord[];
  activeTurnId?: string | null;
  freshThread?: boolean;
  events?: AgentEvent[];
}

export interface AgentTurnRecord {
  id: string;
  status: string;
  items: { id: string; type: string; text?: string; content?: { type: string; text?: string }[] }[];
}

export interface SandboxSetupHandle {
  started: boolean;
  status: string;
}

export interface TurnHandle {
  turnId: string;
  status: string;
  /** Messages raised while starting the turn, typically approval requests. */
  events: AgentEvent[];
}

/** Model service settings handed to the engine when a thread starts. */
export interface AgentConnection {
  endpoint: string;
  model: string;
  provider: AIProtocol;
  apiKey?: string;
}

/**
 * Protocols the built-in engine can drive.
 *
 * The engine speaks the OpenAI Responses wire format only, so Anthropic and
 * Gemini need a translating proxy before they can be used here. Exposing the
 * list lets the panel explain that instead of failing at request time.
 */
const ENGINE_PROTOCOLS: readonly AIProtocol[] = ['openai', 'ollama', 'chatgpt'];

export const engineSupports = (protocol: AIProtocol) => ENGINE_PROTOCOLS.includes(protocol);

/**
 * Messages the engine raises outside a response.
 *
 * `request` must be answered or the turn blocks; `notification` is one-way.
 */
export type AgentEvent =
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'request'; id: string | number; method: string; params: unknown };

/** Requests that must be answered before the engine continues. */
const APPROVAL_METHODS = [
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'capsio/git/requestApproval',
  'capsio/notes/requestApproval',
  'capsio/docs/requestApproval',
] as const;

export type ApprovalMethod = (typeof APPROVAL_METHODS)[number];
export type ApprovalRequest = Extract<AgentEvent, { kind: 'request' }> & {
  method: ApprovalMethod;
};

/** Actions Capsio performs itself (Git, note edits); each request is approved on its own. */
export const HOST_APPROVAL_METHODS: ReadonlySet<ApprovalMethod> = new Set([
  'capsio/git/requestApproval',
  'capsio/notes/requestApproval',
  'capsio/docs/requestApproval',
]);

export function isApprovalRequest(event: AgentEvent): event is ApprovalRequest {
  return event.kind === 'request' && (APPROVAL_METHODS as readonly string[]).includes(event.method);
}

/**
 * Decision vocabulary for command and file-change approvals. The engine rejects
 * the older "approved" wording, and `cancel` differs from `decline`: it aborts
 * rather than refusing this one action.
 */
export type ApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  /** Accept, and from now on run commands like this one without asking. */
  | 'acceptAlways'
  | 'decline'
  | 'cancel'
  | 'grantPermissions'
  | 'denyPermissions';

export function approvalResult(
  decision: ApprovalDecision,
  approval?: ApprovalRequest,
): Record<string, unknown> {
  if (decision === 'grantPermissions' || decision === 'denyPermissions') {
    const params = (approval?.params ?? {}) as { permissions?: unknown };
    return {
      permissions: decision === 'grantPermissions' ? (params.permissions ?? {}) : {},
      scope: 'turn',
    };
  }
  if (decision === 'acceptAlways') {
    const amendment = (approval?.params as { proposedExecpolicyAmendment?: unknown } | undefined)
      ?.proposedExecpolicyAmendment;
    return Array.isArray(amendment) && amendment.length
      ? { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } } }
      : { decision: 'acceptForSession' };
  }
  return { decision };
}

export interface AgentBackend {
  skills?(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    workspaceRoot?: string;
  }): Promise<AgentSkillListing>;
  context?(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    workspaceRoot?: string;
    path?: string;
    resourceId?: string;
  }): Promise<{
    root: string;
    materials: NonNullable<WorkContext['materials']>;
    warnings: string[];
  }>;
  status(): Promise<EngineStatus>;
  handshake(): Promise<EngineHandshake>;
  domains(projectId: string): Promise<DomainBinding[]>;
  startThread(
    projectId: string,
    domain: AgentDomain,
    connection: AgentConnection,
    options: { conversationId: string; workspaceRoot?: string; permission?: PermissionMode },
  ): Promise<ThreadHandle>;
  /** Start Codex's explicit Windows sandbox installer/elevation flow. */
  setupSandbox?(
    projectId: string,
    domain: AgentDomain,
    connection: AgentConnection,
  ): Promise<SandboxSetupHandle>;
  startTurn(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    threadId: string;
    text: string;
    images?: { mimeType: string; data: string }[];
    permission?: PermissionMode;
    skills?: AgentSkillRef[];
    place?: TurnPlace;
    /** How hard the model thinks; null leaves it to the model. */
    effort?: ReasoningEffort | null;
  }): Promise<TurnHandle>;
  steer?(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    threadId: string;
    expectedTurnId: string;
    text: string;
  }): Promise<{ turnId: string }>;
  interrupt?(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    threadId: string;
    turnId: string;
  }): Promise<void>;
  /** The conversation's goal (Codex /goal): read, change or remove it. */
  goal?(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    threadId: string;
    action: 'get' | 'set' | 'clear';
    objective?: string;
    status?: 'active' | 'paused' | 'complete';
    tokenBudget?: number;
  }): Promise<unknown>;
  /** Drops a turn and the ones after it from the thread's history (files stay). */
  revertTurn?(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    threadId: string;
    beforeTurnId: string;
  }): Promise<void>;
  events(
    projectId: string,
    domain: AgentDomain,
    conversationId: string,
    threadId: string,
  ): Promise<AgentEvent[]>;
  release?(projectId: string, domain: AgentDomain, conversationId: string): Promise<void>;
  /** Keep an attached file in the chat's folder; the agent reads it from the returned path. */
  saveAttachment?(
    projectId: string,
    conversationId: string,
    file: File,
  ): Promise<{ path: string; name: string }>;
  respond(request: {
    projectId: string;
    domain: AgentDomain;
    conversationId: string;
    id: string | number;
    result: Record<string, unknown>;
  }): Promise<void>;
}

/**
 * Which domain a navigation entry defaults to, or null when the entry has no
 * root of its own and must keep the previous binding.
 */
export function domainForWorkspace(workspace: WorkspaceId | 'projects'): AgentDomain | null {
  if (workspace === 'literature') return 'literature';
  if (workspace === 'experiments' || workspace === 'writing' || workspace === 'files')
    return 'code';
  return null;
}

function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    return Promise.reject(
      new Error('请通过 pnpm start 启动 Capsio 桌面应用。浏览器预览没有内置 Agent 引擎。'),
    );
  }
  return invoke<T>(name, args);
}

export const nativeAgent: AgentBackend = {
  skills: (request) => command('agent_skills', { request }),
  context: (request) => command('agent_context', { request }),
  status: () => command('agent_status'),
  handshake: () => command('agent_handshake'),
  domains: (projectId) => command('agent_domains', { projectId }),
  startThread: (projectId, domain, connection, options) =>
    command('agent_start_thread', { projectId, domain, connection, ...options }),
  setupSandbox: (projectId, domain, connection) =>
    command('agent_windows_sandbox_setup', { projectId, domain, connection }),
  startTurn: (request) => command('agent_start_turn', { ...request }),
  steer: (request) => command('agent_steer', { ...request }),
  interrupt: ({ projectId, domain, conversationId, threadId, turnId }) =>
    command('agent_interrupt', { projectId, domain, conversationId, threadId, turnId }),
  goal: (request) => command('agent_goal', { ...request }),
  revertTurn: ({ projectId, domain, conversationId, threadId, beforeTurnId }) =>
    command('agent_revert', { projectId, domain, conversationId, threadId, beforeTurnId }),
  events: (projectId, domain, conversationId, threadId) =>
    command('agent_events', { projectId, domain, conversationId, threadId }),
  release: (projectId, domain, conversationId) =>
    command('agent_release', { projectId, domain, conversationId }),
  respond: ({ projectId, domain, conversationId, id, result }) =>
    command('agent_respond', { projectId, domain, conversationId, id, result }),
  saveAttachment: async (projectId, conversationId, file) => {
    if (file.size > 100 * 1024 * 1024) throw new Error('附件不能超过 100 MiB。');
    if (!isTauri()) return command('agent_attachment_save');
    // ASCII JSON escapes keep Chinese file names valid in HTTP headers.
    const metadata = JSON.stringify({ projectId, conversationId, name: file.name }).replace(
      /[\u007f-\uffff]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    return invoke('agent_attachment_save', await file.arrayBuffer(), {
      headers: { 'x-capsio-file': metadata },
    });
  },
};
