import { lazy, Suspense, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { BookOpen } from 'lucide-react';
import { ResizeHandle } from '../../components/layout/ResizeHandle';
import { DocumentTabs } from '../../components/workspace/DocumentTabs';
import { t } from '../../i18n';
import type { WorkContext } from '../../domain/context';
import type { ShortcutSettings } from '../../domain/shortcuts';
import type { Project } from '../../domain/workspace';
import type {
  LibraryBackend,
  LibraryPaper,
  LibraryScan,
  PaperReference,
} from '../../platform/library';
import type { Recommendation } from '../../platform/radar';
import type { PdfBackend } from '../../platform/research';
import { enabledKeys } from '../../platform/shortcuts';
import type { TranslationStatus } from '../../platform/translator';
import { showPdfSpot, translationAsset, type PdfSpot } from '../../reader/pdf-sync';
import { isTranslationTab, paperOfTab, TranslationIcon } from '../translation';
import { BrowserPane } from './BrowserPane';
import { filename } from './library-paths';
import type { LibraryFileEvents } from './LibrarySidebar';
import { LibraryTable } from './LibraryTable';
import type { LocalSession, LocalTab } from './local-session';
import { LocalTextFile } from './LocalTextFile';
import { PaperNotes } from './PaperNotes';
import { PaperTranslation } from './PaperTranslation';
import { Recommendations } from './Recommendations';

const PdfReader = lazy(() => import('../../reader/PdfReader'));
type RecordStore = import('../../reader/PdfReader').RecordStore;

/** The pinned first tab: the library table itself. */
const HOME = '__library__';

export function LiteratureCenter({
  project,
  library,
  reader,
  scan,
  session,
  setSession,
  active,
  paper,
  recordStore,
  recordFor,
  translationStatus,
  shortcuts,
  recommendationShown,
  selection,
  directory,
  query,
  selected,
  selectedPaths,
  busy,
  readOnly,
  importProgress,
  references,
  fileEvents,
  splitAreaRef,
  splitClosedRef,
  panelId,
  notePanel,
  area,
  noteMax,
  onShowMenu,
  onCloseTab,
  onNewWeb,
  onOpenAddedPaper,
  onAskAbout,
  onContextUpdate,
  onQuote,
  onOpenTranslation,
  onSelectSingle,
  onSelectMany,
  onOpenPath,
  onShowNote,
  onShowTranslation,
  onChoose,
  onImportFiles,
  onOpenImportLibrary,
  onResizeNotes,
  onCloseNote,
  onLocateOriginal,
  onOpenPaperPage,
}: {
  project: Project;
  library: LibraryBackend;
  reader: PdfBackend;
  scan: LibraryScan;
  session: LocalSession;
  setSession: Dispatch<SetStateAction<LocalSession>>;
  active: LocalTab | undefined;
  paper: LibraryPaper | undefined;
  recordStore: RecordStore | undefined;
  recordFor(id: string | undefined): RecordStore | undefined;
  translationStatus: Record<string, TranslationStatus>;
  shortcuts: ShortcutSettings | undefined;
  recommendationShown: string | null;
  selection: WorkContext | undefined;
  directory: string;
  query: string;
  selected: string;
  selectedPaths: Set<string>;
  busy: boolean;
  readOnly: boolean;
  importProgress: string;
  references: Record<string, PaperReference>;
  fileEvents: LibraryFileEvents;
  splitAreaRef: RefObject<HTMLDivElement | null>;
  splitClosedRef: RefObject<boolean>;
  panelId: string;
  notePanel: string;
  area: number;
  noteMax: number;
  onShowMenu(path: string, x: number, y: number): void;
  onCloseTab(id: string): void;
  onNewWeb(): void;
  onOpenAddedPaper(id: string): void;
  onAskAbout(paper: Recommendation): void;
  onContextUpdate(context: WorkContext): void;
  onQuote(id: string, text: string, page: number): void;
  onOpenTranslation(paperId: string): void;
  onSelectSingle(path: string): void;
  onSelectMany(paths: Set<string>, active: string): void;
  onOpenPath(path: string): void;
  onShowNote(path: string): void;
  onShowTranslation(path: string): void;
  onChoose(): void;
  onImportFiles(files: File[]): void;
  onOpenImportLibrary?: () => void;
  onResizeNotes(next: number): void;
  onCloseNote(id: string): void;
  onLocateOriginal(id: string, spot: PdfSpot): void;
  onOpenPaperPage(id: string, page: number): void;
}) {
  return (
    <div className="local-editor-groups" ref={splitAreaRef}>
      <div className="local-reading-group">
        <DocumentTabs
          tabs={[
            { id: HOME, title: t('文献库'), pinned: true, icon: <BookOpen size={14} /> },
            ...session.tabs.map((tab) => ({
              id: tab.id,
              title: tab.paperId
                ? filename(scan.papers.find((p) => p.id === tab.paperId)?.path ?? tab.title)
                : tab.title,
            })),
          ]}
          activeId={active ? session.active : HOME}
          panelId={panelId}
          newLabel={t('浏览器新页')}
          onContextMenu={(id, position) => {
            const tab = session.tabs.find((t) => t.id === id);
            const path = tab?.paperId
              ? scan.papers.find((p) => p.id === tab.paperId)?.path
              : tab?.path;
            if (path) onShowMenu(path, position.x, position.y);
          }}
          onSelect={(id) =>
            setSession((s) => {
              if (id === HOME) return { ...s, active: null };
              const tab = s.tabs.find((t) => t.id === id);
              return {
                ...s,
                active: id,
                activeNote:
                  tab?.paperId && s.notes.includes(tab.paperId) ? tab.paperId : s.activeNote,
              };
            })
          }
          onClose={onCloseTab}
          onReorder={(ids) =>
            setSession((s) => ({
              ...s,
              tabs: ids.flatMap((id) => s.tabs.find((tab) => tab.id === id) ?? []),
            }))
          }
          onNew={onNewWeb}
        />
        <div className="local-reader" id={panelId} role="tabpanel" aria-label={t('文献呈现区')}>
          {active?.kind === 'recommendations' ? (
            <Recommendations
              projectId={project.id}
              focus={recommendationShown}
              keys={{
                next: enabledKeys(shortcuts, 'recommendations.next') ?? '',
                previous: enabledKeys(shortcuts, 'recommendations.previous') ?? '',
              }}
              onOpenPaper={onOpenAddedPaper}
              onAsk={onAskAbout}
            />
          ) : active?.kind === 'web' ? (
            <BrowserPane
              key={active.id}
              id={active.id}
              initialUrl={active.url}
              onChanged={(tab) =>
                setSession((s) => ({
                  ...s,
                  tabs: s.tabs.map((t) =>
                    t.id === tab.id
                      ? { ...t, title: tab.title || tab.url || t.title, url: tab.url || t.url }
                      : t,
                  ),
                }))
              }
            />
          ) : active?.kind === 'text' && active.path ? (
            <LocalTextFile
              key={active.id}
              library={library}
              project={project.id}
              path={active.path}
              title={active.title}
              onContext={(value) => {
                onContextUpdate({
                  projectId: project.id,
                  workspace: 'literature',
                  title: active.title,
                  resourceId: active.path,
                  path: active.path,
                  text: value,
                });
              }}
            />
          ) : paper ? (
            <Suspense fallback={<p>{t('正在打开阅读器…')}</p>}>
              <PdfReader
                key={`${paper.id}:${paper.fingerprint}`}
                assetId={paper.id}
                paperId={paper.id}
                title={filename(paper.path)}
                projectId={project.id}
                backend={reader}
                compact
                record={recordStore}
                readOnly={readOnly}
                onQuote={(text, page) => onQuote(paper.id, text, page)}
                version="original"
                counterpart={
                  translationStatus[paper.fingerprint]?.state === 'done'
                    ? {
                        label: t('译文位置'),
                        locate: (spot) => {
                          onOpenTranslation(paper.id);
                          showPdfSpot(translationAsset(paper.id, paper.fingerprint), spot);
                        },
                      }
                    : undefined
                }
                onContext={(value) => {
                  // Name the open PDF so the agent can read the whole paper, not just this page.
                  onContextUpdate({ ...value, paperPath: paper.path });
                }}
                onTool={() =>
                  setSession((s) => ({
                    ...s,
                    notes: s.notes.includes(paper.id) ? s.notes : [...s.notes, paper.id],
                    activeNote: paper.id,
                    showNotes: true,
                  }))
                }
              />
            </Suspense>
          ) : (
            <LibraryTable
              root={scan.root}
              entries={scan.entries}
              papers={scan.papers}
              folder={directory}
              query={query}
              selected={selected}
              selectedPaths={selectedPaths}
              busy={busy}
              readOnly={readOnly}
              importing={importProgress}
              onSelect={onSelectSingle}
              onSelectMany={onSelectMany}
              onOpen={onOpenPath}
              onNote={onShowNote}
              onTranslate={onShowTranslation}
              onMenu={onShowMenu}
              onChoose={onChoose}
              onImport={onImportFiles}
              onImportLibrary={onOpenImportLibrary}
              references={references}
              fileEvents={fileEvents}
            />
          )}
        </div>
      </div>
      {session.showNotes && session.notes.length > 0 && (
        <>
          <ResizeHandle
            value={Math.min(session.noteWidth, noteMax)}
            min={0}
            max={Math.max(noteMax, area)}
            side="right"
            label={t('调整论文笔记宽度')}
            onChange={onResizeNotes}
            onEnd={() => {
              splitClosedRef.current = false;
            }}
          />
          <div
            className="local-note-group"
            inert={busy}
            style={{ width: Math.min(session.noteWidth, noteMax) }}
          >
            <DocumentTabs
              tabs={session.notes.map((id) => {
                const name = filename(
                  scan.papers.find((p) => p.id === paperOfTab(id))?.path ?? t('论文笔记'),
                );
                const bound = scan.papers.find((p) => p.id === paperOfTab(id));
                return {
                  id,
                  title: isTranslationTab(id) ? t('译文 · {name}', { name }) : name,
                  ...(isTranslationTab(id)
                    ? {
                        icon: (
                          <TranslationIcon
                            status={bound ? translationStatus[bound.fingerprint] : undefined}
                          />
                        ),
                      }
                    : {}),
                };
              })}
              activeId={session.activeNote}
              label={t('论文笔记标签')}
              panelId={notePanel}
              onSelect={(activeNote) => setSession((s) => ({ ...s, activeNote }))}
              onClose={onCloseNote}
            />
            <div
              id={notePanel}
              className="local-note-body"
              role="tabpanel"
              aria-label={t('论文笔记')}
            >
              {session.activeNote && isTranslationTab(session.activeNote) ? (
                <PaperTranslation
                  key={session.activeNote}
                  projectId={project.id}
                  paper={scan.papers.find((p) => p.id === paperOfTab(session.activeNote!))}
                  title={filename(
                    scan.papers.find((p) => p.id === paperOfTab(session.activeNote!))?.path ?? '',
                  ).replace(/\.pdf$/i, '')}
                  record={recordFor(paperOfTab(session.activeNote))}
                  readOnly={readOnly}
                  onLocate={(spot) => onLocateOriginal(paperOfTab(session.activeNote!), spot)}
                  onContext={onContextUpdate}
                />
              ) : session.activeNote ? (
                <PaperNotes
                  readOnly={readOnly}
                  key={session.activeNote}
                  library={library}
                  project={project.id}
                  id={session.activeNote}
                  paper={scan.papers.find((p) => p.id === session.activeNote)}
                  selection={selection}
                  onPage={(page) => onOpenPaperPage(session.activeNote!, page)}
                />
              ) : null}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
