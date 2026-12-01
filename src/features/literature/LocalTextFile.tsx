// A Markdown or text file in the literature folder, read and edited in place.
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, FileText } from 'lucide-react';
import { Button } from '../../components/primitives';
import { t, translateError } from '../../i18n';
import type { LibraryBackend } from '../../platform/library';
import TextMarkdownPreview from '../../components/markdown/MarkdownPreview';
import { errorMessage } from '../../domain/errors';

export function LocalTextFile({
  library,
  project,
  path,
  title,
  onContext,
}: {
  library: LibraryBackend;
  project: string;
  path: string;
  title: string;
  onContext: (text: string) => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const onContextRef = useRef(onContext);
  onContextRef.current = onContext;
  const markdown = /\.(md|markdown|mdown)$/i.test(path);
  const load = useCallback(async () => {
    const ticket = ++generation.current;
    if (!library.readFile) {
      setError(t('当前版本不支持在文献区读取此文件。'));
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const file = await library.readFile(project, path);
      if (ticket !== generation.current) return;
      setContent(file.content);
      onContextRef.current(file.content.slice(0, 24000));
    } catch (reason) {
      if (ticket !== generation.current) return;
      setError(errorMessage(reason));
      setContent(null);
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }, [library, path, project]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(
    () => () => {
      ++generation.current;
    },
    [],
  );
  return (
    <div className="local-text-file">
      <div className="local-text-toolbar">
        <FileText size={14} />
        <span className="truncate" title={path}>
          {title}
        </span>
        <span className="sf-spacer" />
        <Button
          variant="ghost"
          iconOnly
          aria-label={t('重新读取文件')}
          title={t('重新读取文件')}
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw size={14} />
        </Button>
        <Button
          variant="ghost"
          onClick={() =>
            void library
              .external?.(project, path, true)
              .catch((reason) => setError(errorMessage(reason)))
          }
        >
          {t('在外部程序打开')}
        </Button>
      </div>
      {loading ? (
        <div className="local-text-state">{t('正在读取文件…')}</div>
      ) : error ? (
        <div className="local-text-state" role="alert">
          {translateError(error)}
        </div>
      ) : content === null ? (
        <div className="local-text-state">{t('没有可显示的内容。')}</div>
      ) : markdown ? (
        <div className="local-text-preview">
          <TextMarkdownPreview content={content} />
        </div>
      ) : (
        <pre className="local-text-raw">{content}</pre>
      )}
      {content !== null && !loading ? (
        <div className="local-text-footer">
          <span>{markdown ? 'Markdown' : t('纯文本')}</span>
          <span>UTF-8</span>
          <span>{t('{count} 行', { count: content.split('\n').length })}</span>
          <span className="sf-spacer" />
          <span>{t('只读预览')}</span>
        </div>
      ) : null}
    </div>
  );
}
