import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { ArrowDown, FileText, RefreshCw, Sparkles, Square } from 'lucide-react';
import { Button } from '../../components/primitives';
import { Modal } from '../../components/Modal';
import { t, translateError } from '../../i18n';
import { emit } from '../../platform/events';
import type { ResearchFile } from '../../platform/research';
import { experimentApi, experimentOutput, type Execution } from '../../stores/executions';
import { statusLabel } from '../../domain/experiments';
import { errorMessage } from '../../domain/errors';
import { displayPath } from '../../platform/os';
import './experiments.css';

export function ExecutionPanel({
  run,
  tab = 'logs',
  onMetrics,
}: {
  run?: Execution;
  tab?: string;
  onMetrics?: (metrics: { name: string; value: number }[]) => Promise<void>;
}) {
  const identity = useRef(run?.id);
  identity.current = run?.id;
  const [log, setLog] = useState('');
  const [files, setFiles] = useState<ResearchFile[]>([]);
  const [error, setError] = useState('');
  const [artifact, setArtifact] = useState<{ path: string; content: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const [stopping, setStopping] = useState(false);
  const outputRevision = useStore(experimentOutput, (s) => s.revisions[run?.id ?? ''] ?? 0);
  const logTicket = useRef(0);
  const logRef = useRef<HTMLPreElement>(null);
  const followLog = useRef(true);
  // The log follows its end; scrolling up lets go and offers the way back.
  const [behind, setBehind] = useState(false);
  const runId = run?.id;
  const runStatus = run?.status;
  useEffect(() => {
    if (!runId || tab !== 'logs' || !outputRevision) return;
    let alive = true;
    const ticket = ++logTicket.current;
    void experimentApi
      .log(runId)
      .then((text) => {
        if (alive && ticket === logTicket.current) setLog(text);
      })
      .catch((e) => {
        if (alive) setError(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, [runId, tab, outputRevision]);
  useEffect(() => {
    if (followLog.current && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);
  useEffect(() => {
    setLog('');
    setFiles([]);
    setError('');
    setArtifact(null);
    setStopping(false);
    followLog.current = true;
    setBehind(false);
    if (!runId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        if (tab === 'logs') {
          const ticket = ++logTicket.current;
          const text = await experimentApi.log(runId!);
          if (alive && ticket === logTicket.current) setLog(text);
        }
        if (tab === 'artifacts') {
          const result = await experimentApi.artifacts(runId!);
          if (alive) setFiles(result.filter((f) => f.kind === 'file'));
        }
        if (alive) setError('');
      } catch (e) {
        if (alive) setError(errorMessage(e));
      }
      if (alive && runStatus === 'running') timer = setTimeout(() => void read(), 1000);
    }
    void read();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [runId, runStatus, tab, revision]);
  if (!run) return <p className="sf-experiment-empty">{t('尚无本地运行')}</p>;
  function diagnoseFailure() {
    if (!run) return;
    const tail = log.trim().split('\n').slice(-80).join('\n').slice(-4000);
    const lines = [
      t('请帮我诊断这次实验运行失败的原因并给出修复建议：'),
      '',
      `- ${t('运行')}：${run.name} (${run.id.slice(0, 8)})`,
      `- ${t('可执行程序')}：\`${run.executable} ${run.configuration.args.join(' ')}\``.trim(),
      `- ${t('工作目录')}：\`${String(run.directory ?? '')}\``,
      run.exitCode != null ? `- ${t('退出码')}：${run.exitCode}` : '',
      run.error ? `- ${t('错误')}：${run.error}` : '',
      tail ? `\n\`\`\`text\n${tail}\n\`\`\`` : '',
    ].filter(Boolean);
    emit('capsio-assistant-ask', { scope: run.project, draft: lines.join('\n') });
  }
  return (
    <div className="sf-execution-panel">
      <div className="sf-execution-toolbar">
        <code>{run.id.slice(0, 8)}</code>
        <span>{statusLabel(run.status)}</span>
        <span className="spacer" />
        {run.status === 'failed' || run.error ? (
          <Button
            size="sm"
            variant="primary"
            tooltip={t('将报错日志发送给 AI 助手诊断原因')}
            onClick={diagnoseFailure}
          >
            <Sparkles size={13} />
            {t('AI 诊断报错')}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          iconOnly
          aria-label={t('刷新运行输出')}
          onClick={() => setRevision((v) => v + 1)}
        >
          <RefreshCw size={14} />
        </Button>
        {run.status === 'running' && (
          <Button
            disabled={stopping}
            onClick={async () => {
              setStopping(true);
              try {
                await experimentApi.stop(run.id);
              } catch (e) {
                if (identity.current === run.id) {
                  setError(errorMessage(e));
                  setStopping(false);
                }
              }
            }}
          >
            <Square size={12} />
            {t(stopping ? '停止中…' : '停止')}
          </Button>
        )}
      </div>
      {error || run.error ? <p role="alert">{translateError(error || run.error || '')}</p> : null}
      {tab === 'logs' && (
        <div className="sf-execution-log-wrap">
          <pre
            ref={logRef}
            className="sf-execution-log"
            aria-label={t('只读运行日志')}
            onScroll={(event) => {
              const el = event.currentTarget;
              followLog.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              setBehind(!followLog.current);
            }}
          >
            {log || t('暂无输出')}
          </pre>
          {behind ? (
            <Button
              className="sf-log-latest"
              onClick={() => {
                const el = logRef.current;
                followLog.current = true;
                setBehind(false);
                if (el) el.scrollTop = el.scrollHeight;
              }}
            >
              <ArrowDown size={13} />
              {t('回到最新')}
            </Button>
          ) : null}
        </div>
      )}
      {tab === 'environment' && (
        <dl className="sf-execution-definition">
          <dt>{t('可执行程序')}</dt>
          <dd>{run.executable}</dd>
          <dt>{t('参数')}</dt>
          <dd>
            <code>{JSON.stringify(run.configuration.args)}</code>
          </dd>
          <dt>{t('工作目录')}</dt>
          <dd>{displayPath(String(run.directory ?? ''))}</dd>
          <dt>Worktree</dt>
          <dd>{run.workspaceRoot || run.source?.workspaceRoot || t('未记录')}</dd>
          <dt>{t('分支')}</dt>
          <dd>{run.branch || t('未记录')}</dd>
          <dt>{t('平台')}</dt>
          <dd>{run.platform}</dd>
          <dt>{t('执行权限')}</dt>
          <dd>
            {t(
              run.permission === 'workspace-write'
                ? '工作区沙箱 · 网络关闭'
                : run.permission === 'trusted-current-user'
                  ? '可信本地执行 · 本机文件与网络'
                  : '旧版用户权限运行',
            )}
          </dd>
          {run.environment && (
            <>
              <dt>Python</dt>
              <dd>
                {run.environment.version} · {run.environment.manager}
                <br />
                {run.environment.executable}
              </dd>
            </>
          )}
          {run.source ? (
            <>
              <dt>{t('来源会话')}</dt>
              <dd>
                <code>{run.source.conversationId}</code>
              </dd>
              <dt>{t('来源任务')}</dt>
              <dd>
                <code>{run.source.turnId}</code>
              </dd>
            </>
          ) : null}
          <dt>{t('Git 提交')}</dt>
          <dd>{run.gitCommit || t('未记录')}</dd>
          <dt>{t('启动时变更')}</dt>
          <dd>
            <pre>{run.gitChanges.join('\n') || '—'}</pre>
          </dd>
          <dt>{t('退出码')}</dt>
          <dd>{run.exitCode ?? '—'}</dd>
        </dl>
      )}
      {tab === 'artifacts' && (
        <div className="sf-execution-artifacts">
          {files.length ? (
            files.map((file) => (
              <div key={file.path}>
                <Button
                  variant="ghost"
                  onClick={async () => {
                    try {
                      const result = await experimentApi.artifact(run.id, file.path);
                      if (identity.current === run.id) setArtifact(result);
                    } catch (e) {
                      if (identity.current === run.id) setError(errorMessage(e));
                    }
                  }}
                >
                  <FileText size={14} />
                  {file.path}
                </Button>
                {onMetrics && file.path.endsWith('.json') && (
                  <Button
                    onClick={async () => {
                      try {
                        const result = await experimentApi.artifact(run.id, file.path);
                        if (identity.current === run.id)
                          await onMetrics(numericMetrics(JSON.parse(result.content)));
                      } catch (e) {
                        if (identity.current === run.id) setError(errorMessage(e));
                      }
                    }}
                  >
                    {t('导入指标')}
                  </Button>
                )}
              </div>
            ))
          ) : (
            <p>{t('暂无运行产物')}</p>
          )}
        </div>
      )}
      {artifact && (
        <Modal title={artifact.path} onClose={() => setArtifact(null)}>
          <pre className="sf-artifact-preview">{artifact.content}</pre>
        </Modal>
      )}
    </div>
  );
}
export function numericMetrics(value: unknown): { name: string; value: number }[] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('指标文件需为 JSON 对象，字段值为有限数字。');
  const metrics = Object.entries(value).map(([name, value]) => {
    if (!name.trim() || typeof value !== 'number' || !Number.isFinite(value))
      throw new Error('指标文件需为 JSON 对象，字段值为有限数字。');
    return { name, value };
  });
  if (!metrics.length || metrics.length > 100) throw new Error('指标文件需包含 1 至 100 项指标。');
  return metrics;
}
