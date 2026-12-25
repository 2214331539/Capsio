import { useEffect, useRef, useState } from 'react';
import { Check, Copy, LoaderCircle, NotebookPen, RotateCw, X } from 'lucide-react';
import { Mascot } from '../components/ai/Mascot';
import { toast } from '../components/feedback';
import { Button } from '../components/primitives';
import { errorMessage } from '../domain/errors';
import type { ModelSettings } from '../domain/workspace';
import { t, translateError } from '../i18n';
import { collaboration, officialModelProblem } from '../platform/collaboration';
import { nativeCredentials } from '../platform/credentials';
import { emit } from '../platform/events';
import { nativeResearch, type ChatStream } from '../platform/research';
import { useOptionalWorkspaceStore } from '../stores/context';
import type { WorkspaceStore } from '../stores/workspace';

function resolveInlineModel(store: WorkspaceStore | null): ModelSettings | null {
  const settings = store?.getState().data?.settings;
  if (!settings) return null;
  if (settings.translationModel?.model) return settings.translationModel;
  const profile = settings.modelProfiles?.find((p) => p.id === settings.defaultModelProfileId);
  if (profile?.model) return profile;
  if (settings.model?.model) {
    return {
      ...settings.model,
      provider: settings.model.provider ?? 'openai',
    };
  }
  return null;
}

function popoverPlacement(box: DOMRect) {
  const width = 360;
  const spaceBelow = window.innerHeight - box.bottom;
  const top = spaceBelow >= 220 ? box.bottom + 8 : Math.max(56, box.top - 220);
  const left = Math.min(
    Math.max(box.left + box.width / 2, width / 2 + 12),
    window.innerWidth - width / 2 - 12,
  );
  return { top, left };
}

/** Zero-OS-permission in-reader quick-translate popover streaming directly from the configured model. */
export function QuickTranslatePopover({
  source,
  page,
  box,
  projectId,
  paperId,
  title,
  readOnly,
  onClose,
}: {
  source: string;
  page: number;
  box: DOMRect;
  projectId: string;
  paperId: string;
  title: string;
  readOnly: boolean;
  onClose(): void;
}) {
  const store = useOptionalWorkspaceStore();
  const ref = useRef<HTMLDivElement>(null);
  const streamRef = useRef<ChatStream | null>(null);
  const [result, setResult] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const down = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const timer = setTimeout(() => window.addEventListener('pointerdown', down, true));
    window.addEventListener('keydown', key);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    setResult('');
    setError('');
    setLoading(true);
    setSaved(false);

    const run = async () => {
      const model = resolveInlineModel(store);
      if (!model) {
        throw new Error(t('请先在「设置 → 翻译」或「AI 模型」配置可用模型。'));
      }
      if (model.provider === 'chatgpt') {
        throw new Error(
          t('ChatGPT 账号仅支持在右侧 AI 助手使用，请在「设置 → 翻译」选择翻译模型。'),
        );
      }
      const isOfficial = model.serviceId === 'capsio';
      let endpoint = model.endpoint;
      let apiKey: string | undefined;
      if (isOfficial) {
        let token = '';
        let statusEndpoint = '';
        try {
          const [loadedToken, status] = await Promise.all([
            collaboration.modelToken(),
            collaboration.status().catch(() => ({ endpoint: '' })),
          ]);
          token = loadedToken?.trim() || '';
          statusEndpoint = status.endpoint || '';
        } catch {
          throw new Error(t('官方模型暂未开放，请在「设置 → 翻译」切换为自有模型。'));
        }
        apiKey = token || undefined;
        if (statusEndpoint) endpoint = statusEndpoint;
        if (!apiKey) throw new Error(t('官方模型暂未开放，请在「设置 → 翻译」切换为自有模型。'));
      } else {
        const loaded = await nativeCredentials.load({
          provider: model.provider,
          endpoint: model.endpoint,
        });
        apiKey = loaded ?? undefined;
        if (!apiKey && model.provider !== 'ollama') {
          throw new Error(t('请先在设置中配置该模型的 API 密钥。'));
        }
      }
      if (!alive) return;
      const request = {
        endpoint,
        apiKey,
        provider: model.provider,
        model: model.model,
        messages: [
          {
            role: 'system' as const,
            content:
              'You are a concise academic translator. Translate the user text accurately into natural Simplified Chinese (or English if the input is already Chinese). Preserve math notation, citations, and technical abbreviations. Output ONLY the translation without commentary.',
          },
          { role: 'user' as const, content: source.slice(0, 4000) },
        ],
      };

      if (nativeResearch.streamAI) {
        let acc = '';
        const stream = nativeResearch.streamAI(request, (delta) => {
          if (!alive) return;
          acc += delta;
          setResult(acc);
        });
        streamRef.current = stream;
        const done = await stream.result;
        if (!alive) return;
        if (done.text) setResult(done.text.trim());
      } else {
        const text = await nativeResearch.askAI(request);
        if (!alive) return;
        setResult(text.trim());
      }
    };

    void run()
      .catch((reason) => {
        if (!alive) return;
        const raw = errorMessage(reason);
        const translated = translateError(raw);
        if (officialModelProblem(raw) === 'service_unavailable') {
          setError(t('官方模型暂未开放，请在「设置 → 翻译」切换为自有模型。'));
        } else {
          setError(translated);
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
      const active = streamRef.current;
      streamRef.current = null;
      if (active) void active.cancel().catch(() => {});
    };
  }, [source, store, attempt]);

  const { top, left } = popoverPlacement(box);

  return (
    <div
      ref={ref}
      className="pdf-quick-translate"
      role="dialog"
      aria-label={t('划词快译')}
      style={{ top, left }}
    >
      <header className="pdf-qt-head">
        <strong>{t('划词快译')}</strong>
        <span className="spacer" />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('重新翻译选段')}
          disabled={loading}
          onClick={() => setAttempt((v) => v + 1)}
        >
          <RotateCw size={13} />
        </Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('关闭')} onClick={onClose}>
          <X size={14} />
        </Button>
      </header>
      <blockquote className="pdf-qt-source">{source}</blockquote>
      <div className="pdf-qt-body">
        {error ? (
          <div className="pdf-qt-error" role="alert">
            <p>{error}</p>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onClose();
                emit('capsio-open-settings', 'translation');
              }}
            >
              {t('更换翻译模型')}
            </Button>
          </div>
        ) : result ? (
          <p className="pdf-qt-result">{result}</p>
        ) : (
          <p className="pdf-qt-loading">
            <LoaderCircle size={14} className="sf-ai-spinner" />
            {t('正在翻译…')}
          </p>
        )}
      </div>
      {result && !error ? (
        <footer className="pdf-qt-actions">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void navigator.clipboard?.writeText(result);
              setCopied(true);
              toast(t('已复制译文'));
            }}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? t('已复制') : t('复制')}
          </Button>
          {!readOnly ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={saved}
              onClick={() => {
                const quote = source
                  .split('\n')
                  .map((line) => `> ${line}`)
                  .join('\n');
                emit('capsio-append-paper-note', {
                  projectId,
                  paperId,
                  markdown: `${quote}\n\n${result}\n\n[${t('页码')} ${page}](capsio-page:${page})`,
                });
                setSaved(true);
              }}
            >
              {saved ? <Check size={13} /> : <NotebookPen size={13} />}
              {saved ? t('已存入笔记') : t('存入笔记')}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              emit('capsio-assistant-ask', {
                scope: projectId,
                draft: `> ${source}\n\n${t('参考译文：')}${result}\n> —— ${title}，${t('第 {page} 页', { page })}\n\n${t('请进一步解析这段内容的技术细节与上下文关联。')}`,
              });
              onClose();
            }}
          >
            <Mascot size={14} />
            {t('深入问 AI')}
          </Button>
        </footer>
      ) : null}
    </div>
  );
}
