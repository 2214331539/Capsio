import { useState } from 'react';
import { ArrowLeft, Check, ChevronRight, FileText, RefreshCw, Save } from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobileDocSummary, MobileDocument } from '../../platform/mobile';
import { useMobileApp } from '../state/MobileContext';

type TipTapNode = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: TipTapNode[];
};

/** Extracts readable plain-text paragraphs from a Capsio Tiptap document JSON. */
export function tiptapToPlainText(doc: Record<string, unknown>): string {
  const root = (doc.body ?? doc.content ?? doc) as TipTapNode;
  const blocks: string[] = [];

  function inlineText(node: TipTapNode): string {
    if (typeof node.text === 'string') return node.text;
    if (!Array.isArray(node.content)) return '';
    return node.content.map(inlineText).join('');
  }

  function walk(node: TipTapNode) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'heading') {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 2));
      const text = inlineText(node).trim();
      if (text) blocks.push(`${'#'.repeat(level)} ${text}`);
      return;
    }
    if (node.type === 'paragraph') {
      blocks.push(inlineText(node));
      return;
    }
    if (node.type === 'codeBlock') {
      blocks.push(`\`\`\`\n${inlineText(node)}\n\`\`\``);
      return;
    }
    if (node.type === 'listItem') {
      const text = inlineText(node).trim();
      if (text) blocks.push(`- ${text}`);
      return;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  }

  walk(root);
  return blocks.join('\n\n').trim();
}

/** Converts edited plain text back into a Tiptap-compatible document JSON while preserving metadata. */
export function plainTextToTiptap(
  original: Record<string, unknown>,
  title: string,
  text: string,
): Record<string, unknown> {
  const paragraphs = text.split(/\n{2,}/).map((block) => {
    const trimmed = block.trim();
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      return {
        type: 'heading',
        attrs: { level: heading[1].length },
        content: heading[2] ? [{ type: 'text', text: heading[2] }] : [],
      };
    }
    return {
      type: 'paragraph',
      content: block ? [{ type: 'text', text: block }] : [],
    };
  });
  const docBody = {
    type: 'doc',
    content: paragraphs.length > 0 ? paragraphs : [{ type: 'paragraph' }],
  };
  return {
    ...original,
    title: title.trim() || String(original.title ?? '未命名文档'),
    ...(original.body ? { body: docBody } : { content: docBody.content, type: 'doc' }),
    updatedAt: new Date().toISOString(),
  };
}

function formatDocDate(raw: string | null | undefined, revision: number): string {
  if (!raw) return `v${revision}`;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return `v${revision}`;
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

export function MobileDocuments() {
  const { backend, activeProject, docs, syncing, syncNow, refreshProjectContent, refreshOutbox } =
    useMobileApp();
  const [opened, setOpened] = useState<MobileDocument | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedFlag, setSavedFlag] = useState(false);
  const [syncState, setSyncState] = useState<string>('synced');
  const [error, setError] = useState('');

  async function openDoc(summary: MobileDocSummary) {
    setLoadingDoc(true);
    setError('');
    setSavedFlag(false);
    try {
      const full = await backend.readDoc(summary.projectId, summary.path);
      setOpened(full);
      setTitleDraft(full.title);
      setBodyDraft(tiptapToPlainText(full.content));
      setSyncState(full.syncState ?? 'synced');
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoadingDoc(false);
    }
  }

  async function saveDoc() {
    if (!opened || saving) return;
    setSaving(true);
    setError('');
    setSavedFlag(false);
    try {
      const payload = plainTextToTiptap(opened.content, titleDraft, bodyDraft);
      const updated = await backend.saveDoc(opened.projectId, opened.path, payload);
      setOpened(updated);
      setSyncState(updated.syncState ?? 'synced');
      setSavedFlag(true);
      await Promise.all([refreshProjectContent(opened.projectId), refreshOutbox()]);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  if (opened) {
    return (
      <div className="cm-page">
        <div className="cm-header-zone">
          <header className="cm-topbar">
            <button
              type="button"
              className="cm-icon-btn"
              aria-label={t('返回文档列表')}
              onClick={() => setOpened(null)}
            >
              <ArrowLeft size={19} />
            </button>
            <span className="cm-topbar-title truncate">{titleDraft || t('文档')}</span>
            <button
              type="button"
              className="cm-btn-primary cm-btn-compact"
              disabled={saving}
              onClick={() => void saveDoc()}
            >
              {savedFlag ? <Check size={15} /> : <Save size={15} />}
              <span>
                {saving
                  ? t('保存中…')
                  : savedFlag
                    ? syncState === 'pending'
                      ? t('已暂存')
                      : syncState === 'conflict'
                        ? t('有冲突')
                        : t('已同步')
                    : t('保存')}
              </span>
            </button>
          </header>
        </div>

        {error ? (
          <div className="cm-inline-alert" role="alert">
            {error}
          </div>
        ) : null}

        <div className="cm-doc-editor">
          <input
            type="text"
            className="cm-doc-title-input"
            aria-label={t('文档标题')}
            value={titleDraft}
            onChange={(e) => {
              setTitleDraft(e.target.value);
              setSavedFlag(false);
            }}
          />
          <textarea
            className="cm-doc-body-input"
            aria-label={t('文档正文')}
            placeholder={t('在此轻编辑文档内容，保存后自动同步回 PC 端…')}
            value={bodyDraft}
            onChange={(e) => {
              setBodyDraft(e.target.value);
              setSavedFlag(false);
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="cm-page cm-page-tinted">
      <div className="cm-header-zone">
        <header className="cm-topbar">
          <div className="cm-topbar-heading">
            <span className="cm-topbar-title">{t('文档')}</span>
            {activeProject ? (
              <span className="cm-topbar-sub truncate">{activeProject.name}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="cm-icon-btn"
            aria-label={t('同步文档')}
            disabled={syncing}
            onClick={() => void syncNow(true)}
          >
            <RefreshCw size={18} className={syncing ? 'cm-spin' : undefined} />
          </button>
        </header>
      </div>

      {error ? (
        <div className="cm-inline-alert" role="alert">
          {error}
        </div>
      ) : null}

      <div className="cm-scroll-list">
        {loadingDoc ? (
          <div className="cm-empty">
            <RefreshCw size={22} className="cm-spin" />
            <p>{t('正在加载云端文档…')}</p>
          </div>
        ) : docs.length === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">
              <FileText size={24} strokeWidth={1.6} />
            </div>
            <h3>{t('暂无云端文档')}</h3>
            <p>{t('在 PC 端创建并同步的文档页面会显示在这里，支持随身阅读与轻编辑。')}</p>
          </div>
        ) : (
          <div className="cm-doc-list">
            {docs.map((doc) => (
              <button
                key={`${doc.projectId}:${doc.path}`}
                type="button"
                className="cm-doc-card"
                onClick={() => void openDoc(doc)}
              >
                <span className="cm-doc-badge" aria-hidden="true">
                  <FileText size={17} />
                </span>
                <div className="cm-doc-card-body">
                  <strong className="truncate">{doc.title}</strong>
                  <small>{formatDocDate(doc.updatedAt, doc.revision)}</small>
                </div>
                <ChevronRight size={16} className="cm-row-chevron" aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
