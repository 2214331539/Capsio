import { serviceFor } from '../domain/model-services';
import type {
  AIProtocol,
  ModelCatalogMeta,
  ModelProfile,
  ModelSettings,
  Workspace,
} from '../domain/workspace';
import { t } from '../i18n';
import { engineSupports, type ReasoningEffort } from '../platform/agent';
import type { AIModel } from '../platform/research';
import type { WorkspaceStore } from './workspace';

export type ModelOption = {
  id: string;
  label: string;
  available: boolean;
  multiplier?: string;
  tier?: string;
  planHint?: string;
};

/** Where a conversation's models come from: the official ones, ChatGPT, or a saved connection. */
export type ModelSource = {
  id: string;
  label: string;
  serviceId?: string;
  provider?: AIProtocol;
  agentSupported?: boolean;
  settings: ModelSettings;
  models: string[];
  options?: ModelOption[];
};

export const EFFORT_LEVELS: readonly (ReasoningEffort | undefined)[] = [
  undefined,
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
];

export function effortLabel(value: ReasoningEffort | undefined): string {
  switch (value) {
    case 'minimal':
      return t('极低');
    case 'low':
      return t('低');
    case 'medium':
      return t('中');
    case 'high':
      return t('高');
    case 'xhigh':
      return t('极高');
    default:
      return t('自动');
  }
}

export function modelPinKey(sourceId: string, modelId: string): string {
  return `${sourceId}::${modelId}`;
}

/** Extracts compact per-model metadata worth persisting beside `modelCatalog`. */
export function metadataFromModels(
  models: readonly AIModel[],
): Record<string, ModelCatalogMeta> | undefined {
  const out: Record<string, ModelCatalogMeta> = {};
  let count = 0;
  for (const item of models) {
    const hasMeta =
      (item.name && item.name !== item.id) ||
      item.available === false ||
      !!item.multiplier ||
      !!item.tier;
    if (!hasMeta) continue;
    out[item.id] = {
      ...(item.name && item.name !== item.id ? { name: item.name } : {}),
      ...(item.available === false ? { available: false } : {}),
      ...(item.multiplier ? { multiplier: item.multiplier } : {}),
      ...(item.tier ? { tier: item.tier } : {}),
    };
    count++;
  }
  return count ? out : undefined;
}

/** Parses server-formatted official names (`Model Name · 2.7× · 专业版可用`) into clean parts. */
export function resolveModelOption(
  id: string,
  meta?: ModelCatalogMeta,
): ModelOption {
  const rawName = meta?.name?.trim();
  let label = id;
  let multiplier = meta?.multiplier;
  let planHint: string | undefined;
  if (rawName && rawName !== id) {
    const parts = rawName
      .split(' · ')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length) label = parts[0];
    for (const part of parts.slice(1)) {
      if (!multiplier && /^\d+(?:\.\d+)?×$/.test(part)) multiplier = part;
      else if (part.includes('可用') || part.includes('开放')) planHint = part;
    }
  }
  return {
    id,
    label,
    available: meta?.available !== false,
    ...(multiplier ? { multiplier } : {}),
    ...(meta?.tier ? { tier: meta.tier } : {}),
    ...(planHint ? { planHint } : {}),
  };
}

export function optionsForSource(source: ModelSource): ModelOption[] {
  if (source.options?.length) return source.options;
  const metaMap = source.settings.modelMeta;
  return source.models.map((id) => resolveModelOption(id, metaMap?.[id]));
}

function sourceLabel(value: ModelSettings & { name?: string }) {
  const service = serviceFor(value);
  if (service.id === 'capsio') return t('官方');
  if (service.id === 'chatgpt') return 'ChatGPT';
  return value.name || t(service.name);
}

function makeSource(
  id: string,
  label: string,
  settings: ModelSettings,
  models: string[],
): ModelSource {
  const service = serviceFor(settings);
  const unique = [...new Set(models)].filter(Boolean);
  const metaMap = settings.modelMeta;
  return {
    id,
    label,
    serviceId: service.id,
    provider: settings.provider,
    agentSupported: engineSupports(settings.provider),
    settings,
    models: unique,
    options: unique.map((modelId) => resolveModelOption(modelId, metaMap?.[modelId])),
  };
}

/** Builds the unified ordered list of model sources for the assistant picker. */
export function buildModelSources({
  data,
  defaultSettings,
  defaultProfileId,
  profiles,
  currentSource,
  settings,
  currentModels,
}: {
  data: Workspace | null;
  defaultSettings: ModelSettings;
  defaultProfileId: string;
  profiles: ModelProfile[];
  currentSource: string;
  settings: ModelSettings;
  currentModels: string[];
}): ModelSource[] {
  const model = data?.settings.model;
  const recentModels = Array.isArray(model?.recentModels)
    ? model.recentModels.filter((value): value is string => typeof value === 'string').slice(0, 12)
    : [];

  const result: ModelSource[] = [];
  if (defaultProfileId === 'legacy' && currentSource !== 'legacy' && defaultSettings.model) {
    result.push(
      makeSource('legacy', sourceLabel(defaultSettings), defaultSettings, [
        defaultSettings.model,
        ...(defaultSettings.modelCatalog ?? recentModels),
      ]),
    );
  }
  if (!profiles.some((profile) => profile.id === currentSource)) {
    result.push(makeSource(currentSource, sourceLabel(settings), settings, currentModels));
  }
  for (const profile of profiles) {
    if (profile.id === currentSource) {
      result.push(makeSource(profile.id, sourceLabel(profile), settings, currentModels));
    } else {
      result.push(
        makeSource(profile.id, sourceLabel(profile), profile, [
          profile.model,
          ...(profile.modelCatalog ?? []),
        ]),
      );
    }
  }
  return result;
}

/** Toggles a pinned model in workspace settings (max 24 entries). */
export async function togglePinnedModel(
  store: WorkspaceStore,
  sourceId: string,
  modelId: string,
): Promise<boolean> {
  const key = modelPinKey(sourceId, modelId);
  return store.getState().update((workspace) => {
    const current = Array.isArray(workspace.settings.pinnedModels)
      ? workspace.settings.pinnedModels.filter((item): item is string => typeof item === 'string')
      : [];
    const next = current.includes(key)
      ? current.filter((item) => item !== key)
      : [key, ...current].slice(0, 24);
    workspace.settings.pinnedModels = next;
  });
}

/** Eligible BYOK failover targets for a profile (excludes self and ChatGPT-only OAuth profiles). */
export function fallbackCandidates(
  profiles: readonly ModelProfile[],
  currentProfileId: string,
): ModelProfile[] {
  return profiles.filter(
    (profile) =>
      profile.id !== currentProfileId &&
      profile.provider !== 'chatgpt' &&
      !!profile.model.trim() &&
      !!profile.endpoint.trim(),
  );
}

/** Resolves the configured failover profile for the active settings, guarding against cycles. */
export function resolveFallbackProfile(
  profiles: readonly ModelProfile[],
  settings: ModelSettings,
  currentProfileId: string,
): ModelProfile | null {
  const targetId = settings.fallbackProfileId?.trim();
  if (!targetId || targetId === currentProfileId) return null;
  const target = profiles.find((profile) => profile.id === targetId);
  if (!target || target.provider === 'chatgpt' || !target.model.trim() || !target.endpoint.trim()) {
    return null;
  }
  if (
    target.provider === settings.provider &&
    target.endpoint.trim().replace(/\/$/, '') === settings.endpoint.trim().replace(/\/$/, '') &&
    target.model.trim() === settings.model.trim()
  ) {
    return null;
  }
  return target;
}
