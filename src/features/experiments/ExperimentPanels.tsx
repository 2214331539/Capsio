import { lazy, Suspense, type RefObject } from 'react';
import {
  ChevronDown,
  ChevronUp,
  FilePlus2,
  FolderOpen,
  GitFork,
  Maximize2,
  Minimize2,
  Plus,
  Table2,
} from 'lucide-react';
import { EmptySteps } from '../../components/EmptyState';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/primitives';
import { PanelSash } from '../../components/workspace/PanelSash';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import { storageKeys } from '../../domain/storage-keys';
import type { Experiment, Project } from '../../domain/workspace';
import { displayPath } from '../../platform/os';
import { writeStorage } from '../../platform/storage';
import type { TerminalInfo } from '../../stores/development';
import { experimentApi, type Execution } from '../../stores/executions';
import type { WorkspaceStore } from '../../stores/workspace';
import { experimentCatalog } from './catalog';
import { RunPanel } from './RunPanel';

const TerminalPanel = lazy(() =>
  import('../../components/workspace/TerminalPanel').then((module) => ({
    default: module.TerminalPanel,
  })),
);

export function ExperimentWelcome({
  experiment,
  catalog,
  readOnly,
  onNewFile,
  onOpenFolder,
  onClone,
  onPick,
}: {
  experiment: Experiment;
  catalog: Experiment[];
  readOnly: boolean;
  onNewFile(): void;
  onOpenFolder(): void;
  onClone(): void;
  onPick(next: Experiment): void;
}) {
  return (
    <div className="sf-ide-welcome">
      <h2>{experiment.name}</h2>
      <div className="sf-ide-welcome-actions">
        <Button variant="ghost" disabled={readOnly} onClick={onNewFile}>
          <FilePlus2 size={15} />
          {t('新建文件…')}
        </Button>
        <Button
          variant="ghost"
          disabled={readOnly || !experimentCatalog.available()}
          onClick={onOpenFolder}
        >
          <FolderOpen size={15} />
          {t('打开文件夹…')}
        </Button>
        <Button
          variant="ghost"
          disabled={readOnly || !experimentCatalog.available()}
          onClick={onClone}
        >
          <GitFork size={15} />
          {t('克隆 Git 仓库…')}
        </Button>
      </div>
      {catalog.length > 1 ? (
        <section>
          <h3>{t('文件夹')}</h3>
          {catalog.map((item) => (
            <Button
              key={item.id}
              variant="ghost"
              aria-current={item.id === experiment.id || undefined}
              onClick={() => onPick(item)}
            >
              <span>{item.name}</span>
              <small>{displayPath(item.root)}</small>
            </Button>
          ))}
        </section>
      ) : null}
    </div>
  );
}

export function ExperimentEmptyState({
  readOnly,
  onOpenFolder,
  onClone,
}: {
  readOnly: boolean;
  onOpenFolder(): void;
  onClone(): void;
}) {
  return (
    <EmptySteps
      title={t('开始一个实验')}
      steps={[
        {
          title: t('打开或克隆代码文件夹'),
          detail: t('已有的代码直接打开；复现论文就克隆它的仓库。'),
          actions: (
            <>
              <Button
                variant="primary"
                disabled={readOnly || !experimentCatalog.available()}
                onClick={onOpenFolder}
              >
                <FolderOpen size={15} />
                {t('打开文件夹…')}
              </Button>
              <Button disabled={readOnly || !experimentCatalog.available()} onClick={onClone}>
                <GitFork size={15} />
                {t('克隆 Git 仓库…')}
              </Button>
            </>
          ),
        },
        {
          title: t('选择 Python 环境'),
          detail: t('在底部状态栏选择解释器，或新建一个虚拟环境。'),
        },
        {
          title: t('让 AI 跑起来'),
          detail: t('按 Ctrl J 打开 AI 助手，说明要复现的实验。'),
        },
      ]}
    />
  );
}

export function ExperimentBottomPanel({
  codeArea,
  projectId,
  experimentId,
  codeReady,
  readOnly,
  starting,
  panelOpen,
  panelMaximized,
  panelHeight,
  panelTab,
  ownTerminals,
  terminalId,
  ownRuns,
  activeRun,
  onResize,
  onPanelOpen,
  onPanelMaximized,
  onOpenTerminalTab,
  onShowPanel,
  onStartTerminal,
  onOpenRunsTab,
  onTerminalId,
  onLogRun,
  onError,
}: {
  codeArea: RefObject<HTMLDivElement | null>;
  projectId: string;
  experimentId: string;
  codeReady: boolean;
  readOnly: boolean;
  starting: boolean;
  panelOpen: boolean;
  panelMaximized: boolean;
  panelHeight: number;
  panelTab: 'terminal' | 'runs';
  ownTerminals: TerminalInfo[];
  terminalId: string;
  ownRuns: Execution[];
  activeRun: Execution | undefined;
  onResize(height: number): void;
  onPanelOpen(open: boolean): void;
  onPanelMaximized(maximized: boolean): void;
  onOpenTerminalTab(): void;
  onShowPanel(tab: 'terminal' | 'runs'): void;
  onStartTerminal(): void;
  onOpenRunsTab(): void;
  onTerminalId(id: string): void;
  onLogRun(id: string): void;
  onError(message: string): void;
}) {
  return (
    <div
      className={
        'sf-experiment-bottom ' +
        (!panelOpen ? 'is-collapsed' : '') +
        (panelOpen && panelMaximized ? ' is-maximized' : '')
      }
      style={panelOpen && !panelMaximized ? { height: panelHeight } : undefined}
    >
      <PanelSash
        label={t('调整面板高度')}
        height={panelHeight}
        open={panelOpen && !panelMaximized}
        max={() => codeArea.current?.clientHeight ?? 600}
        onResize={(height) => {
          onPanelMaximized(false);
          onResize(height);
        }}
        onOpen={onPanelOpen}
        onEnd={(height) => {
          writeStorage(storageKeys.experimentsPanelHeight, String(height));
        }}
      />
      <header>
        <div role="tablist" aria-label={t('面板')} className="sf-ide-panel-tabs">
          {(['terminal', 'runs'] as const).map((value) => (
            <Button
              key={value}
              variant="ghost"
              role="tab"
              aria-selected={panelOpen && panelTab === value}
              onClick={() => (value === 'terminal' ? onOpenTerminalTab() : onShowPanel(value))}
            >
              {t(value === 'terminal' ? '终端' : '运行')}
            </Button>
          ))}
        </div>
        <span className="spacer" />
        {panelTab === 'terminal' ? (
          <Button
            variant="ghost"
            iconOnly
            tooltip={t('新建终端')}
            aria-label={t('新建终端')}
            disabled={readOnly || starting || !codeReady || !experimentApi.available()}
            onClick={onStartTerminal}
          >
            <Plus size={14} />
          </Button>
        ) : (
          // Results, artifacts and rerun live in the records tab; this is its everyday way in.
          <Button
            variant="ghost"
            iconOnly
            tooltip={t('打开运行记录')}
            aria-label={t('打开运行记录')}
            onClick={onOpenRunsTab}
          >
            <Table2 size={13} />
          </Button>
        )}
        <Button
          variant="ghost"
          iconOnly
          aria-label={t(panelMaximized ? '还原面板大小' : '最大化面板大小')}
          tooltip={t(panelMaximized ? '还原面板大小' : '最大化面板大小')}
          onClick={() => {
            onPanelMaximized(!panelMaximized);
            onPanelOpen(true);
          }}
        >
          {panelMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </Button>
        <Button
          variant="ghost"
          iconOnly
          aria-label={t(panelOpen ? '收起面板' : '展开面板')}
          tooltip={t(panelOpen ? '收起面板' : '展开面板')}
          onClick={() => onPanelOpen(!panelOpen)}
        >
          {panelOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </Button>
      </header>
      <div className="sf-terminal-container" hidden={!panelOpen || panelTab !== 'terminal'}>
        {panelTab === 'terminal' && (
          <Suspense fallback={<p>{t('正在读取…')}</p>}>
            <TerminalPanel
              projectId={projectId}
              experimentId={experimentId}
              terminals={ownTerminals}
              activeId={terminalId}
              onActive={onTerminalId}
              onError={onError}
            />
          </Suspense>
        )}
      </div>
      {panelOpen && panelTab === 'runs' && (
        <RunPanel runs={ownRuns} active={activeRun} onActive={onLogRun} />
      )}
    </div>
  );
}

export function BackgroundTasksDialog({
  store,
  project,
  executions,
  onSelectLocalRun,
  onProjectRun,
  onError,
  onClose,
}: {
  store: WorkspaceStore;
  project: Project;
  executions: Execution[];
  onSelectLocalRun(runId: string): void;
  onProjectRun?: (projectId: string, runId: string) => void;
  onError(message: string): void;
  onClose(): void;
}) {
  return (
    <Modal title={t('后台任务')} onClose={onClose}>
      <div className="sf-experiment-dialog-body">
        {executions
          .filter((r) => r.status === 'running')
          .map((r) => (
            <div className="sf-experiment-task" key={r.id}>
              <span>
                <strong>{r.name}</strong>
                <small>
                  {store.getState().data?.projects.find((p) => p.id === r.project)?.name ||
                    r.project}{' '}
                  · {r.id.slice(0, 8)}
                </small>
              </span>
              <Button
                onClick={() => {
                  if (r.project === project.id) {
                    onSelectLocalRun(r.id);
                    onClose();
                  } else if (onProjectRun) {
                    onProjectRun(r.project, r.id);
                    onClose();
                  } else onError(t('请切换到对应项目查看运行详情。'));
                }}
              >
                {t('查看')}
              </Button>
              <Button
                onClick={async () => {
                  try {
                    await experimentApi.stop(r.id);
                  } catch (e) {
                    onError(errorMessage(e));
                  }
                }}
              >
                {t('停止')}
              </Button>
            </div>
          ))}
        {!executions.some((r) => r.status === 'running') && <p>{t('暂无后台实验任务')}</p>}
      </div>
    </Modal>
  );
}
