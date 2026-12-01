import { useEffect, useRef } from 'react';
import { Plus, Upload } from 'lucide-react';
import { Button } from '../../components/primitives';
import { t } from '../../i18n';
import { relativeTime } from '../../i18n/format';
import { PageIcon } from './DocsSide';
import { pathTo, type PageSummary } from './model';
import { useDocs, type DocsRuntime } from './runtime';

export function DocsHome({
  runtime,
  readOnly,
  onOpen,
  onNew,
  onTemplates,
  onImport,
  onContext,
}: {
  runtime: DocsRuntime;
  readOnly: boolean;
  onOpen(id: string): void;
  onNew(): void;
  onTemplates(): void;
  onImport(): void;
  onContext(): void;
}) {
  const pages = useDocs(runtime, (state) => state.pages);
  const starred = useDocs(runtime, (state) => state.starred);
  const contextRef = useRef(onContext);
  contextRef.current = onContext;
  useEffect(() => contextRef.current(), []);
  const live = pages.filter((page) => !page.deletedAt);
  const recent = [...live].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8);
  const marked = starred
    .map((id) => live.find((page) => page.id === id))
    .filter((page): page is PageSummary => !!page);
  return (
    <div className="doc-scroll">
      <div className="doc-column doc-home">
        <h1>{t('文档')}</h1>
        {readOnly ? null : (
          <div className="doc-home-actions">
            <Button variant="primary" onClick={onNew}>
              <Plus size={14} />
              {t('新建页面')}
            </Button>
            <Button onClick={onTemplates}>{t('从模板新建')}</Button>
            <Button onClick={onImport}>
              <Upload size={14} />
              {t('导入 Markdown')}
            </Button>
          </div>
        )}
        {recent.length ? (
          <>
            <h2>{t('最近编辑')}</h2>
            <div className="doc-home-grid">
              {recent.map((page) => (
                <button
                  type="button"
                  key={page.id}
                  className="doc-home-card"
                  onClick={() => onOpen(page.id)}
                >
                  <PageIcon page={page} />
                  <b>{page.title || t('无标题')}</b>
                  <small>
                    {pathTo(pages, page.id)
                      .slice(0, -1)
                      .map((item) => item.title || t('无标题'))
                      .join(' / ')}
                  </small>
                  <small>{relativeTime(page.updatedAt)}</small>
                </button>
              ))}
            </div>
          </>
        ) : (
          <p className="doc-home-empty">{t('还没有文档。新建一页，或从模板开始。')}</p>
        )}
        {marked.length ? (
          <>
            <h2>{t('收藏')}</h2>
            <div className="doc-home-list">
              {marked.map((page) => (
                <button type="button" key={page.id} onClick={() => onOpen(page.id)}>
                  <PageIcon page={page} />
                  <span>{page.title || t('无标题')}</span>
                  <small>{relativeTime(page.updatedAt)}</small>
                </button>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
