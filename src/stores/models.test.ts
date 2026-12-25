import { describe, expect, it } from 'vitest';
import { emptyWorkspace, type ModelProfile } from '../domain/workspace';
import {
  buildModelSources,
  fallbackCandidates,
  metadataFromModels,
  modelPinKey,
  resolveFallbackProfile,
  resolveModelOption,
} from './models';

describe('stores/models', () => {
  it('parses server-formatted official names and multipliers cleanly', () => {
    const meta = metadataFromModels([
      { id: 'deepseek-flash', name: 'DeepSeek Flash · 1×', available: true, multiplier: '1×' },
      {
        id: 'claude-pro',
        name: 'Claude Pro · 2.7× · 专业版可用',
        available: false,
        multiplier: '2.7×',
      },
      { id: 'plain-id', name: 'plain-id', available: true },
    ]);
    expect(meta).toBeDefined();
    expect(meta?.['plain-id']).toBeUndefined();

    const opt = resolveModelOption('claude-pro', meta?.['claude-pro']);
    expect(opt).toEqual({
      id: 'claude-pro',
      label: 'Claude Pro',
      available: false,
      multiplier: '2.7×',
      planHint: '专业版可用',
    });
  });

  it('builds unified model sources with provider metadata and agent support flags', () => {
    const ws = emptyWorkspace();
    const profiles: ModelProfile[] = [
      {
        id: 'p-openai',
        name: 'OpenAI',
        serviceId: 'openai',
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1',
        model: 'gpt-5.2',
        modelCatalog: ['gpt-5.2', 'gpt-5.2-mini'],
      },
      {
        id: 'p-claude',
        name: 'Claude',
        serviceId: 'anthropic',
        provider: 'anthropic',
        endpoint: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4',
      },
    ];
    const sources = buildModelSources({
      data: ws,
      defaultSettings: profiles[0],
      defaultProfileId: 'p-openai',
      profiles,
      currentSource: 'p-openai',
      settings: profiles[0],
      currentModels: ['gpt-5.2', 'gpt-5.2-mini'],
    });
    expect(sources).toHaveLength(2);
    expect(sources[0].agentSupported).toBe(true);
    expect(sources[1].agentSupported).toBe(false);
    expect(modelPinKey('p-openai', 'gpt-5.2')).toBe('p-openai::gpt-5.2');
  });

  it('guards failover profile resolution against self-loops and chatgpt profiles', () => {
    const profiles: ModelProfile[] = [
      {
        id: 'p1',
        name: 'Primary',
        provider: 'openai',
        endpoint: 'https://api.a.com/v1',
        model: 'm1',
        fallbackProfileId: 'p2',
      },
      {
        id: 'p2',
        name: 'Backup',
        provider: 'anthropic',
        endpoint: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4',
      },
      {
        id: 'p3',
        name: 'ChatGPT',
        provider: 'chatgpt',
        endpoint: 'https://chatgpt.com/backend-api/codex',
        model: 'gpt-5.2',
      },
    ];
    expect(fallbackCandidates(profiles, 'p1').map((p) => p.id)).toEqual(['p2']);
    expect(resolveFallbackProfile(profiles, profiles[0], 'p1')?.id).toBe('p2');
    expect(
      resolveFallbackProfile(profiles, { ...profiles[0], fallbackProfileId: 'p1' }, 'p1'),
    ).toBeNull();
    expect(
      resolveFallbackProfile(profiles, { ...profiles[0], fallbackProfileId: 'p3' }, 'p1'),
    ).toBeNull();
  });
});
