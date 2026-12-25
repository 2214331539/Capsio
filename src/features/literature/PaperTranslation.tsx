import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  Clock,
  Download,
  FolderOpen,
  Link2,
  PauseCircle,
} from 'lucide-react';
import { confirmAction } from '../../components/prompts';
import { Button } from '../../components/primitives';
import { Menu, type MenuAnchor } from '../../components/primitives/Menu';
import { toast } from '../../components/feedback';
import type { WorkContext } from '../../domain/context';
import { errorMessage } from '../../domain/errors';
import { t, translateError } from '../../i18n';
import type { LibraryPaper } from '../../platform/library';
import { translator, type TranslationStatus, type Translator } from '../../platform/translator';
import { isMacOS } from '../../platform/os';
import type { RecordStore } from '../../reader/PdfReader';
import {
  isPdfScrollSyncEnabled,
  listenPdfScrollSyncToggle,
  setPdfScrollSyncEnabled,
  translationAsset,
  type PdfSpot,
} from '../../reader/pdf-sync';
import { emit } from '../../platform/events';

const PdfReader = lazy(() => import('../../reader/PdfReader'));
/** A translation finished on another device arrives by sync; look again now and then. */
const POLL = 5000;

/**
 * A paper's full-text translation beside it: a PDF with the original's layout,
 * formulas and figures. Translation happens in the background by itself; opening the
 * pane shows it, or how far it has got and why it may be waiting. It keeps the paper's
 * pages, so it shares the paper's highlights and any place in it is the same place in
 * the paper.
 */
export function PaperTranslation({
  projectId,
  paper,
  title,
  record,
  readOnly = false,
  onLocate,
  onContext,
  engine = translator,
}: {
  projectId: string;
  paper?: LibraryPaper;
  title: string;
  /** The paper's own record: highlights made here are the paper's. */
  record?: RecordStore;
  readOnly?: boolean;
  /** Shows a place of the translation in the paper. */
  onLocate?: (spot: PdfSpot) => void;
  onContext?: (context: WorkContext) => void;
  engine?: Translator;
}) {
  const paperId = paper?.id ?? '';
  const fingerprint = paper?.fingerprint ?? '';
  const [status, setStatus] = useState<TranslationStatus | null>(null);
  const [problem, setProblem] = useState('');
  const [scrollSync, setScrollSync] = useState<boolean>(() => isPdfScrollSyncEnabled());
  const [retranslateAnchor, setRetranslateAnchor] = useState<MenuAnchor | null>(null);
  const done = status?.state === 'done';
  useEffect(() => listenPdfScrollSyncToggle(setScrollSync), []);
  useEffect(() => {
    if (!paperId) return;
    let live = true;
    const show = (value: TranslationStatus) => live && setStatus(value);
    void engine
      .open(projectId, paperId)
      .then(show)
      .catch((reason) =>
        show({
          state: 'failed',
          progress: 0,
          reason: translateError(errorMessage(reason)),
        }),
      );
    const stop = engine.events((event) => {
      if (event.projectId === projectId && event.fingerprint === fingerprint) show(event.status);
    });
    return () => {
      live = false;
      void stop.then((unlisten) => unlisten());
    };
  }, [engine, projectId, paperId, fingerprint]);
  // Progress comes as events; this catches what they cannot: a translation synced from
  // another device, a place in the queue, a pause running out.
  useEffect(() => {
    if (!paperId || done) return;
    const timer = window.setInterval(() => {
      void engine
        .status(projectId, paperId)
        .then(setStatus)
        .catch(() => {});
    }, POLL);
    return () => window.clearInterval(timer);
  }, [engine, projectId, paperId, done]);
  const backend = useMemo(
    () => ({ readPdf: () => engine.pdf(projectId, paperId) }),
    [engine, projectId, paperId],
  );
  async function run(action: () => Promise<void>) {
    setProblem('');
    try {
      await action();
    } catch (reason) {
      setProblem(errorMessage(reason));
    }
  }
  async function retranslate(ignoreCache = false) {
    setRetranslateAnchor(null);
    const promptText = ignoreCache
      ? t('清空本地段落缓存并重新翻译全文？这会重新调用模型翻译所有段落并消耗相应点数/额度。')
      : t('补译这篇论文的遗漏段落？同一模型下已译段落会直接复用本地缓存，仅重新翻译未覆盖部分。');
    if (!(await confirmAction(promptText))) return;
    await run(async () =>
      setStatus(
        ignoreCache
          ? await engine.retranslate(projectId, paperId, { ignoreCache: true })
          : await engine.retranslate(projectId, paperId),
      ),
    );
  }
  const name = t('{title}（译文）', { title });
  const counterpart = useMemo(
    () => (onLocate ? { label: t('原文位置'), locate: onLocate } : undefined),
    [onLocate],
  );

  return (
    <section className="paper-translation" aria-label={t('全文翻译')}>
      {done && paper ? (
        <div className="paper-translation-reader">
          <div className="paper-translation-bar">
            {problem ? (
              <span role="alert">{problem}</span>
            ) : onLocate ? (
              <span className="paper-translation-tip">
                {isMacOS() ? t('⌘ + 点击定位原文') : t('Ctrl + 点击定位原文')}
              </span>
            ) : null}
            {onLocate ? (
              <Button
                variant="ghost"
                size="sm"
                aria-pressed={scrollSync}
                tooltip={scrollSync ? t('关闭原文与译文同步滚动') : t('开启原文与译文同步滚动')}
                onClick={() => setPdfScrollSyncEnabled(!scrollSync)}
              >
                <Link2 size={14} aria-hidden="true" />
                {t('同步滚动')}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                void run(async () => {
                  if (await engine.save(projectId, paperId, name)) toast(t('已导出译文'));
                })
              }
            >
              <Download size={14} aria-hidden="true" />
              {t('导出 PDF')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('在文件管理器中显示')}
              tooltip={t('在文件管理器中显示')}
              onClick={() => void run(() => engine.reveal(projectId, paperId))}
            >
              <FolderOpen size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-haspopup="menu"
              aria-expanded={!!retranslateAnchor}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setRetranslateAnchor({
                  x: rect.left,
                  y: rect.bottom + 4,
                  placement: 'bottom',
                  trigger: event.currentTarget,
                });
              }}
            >
              {t('重新翻译')}
              <ChevronDown size={13} aria-hidden="true" />
            </Button>
            <Menu
              anchor={retranslateAnchor}
              label={t('重新翻译选项')}
              onClose={() => setRetranslateAnchor(null)}
            >
              <Button role="menuitem" variant="ghost" onClick={() => void retranslate(false)}>
                {t('补译遗漏段落（复用缓存）')}
              </Button>
              <Button role="menuitem" variant="ghost" onClick={() => void retranslate(true)}>
                {t('清空缓存重新翻译')}
              </Button>
            </Menu>
          </div>
          <Suspense fallback={<p className="muted">{t('正在打开阅读器…')}</p>}>
            <PdfReader
              assetId={translationAsset(paper.id, fingerprint)}
              paperId={paper.id}
              title={name}
              projectId={projectId}
              backend={backend}
              compact
              record={record}
              readOnly={readOnly}
              onQuote={
                readOnly
                  ? undefined
                  : (text, page) =>
                      emit('capsio-append-paper-note', {
                        projectId,
                        paperId: paper.id,
                        markdown: `> ${text.replaceAll('\n', '\n> ')}\n\n[${t('页码')} ${page}](capsio-page:${page})`,
                      })
              }
              counterpart={counterpart}
              version="translation"
              onContext={(context) => onContext?.(context)}
              onTool={() => {}}
            />
          </Suspense>
        </div>
      ) : (
        <div className="paper-translation-empty" data-state={status?.state ?? 'waiting'}>
          <TranslationWait
            status={status}
            onResume={() =>
              void run(async () => setStatus(await engine.resume(projectId, paperId)))
            }
            onRetry={() => void retranslate()}
            onPrioritize={() =>
              void run(async () => setStatus(await engine.open(projectId, paperId)))
            }
          />
          {problem ? <p role="alert">{problem}</p> : null}
        </div>
      )}
    </section>
  );
}

/** What the pane says before the translation is there. */
/** When a long pause ends, by the clock: "今天 15:30" or "明天 00:01". */
function clock(at: Date) {
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const today = new Date();
  return at.toDateString() === today.toDateString()
    ? t('今天 {time}', { time })
    : t('明天 {time}', { time });
}

function stageLabel(stage: string | undefined): string | null {
  const key = (stage ?? '').trim().toLowerCase();
  if (!key) return null;
  if (key.includes('retrying connection')) return t('模型连接波动，正在重试…');
  if (key.includes('retrying rate')) return t('请求限流，正在等待重试…');
  if (key.includes('retry')) return t('正在补译遗漏段落');
  if (
    key.includes('parse') ||
    key.includes('layout') ||
    key.includes('table') ||
    key.includes('scanned') ||
    key.includes('formula') ||
    (key.includes('paragraph') && !key.includes('translate'))
  )
    return t('正在解析论文版面');
  if (key.includes('translate') || key.includes('term')) return t('正在翻译正文');
  if (
    key.includes('typeset') ||
    key.includes('font') ||
    key.includes('drawing') ||
    key.includes('save') ||
    key.includes('merge')
  )
    return t('正在合成译文 PDF');
  return null;
}

function TranslationWait({
  status,
  onResume,
  onRetry,
  onPrioritize,
}: {
  status: TranslationStatus | null;
  onResume(): void;
  onRetry(): void;
  onPrioritize(): void;
}) {
  if (status?.state === 'paused') {
    const seconds = status.resumeIn ?? 0;
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    // Limits and quotas are the account's; a missing or misconfigured model points to translation settings.
    const account = status.pause === 'daily' || status.pause === 'quota' || status.pause === 'plan';
    const changeModel =
      status.pause === 'model' || status.pause === 'account' || status.pause === 'plan';
    return (
      <>
        <PauseCircle size={22} aria-hidden="true" />
        <p role="status">
          <strong>
            {t('翻译暂停：{reason}', {
              reason: status.reason ? translateError(status.reason) : t('模型暂时不可用'),
            })}
          </strong>
        </p>
        <p>
          {minutes > 60
            ? t('{time} 自动继续', {
                time: clock(new Date(Math.round((Date.now() + seconds * 1000) / 60_000) * 60_000)),
              })
            : t('{minutes} 分钟后自动重试', { minutes })}
        </p>
        <div className="paper-translation-actions">
          {changeModel ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() => emit('capsio-open-settings', 'translation')}
            >
              {t('更换翻译模型')}
            </Button>
          ) : null}
          {account ? (
            <Button
              size="sm"
              variant={changeModel ? 'secondary' : 'primary'}
              onClick={() => emit('capsio-open-settings', 'account')}
            >
              {t('查看用量')}
            </Button>
          ) : null}
          <Button size="sm" onClick={onResume}>
            {t('立即重试')}
          </Button>
        </div>
      </>
    );
  }
  if (status?.state === 'failed')
    return (
      <>
        <AlertCircle size={22} aria-hidden="true" />
        <p role="status">
          <strong>{t('这篇论文没能翻译出来')}</strong>
        </p>
        {status.reason ? <p>{translateError(status.reason)}</p> : null}
        <div className="paper-translation-actions">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => emit('capsio-open-settings', 'translation')}
          >
            {t('更换翻译模型')}
          </Button>
          <Button size="sm" onClick={onRetry}>
            {t('重新翻译')}
          </Button>
        </div>
      </>
    );
  const translating = status?.state === 'translating';
  const progress = translating ? Math.max(0, Math.min(100, status.progress)) : 0;
  const ahead = status?.state === 'waiting' ? (status.ahead ?? 0) : 0;
  const known = translating && progress > 0;
  const stage = translating ? stageLabel(status?.stage) : null;
  return (
    <>
      {ahead > 0 ? <Clock size={22} aria-hidden="true" /> : null}
      <div
        className="paper-translation-progress"
        role="progressbar"
        aria-label={t('翻译进度')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? Math.round(progress) : undefined}
        data-indeterminate={!known || undefined}
      >
        <span style={{ width: `${known ? progress : 30}%` }} />
      </div>
      <p role="status">
        {translating
          ? known
            ? stage
              ? `${stage} ${Math.round(progress)}%`
              : t('正在翻译 {progress}%', { progress: Math.round(progress) })
            : (stage ?? t('正在翻译…'))
          : ahead > 0
            ? t('排队中，前面还有 {count} 篇', { count: ahead })
            : t('准备翻译…')}
      </p>
      {ahead > 1 ? (
        <div className="paper-translation-actions">
          <Button size="sm" variant="secondary" onClick={onPrioritize}>
            {t('优先翻译这篇')}
          </Button>
        </div>
      ) : null}
      <p className="paper-translation-hint">{t('翻译在后台进行，可以先去做别的。')}</p>
    </>
  );
}
