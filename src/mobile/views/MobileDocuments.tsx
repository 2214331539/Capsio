import { useState } from 'react';
import { ArrowLeft, Check, ChevronRight, FileText, Plus, RefreshCw, Save } from 'lucide-react';
import type { Block, Inline } from '../../domain/docs';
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

function newBlockId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 12)
    : `b-${Math.random().toString(36).slice(2, 10)}`;
}

function capsioInlineToText(items: Inline[] | undefined): string {
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      if ('text' in item) return String(item.text ?? '');
      if (item.type === 'math') return `$${item.latex ?? ''}$`;
      if (item.type === 'mention')
        return item.kind === 'page' ? `[[${item.label}]]` : `@${item.label}`;
      if (item.type === 'break') return '\n';
      return '';
    })
    .join('');
}

function capsioBlocksToText(blocks: Block[], depth = 0): string {
  const pad = '  '.repeat(depth);
  const out: string[] = [];
  let num = 0;
  blocks.forEach((block, idx) => {
    if (!block || typeof block !== 'object') return;
    num = block.type === 'numbered' ? (blocks[idx - 1]?.type === 'numbered' ? num + 1 : 1) : 0;
    const text = capsioInlineToText(block.content);
    const props = block.props ?? {};
    const children = block.children?.length ? capsioBlocksToText(block.children, depth + 1) : '';
    let line = '';
    switch (block.type) {
      case 'heading': {
        const level = Math.min(3, Math.max(1, Number(props.level ?? 2)));
        line = `${'#'.repeat(level)} ${text}`;
        break;
      }
      case 'bullet':
        line = `${pad}- ${text}${children ? `\n${children}` : ''}`;
        break;
      case 'numbered':
        line = `${pad}${num}. ${text}${children ? `\n${children}` : ''}`;
        break;
      case 'todo':
        line = `${pad}- [${props.checked ? 'x' : ' '}] ${text}${children ? `\n${children}` : ''}`;
        break;
      case 'quote':
        line = `> ${text}${children ? `\n> ${children}` : ''}`;
        break;
      case 'callout':
        line = `> ${String(props.emoji ?? '💡')} ${text}`;
        break;
      case 'divider':
        line = '---';
        break;
      case 'code': {
        const lang = typeof props.language === 'string' ? props.language : '';
        line = `\`\`\`${lang}\n${String(props.text ?? '')}\n\`\`\``;
        break;
      }
      case 'math':
        line = `$$\n${String(props.latex ?? '')}\n$$`;
        break;
      case 'image':
        line = `![${String(props.caption ?? '')}](${String(props.asset ?? '')})`;
        break;
      case 'table': {
        const rows = (props.rows as Inline[][][] | undefined) ?? [];
        if (rows.length) {
          line = rows
            .map((row) => `| ${row.map((cell) => capsioInlineToText(cell)).join(' | ')} |`)
            .join('\n');
        }
        break;
      }
      case 'paper':
      case 'paperNote':
      case 'file':
        line = `[${String(props.title || props.path || '')}](${String(props.path ?? '')})`;
        break;
      case 'link':
        line = `[${String(props.title || props.url || '')}](${String(props.url ?? '')})`;
        break;
      case 'attachment':
        line = `[${String(props.name ?? '')}](${String(props.asset ?? '')})`;
        break;
      default:
        line = children ? `${text}\n${children}` : text;
        break;
    }
    out.push(line);
  });
  return out.join('\n\n').trim();
}

function plainTextToCapsioBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  let para: string[] = [];

  const flushPara = () => {
    const joined = para.join('\n').trim();
    para = [];
    if (joined) {
      blocks.push({ id: newBlockId(), type: 'paragraph', content: [{ text: joined }] });
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      i += 1;
      continue;
    }
    const fence = /^```([^\s`]*)\s*$/.exec(trimmed);
    if (fence) {
      flushPara();
      const lang = fence[1] || null;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== '```') {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({
        id: newBlockId(),
        type: 'code',
        props: { language: lang, text: body.join('\n') },
      });
      continue;
    }
    if (trimmed === '$$') {
      flushPara();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== '$$') {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ id: newBlockId(), type: 'math', props: { latex: body.join('\n') } });
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      flushPara();
      blocks.push({ id: newBlockId(), type: 'divider' });
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushPara();
      blocks.push({
        id: newBlockId(),
        type: 'heading',
        props: { level: Math.min(3, heading[1].length) },
        content: heading[2] ? [{ text: heading[2] }] : [],
      });
      i += 1;
      continue;
    }
    const todo = /^-\s+\[([ xX])\]\s+(.*)$/.exec(trimmed);
    if (todo) {
      flushPara();
      blocks.push({
        id: newBlockId(),
        type: 'todo',
        props: { checked: todo[1].toLowerCase() === 'x' },
        content: [{ text: todo[2] }],
      });
      i += 1;
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      flushPara();
      blocks.push({ id: newBlockId(), type: 'bullet', content: [{ text: bullet[1] }] });
      i += 1;
      continue;
    }
    const numbered = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (numbered) {
      flushPara();
      blocks.push({ id: newBlockId(), type: 'numbered', content: [{ text: numbered[1] }] });
      i += 1;
      continue;
    }
    const img = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(trimmed);
    if (img) {
      flushPara();
      blocks.push({
        id: newBlockId(),
        type: 'image',
        props: { asset: img[2], width: 1, ...(img[1] ? { caption: img[1] } : {}) },
      });
      i += 1;
      continue;
    }
    if (trimmed.startsWith('> ')) {
      flushPara();
      blocks.push({ id: newBlockId(), type: 'quote', content: [{ text: trimmed.slice(2) }] });
      i += 1;
      continue;
    }
    para.push(line);
    i += 1;
  }
  flushPara();
  return blocks;
}

function isCapsioBlockDoc(doc: Record<string, unknown>): boolean {
  return Array.isArray(doc.blocks) || doc.schema === 1;
}

/** Extracts readable plain-text Markdown from a Capsio Page (`blocks[]`) or legacy TipTap JSON. */
export function tiptapToPlainText(doc: Record<string, unknown>): string {
  if (isCapsioBlockDoc(doc)) {
    return capsioBlocksToText(Array.isArray(doc.blocks) ? (doc.blocks as Block[]) : []);
  }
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

/** Converts edited text back into Capsio Block Page JSON (or legacy TipTap when opened as TipTap). */
export function plainTextToTiptap(
  original: Record<string, unknown>,
  title: string,
  text: string,
): Record<string, unknown> {
  if (isCapsioBlockDoc(original)) {
    return {
      ...original,
      schema: 1,
      title: title.trim() || String(original.title ?? '未命名文档'),
      blocks: plainTextToCapsioBlocks(text),
      updatedAt: new Date().toISOString(),
    };
  }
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

  function createNewDoc() {
    if (!activeProject) return;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `doc-${Date.now()}`;
    const now = new Date().toISOString();
    const fresh: MobileDocument = {
      projectId: activeProject.id,
      path: `${id}.json`,
      title: t('未命名文档'),
      revision: 0,
      content: {
        schema: 1,
        id,
        title: t('未命名文档'),
        parent: null,
        order: now,
        createdAt: now,
        updatedAt: now,
        blocks: [],
      },
      syncState: 'pending',
    };
    setError('');
    setSavedFlag(false);
    setOpened(fresh);
    setTitleDraft(fresh.title);
    setBodyDraft('');
    setSyncState('pending');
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
          <div className="cm-topbar-actions">
            {activeProject ? (
              <button
                type="button"
                className="cm-icon-btn"
                aria-label={t('新建文档')}
                onClick={createNewDoc}
              >
                <Plus size={19} />
              </button>
            ) : null}
            <button
              type="button"
              className="cm-icon-btn"
              aria-label={t('同步文档')}
              disabled={syncing}
              onClick={() => void syncNow(true)}
            >
              <RefreshCw size={18} className={syncing ? 'cm-spin' : undefined} />
            </button>
          </div>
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
