import { useCallback, useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  Activity,
  Check,
  CheckCircle2,
  CloudDownload,
  Compass,
  ExternalLink,
  EyeOff,
  FlaskConical,
  GitBranch,
  RefreshCw,
  Search,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobileRadarFeed, MobileRadarPaper, MobileRun } from '../../platform/mobile';
import { BottomSheet } from '../components/BottomSheet';
import { useMobileApp } from '../state/MobileContext';

type DiscoverTab = 'radar' | 'experiments';

function statusMeta(status: string): { label: string; tone: 'running' | 'ok' | 'fail' | 'muted' } {
  const lower = status.toLowerCase();
  if (lower === 'running' || lower === 'queued' || lower === 'starting') {
    return { label: t('运行中'), tone: 'running' };
  }
  if (lower === 'completed' || lower === 'succeeded' || lower === 'success' || lower === 'done') {
    return { label: t('已完成'), tone: 'ok' };
  }
  if (lower === 'failed' || lower === 'error') {
    return { label: t('失败'), tone: 'fail' };
  }
  return { label: t('已停止'), tone: 'muted' };
}

function formatShortTime(raw: string | null): string {
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function MobileDiscover() {
  const {
    backend,
    activeProject,
    activeProjectId,
    experiments,
    syncing,
    syncNow,
    models,
    ensureModels,
    refreshProjectContent,
    refreshCacheStats,
  } = useMobileApp();

  const [tab, setTab] = useState<DiscoverTab>('radar');
  const [feed, setFeed] = useState<MobileRadarFeed | null>(null);
  const [queryInput, setQueryInput] = useState('');
  const [loadingFeed, setLoadingFeed] = useState(false);
  const [feedError, setFeedError] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [digestPaper, setDigestPaper] = useState<MobileRadarPaper | null>(null);
  const [digestText, setDigestText] = useState('');
  const [digestLoading, setDigestLoading] = useState(false);
  const [digestError, setDigestError] = useState('');

  const [selectedExpId, setSelectedExpId] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'ok' | 'fail'>('all');

  const loadRadar = useCallback(
    async (forceRefresh = false, customQuery?: string) => {
      if (!activeProjectId) {
        setFeed(null);
        return;
      }
      setLoadingFeed(true);
      setFeedError('');
      try {
        const next = await backend.radarFeed(activeProjectId, customQuery, forceRefresh);
        setFeed(next);
      } catch (reason) {
        setFeedError(errorMessage(reason));
      } finally {
        setLoadingFeed(false);
      }
    },
    [activeProjectId, backend],
  );

  useEffect(() => {
    if (tab === 'radar' && activeProjectId) {
      void loadRadar(false);
    }
  }, [activeProjectId, loadRadar, tab]);

  async function handleSaveRecommended(paper: MobileRadarPaper) {
    if (!activeProjectId || savingId || paper.saved) return;
    const targetUrl = paper.pdfUrl || paper.url;
    if (!targetUrl) {
      setFeedError(t('该论文暂无可用的下载链接。'));
      return;
    }
    setSavingId(paper.id);
    setFeedError('');
    try {
      await backend.saveRadarPaper(activeProjectId, '', paper.id, targetUrl, paper.title);
      setFeed((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) =>
                item.id === paper.id ? { ...item, saved: true } : item,
              ),
            }
          : prev,
      );
      await Promise.all([refreshProjectContent(activeProjectId), refreshCacheStats()]);
    } catch (reason) {
      setFeedError(errorMessage(reason));
    } finally {
      setSavingId(null);
    }
  }

  async function handleDismiss(paper: MobileRadarPaper) {
    if (!activeProjectId) return;
    setFeed((prev) =>
      prev ? { ...prev, items: prev.items.filter((item) => item.id !== paper.id) } : prev,
    );
    try {
      await backend.dismissRadarPaper(activeProjectId, paper.id);
    } catch {
      // Non-blocking dismiss.
    }
  }

  async function handleQuickDigest(paper: MobileRadarPaper) {
    setDigestPaper(paper);
    setDigestText('');
    setDigestError('');
    setDigestLoading(true);
    try {
      const catalog = models ?? (await ensureModels());
      const available = catalog?.models.filter((m) => m.available) ?? [];
      const model =
        available.find((m) => m.id === catalog?.defaultModel)?.id ?? available[0]?.id ?? '';
      if (!model) {
        setDigestError(t('尚未获取到可用模型，请确认已登录并联网。'));
        return;
      }
      const reply = await backend.askAI(
        model,
        [
          {
            role: 'system',
            content:
              '你是 Capsio 学术情报速读助手。请结合当前研究项目，用简洁中文从「核心问题」「关键方法」「与本项目的关联价值」三点输出论文速读，不超过 280 字。',
          },
          {
            role: 'user',
            content:
              `当前项目：${activeProject?.name ?? '科研项目'}\n` +
              `论文标题：${paper.title}\n` +
              `来源：${paper.venue ?? '预印本'}（${paper.published ?? '未知'}）\n` +
              `摘要：${paper.abstractText || '暂无摘要'}`,
          },
        ],
        700,
      );
      setDigestText(reply.content);
    } catch (reason) {
      setDigestError(errorMessage(reason));
    } finally {
      setDigestLoading(false);
    }
  }

  const runs = useMemo(() => experiments?.runs ?? [], [experiments]);
  const expList = useMemo(() => experiments?.experiments ?? [], [experiments]);

  const runStats = useMemo(() => {
    let running = 0;
    let completed = 0;
    let failed = 0;
    for (const run of runs) {
      const tone = statusMeta(run.status).tone;
      if (tone === 'running') running += 1;
      else if (tone === 'ok') completed += 1;
      else if (tone === 'fail') failed += 1;
    }
    return { total: runs.length, running, completed, failed };
  }, [runs]);

  const filteredRuns = useMemo(() => {
    return runs.filter((run: MobileRun) => {
      if (selectedExpId && run.experimentId !== selectedExpId) return false;
      if (statusFilter !== 'all' && statusMeta(run.status).tone !== statusFilter) return false;
      return true;
    });
  }, [runs, selectedExpId, statusFilter]);

  return (
    <div className="cm-page cm-page-tinted">
      <div className="cm-header-zone">
        <header className="cm-topbar">
          <div className="cm-topbar-heading">
            <span className="cm-topbar-title">{t('发现')}</span>
            {activeProject ? (
              <span className="cm-topbar-sub truncate">{activeProject.name}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="cm-icon-btn"
            aria-label={tab === 'radar' ? t('刷新每日推荐') : t('同步实验状态')}
            disabled={tab === 'radar' ? loadingFeed : syncing}
            onClick={() => {
              if (tab === 'radar') void loadRadar(true, queryInput.trim() || undefined);
              else void syncNow(true);
            }}
          >
            <RefreshCw
              size={18}
              className={(tab === 'radar' ? loadingFeed : syncing) ? 'cm-spin' : undefined}
            />
          </button>
        </header>

        <div className="cm-discover-switcher">
          <div className="cm-segment-tabs" role="tablist" aria-label={t('发现视图')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'radar'}
              className={tab === 'radar' ? 'is-active' : undefined}
              onClick={() => setTab('radar')}
            >
              <Compass size={14} />
              <span>{t('每日推荐')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'experiments'}
              className={tab === 'experiments' ? 'is-active' : undefined}
              onClick={() => setTab('experiments')}
            >
              <FlaskConical size={14} />
              <span>
                {t('实验看板')} ({runStats.total})
              </span>
            </button>
          </div>
        </div>

        {tab === 'radar' ? (
          <form
            className="cm-search-bar cm-search-bar-padded"
            onSubmit={(e) => {
              e.preventDefault();
              void loadRadar(true, queryInput.trim() || undefined);
            }}
          >
            <Search size={15} className="cm-search-icon" aria-hidden="true" />
            <input
              type="search"
              aria-label={t('自定义推荐主题关键词')}
              placeholder={
                feed?.query
                  ? t('当前主题：{query}（输入关键词切换）', { query: feed.query })
                  : t('输入研究主题关键词检索最新论文…')
              }
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
            />
          </form>
        ) : null}
      </div>

      {tab === 'radar' ? (
        <>
          {feedError ? (
            <div className="cm-inline-alert" role="alert">
              {feedError}
            </div>
          ) : null}

          <div className="cm-scroll-list">
            {!activeProjectId ? (
              <div className="cm-empty">
                <div className="cm-empty-icon">
                  <Compass size={24} strokeWidth={1.6} />
                </div>
                <h3>{t('请先同步或选择云端项目')}</h3>
                <p>{t('Capsio 会根据你的项目方向与文献库自动推送最新相关论文。')}</p>
              </div>
            ) : loadingFeed && !feed ? (
              <div className="cm-empty">
                <RefreshCw size={22} className="cm-spin" />
                <p>{t('正在拉取今日前沿论文推荐…')}</p>
              </div>
            ) : !feed || feed.items.length === 0 ? (
              <div className="cm-empty">
                <div className="cm-empty-icon">
                  <Compass size={24} strokeWidth={1.6} />
                </div>
                <h3>{t('暂无新的推荐论文')}</h3>
                <p>{t('试试上方输入自定义英文主题关键词，或点击右上角重新刷新。')}</p>
              </div>
            ) : (
              <div className="cm-radar-list">
                <div className="cm-radar-caption">
                  <span className="truncate">{t('主题：{query}', { query: feed.query })}</span>
                  <small>{formatShortTime(feed.refreshedAt)}</small>
                </div>
                {feed.items.map((paper) => {
                  const expanded = expandedId === paper.id;
                  const saving = savingId === paper.id;
                  return (
                    <article key={paper.id} className="cm-radar-card">
                      <h4 className="cm-radar-title">{paper.title}</h4>
                      <div className="cm-radar-meta">
                        {paper.authors.length > 0 ? (
                          <span>
                            {paper.authors.slice(0, 3).join(', ')}
                            {paper.authors.length > 3 ? ' et al.' : ''}
                          </span>
                        ) : null}
                        {paper.venue ? <span className="cm-tag">{paper.venue}</span> : null}
                        {paper.published ? (
                          <span className="cm-tag">{paper.published}</span>
                        ) : null}
                        {typeof paper.citations === 'number' && paper.citations > 0 ? (
                          <span className="cm-tag">
                            {t('引用 {count}', { count: paper.citations })}
                          </span>
                        ) : null}
                      </div>
                      {paper.abstractText ? (
                        <p
                          className={`cm-radar-abstract${expanded ? ' is-expanded' : ''}`}
                          onClick={() => setExpandedId(expanded ? null : paper.id)}
                        >
                          {paper.abstractText}
                        </p>
                      ) : null}
                      <div className="cm-radar-actions">
                        <button
                          type="button"
                          className={`cm-btn-compact ${paper.saved ? 'cm-btn-secondary' : 'cm-btn-primary'}`}
                          disabled={paper.saved || saving || (!paper.pdfUrl && !paper.url)}
                          onClick={() => void handleSaveRecommended(paper)}
                        >
                          {paper.saved ? <Check size={14} /> : <CloudDownload size={14} />}
                          <span>
                            {paper.saved
                              ? t('已收藏入库')
                              : saving
                                ? t('入库中…')
                                : t('收藏入库')}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="cm-btn-secondary cm-btn-compact"
                          onClick={() => void handleQuickDigest(paper)}
                        >
                          <Sparkles size={14} />
                          <span>{t('AI 速读')}</span>
                        </button>
                        <div className="cm-radar-actions-end">
                          {paper.url ? (
                            <button
                              type="button"
                              className="cm-icon-btn cm-icon-sm"
                              aria-label={t('在浏览器中打开原文')}
                              onClick={() => void backend.openExternalUrl(paper.url)}
                            >
                              <ExternalLink size={15} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="cm-icon-btn cm-icon-sm"
                            aria-label={t('不感兴趣')}
                            onClick={() => void handleDismiss(paper)}
                          >
                            <EyeOff size={15} />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="cm-scroll-list cm-exp-board">
          <div className="cm-stat-grid" aria-label={t('实验概览')}>
            <div className="cm-stat-card">
              <small>{t('实验组')}</small>
              <strong>{expList.length}</strong>
            </div>
            <div className="cm-stat-card is-running">
              <small>{t('运行中')}</small>
              <strong>{runStats.running}</strong>
            </div>
            <div className="cm-stat-card is-ok">
              <small>{t('已完成')}</small>
              <strong>{runStats.completed}</strong>
            </div>
            <div className="cm-stat-card is-fail">
              <small>{t('失败')}</small>
              <strong>{runStats.failed}</strong>
            </div>
          </div>

          {expList.length > 0 ? (
            <div className="cm-chip-strip cm-chip-strip-flush" role="toolbar" aria-label={t('按实验筛选')}>
              <button
                type="button"
                className={`cm-chip${selectedExpId === '' ? ' is-active' : ''}`}
                onClick={() => setSelectedExpId('')}
              >
                {t('全部实验')}
              </button>
              {expList.map((exp) => (
                <button
                  key={exp.id}
                  type="button"
                  className={`cm-chip${selectedExpId === exp.id ? ' is-active' : ''}`}
                  onClick={() => setSelectedExpId(exp.id === selectedExpId ? '' : exp.id)}
                >
                  {exp.name} ({exp.runCount})
                </button>
              ))}
            </div>
          ) : null}

          <div className="cm-chip-strip cm-chip-strip-flush" role="toolbar" aria-label={t('按状态筛选')}>
            {(
              [
                ['all', t('全部状态')],
                ['running', t('运行中')],
                ['ok', t('已完成')],
                ['fail', t('失败')],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`cm-chip${statusFilter === key ? ' is-active' : ''}`}
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {filteredRuns.length === 0 ? (
            <div className="cm-empty">
              <div className="cm-empty-icon">
                <FlaskConical size={24} strokeWidth={1.6} />
              </div>
              <h3>{t('暂无云端实验记录')}</h3>
              <p>
                {t(
                  '在 PC 端 Capsio 运行实验或记录指标并同步云端后，你可以在手机端随时查看运行状态与关键指标。',
                )}
              </p>
            </div>
          ) : (
            <div className="cm-run-list">
              {filteredRuns.map((run) => {
                const badge = statusMeta(run.status);
                return (
                  <article key={run.id} className="cm-run-card">
                    <div className="cm-run-head">
                      <strong className="truncate">{run.name}</strong>
                      <span className={`cm-status-pill is-${badge.tone}`}>
                        {badge.tone === 'running' ? (
                          <Activity size={12} />
                        ) : badge.tone === 'ok' ? (
                          <CheckCircle2 size={12} />
                        ) : badge.tone === 'fail' ? (
                          <XCircle size={12} />
                        ) : null}
                        <span>{badge.label}</span>
                      </span>
                    </div>

                    <div className="cm-paper-badges">
                      {run.model ? <span className="cm-tag">{run.model}</span> : null}
                      {run.dataset ? <span className="cm-tag">{run.dataset}</span> : null}
                      {run.branch ? (
                        <span className="cm-tag">
                          <GitBranch size={11} aria-hidden="true" />
                          {run.branch}
                          {run.gitCommit ? `@${run.gitCommit.slice(0, 7)}` : ''}
                        </span>
                      ) : null}
                      {run.exitCode !== null ? (
                        <span className="cm-tag">exit {run.exitCode}</span>
                      ) : null}
                      {run.updatedAt ? (
                        <span className="cm-size-meta">{formatShortTime(run.updatedAt)}</span>
                      ) : null}
                    </div>

                    {run.metrics.length > 0 ? (
                      <div className="cm-metric-grid">
                        {run.metrics.map((m) => (
                          <div key={m.name} className="cm-metric-pill">
                            <small>{m.name}</small>
                            <strong>{m.value}</strong>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {run.notes ? <p className="cm-run-notes">{run.notes}</p> : null}
                  </article>
                );
              })}
              <p className="cm-muted-line cm-board-foot">
                {t('实验状态与指标由 PC 端实时同步，移动端为只读看板。')}
              </p>
            </div>
          )}
        </div>
      )}

      <BottomSheet
        open={!!digestPaper}
        title={t('AI 论文速读')}
        subtitle={digestPaper?.title}
        onClose={() => setDigestPaper(null)}
      >
        <div className="cm-translate-sheet">
          {digestError ? (
            <div className="cm-inline-alert" role="alert">
              {digestError}
            </div>
          ) : digestLoading ? (
            <div className="cm-translate-loading">
              <RefreshCw size={16} className="cm-spin" />
              <span>{t('正在生成项目关联速读…')}</span>
            </div>
          ) : digestText ? (
            <div className="cm-translate-result">
              <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>
                {digestText}
              </ReactMarkdown>
            </div>
          ) : null}
          {digestPaper && !digestPaper.saved && (digestPaper.pdfUrl || digestPaper.url) ? (
            <button
              type="button"
              className="cm-btn-primary"
              disabled={savingId === digestPaper.id}
              onClick={() => void handleSaveRecommended(digestPaper)}
            >
              <CloudDownload size={15} />
              <span>{t('收藏入库并同步到 PC 翻译')}</span>
            </button>
          ) : null}
        </div>
      </BottomSheet>
    </div>
  );
}
