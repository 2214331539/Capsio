import type { ReactNode } from 'react';
import {
  AlertTriangle,
  Files as FilesIcon,
  History,
  MessageSquare,
  Quote,
  Search,
} from 'lucide-react';
import { Button } from '../../components/primitives';
import { CodeSearch } from '../../components/workspace/CodeSearch';
import { SideSection } from '../../components/workspace/SideSection';
import { t } from '../../i18n';
import type { Project } from '../../domain/workspace';
import type { ResearchBackend } from '../../platform/research';
import { getFileSession } from '../../editor/sessions';
import type { Manuscript } from '../../stores/manuscripts';
import { FileResources } from '../files';
import type { ManuscriptRefs } from './useManuscriptFiles';

export type WritingSide = 'files' | 'search' | 'refs' | 'review' | 'history';

const SIDES: { id: WritingSide; label: string; icon: typeof FilesIcon }[] = [
  { id: 'files', label: '文件', icon: FilesIcon },
  { id: 'search', label: '搜索', icon: Search },
  { id: 'refs', label: '参考文献', icon: Quote },
  { id: 'review', label: '审阅', icon: MessageSquare },
  { id: 'history', label: '历史', icon: History },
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
  onSideChange,
  onOpen,
  onReveal,
  onOutlineJump,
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
  onSideChange(side: WritingSide): void;
  onOpen(path: string | null): void;
  onReveal(path: string, line: number): void;
  onOutlineJump(line: number): void;
}) {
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
            {refs.missing.map(([entry, at]) => (
              <Button
                key={entry}
                variant="ghost"
                className="sf-ref-row is-missing"
                onClick={() => onReveal(at.path, at.line)}
              >
                <AlertTriangle size={13} />
                <span>{entry}</span>
              </Button>
            ))}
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
