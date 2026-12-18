import { useMemo, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Files as FilesIcon,
  Plus,
  Quote,
  Search,
} from 'lucide-react';
import { Button, Input } from '../../components/primitives';
import { CodeSearch } from '../../components/workspace/CodeSearch';
import { SideSection } from '../../components/workspace/SideSection';
import { t } from '../../i18n';
import type { Project } from '../../domain/workspace';
import type { ResearchBackend } from '../../platform/research';
import { getFileSession } from '../../editor/sessions';
import type { Manuscript } from '../../stores/manuscripts';
import { FileResources } from '../files';
import type { LibraryCitationEntry } from './library-bibtex';
import type { ManuscriptRefs } from './useManuscriptFiles';

export type WritingSide = 'files' | 'search' | 'refs' | 'review' | 'history';

const SIDES: { id: WritingSide; label: string; icon: typeof FilesIcon }[] = [
  { id: 'files', label: '文件', icon: FilesIcon },
  { id: 'search', label: '搜索', icon: Search },
  { id: 'refs', label: '参考文献', icon: Quote },
];

export function WritingSidebar({
  project,
  backend,
  writingRoot,
  manuscript,
  activePath,
  viewActive,
  side,
  headings,
  refs,
  libraryCitations,
  readOnly,
  onSideChange,
  onOpen,
  onReveal,
  onOutlineJump,
  onCiteLibraryPaper,
  onAddLibraryBibtex,
}: {
  project: Project;
  backend: ResearchBackend;
  writingRoot?: string;
  manuscript: Manuscript | null;
  activePath: string | null | undefined;
  viewActive: boolean;
  side: WritingSide;
  headings: { level: number; title: string; line: number }[];
  refs: ManuscriptRefs;
  libraryCitations: LibraryCitationEntry[];
  readOnly: boolean;
  onSideChange(side: WritingSide): void;
  onOpen(path: string | null): void;
  onReveal(path: string, line: number): void;
  onOutlineJump(line: number): void;
  onCiteLibraryPaper(entry: LibraryCitationEntry): void;
  onAddLibraryBibtex(entry: LibraryCitationEntry): void;
}) {
  const [libraryFilter, setLibraryFilter] = useState('');
  const libraryByKey = useMemo(
    () => new Map(libraryCitations.map((entry) => [entry.key, entry])),
    [libraryCitations],
  );
  const filteredLibrary = useMemo(() => {
    const term = libraryFilter.trim().toLowerCase();
    if (!term) return libraryCitations;
    return libraryCitations.filter(
      (entry) =>
        entry.title.toLowerCase().includes(term) ||
        entry.key.toLowerCase().includes(term) ||
        entry.authors.some((author) => author.toLowerCase().includes(term)) ||
        entry.year.includes(term),
    );
  }, [libraryCitations, libraryFilter]);

  const sideBody: Record<WritingSide, ReactNode> = {
    files: (
      <>
        <div className="sf-writing-files">
          <FileResources
            project={project}
            backend={backend}
            workspaceRoot={writingRoot}
            mode="writing"
            view="files"
            folder={manuscript ? manuscript.folder : undefined}
            label={manuscript ? manuscript.name : t('项目文件')}
            activePath={activePath}
            onOpen={onOpen}
          />
        </div>
        {manuscript ? (
          <SideSection title={t('大纲')}>
            {headings.map((item) => (
              <Button
                key={`${item.line}:${item.title}`}
                variant="ghost"
                className="sf-outline-row"
                style={{ paddingLeft: 12 + Math.max(0, item.level - 2) * 12 }}
                onClick={() => onOutlineJump(item.line)}
              >
                {item.title}
              </Button>
            ))}
            {!headings.length ? <p className="sf-ide-hint">{t('这个文件没有章节')}</p> : null}
          </SideSection>
        ) : null}
      </>
    ),
    search: (
      <CodeSearch
        key={manuscript?.id ?? '*'}
        projectId={project.id}
        backend={backend}
        folder={manuscript?.folder || undefined}
        active={viewActive && side === 'search'}
        onOpen={(hit) => {
          onOpen(hit.path);
          const session = getFileSession(backend, project.id, hit.path);
          void session
            .load()
            .then(() =>
              session.requestEditorCommand({ type: 'reveal', from: hit.from, to: hit.to }),
            );
        }}
      />
    ),
    refs: (
      <div className="sf-writing-refs">
        {refs.missing.length ? (
          <SideSection title={t('缺失')} count={refs.missing.length}>
            {refs.missing.map(([entry, at]) => {
              const matched = libraryByKey.get(entry);
              return (
                <div key={entry} className="sf-ref-entry">
                  <Button
                    variant="ghost"
                    className="sf-ref-row is-missing"
                    onClick={() => onReveal(at.path, at.line)}
                  >
                    <AlertTriangle size={13} />
                    <span>{entry}</span>
                  </Button>
                  {matched && !readOnly ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="sf-ref-quick-btn"
                      tooltip={t('补充 BibTeX 条目到参考文献文件')}
                      aria-label={t('将 {key} 加入 BibTeX', { key: entry })}
                      onClick={() => onAddLibraryBibtex(matched)}
                    >
                      <Plus size={12} />
                      <span>Bib</span>
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </SideSection>
        ) : null}
        <SideSection title={t('已引用')} count={refs.used.length}>
          {refs.used.map(([entry, at]) => (
            <Button
              key={entry}
              variant="ghost"
              className="sf-ref-row"
              onClick={() => onReveal(at.path, at.line)}
            >
              <Quote size={13} />
              <span>{entry}</span>
            </Button>
          ))}
          {!refs.used.length && !refs.missing.length ? (
            <p className="sf-ide-hint">{t('还没有引用')}</p>
          ) : null}
        </SideSection>
        {refs.unused.length ? (
          <SideSection title={t('未使用')} count={refs.unused.length} defaultOpen={false}>
            {refs.unused.map((entry) => (
              <div key={entry} className="sf-ref-row is-unused">
                <Quote size={13} />
                <span>{entry}</span>
              </div>
            ))}
          </SideSection>
        ) : null}
        {libraryCitations.length ? (
          <SideSection title={t('项目文献库')} count={libraryCitations.length}>
            {libraryCitations.length > 5 ? (
              <div className="sf-writing-lib-filter">
                <Input
                  type="search"
                  aria-label={t('筛选文献库论文')}
                  placeholder={t('筛选论文标题或作者…')}
                  value={libraryFilter}
                  onChange={(event) => setLibraryFilter(event.target.value)}
                />
              </div>
            ) : null}
            {filteredLibrary.map((entry) => {
              const inBib = refs.bibSet.has(entry.key);
              return (
                <div key={entry.paperId} className="sf-ref-lib-item">
                  <div className="sf-ref-lib-main" title={`${entry.title}\n\\cite{${entry.key}}`}>
                    <BookOpen size={13} />
                    <div className="sf-ref-lib-text">
                      <strong>{entry.title}</strong>
                      <small>
                        {entry.key}
                        {entry.year ? ` · ${entry.year}` : ''}
                      </small>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="sf-ref-quick-btn"
                    disabled={readOnly}
                    aria-label={t('引用 {title}', { title: entry.title })}
                    tooltip={
                      inBib
                        ? t('插入 {snippet}', { snippet: `\\cite{${entry.key}}` })
                        : t('自动写入 BibTeX 并插入 {snippet}', { snippet: `\\cite{${entry.key}}` })
                    }
                    onClick={() => onCiteLibraryPaper(entry)}
                  >
                    {inBib ? <Check size={12} /> : <Plus size={12} />}
                    <span>{t('引用')}</span>
                  </Button>
                </div>
              );
            })}
            {!filteredLibrary.length ? <p className="sf-ide-hint">{t('没有匹配的文献')}</p> : null}
          </SideSection>
        ) : null}
      </div>
    ),
    review: <p className="sf-ide-empty">{t('待开发')}</p>,
    history: <p className="sf-ide-empty">{t('待开发')}</p>,
  };

  return (
    <div className="sf-ide-side">
      <div className="sf-ide-views" role="tablist" aria-label={t('侧边视图')}>
        {SIDES.filter((item) => manuscript || item.id === 'files' || item.id === 'search').map(
          ({ id, label, icon: Icon }) => (
            <Button
              key={id}
              variant="ghost"
              iconOnly
              role="tab"
              aria-selected={side === id}
              aria-label={t(label)}
              tooltip={t(label)}
              onClick={() => onSideChange(id)}
            >
              <Icon size={16} />
              {id === 'refs' && refs.missing.length ? (
                <span className="sf-code-badge">{refs.missing.length}</span>
              ) : null}
            </Button>
          ),
        )}
      </div>
      <div className="sf-ide-view-title">{t(SIDES.find((item) => item.id === side)!.label)}</div>
      {sideBody[side]}
    </div>
  );
}
