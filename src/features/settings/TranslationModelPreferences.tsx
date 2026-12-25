import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { ArrowLeft } from 'lucide-react';
import { Button, Dropdown } from '../../components/primitives';
import { t, translateError } from '../../i18n';
import { getPreferences } from '../../i18n/preferences';
import { errorMessage } from '../../domain/errors';
import type {
  ModelProfile,
  ModelSettings,
  ModelSettings as AISettings,
  TranslationAutoMode,
} from '../../domain/workspace';
import { collaboration } from '../../platform/collaboration';
import { nativeCredentials, type CredentialBackend } from '../../platform/credentials';
import { nativeResearch, type ResearchBackend } from '../../platform/research';
import {
  ModelConnectionForm,
  connectionSettings,
  loadConnectionKey,
  modelServices,
  serviceFor,
  storeConnectionKey,
} from '../models';
import { useWorkspaceStore } from '../../stores/context';

/** Every provider that speaks a text HTTP API; ChatGPT sign-in only drives the Agent engine.
 *  Keep BYOK/local services ahead of Capsio hosted models while official models are paused. */
const TRANSLATION_SERVICES = [
  ...modelServices.map((item) => item.id).filter((id) => id !== 'chatgpt' && id !== 'capsio'),
  'capsio',
];

const DEFAULT_OPTION = '__default__';
const CUSTOM_OPTION = '__custom__';

const TARGET_LANGUAGES = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'zh-TW', label: '繁體中文' },
  { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' },
  { id: 'ko', label: '한국어' },
  { id: 'fr', label: 'Français' },
  { id: 'de', label: 'Deutsch' },
  { id: 'es', label: 'Español' },
] as const;

type Editing = {
  value: AISettings;
  key: string;
  stored: boolean;
};

function sameModel(a: ModelSettings, b: ModelSettings) {
  return (
    a.provider === b.provider &&
    a.endpoint.trim().replace(/\/$/, '') === b.endpoint.trim().replace(/\/$/, '') &&
    a.model === b.model &&
    (a.serviceId ?? '') === (b.serviceId ?? '')
  );
}

function modelSummary(model: Pick<ModelSettings, 'provider' | 'endpoint' | 'model' | 'serviceId'>) {
  if (!model.model.trim()) return '';
  return `${t(serviceFor(model).name)} · ${model.model}`;
}

/**
 * Settings → 翻译 → 翻译模型:
 * Every user defaults to the configured AI model, and may optionally pick a saved
 * connection or configure an independent translation model without changing the default.
 */
export function TranslationModelPreferences({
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
  const profiles = (settings?.modelProfiles ?? []).filter(
    (profile) => profile.provider !== 'chatgpt' && profile.model.trim(),
  );
  const defaultModel: AISettings | null = settings?.model.model
    ? {
        ...settings.model,
        provider: settings.model.provider ?? 'ollama',
      }
    : null;
  const configured = settings?.translationModel;
  const uiEnglish = getPreferences().language === 'en';
  const targetLang =
    settings?.translationTargetLang ??
    settings?.translation?.targetLanguage ??
    (uiEnglish ? 'en' : 'zh-CN');
  const autoMode: TranslationAutoMode =
    settings?.translationAutoMode ?? (uiEnglish || targetLang === 'en' ? 'open' : 'new');
  const matchedProfile = configured
    ? profiles.find((profile) => sameModel(profile, configured))
    : undefined;
  const selectedValue = !configured
    ? DEFAULT_OPTION
    : matchedProfile
      ? `profile:${matchedProfile.id}`
      : CUSTOM_OPTION;
  const followingByokDefault =
    !configured &&
    !!defaultModel &&
    defaultModel.serviceId !== 'capsio' &&
    defaultModel.provider !== 'ollama' &&
    defaultModel.provider !== 'chatgpt';

  async function applyAutoMode(next: TranslationAutoMode) {
    setSaving(true);
    setError('');
    try {
      const saved = await store.getState().update((workspace) => {
        workspace.settings.translationAutoMode = next;
      });
      if (!saved) throw new Error(store.getState().error ?? t('模型配置保存失败'));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  async function applyTargetLang(next: string) {
    setSaving(true);
    setError('');
    try {
      const saved = await store.getState().update((workspace) => {
        workspace.settings.translationTargetLang = next;
        if (workspace.settings.translation) {
          workspace.settings.translation.targetLanguage = next;
        }
      });
      if (!saved) throw new Error(store.getState().error ?? t('模型配置保存失败'));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    void collaboration
      .status()
      .then((current) => setOfficialEndpoint(current.endpoint))
      .catch(() => {});
  }, []);
  useEffect(() => {
    store.getState().setDirtySource('settings-translation-model', !!editing);
    return () => store.getState().setDirtySource('settings-translation-model', false);
  }, [editing, store]);

  async function openCustomEditor(initial?: ModelSettings) {
    const current = ++ticket.current;
    const base =
      initial ?? (defaultModel && defaultModel.provider !== 'chatgpt' ? defaultModel : undefined);
    const first =
      modelServices.find((item) => item.id === TRANSLATION_SERVICES[0]) ?? modelServices[0];
    const value: AISettings = base
      ? {
          provider: base.provider,
          serviceId: base.serviceId,
          endpoint: base.endpoint,
          model: base.model,
          modelCatalog: base.modelCatalog,
          verification: base.verification,
        }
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
    setEditing({ value, key: '', stored: false });
    try {
      const key = await loadConnectionKey(value, credentials);
      if (current === ticket.current)
        setEditing((draft) => (draft ? { ...draft, key, stored: !!key } : draft));
    } catch (reason) {
      if (current === ticket.current) setError(errorMessage(reason));
    }
  }

  async function applyTranslationModel(next: ModelSettings | undefined) {
    setSaving(true);
    setError('');
    try {
      const saved = await store.getState().update((workspace) => {
        if (next) workspace.settings.translationModel = next;
        else delete workspace.settings.translationModel;
      });
      if (!saved) throw new Error(store.getState().error ?? t('模型配置保存失败'));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  async function saveCustom(value: AISettings, key: string) {
    setSaving(true);
    setError('');
    try {
      await storeConnectionKey(value, key, credentials);
      const saved = await store.getState().update((workspace) => {
        workspace.settings.translationModel = {
          ...value,
          endpoint: value.endpoint.trim(),
          model: value.model.trim(),
        };
      });
      if (!saved) throw new Error(store.getState().error ?? t('模型配置保存失败'));
      ++ticket.current;
      setEditing(null);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  function selectOption(value: string) {
    if (value === DEFAULT_OPTION) {
      void applyTranslationModel(undefined);
      return;
    }
    if (value === CUSTOM_OPTION) {
      void openCustomEditor(configured);
      return;
    }
    const id = value.startsWith('profile:') ? value.slice('profile:'.length) : '';
    const profile: ModelProfile | undefined = profiles.find((item) => item.id === id);
    if (profile) void applyTranslationModel(connectionSettings(profile));
  }

  if (editing) {
    return (
      <section className="settings-models" aria-label={t('翻译模型')}>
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
          {t('翻译设置')}
        </Button>
        <ModelConnectionForm
          embedded
          hideName
          profileId="translation-model"
          profileName={t('翻译模型')}
          onNameChange={() => {}}
          value={editing.value}
          apiKey={editing.key}
          keyStored={editing.stored}
          error={error}
          saving={saving}
          requestBusy={busy}
          backend={backend}
          services={TRANSLATION_SERVICES}
          loadKey={(value) => loadConnectionKey(value, credentials)}
          onChange={(value) => {
            setError('');
            setEditing((draft) => (draft ? { ...draft, value } : draft));
          }}
          onKeyChange={(key) => {
            ++ticket.current;
            setEditing((draft) => (draft ? { ...draft, key, stored: false } : draft));
          }}
          onSave={saveCustom}
          onClose={() => {
            ++ticket.current;
            setEditing(null);
          }}
          officialEndpoint={officialEndpoint}
          note={t('仅用于划词翻译与论文全文翻译，不会更改 AI 助手的默认模型。')}
        />
      </section>
    );
  }

  const defaultLabel = defaultModel
    ? defaultModel.provider === 'chatgpt'
      ? t('跟随默认 AI 模型（ChatGPT 仅用于助手，将自动选用其他可用模型）')
      : t('跟随默认 AI 模型（{model}）', { model: modelSummary(defaultModel) })
    : t('跟随默认 AI 模型（尚未配置）');

  return (
    <section className="settings-data settings-translation" aria-label={t('翻译模型')}>
      <h3>{t('翻译模型')}</h3>
      <p>
        {t(
          '划词翻译和论文全文翻译默认使用当前配置的 AI 模型；也可以单独指定翻译模型，不影响 AI 助手的默认模型。',
        )}
      </p>
      <div className="setting-row">
        <div>
          <strong>{t('当前使用的翻译模型')}</strong>
          <p>
            {configured
              ? modelSummary(configured)
              : defaultModel
                ? modelSummary(defaultModel)
                : t('尚未配置模型，请先在“AI 模型”中配置或单独指定翻译模型。')}
          </p>
        </div>
        <Dropdown
          aria-label={t('翻译模型')}
          disabled={busy || saving || !data}
          value={selectedValue}
          onChange={(event) => selectOption(event.target.value)}
        >
          <option value={DEFAULT_OPTION}>{defaultLabel}</option>
          {profiles.map((profile) => (
            <option key={profile.id} value={`profile:${profile.id}`}>
              {`${profile.name} · ${profile.model}`}
            </option>
          ))}
          <option value={CUSTOM_OPTION}>
            {configured && !matchedProfile
              ? t('独立配置：{model}', { model: modelSummary(configured) })
              : t('独立配置模型…')}
          </option>
        </Dropdown>
      </div>
      <div className="setting-row">
        <div>
          <strong>{t('目标翻译语言')}</strong>
          <p>{t('全文翻译输出的目标语言；已是目标语言的论文会自动跳过以节省额度。')}</p>
        </div>
        <Dropdown
          aria-label={t('目标翻译语言')}
          disabled={busy || saving || !data}
          value={targetLang}
          onChange={(event) => void applyTargetLang(event.target.value)}
        >
          {TARGET_LANGUAGES.map((lang) => (
            <option key={lang.id} value={lang.id}>
              {lang.label}
            </option>
          ))}
        </Dropdown>
      </div>
      <div className="setting-row">
        <div>
          <strong>{t('后台自动翻译')}</strong>
          <p>
            {autoMode === 'open'
              ? t('仅在你点击打开某篇论文译文时才开始翻译，最省额度。')
              : autoMode === 'all'
                ? t('自动翻译全部文献库中未翻译的论文（含导入前已有旧论文）。')
                : t('自动翻译新导入的论文；已有旧论文仅在打开译文时翻译。')}
          </p>
        </div>
        <Dropdown
          aria-label={t('后台自动翻译')}
          disabled={busy || saving || !data}
          value={autoMode}
          onChange={(event) => void applyAutoMode(event.target.value as TranslationAutoMode)}
        >
          <option value="open">{t('仅在打开译文时翻译')}</option>
          <option value="new">{t('自动翻译新导入的论文（推荐）')}</option>
          <option value="all">{t('自动翻译全部论文')}</option>
        </Dropdown>
      </div>
      {followingByokDefault && autoMode !== 'open' ? (
        <p className="muted">
          {t(
            '提示：当前后台自动翻译正跟随自带密钥的默认 AI 模型，建议为翻译单独指定响应快、成本更低的模型（如 deepseek-chat 或 flash 系列）。',
          )}
        </p>
      ) : null}
      <div className="sf-native-translator-actions">
        <Button
          type="button"
          disabled={busy || saving || !data}
          onClick={() => void openCustomEditor(configured)}
        >
          {configured ? t('修改翻译模型') : t('独立配置翻译模型')}
        </Button>
        {configured ? (
          <Button
            type="button"
            variant="ghost"
            disabled={busy || saving}
            onClick={() => void applyTranslationModel(undefined)}
          >
            {t('恢复跟随默认')}
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="error-text">
          {translateError(error)}
        </p>
      ) : null}
    </section>
  );
}
