import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import { experimentsFor } from '../../domain/experiments';
import type { Workspace } from '../../domain/workspace';
import {
  domainForWorkspace,
  nativeAgent,
  type AgentBackend,
  type AgentDomain,
  type AgentSkillListing,
  type AgentSkillRef,
  type TurnPlace,
} from '../../platform/agent';
import { isTauri } from '../../platform/native';
import { currentManuscript } from '../../stores/manuscripts';
import { PERSONAL_SCOPE } from '../../stores/notes';
import { readAttachment } from './attachments';
import { freezeContext, type ChatAttachment, type ChatMessage, type Conversation } from './model';

/**
 * Manages composer attachments, agent skill discovery/selection, and workspace context
 * capture for outgoing chat and agent turns.
 */
export function useAssistantInputs({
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
}: {
  scope: string;
  data: Workspace | null;
  context: WorkContext;
  conversation: Conversation;
  activeConversationId: RefObject<string>;
  agent: AgentBackend;
  agentProject: string | undefined;
  domain: AgentDomain;
  routesToAgent: boolean;
  skillsAvailable: boolean;
  selectedCodeRoot: string | undefined;
  selectedExperimentId: string | undefined;
  includeContext: boolean;
  safeError(reason: unknown): string;
  setError(message: string): void;
}) {
  const [attachments, updateAttachments] = useState<NonNullable<ChatMessage['attachments']>>([]);
  const [selectedSkills, setSelectedSkills] = useState<AgentSkillRef[]>([]);
  const skillCache = useRef(new Map<string, Promise<AgentSkillListing>>());
  const [skillListings, setSkillListings] = useState<
    Record<string, { loading: boolean; listing: AgentSkillListing }>
  >({});
  const attachmentValues = useRef(attachments);
  const pendingAttachments = useRef(0);
  const [attachmentReads, setAttachmentReads] = useState(0);
  const attachmentTicket = useRef(0);
  useEffect(
    () => () => {
      ++attachmentTicket.current;
    },
    [],
  );

  function setAttachments(
    value: typeof attachments | ((current: typeof attachments) => typeof attachments),
  ) {
    // Reserve against the latest input, including drops before React renders.
    const next = typeof value === 'function' ? value(attachmentValues.current) : value;
    attachmentValues.current = next;
    updateAttachments(next);
  }

  const skillRoot = conversation.agentCwd ?? (domain === 'code' ? selectedCodeRoot : undefined);
  const skillKey = JSON.stringify([scope, conversation.id, domain, skillRoot]);
  const skillListing = skillListings[skillKey];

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

  /** A question asked again comes back with the files and skills it was sent with. */
  function restoreInputs(message: ChatMessage) {
    setAttachments(message.attachments ? structuredClone(message.attachments) : []);
    setSelectedSkills(message.skills ? structuredClone(message.skills) : []);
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

  return {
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
  };
}
