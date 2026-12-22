import {
  AlertTriangle,
  CircleX,
  Download,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { Button } from '../../components/primitives';
import { t } from '../../i18n';
import { emit } from '../../platform/events';
import type { CompileResult, Engine } from '../../platform/writing';
import type { Manuscript } from '../../stores/manuscripts';
import { hint, type LogEntry } from './latex';
import { join } from './manuscripts';
import { PdfPreview } from './PdfPreview';
import type { PdfSpot, SyncData } from './synctex';

export type WritingBuild = {
  running: boolean;
  result?: CompileResult;
  entries: LogEntry[];
  pdf?: Uint8Array;
  synctex?: SyncData;
  error?: string;
};

/**
 * Missing packages after a compile: the computer's TeX lacked them and the bundled engine took
 * over ('switched'), the computer's TeX lacks them ('missing'), or the bundled engine could not
 * download them ('offline').
 */
export type WritingNotice = { kind: 'switched' | 'missing' | 'offline'; files: string[] };

const STATUS: Record<CompileResult['status'], string> = {
  success: '编译成功',
  failed: '编译失败',
  cancelled: '已停止编译',
};

const fileList = (files: string[]) => files.slice(0, 3).join(', ') + (files.length > 3 ? '…' : '');

export function WritingPdfPane({
  projectId,
  manuscript,
  pane,
  build,
  errors,
  warnings,
  noTex,
  highlight,
  onSetPane,
  onCompile,
  onReveal,
  onLocate,
}: {
  projectId?: string;
  manuscript: Manuscript;
  pane: 'pdf' | 'log';
  build: WritingBuild;
  errors: LogEntry[];
  warnings: LogEntry[];
  noTex: boolean;
  highlight: (PdfSpot & { at: number }) | null;
  onSetPane(pane: 'pdf' | 'log'): void;
  onCompile(clean?: boolean): void;
  onReveal(path: string, line: number): void;
  onLocate(page: number, x: number, y: number): void;
}) {
  function askAiFix(list: LogEntry[]) {
    if (!projectId || !list.length) return;
    const summary = list
      .slice(0, 6)
      .map((entry, idx) => {
        const where = entry.file
          ? `${join(manuscript.folder, entry.file)}${entry.line ? `:${entry.line}` : ''}`
          : manuscript.main;
        const detail = entry.detail ? `\n\`\`\`\n${entry.detail.slice(0, 800)}\n\`\`\`` : '';
        return `${idx + 1}. [${where}] ${entry.message}${detail}`;
      })
      .join('\n\n');
    emit('capsio-assistant-ask', {
      scope: projectId,
      draft: `${t('请帮我定位并修复稿件《{name}》的 LaTeX 编译错误：', { name: manuscript.name })}\n\n${summary}`,
    });
  }
  if (pane === 'log') {
    const groups = [
      ['error', '错误', errors],
      ['warning', '警告', warnings.filter((entry) => entry.kind === 'warning')],
      ['box', '排版', warnings.filter((entry) => entry.kind === 'box')],
    ] as const;
    return (
      <div className="sf-writing-log">
        <div className="sf-writing-log-head">
          <strong>{t('日志')}</strong>
          <span>
            {build.result
              ? `${t(STATUS[build.result.status])} · ${t('{seconds} 秒', { seconds: (build.result.durationMs / 1000).toFixed(1) })} · ${build.result.engine}`
              : ''}
          </span>
          <span className="spacer" />
          {projectId && errors.length ? (
            <Button size="sm" variant="primary" onClick={() => askAiFix(errors)}>
              <Sparkles size={13} />
              {t('AI 修复错误')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={() => onSetPane('pdf')}>
            {t('返回 PDF')}
          </Button>
        </div>
        {groups.map(([kind, title, list]) =>
          list.length ? (
            <section key={kind}>
              <h3 className="sf-writing-log-group" data-kind={kind}>
                {t(title)} <span>{list.length}</span>
              </h3>
              {list.map((entry, at) => (
                <div key={at} className="sf-writing-log-row" data-kind={entry.kind}>
                  <button
                    type="button"
                    className="sf-writing-log-item"
                    data-kind={entry.kind}
                    disabled={!entry.file}
                    onClick={() =>
                      entry.file && onReveal(join(manuscript.folder, entry.file), entry.line ?? 1)
                    }
                  >
                    <span className="sf-writing-log-line">
                      {entry.kind === 'error' ? <CircleX size={14} /> : <AlertTriangle size={14} />}
                      <strong>{entry.message}</strong>
                      {entry.file ? (
                        <small>{`${entry.file}${entry.line ? `:${entry.line}` : ''}`}</small>
                      ) : null}
                    </span>
                    {entry.detail ? <pre>{entry.detail}</pre> : null}
                    {hint(entry.message) ? (
                      <span className="sf-writing-hint">{hint(entry.message)}</span>
                    ) : null}
                  </button>
                  {projectId && entry.kind === 'error' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="sf-writing-log-fix"
                      tooltip={t('将此报错发给 AI 助手并定位修复')}
                      onClick={() => askAiFix([entry])}
                    >
                      <Sparkles size={12} />
                      {t('AI 修复')}
                    </Button>
                  ) : null}
                </div>
              ))}
            </section>
          ) : null,
        )}
        {build.result && !build.entries.length ? (
          <p className="sf-ide-empty">{t('没有错误和警告')}</p>
        ) : null}
        {build.result ? (
          <details className="sf-writing-raw">
            <summary>{t('原始日志')}</summary>
            <pre>{build.result.log || build.result.output}</pre>
          </details>
        ) : null}
        <Button
          variant="ghost"
          className="sf-writing-clean"
          disabled={build.running}
          onClick={() => onCompile(true)}
        >
          <RefreshCw size={13} />
          {t('清除缓存后重新编译')}
        </Button>
      </div>
    );
  }
  if (noTex && !build.pdf) {
    return (
      <div className="sf-writing-setup">
        <h2>{t('没有找到内置引擎')}</h2>
        <p>{t('请重新安装 Capsio，或者安装 TeX Live、MiKTeX。')}</p>
      </div>
    );
  }
  if (build.pdf) {
    return <PdfPreview data={build.pdf} highlight={highlight} onLocate={onLocate} />;
  }
  return (
    <div className="sf-writing-setup">
      {build.running ? (
        <p>
          <LoaderCircle size={14} className="sf-ai-spinner" /> {t('正在编译…')}
        </p>
      ) : (
        <Button variant="primary" onClick={() => onCompile()}>
          <RefreshCw size={14} />
          {t('重新编译')}
        </Button>
      )}
    </div>
  );
}

export function WritingPackageNotice({
  notice,
  readOnly,
  running,
  onUseBuiltin,
  onCompile,
  onDismiss,
}: {
  notice: WritingNotice;
  readOnly: boolean;
  running: boolean;
  onUseBuiltin(): void;
  onCompile(engine?: Engine): void;
  onDismiss(): void;
}) {
  return (
    <div className="sf-writing-notice" role="status">
      <AlertTriangle size={15} />
      <span>
        {notice.kind === 'switched'
          ? t('本机 TeX 缺少 {files}，已改用内置引擎编译', { files: fileList(notice.files) })
          : notice.kind === 'missing'
            ? t('本机 TeX 缺少 {files}', { files: fileList(notice.files) })
            : notice.files.length
              ? t('{files} 需要联网下载', { files: fileList(notice.files) })
              : t('缺少的宏包需要联网下载')}
      </span>
      {notice.kind === 'switched' ? (
        <Button disabled={readOnly} onClick={onUseBuiltin}>
          {t('以后都用内置引擎')}
        </Button>
      ) : (
        <Button
          variant="primary"
          disabled={running}
          onClick={() => onCompile(notice.kind === 'missing' ? 'builtin' : undefined)}
        >
          <Download size={13} />
          {t(notice.kind === 'missing' ? '用内置引擎下载并编译' : '重新下载')}
        </Button>
      )}
      <Button variant="ghost" iconOnly aria-label={t('关闭提示')} onClick={onDismiss}>
        <X size={13} />
      </Button>
    </div>
  );
}
