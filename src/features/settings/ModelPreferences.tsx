import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { ArrowLeft, Plus } from 'lucide-react';
import { Button, Dropdown, segmentThumb } from '../../components/primitives';
import { toastUndo } from '../../components/feedback';
import { t, translateError } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import type { ModelProfile, ModelSettings as AISettings } from '../../domain/workspace';
import { collaboration } from '../../platform/collaboration';
import { nativeCredentials, type CredentialBackend } from '../../platform/credentials';
import { nativeResearch, type ResearchBackend } from '../../platform/research';
import {
  ModelConnectionForm,
  applyConnection,
  connectionProfile,
  connectionSettings,
  loadConnectionKey,
  modelServices,
  removeConnection,
  serviceFor,
  storeConnectionKey,
} from '../models';
import { fallbackCandidates } from '../../stores/models';
import { openUpgrade } from '../../stores/upgrade';
import { useWorkspaceStore } from '../../stores/context';

type Editing = {
  id: string;
  name: string;
  value: AISettings;
  key: string;
  stored: boolean;
  services: readonly string[];
};

/** The first split is who serves the model; other models are grouped by how they connect. */
const OFFICIAL = ['capsio'] as const;
const otherGroups = [
  {
    title: 'ChatGPT 账号',
    note: '用 ChatGPT 订阅登录，不需要密钥。',
    services: ['chatgpt'],
  },
  {
    title: 'API 服务商',
    note: '填自己申请的 API 密钥，用量由服务商计费。',
    services: [
      'openai',
      'anthropic',
      'gemini',
      'deepseek',
      'qwen',
      'moonshot',
      'doubao',
      'zhipu',
      'siliconflow',
      'openrouter',
    ],
  },
  { title: '本地模型', note: '在这台电脑上运行的 Ollama。', services: ['ollama'] },
  {
    title: '自定义服务',
    note: '其他兼容 OpenAI、Anthropic 或 Gemini 接口的服务。',
    services: ['custom'],
  },
] as const;

const isOfficial = (profile: ModelProfile) => serviceFor(profile).id === 'capsio';
const groupOf = (profile: ModelProfile) =>
  otherGroups.find((group) =>
    (group.services as readonly string[]).includes(serviceFor(profile).id),
  ) ?? otherGroups[otherGroups.length - 1];

/** Settings → AI 模型: the same connections the assistant's model menu uses. */
export function ModelPreferences({
  backend = nativeResearch,
  credentials = nativeCredentials,
}: {
  backend?: ResearchBackend;
  credentials?: CredentialBackend;
}) {
  const store = useWorkspaceStore();
  const data = useStore(store, (state) => state.data);
  const busy = useStore(store, (state) => state.busy);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [officialEndpoint, setOfficialEndpoint] = useState('');
  const ticket = useRef(0);
  const settings = data?.settings;
  const saved = settings?.modelProfiles ?? [];
  // Before the first named connection, the workspace holds one unnamed one.
  const profiles: ModelProfile[] =
    saved.length || !settings?.model.model
      ? saved
      : [
          {
            ...settings.model,
            provider: settings.model.provider ?? 'ollama',
            id: 'legacy',
            name: t(
              serviceFor({ ...settings.model, provider: settings.model.provider ?? 'ollama' }).name,
            ),
          },
        ];
  const defaultId = settings?.defaultModelProfileId ?? (saved.length ? undefined : 'legacy');
  const defaultProfile = profiles.find((profile) => profile.id === defaultId);
  // Open on the side the default connection is on; a new user starts with the official models.
  const [kind, setKind] = useState<'official' | 'other'>(() =>
    defaultProfile && !isOfficial(defaultProfile) ? 'other' : 'official',
  );

  useEffect(() => {
    void collaboration
      .status()
      .then((current) => setOfficialEndpoint(current.endpoint))
      .catch(() => {});
  }, []);
  useEffect(() => {
    store.getState().setDirtySource('settings-model', !!editing);
    return () => store.getState().setDirtySource('settings-model', false);
  }, [editing, store]);

  async function edit(profile: ModelProfile | null, services: readonly string[]) {
    const current = ++ticket.current;
    const first = modelServices.find((item) => item.id === services[0]) ?? modelServices[0];
    const value: AISettings = profile
      ? connectionSettings(profile)
      : {
          provider: first.provider,
          serviceId: first.id,
          endpoint:
            first.id === 'capsio'
              ? officialEndpoint || first.endpoints[0]?.url || ''
              : (first.endpoints[0]?.url ?? ''),
          model: '',
        };
    setError('');
    setEditing({
      id: profile?.id ?? crypto.randomUUID(),
      name: profile?.name ?? (first.id === 'custom' ? t('新连接') : t(first.name)),
      value,
      key: '',
      stored: false,
      services,
    });
    try {
      const key = await loadConnectionKey(value, credentials);
      if (current === ticket.current)
        setEditing((draft) => (draft ? { ...draft, key, stored: !!key } : draft));
    } catch (reason) {
      if (current === ticket.current) setError(errorMessage(reason));
    }
  }

  async function save(value: AISettings, key: string) {
    if (!editing) return;
    setSaving(true);
    setError('');
    try {
      await storeConnectionKey(value, key, credentials);
      const profile = connectionProfile(value, editing.id, editing.name);
      if (
        !(await store.getState().update((workspace) => applyConnection(workspace, value, profile)))
      )
        throw new Error(store.getState().error ?? t('模型配置保存失败'));
      ++ticket.current;
      setEditing(null);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  async function makeDefault(profile: ModelProfile) {
    setError('');
    const value = connectionSettings(profile);
    if (!(await store.getState().update((workspace) => applyConnection(workspace, value, profile))))
      setError(store.getState().error ?? t('模型配置保存失败'));
  }

  /** Removes the connection at once; its saved key stays, so the toast can put it back as it was. */
  async function remove(profile: ModelProfile) {
    setError('');
    const index = saved.findIndex((item) => item.id === profile.id);
    const wasDefault = defaultId === profile.id;
    if (!(await store.getState().update((workspace) => removeConnection(workspace, profile.id)))) {
      setError(store.getState().error ?? t('模型配置保存失败'));
      return;
    }
    toastUndo(t('已删除连接“{name}”', { name: profile.name }), async () => {
      await store.getState().update((workspace) => {
        const list = (workspace.settings.modelProfiles ??= []);
        if (list.some((item) => item.id === profile.id)) return;
        list.splice(Math.max(0, Math.min(index, list.length)), 0, profile);
        if (wasDefault) workspace.settings.defaultModelProfileId = profile.id;
      });
    });
  }

  if (editing)
    return (
      <div className="settings-models">
        <Button
          type="button"
          variant="ghost"
          className="settings-models-back"
          disabled={saving}
          onClick={() => {
            ++ticket.current;
            setEditing(null);
          }}
        >
          <ArrowLeft size={14} />
          {kind === 'official' ? t('官方模型') : t('其他模型')}
        </Button>
        <ModelConnectionForm
          embedded
          profileId={editing.id}
          profileName={editing.name}
          onNameChange={(name) => setEditing((draft) => (draft ? { ...draft, name } : draft))}
          value={editing.value}
          apiKey={editing.key}
          keyStored={editing.stored}
          error={error}
          saving={saving}
          requestBusy={busy}
          backend={backend}
          services={editing.services}
          fallbackOptions={fallbackCandidates(profiles, editing.id)}
          loadKey={(value) => loadConnectionKey(value, credentials)}
          onChange={(value) => {
            setError('');
            setEditing((draft) => (draft ? { ...draft, value } : draft));
          }}
          onKeyChange={(key) => {
            ++ticket.current;
            setEditing((draft) => (draft ? { ...draft, key, stored: false } : draft));
          }}
          onSave={save}
          onClose={() => {
            ++ticket.current;
            setEditing(null);
          }}
          officialEndpoint={officialEndpoint}
        />
      </div>
    );

  const row = (profile: ModelProfile, services: readonly string[]) => {
    const verified =
      profile.verification?.model === profile.model ? profile.verification : undefined;
    const isChatGPT = profile.provider === 'chatgpt';
    const chatTone = isChatGPT ? 'none' : verified ? (verified.chat ? 'ok' : 'bad') : 'none';
    const agentTone = isChatGPT
      ? 'ok'
      : verified
        ? verified.agent
          ? 'ok'
          : 'bad'
        : 'none';
    const chatTitle = isChatGPT
      ? t('ChatGPT 订阅通过内置 Agent 使用')
      : verified
        ? verified.chat
          ? t('聊天与翻译接口已验证通过')
          : t('聊天接口不可用')
        : t('尚未验证，点击「编辑」并保存可测试连接');
    const agentTitle = isChatGPT
      ? t('ChatGPT 订阅原生支持内置 Agent')
      : verified
        ? verified.agent
          ? t('已验证支持内置 Agent 工具调用')
          : translateError(
              verified.agentError || t('当前接口未通过 Agent 工具调用验证，仍可用于对话与翻译'),
            )
        : t('尚未验证，点击「编辑」并保存可检测 Agent 兼容性');
    return (
      <li key={profile.id} className="settings-models-row">
        <div className="settings-models-name">
          <strong>{profile.name}</strong>
          <small>
            {t(serviceFor(profile).name)} · {profile.model || t('未选择模型')}
          </small>
        </div>
        <div className="settings-models-tags">
          {profile.id === defaultId ? <span data-tone="default">{t('默认')}</span> : null}
          <span data-tone={chatTone} title={chatTitle}>
            {t('聊天')}
          </span>
          <span data-tone={agentTone} title={agentTitle}>
            Agent
          </span>
        </div>
        <div className="settings-models-actions">
          {profile.id !== defaultId ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void makeDefault(profile)}
            >
              {t('设为默认')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => void edit(profile, services)}
          >
            {t('编辑')}
          </Button>
          {profile.id !== 'legacy' ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void remove(profile)}
            >
              {t('删除')}
            </Button>
          ) : null}
        </div>
      </li>
    );
  };
  const official = profiles.filter(isOfficial);
  const others = profiles.filter((profile) => !isOfficial(profile));
  const translationProfiles = profiles.filter(
    (profile) => profile.provider !== 'chatgpt' && profile.model.trim(),
  );
  const configuredTranslation = settings?.translationModel;
  const matchedTranslation = configuredTranslation
    ? translationProfiles.find(
        (profile) =>
          profile.provider === configuredTranslation.provider &&
          profile.endpoint.trim().replace(/\/$/, '') ===
            configuredTranslation.endpoint.trim().replace(/\/$/, '') &&
          profile.model === configuredTranslation.model &&
          (profile.serviceId ?? '') === (configuredTranslation.serviceId ?? ''),
      )
    : undefined;
  const translationChoice = !configuredTranslation
    ? '__default__'
    : matchedTranslation
      ? matchedTranslation.id
      : '__custom__';

  async function assignTranslationProfile(value: string) {
    if (value === '__custom__') return;
    setError('');
    const next =
      value === '__default__'
        ? undefined
        : translationProfiles.find((profile) => profile.id === value);
    if (
      !(await store.getState().update((workspace) => {
        if (next) workspace.settings.translationModel = connectionSettings(next);
        else delete workspace.settings.translationModel;
      }))
    ) {
      setError(store.getState().error ?? t('模型配置保存失败'));
    }
  }

  return (
    <div className="settings-models">
      {profiles.length > 0 ? (
        <section className="settings-models-group" aria-label={t('场景默认分配')}>
          <h3 className="settings-section-heading">{t('场景默认分配')}</h3>
          <div className="setting-row">
            <div>
              <strong>{t('AI 助手与 Agent')}</strong>
              <p>
                {defaultProfile
                  ? `${defaultProfile.name} · ${defaultProfile.model || t('未选择模型')}`
                  : t('尚未设置默认连接')}
              </p>
            </div>
            <Dropdown
              aria-label={t('AI 助手与 Agent 默认模型')}
              disabled={busy || !data}
              value={defaultProfile?.id ?? ''}
              onChange={(event) => {
                const chosen = profiles.find((profile) => profile.id === event.target.value);
                if (chosen) void makeDefault(chosen);
              }}
            >
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {`${profile.name} · ${profile.model || t('未选择模型')}`}
                </option>
              ))}
            </Dropdown>
          </div>
          <div className="setting-row">
            <div>
              <strong>{t('全文与划词翻译')}</strong>
              <p>
                {configuredTranslation
                  ? `${t(serviceFor(configuredTranslation).name)} · ${configuredTranslation.model}`
                  : t('跟随默认 AI 模型')}
              </p>
            </div>
            <Dropdown
              aria-label={t('全文与划词翻译默认模型')}
              disabled={busy || !data}
              value={translationChoice}
              onChange={(event) => void assignTranslationProfile(event.target.value)}
            >
              <option value="__default__">{t('跟随默认 AI 模型')}</option>
              {translationProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {`${profile.name} · ${profile.model}`}
                </option>
              ))}
              {translationChoice === '__custom__' && configuredTranslation ? (
                <option value="__custom__">
                  {t('独立配置：{model}', { model: configuredTranslation.model })}
                </option>
              ) : null}
            </Dropdown>
          </div>
        </section>
      ) : null}
      <div
        ref={segmentThumb}
        className="sf-segmented settings-models-kinds"
        role="group"
        aria-label={t('模型来源')}
      >
        <Button
          variant="ghost"
          aria-pressed={kind === 'official'}
          onClick={() => setKind('official')}
        >
          {t('Capsio 官方模型')}
        </Button>
        <Button variant="ghost" aria-pressed={kind === 'other'} onClick={() => setKind('other')}>
          {t('其他模型')}
        </Button>
      </div>
      {kind === 'official' ? (
        <section className="settings-models-group" aria-label={t('Capsio 官方模型')}>
          <div className="settings-models-heading">
            <div>
              <h3 className="settings-section-heading">{t('Capsio 官方模型')}</h3>
              <p className="settings-note">
                {t(
                  '用 Capsio 账号直接使用，不需要密钥，按点数计费。免费版开放部分模型，个人专业版开放全部模型。',
                )}
              </p>
            </div>
            <Button type="button" disabled={busy} onClick={() => void edit(null, OFFICIAL)}>
              <Plus size={14} />
              {t('添加')}
            </Button>
          </div>
          {official.length ? (
            <ul className="settings-models-list">
              {official.map((profile) => row(profile, OFFICIAL))}
            </ul>
          ) : (
            <p className="settings-note">{t('还没有添加官方模型。')}</p>
          )}
          <Button
            type="button"
            variant="ghost"
            className="settings-models-upgrade"
            onClick={() => openUpgrade()}
          >
            {t('升级到专业版')}
          </Button>
        </section>
      ) : (
        otherGroups.map((group) => {
          const items = others.filter((profile) => groupOf(profile) === group);
          return (
            <section
              key={group.title}
              className="settings-models-group"
              aria-label={t(group.title)}
            >
              <div className="settings-models-heading">
                <div>
                  <h3 className="settings-section-heading">{t(group.title)}</h3>
                  <p className="settings-note">{t(group.note)}</p>
                </div>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void edit(null, group.services)}
                >
                  <Plus size={14} />
                  {t('添加')}
                </Button>
              </div>
              {items.length ? (
                <ul className="settings-models-list">
                  {items.map((profile) => row(profile, group.services))}
                </ul>
              ) : null}
            </section>
          );
        })
      )}
      {error ? (
        <p role="alert" className="error-text">
          {translateError(error)}
        </p>
      ) : null}
      {kind === 'other' ? (
        <p className="settings-note">
          {t('只有你发出的消息和附件会发给模型服务；密钥只保存在这台电脑上。')}
        </p>
      ) : null}
    </div>
  );
}
