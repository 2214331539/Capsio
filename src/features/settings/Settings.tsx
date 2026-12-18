import { isTauri } from '../../platform/native';
import { NativeTranslationPanel } from '../translation';
import { t, translateError } from '../../i18n';
import { Button, Dropdown } from '../../components/primitives';
import { SEARCH_ENGINES } from '../../platform/browser-pane';
import { PreferenceFields } from './Appearance';
import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import { confirmAction } from '../../components/prompts';
import { Modal } from '../../components/Modal';
import { BrandMark } from '../../components/layout/BrandMark';
import {
  Bot,
  CircleHelp,
  Cloud,
  Database,
  Globe,
  Keyboard,
  Languages,
  Palette,
  Settings,
  UserRound,
} from 'lucide-react';
import { ShortcutsSettings } from './ShortcutsSettings';
import { DataLocationRows } from './DataLocation';
import { AccountPreferences } from './AccountPreferences';
import { CollaborationPreferences } from './CollaborationPreferences';
import { NetworkPreferences } from './NetworkPreferences';
import { ModelPreferences } from './ModelPreferences';
import { TranslationModelPreferences } from './TranslationModelPreferences';
import type { ResearchBackend } from '../../platform/research';
import { RenamedAppRow, UpdatePanel } from '../update';
import { AssistantInstructions } from './AssistantInstructions';
import { McpServers } from './McpServers';
import { FeedbackModal } from './FeedbackModal';
import { errorReportsOn, setErrorReports } from '../../platform/error-reports';
import { radar } from '../../platform/radar';
import { useProfile } from '../../stores/profile';
import { serviceFor } from '../models';
import '../../components/layout/settings-dialog.css';
import './settings.css';
import { useWorkspaceStore } from '../../stores/context';

function TranslationPreferences({ backend }: { backend?: ResearchBackend }) {
  return (
    <div className="settings-data settings-translation">
      <TranslationModelPreferences {...(backend ? { backend } : {})} />
      {isTauri() ? <NativeTranslationPanel /> : <p>{t('划词翻译请在 Capsio 桌面应用中使用。')}</p>}
    </div>
  );
}

function BrowserConnectorRow() {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="settings-item settings-connector-row">
      <div className="settings-connector-head">
        <div>
          <strong>{t('浏览器插件（论文采集助手）')}</strong>
          <small>
            {t('从 Chrome / Edge / Firefox 一键导入论文 PDF 到 Capsio · 本机接口 127.0.0.1:23128')}
          </small>
        </div>
        <Button size="sm" onClick={() => setExpanded((open) => !open)}>
          {expanded ? t('收起') : t('安装说明')}
        </Button>
      </div>
      {expanded ? (
        <ol className="settings-connector-guide">
          <li>{t('保持 Capsio 桌面端处于运行状态，本机连接器会自动在 127.0.0.1:23128 就绪。')}</li>
          <li>
            {t(
              '在 Edge（edge://extensions）或 Chrome（chrome://extensions）开启「开发者模式」，加载解压目录 extensions/browser-connector，或安装发布包。',
            )}
          </li>
          <li>
            {t(
              '在 arXiv、Google Scholar、OpenReview、IEEE、Nature 等页面点击工具栏插件图标，或右键任意论文链接即可一键导入并触发后台翻译。',
            )}
          </li>
        </ol>
      ) : null}
    </div>
  );
}

function ErrorReportsRow({ onOpenFeedback }: { onOpenFeedback(): void }) {
  const [on, setOn] = useState(errorReportsOn);
  return (
    <section className="setting-row">
      <div>
        <h3>{t('发送错误报告')}</h3>
        <p>{t('出错时把错误信息发给我们，用来修复问题。不含文件内容。')}</p>
      </div>
      <div className="button-row">
        <Button size="sm" onClick={onOpenFeedback}>
          {t('反馈问题')}
        </Button>
        <input
          type="checkbox"
          aria-label={t('发送错误报告')}
          checked={on}
          onChange={(event) => {
            setErrorReports(event.target.checked);
            setOn(event.target.checked);
          }}
        />
      </div>
    </section>
  );
}

/** Recommendations are on unless turned off here; their data stays on this device. */
function RecommendationsRow() {
  const store = useWorkspaceStore();
  const on = useStore(store, (state) => state.data?.settings.recommendations !== false);
  const [cleared, setCleared] = useState(false);
  return (
    <section className="setting-row">
      <div>
        <h3>{t('个性化推荐')}</h3>
        <p>{t('根据项目里的论文每天推荐新论文。只在本机分析，用你选的模型。')}</p>
      </div>
      <div className="button-row">
        <Button
          disabled={cleared}
          onClick={async () => {
            if (!(await confirmAction(t('清除本机的推荐记录？推荐会从头开始。')))) return;
            try {
              await radar.clear();
              setCleared(true);
            } catch (reason) {
              store.setState({ error: translateError(String(reason)) });
            }
          }}
        >
          {cleared ? t('已清除') : t('清除推荐数据')}
        </Button>
        <input
          type="checkbox"
          aria-label={t('个性化推荐')}
          checked={on}
          onChange={(event) => {
            const value = event.target.checked;
            void store.getState().update((data) => {
              data.settings.recommendations = value;
            });
          }}
        />
      </div>
    </section>
  );
}

function DataPreferences({ onOpenFeedback }: { onOpenFeedback(): void }) {
  const store = useWorkspaceStore();
  const state = useStore(store);
  const blocked = state.busy || state.dirty || !!Object.keys(state.agentTasks).length;
  const confirmReplace = async (
    kind: 'restore' | 'migrateLegacy' | 'importWorkspace',
    text: string,
  ) => {
    if (await confirmAction(text)) void state.replace(kind);
  };
  return (
    <div className="settings-data">
      <p className="muted">{t('应用数据保存在本机。已关联的项目和文献目录保留原位置。')}</p>
      <DataLocationRows />
      <section className="setting-row">
        <div>
          <h3>{t('迁移 Electron 数据')}</h3>
          <p>{t('先关闭旧应用。复制整个工作区及附件，保留旧目录。仅支持迁入空的新工作区。')}</p>
        </div>
        <Button
          disabled={blocked || !state.legacyAvailable || state.data?.revision !== 0}
          onClick={() =>
            confirmReplace(
              'migrateLegacy',
              t(
                '请先关闭 Electron 版 Capsio。将复制整个旧工作区到新目录，原数据保持不变。继续迁移？',
              ),
            )
          }
        >
          {t('复制旧数据')}
        </Button>
      </section>
      {!state.legacyAvailable ? (
        <p className="muted">{t('未检测到默认目录中的 Electron 工作区。')}</p>
      ) : null}
      <section className="setting-row">
        <div>
          <h3>{t('JSON 导入与导出')}</h3>
          <p>{t('JSON 包含记录与附件索引，不含附件文件。跨电脑迁移需另行复制完整数据目录。')}</p>
        </div>
        <div className="button-row">
          <Button
            disabled={blocked || state.phase !== 'ready'}
            onClick={() =>
              confirmReplace(
                'importWorkspace',
                t('导入会替换当前记录，并保存导入前备份。JSON 不包含附件二进制。继续选择文件？'),
              )
            }
          >
            {t('导入')}
          </Button>
          <Button
            disabled={blocked || state.phase !== 'ready'}
            onClick={() => void state.exportWorkspace()}
          >
            {t('导出')}
          </Button>
        </div>
      </section>
      <section className="setting-row">
        <div>
          <h3>{t('恢复最近备份')}</h3>
          <p>{t('恢复上一次保存内容，并另存当前主文件。')}</p>
        </div>
        <Button
          disabled={blocked}
          onClick={() => confirmReplace('restore', t('恢复最近一次备份？当前主文件会另存保留。'))}
        >
          {t('恢复备份')}
        </Button>
      </section>
      <ErrorReportsRow onOpenFeedback={onOpenFeedback} />
      <RecommendationsRow />
      {state.dirty ? (
        <p className="muted">{t('请先保存或清空未保存的内容，再进行数据导入、导出与恢复。')}</p>
      ) : null}
      {state.error ? (
        <p role="alert" className="error-text">
          {translateError(state.error)}
        </p>
      ) : null}
      {state.notice ? <p role="status">{translateError(state.notice)}</p> : null}
    </div>
  );
}

export function SettingsDialog({
  backend,
  onClose,
  initialSection = 'general',
  focusProjectId,
}: {
  backend?: ResearchBackend;
  onClose(): void;
  focusProjectId?: string;
  initialSection?:
    | 'general'
    | 'appearance'
    | 'models'
    | 'shortcuts'
    | 'translation'
    | 'account'
    | 'collaboration'
    | 'network'
    | 'data'
    | 'about';
}) {
  const store = useWorkspaceStore();
  const data = useStore(store, (s) => s.data);
  const [section, setSection] = useState(initialSection);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const account = useProfile();
  const [version, setVersion] = useState('');
  useEffect(() => {
    if (!isTauri()) return;
    void import('@tauri-apps/api/app')
      .then((app) => app.getVersion())
      .then((value) => setVersion(t('版本 {version}', { version: value })))
      .catch(() => {});
  }, []);
  const busy = useStore(store, (s) => s.busy);
  const profiles = data?.settings.modelProfiles ?? [];
  const model =
    profiles.find((item) => item.id === data?.settings.defaultModelProfileId) ?? profiles[0];
  const [shortcutsDirty, setShortcutsDirty] = useState(false);
  useEffect(() => {
    store.getState().setDirtySource('settings-shortcuts', shortcutsDirty);
    return () => store.getState().setDirtySource('settings-shortcuts', false);
  }, [shortcutsDirty, store]);
  const sections = [
    { id: 'general', label: t('通用'), icon: Settings },
    { id: 'appearance', label: t('外观'), icon: Palette },
    { id: 'models', label: t('AI 模型'), icon: Bot },
    { id: 'shortcuts', label: t('快捷键'), icon: Keyboard },
    { id: 'translation', label: t('翻译'), icon: Languages },
    { id: 'account', label: t('账号与订阅'), icon: UserRound },
    { id: 'collaboration', label: t('协作'), icon: Cloud },
    { id: 'network', label: t('网络'), icon: Globe },
    { id: 'data', label: t('数据与备份'), icon: Database },
    { id: 'about', label: t('关于 Capsio'), icon: CircleHelp },
  ] as const;
  return (
    <Modal
      title={t('设置')}
      heading={sections.find((item) => item.id === section)?.label}
      className="settings-dialog"
      busy={busy}
      onClose={onClose}
      sidebar={
        <nav className="settings-navigation" aria-label={t('设置分类')}>
          <div className="settings-title">{t('设置')}</div>
          {sections.map(({ id, label, icon: Icon }) => (
            <Button
              key={id}
              type="button"
              variant="ghost"
              aria-current={section === id ? 'page' : undefined}
              onClick={() => setSection(id)}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{label}</span>
            </Button>
          ))}
        </nav>
      }
    >
      <div className="settings-scroll">
        <section hidden={section !== 'general'} aria-label={t('通用')}>
          <div className="settings-group">
            <div className="settings-item">
              <PreferenceFields field="language" />
              <span className="settings-item-action" aria-hidden="true" />
            </div>
            <div className="settings-item">
              <div className="preference-fields">
                <label>
                  {t('浏览器搜索引擎')}
                  <Dropdown
                    aria-label={t('浏览器搜索引擎')}
                    disabled={busy || !data}
                    value={String(data?.settings.browserSearch ?? 'google')}
                    onChange={(event) => {
                      const value = event.target.value;
                      void store.getState().update((d) => {
                        d.settings.browserSearch = value;
                      });
                    }}
                  >
                    {SEARCH_ENGINES.map(([id, label]) => (
                      <option key={id} value={id}>
                        {t(label)}
                      </option>
                    ))}
                  </Dropdown>
                </label>
              </div>
              <span className="settings-item-action" aria-hidden="true" />
            </div>
            <div className="settings-item settings-link-row">
              <div>
                <strong>{t('名字')}</strong>
                <small>{account.name || t('未设置')}</small>
              </div>
              <Button size="sm" onClick={() => setSection('account')}>
                {t('修改')}
              </Button>
            </div>
            <div className="settings-item settings-link-row">
              <div>
                <strong>{t('AI 模型')}</strong>
                <small>
                  {model
                    ? `${t(serviceFor(model).name)} · ${model.model || model.name}`
                    : t('还没有连接模型')}
                </small>
              </div>
              <Button size="sm" onClick={() => setSection('models')}>
                {t('管理模型')}
              </Button>
            </div>
            <BrowserConnectorRow />
          </div>
        </section>
        <section hidden={section !== 'appearance'} aria-label={t('外观')}>
          <h3 className="settings-section-heading">{t('配色')}</h3>
          <PreferenceFields field="theme" />
        </section>
        <section hidden={section !== 'models'} aria-label={t('AI 模型')}>
          <ModelPreferences {...(backend ? { backend } : {})} />
          <AssistantInstructions />
          <McpServers />
        </section>
        <section hidden={section !== 'shortcuts'} aria-label={t('快捷键')}>
          <ShortcutsSettings onDirtyChange={setShortcutsDirty} />
        </section>
        <section hidden={section !== 'translation'} aria-label={t('翻译')}>
          <TranslationPreferences {...(backend ? { backend } : {})} />
        </section>
        <section hidden={section !== 'account'} aria-label={t('账号与订阅')}>
          {section === 'account' ? <AccountPreferences /> : null}
        </section>
        <section hidden={section !== 'collaboration'} aria-label={t('协作')}>
          <CollaborationPreferences {...(focusProjectId ? { focusProjectId } : {})} />
        </section>
        <section hidden={section !== 'network'} aria-label={t('网络')}>
          <NetworkPreferences />
        </section>
        <section hidden={section !== 'data'} aria-label={t('数据与备份')}>
          <DataPreferences onOpenFeedback={() => setFeedbackOpen(true)} />
        </section>
        <section hidden={section !== 'about'} aria-label={t('关于 Capsio')}>
          <div className="settings-about">
            <BrandMark />
            <h3>Capsio</h3>
            <p>{t('文献、笔记、实验和写作，在一个本地工作区里。')}</p>
            {version ? <span className="settings-version">{version}</span> : null}
            <div className="button-row" style={{ marginTop: 6 }}>
              <Button onClick={() => setFeedbackOpen(true)}>{t('反馈问题 / 报 Bug')}</Button>
            </div>
            <UpdatePanel />
            <RenamedAppRow onData={() => setSection('data')} />
          </div>
        </section>
      </div>
      {feedbackOpen ? <FeedbackModal onClose={() => setFeedbackOpen(false)} /> : null}
    </Modal>
  );
}
