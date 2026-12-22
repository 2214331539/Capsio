import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { ArrowUpRight, BookmarkPlus, Check, Send, Sparkles } from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobileChatMessage, MobilePaper } from '../../platform/mobile';
import { useMobileApp } from '../state/MobileContext';

type Turn = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  savedToNote?: boolean;
};

const QUICK_PROMPTS = [
  '用 3 点总结这篇论文的核心贡献与创新点',
  '拆解这篇论文的方法框架与关键公式含义',
  '整理这篇论文的主要实验结论与局限性',
];

export function MobileAssistant({
  paper,
  paperContext,
  currentPage,
  embedded = false,
  initialPrompt = null,
  onSaveToNote,
}: {
  paper?: MobilePaper | null;
  paperContext?: string;
  currentPage?: number;
  embedded?: boolean;
  initialPrompt?: { id: number; text: string; autoSend?: boolean } | null;
  onSaveToNote?: (markdown: string) => Promise<void>;
}) {
  const { backend, models, ensureModels, activeProject } = useMobileApp();
  const [selectedModel, setSelectedModel] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const handledPromptId = useRef<number | null>(null);

  useEffect(() => {
    void ensureModels().then((catalog) => {
      if (!catalog) return;
      const available = catalog.models.filter((m) => m.available);
      const preferred =
        available.find((m) => m.id === catalog.defaultModel)?.id ?? available[0]?.id ?? '';
      setSelectedModel((prev) => prev || preferred);
    });
  }, [ensureModels]);

  useEffect(() => {
    if (!initialPrompt || handledPromptId.current === initialPrompt.id) return;
    handledPromptId.current = initialPrompt.id;
    if (initialPrompt.autoSend) {
      void ensureModels().then((catalog) => {
        const available = catalog?.models.filter((m) => m.available) ?? [];
        const model =
          selectedModel ||
          available.find((m) => m.id === catalog?.defaultModel)?.id ||
          available[0]?.id ||
          '';
        if (model) {
          setSelectedModel((prev) => prev || model);
          void sendPrompt(initialPrompt.text, model);
        } else {
          setDraft(initialPrompt.text);
        }
      });
    } else {
      setDraft(initialPrompt.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [turns, sending]);

  async function sendPrompt(text: string, overrideModel?: string) {
    const clean = text.trim();
    if (!clean || sending) return;
    const model =
      overrideModel || selectedModel || models?.defaultModel || models?.models[0]?.id || '';
    if (!model) {
      setError(t('尚未获取到可用模型，请确认已登录并联网。'));
      return;
    }

    const userTurn: Turn = { id: `u-${Date.now()}`, role: 'user', content: clean };
    const nextTurns = [...turns, userTurn];
    setTurns(nextTurns);
    setDraft('');
    setError('');
    setSending(true);

    try {
      const excerpt = paperContext?.trim();
      const systemContext = paper
        ? `你是 Capsio 学术伴读助手。用户正在移动端阅读论文《${paper.title}》` +
          (paper.authors.length ? `（作者：${paper.authors.slice(0, 5).join(', ')}）` : '') +
          (paper.venue ? `，发表于 ${paper.venue}` : '') +
          (paper.year ? `（${paper.year}）` : '') +
          (currentPage ? `，当前位于第 ${currentPage} 页` : '') +
          `。请用简洁清晰的中文回答，公式使用标准 LaTeX 语法。` +
          (excerpt
            ? `\n\n以下是从该论文 PDF 提取的实际正文节选（含首页与当前阅读页），请严格依据正文回答，未提及的内容请明确说明：\n\n${excerpt}`
            : '')
        : `你是 Capsio 科研助手，当前项目为「${activeProject?.name ?? '研究工作区'}」。请用简洁清晰的中文回答，公式使用标准 LaTeX 语法。`;

      const messages: MobileChatMessage[] = [
        { role: 'system', content: systemContext },
        ...nextTurns.slice(-8).map((turn) => ({
          role: turn.role,
          content: turn.content,
        })),
      ];
      const reply = await backend.askAI(model, messages, 2048);
      setTurns((prev) => [
        ...prev,
        { id: `a-${Date.now()}`, role: 'assistant', content: reply.content },
      ]);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSending(false);
    }
  }

  async function handleSaveReply(turn: Turn) {
    if (!onSaveToNote || turn.savedToNote) return;
    try {
      await onSaveToNote(turn.content);
      setTurns((prev) =>
        prev.map((item) => (item.id === turn.id ? { ...item, savedToNote: true } : item)),
      );
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  const availableModels = (models?.models ?? []).filter((m) => m.available);

  return (
    <div className={embedded ? 'cm-chat-embedded' : 'cm-page cm-page-tinted'}>
      {!embedded ? (
        <div className="cm-header-zone">
          <header className="cm-topbar">
            <div className="cm-topbar-heading">
              <span className="cm-topbar-title">{t('AI 伴读助手')}</span>
              {activeProject ? (
                <span className="cm-topbar-sub truncate">{activeProject.name}</span>
              ) : null}
            </div>
            {availableModels.length > 0 ? (
              <select
                className="cm-model-select"
                aria-label={t('选择模型')}
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
              >
                {availableModels.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            ) : null}
          </header>
        </div>
      ) : availableModels.length > 0 ? (
        <div className="cm-chat-model-bar">
          <select
            className="cm-model-select"
            aria-label={t('选择模型')}
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
          >
            {availableModels.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <div className="cm-chat-messages">
        {turns.length === 0 ? (
          <div className="cm-chat-empty">
            <div className="cm-empty-icon cm-empty-icon-accent">
              <Sparkles size={22} strokeWidth={1.7} />
            </div>
            <h3>{paper ? t('正在伴读当前论文') : t('随时提问科研问题')}</h3>
            {paper ? (
              <p className="cm-chat-context-title">{paper.title}</p>
            ) : (
              <p className="cm-chat-context-title">
                {activeProject
                  ? t('已关联项目「{name}」，可直接讨论论文、公式与实验思路', {
                      name: activeProject.name,
                    })
                  : t('输入论文段落、公式或科研问题，获得简洁清晰的中文解答')}
              </p>
            )}
            <div className="cm-quick-prompts">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="cm-quick-prompt"
                  onClick={() => void sendPrompt(prompt)}
                >
                  <span>{t(prompt)}</span>
                  <ArrowUpRight size={15} className="cm-quick-prompt-arrow" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map((turn) => (
            <div key={turn.id} className={`cm-turn is-${turn.role}`}>
              <div className="cm-turn-bubble">
                {turn.role === 'assistant' ? (
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm, remarkMath]}
                    rehypePlugins={[rehypeKatex]}
                  >
                    {turn.content}
                  </ReactMarkdown>
                ) : (
                  <p>{turn.content}</p>
                )}
              </div>
              {turn.role === 'assistant' && onSaveToNote ? (
                <button
                  type="button"
                  className="cm-save-note-btn"
                  disabled={turn.savedToNote}
                  onClick={() => void handleSaveReply(turn)}
                >
                  {turn.savedToNote ? <Check size={13} /> : <BookmarkPlus size={13} />}
                  <span>{turn.savedToNote ? t('已存入论文笔记') : t('存入论文笔记')}</span>
                </button>
              ) : null}
            </div>
          ))
        )}
        {sending ? (
          <div className="cm-turn is-assistant">
            <div className="cm-turn-bubble cm-thinking">{t('正在思考…')}</div>
          </div>
        ) : null}
        <div ref={endRef} />
      </div>

      {error ? (
        <div className="cm-inline-alert" role="alert">
          {error}
        </div>
      ) : null}

      <form
        className={`cm-chat-composer${embedded ? ' is-embedded' : ''}`}
        onSubmit={(e) => {
          e.preventDefault();
          void sendPrompt(draft);
        }}
      >
        <input
          type="text"
          aria-label={t('向 AI 提问')}
          placeholder={paper ? t('围绕这篇论文提问…') : t('输入问题或粘贴段落…')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button
          type="submit"
          className="cm-send-btn"
          aria-label={t('发送')}
          disabled={sending || !draft.trim()}
        >
          <Send size={16} />
        </button>
      </form>
    </div>
  );
}
