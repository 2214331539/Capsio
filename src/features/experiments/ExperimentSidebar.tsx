import { Blocks, Files, FlaskConical, GitBranch, Search } from 'lucide-react';
import { Button } from '../../components/primitives';
import { CodeSearch, type SearchHit } from '../../components/workspace/CodeSearch';
import { t, translateError } from '../../i18n';
import type { Experiment, Project } from '../../domain/workspace';
import type { ResearchBackend } from '../../platform/research';
import type { useCodeWorkspace } from '../../stores/code-context';
import { FileResources, type CreateRequest } from '../files';
import { SourceControl } from './SourceControl';

export type SideView = 'explorer' | 'search' | 'scm' | 'experiments' | 'extensions';

export const sideViews: { id: SideView; label: string; icon: typeof Files; keys?: string }[] = [
  { id: 'explorer', label: '资源管理器', icon: Files, keys: 'Ctrl+Shift+E' },
  { id: 'search', label: '搜索', icon: Search, keys: 'Ctrl+Shift+F' },
  { id: 'scm', label: '源代码管理', icon: GitBranch, keys: 'Ctrl+Shift+G' },
  { id: 'experiments', label: '实验', icon: FlaskConical, keys: 'Ctrl+Shift+D' },
  { id: 'extensions', label: '扩展', icon: Blocks },
];

export function ExperimentSidebar({
  project,
  backend,
  experiment,
  code,
  root,
  side,
  sideOpen,
  viewActive,
  filePath,
  createRequest,
  manuscriptFolders,
  onShowSide,
  onOpenPath,
  onOpenMatch,
  onOpenDiff,
  onGraph,
}: {
  project: Project;
  backend: ResearchBackend;
  experiment: Experiment | undefined;
  code: ReturnType<typeof useCodeWorkspace>;
  root: string | undefined;
  side: SideView;
  sideOpen: boolean;
  viewActive: boolean;
  filePath: string | null | undefined;
  createRequest: CreateRequest | undefined;
  manuscriptFolders: string[];
  onShowSide(next: SideView): void;
  onOpenPath(path: string | null): void;
  onOpenMatch(hit: SearchHit): void;
  onOpenDiff(path: string, staged: boolean): void;
  onGraph(): void;
}) {
  const changes = code.snapshot?.changes.length ?? 0;
  return (
    <div className="sf-ide-side">
      <div className="sf-ide-views" role="tablist" aria-label={t('侧边视图')}>
        {sideViews.map(({ id, label, icon: Icon, keys }) => {
          const badge = id === 'scm' ? changes : 0;
          return (
            <Button
              key={id}
              variant="ghost"
              iconOnly
              role="tab"
              aria-selected={side === id}
              aria-label={t(label)}
              tooltip={keys ? `${t(label)} (${keys})` : t(label)}
              onClick={() => onShowSide(id)}
            >
              <Icon size={16} />
              {badge ? <span className="sf-code-badge">{badge}</span> : null}
            </Button>
          );
        })}
      </div>
      <div className="sf-ide-view-title">
        {t(sideViews.find((item) => item.id === side)!.label)}
      </div>
      {code.ready && experiment ? (
        <>
          <div hidden={side !== 'explorer'} className="sf-code-resource-content">
            <FileResources
              project={project}
              backend={backend}
              mode="experiments"
              view="files"
              label={experiment.name}
              changes={code.snapshot?.changes}
              activePath={filePath}
              onOpen={onOpenPath}
              workspaceRoot={root}
              createRequest={createRequest}
              hide={manuscriptFolders}
            />
          </div>
          <div hidden={side !== 'search'} className="sf-code-resource-content">
            <CodeSearch
              key={JSON.stringify([project.id, root])}
              projectId={project.id}
              root={root}
              backend={backend}
              active={viewActive && sideOpen && side === 'search'}
              onOpen={onOpenMatch}
            />
          </div>
          <div hidden={side !== 'scm'} className="sf-code-resource-content">
            <SourceControl
              projectId={project.id}
              backend={backend}
              code={code}
              onOpenFile={onOpenPath}
              onOpenDiff={onOpenDiff}
              onGraph={onGraph}
            />
          </div>
          <div hidden={side !== 'experiments'} className="sf-code-resource-content">
            <p className="sf-ide-empty">{t('待开发')}</p>
          </div>
          <div hidden={side !== 'extensions'} className="sf-code-resource-content">
            <p className="sf-ide-empty">{t('待开发')}</p>
          </div>
        </>
      ) : (
        <p className="sf-ide-empty" role={code.error ? 'alert' : 'status'}>
          {code.error ? translateError(code.error) : t('正在读取…')}
        </p>
      )}
    </div>
  );
}
