import { useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { dismissToast, toast, toastUndo, updateToast } from '../../components/feedback';
import { confirmAction } from '../../components/prompts';
import { t, translateError } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import { browserCommand } from '../../platform/browser-pane';
import { requestProjectSync } from '../../platform/collaboration';
import {
  noteFiles,
  type LibraryBackend,
  type LibraryOperation,
  type LibraryPaper,
  type LibraryScan,
} from '../../platform/library';
import { translator } from '../../platform/translator';
import {
  getFileRuntime,
  invalidateProjectFileSessions,
  notifyFileRuntime,
} from '../../editor/sessions';
import { paperOfTab } from '../translation';
import {
  computePasteDestination,
  filename,
  isBelowPath,
  parent,
  resolveTransferPaths,
} from './library-paths';
import { closeLocalTab, emptyLocalSession, type LocalSession } from './local-session';

/**
 * Encapsulates all file-system mutations in a project's local literature library:
 * single and batch delete/move/copy with real undo, file drag-drop import, directory
 * attach/detach, and batch translation queueing.
 */
export function useLibraryMutations({
  projectId,
  library,
  scan,
  session,
  currentSession,
  alive,
  readOnly,
  run,
  protect,
  refresh,
  openTranslation,
  setScan,
  setSession,
  setSelected,
  setSelectedPaths,
  setClipboard,
  setImportProgress,
}: {
  projectId: string;
  library: LibraryBackend;
  scan: LibraryScan;
  session: LocalSession;
  currentSession: RefObject<LocalSession>;
  alive: RefObject<boolean>;
  readOnly: boolean;
  run(action: () => Promise<void>): Promise<boolean>;
  protect(): void;
  refresh(): Promise<void>;
  openTranslation(paperId: string): void;
  setScan: Dispatch<SetStateAction<LibraryScan>>;
  setSession: Dispatch<SetStateAction<LocalSession>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSelectedPaths: Dispatch<SetStateAction<Set<string>>>;
  setClipboard: Dispatch<SetStateAction<{ paths: string[]; copy: boolean } | null>>;
  setImportProgress: Dispatch<SetStateAction<string>>;
}) {
  function remapTabs(source: string, destination: string) {
    setSession((previous) => ({
      ...previous,
      tabs: previous.tabs.map((tab) =>
        tab.kind === 'text' && tab.path && isBelowPath(tab.path, source)
          ? {
              ...tab,
              path: destination + tab.path.slice(source.length),
              title: filename(destination + tab.path.slice(source.length)),
            }
          : tab,
      ),
    }));
  }

  const undoMoves = useRef<(moves: { from: string; to: string }[]) => Promise<void>>(
    async () => {},
  );
  /** A finished move or rename is undone for real: each item goes back to where it was. */
  function offerUndoMove(message: string, moves: { from: string; to: string }[]) {
    toastUndo(message, () => undoMoves.current(moves));
  }
  undoMoves.current = async (moves) => {
    await run(async () => {
      protect();
      for (const move of [...moves].reverse()) {
        const next = await library.command(projectId, {
          op: 'transfer',
          path: move.to,
          destination: move.from,
          copy: false,
        });
        setScan(next);
        requestProjectSync(projectId);
        remapTabs(move.to, move.from);
      }
      setSelected(moves.at(-1)!.from);
      setSelectedPaths(new Set(moves.map((move) => move.from)));
    });
  };

  async function mutate(operation: LibraryOperation) {
    return run(async () => {
      protect();
      const next = await library.command(projectId, operation);
      setScan(next);
      requestProjectSync(projectId);
      if (operation.op === 'delete') {
        const remaining = new Set(next.papers.map((paper) => paper.id));
        const files = noteFiles(library);
        const runtime = getFileRuntime(files);
        for (const [key, note] of runtime.sessions) {
          if (note.projectId === projectId && !remaining.has(note.path))
            runtime.sessions.delete(key);
        }
        notifyFileRuntime(files);
        setSelected('');
        setSelectedPaths(new Set());
        setClipboard((value) =>
          value
            ? { ...value, paths: value.paths.filter((path) => !isBelowPath(path, operation.path)) }
            : value,
        );
        setSession((previous) => {
          let current = previous;
          for (const tab of previous.tabs)
            if (
              (tab.paperId && !remaining.has(tab.paperId)) ||
              (tab.kind === 'text' && tab.path && isBelowPath(tab.path, operation.path))
            )
              current = closeLocalTab(current, tab.id);
          const notes = current.notes.filter((id) => remaining.has(paperOfTab(id)));
          return {
            ...current,
            notes,
            activeNote:
              current.activeNote && notes.includes(current.activeNote)
                ? current.activeNote
                : (notes.at(-1) ?? null),
            showNotes: current.showNotes && notes.length > 0,
          };
        });
      }
      if (operation.op === 'transfer' && !operation.copy) {
        setSelected(operation.destination);
        setSelectedPaths(new Set([operation.destination]));
        setClipboard(null);
        remapTabs(operation.path, operation.destination);
        const name = filename(operation.destination);
        offerUndoMove(
          parent(operation.path) === parent(operation.destination)
            ? t('已重命名为“{name}”', { name })
            : t('已移动“{name}”', { name }),
          [{ from: operation.path, to: operation.destination }],
        );
      }
    });
  }

  async function choose() {
    await run(async () => {
      protect();
      const next = await library.choose(projectId);
      if (next) {
        invalidateProjectFileSessions(noteFiles(library), projectId);
        for (const tab of session.tabs)
          if (tab.kind === 'web') await browserCommand({ op: 'close', id: tab.id });
        setSession({ ...emptyLocalSession(), root: next.root });
        setSelected('');
        setSelectedPaths(new Set());
        setClipboard(null);
        setScan(next);
      }
    });
  }

  function detach() {
    return run(async () => {
      protect();
      setScan(await library.command(projectId, { op: 'detach' }));
      invalidateProjectFileSessions(noteFiles(library), projectId);
      for (const tab of currentSession.current.tabs)
        if (tab.kind === 'web') await browserCommand({ op: 'close', id: tab.id });
      setSession(emptyLocalSession());
      setSelected('');
      setSelectedPaths(new Set());
      setClipboard(null);
    });
  }

  function importFiles(files: File[], folder: string, hasDirectory = false) {
    return run(async () => {
      protect();
      if (!scan.root) throw new Error(t('请先打开文献文件夹。'));
      if (hasDirectory || !files.length) throw new Error(t('请拖入文件，暂不支持整文件夹导入。'));
      if (files.some((file) => file.size > 150 * 1024 * 1024))
        throw new Error(t('文件名无效或文件超过 150 MiB。'));
      let completed = 0;
      const progress = (current: number) =>
        t('导入文件 {current}/{total}', { current, total: files.length });
      const card = toast(progress(1), { progress: 0 });
      try {
        for (const file of files) {
          const label = progress(completed + 1);
          setImportProgress(label);
          updateToast(card, { message: label, progress: completed / files.length });
          const next = await library.importFile(projectId, folder, file);
          completed++;
          requestProjectSync(projectId);
          if (alive.current) setScan(next);
        }
        updateToast(card, {
          message: t('已导入 {count} 个文件', { count: completed }),
          tone: 'success',
          progress: undefined,
          duration: 2500,
        });
      } catch (reason) {
        dismissToast(card);
        throw new Error(
          t('已导入 {count} 个文件。{error}', {
            count: completed,
            error: translateError(errorMessage(reason)),
          }),
        );
      } finally {
        if (alive.current) setImportProgress('');
      }
    });
  }

  async function transferMany(paths: string[], folder: string, copy: boolean) {
    return run(async () => {
      protect();
      const operations = resolveTransferPaths(scan, paths)
        .map((path) => ({
          op: 'transfer' as const,
          path,
          destination: computePasteDestination(scan, path, folder, copy),
          copy,
        }))
        .filter((operation) => operation.copy || operation.path !== operation.destination);
      const destinations = new Set<string>();
      for (const operation of operations) {
        if (isBelowPath(folder, operation.path))
          throw new Error(t('不能将文件夹移动到自身或子目录中。'));
        const pairedNotes = scan.entries
          .filter((entry) => entry.pdf && isBelowPath(entry.path, operation.path))
          .map((entry) =>
            (operation.destination + entry.path.slice(operation.path.length)).replace(
              /\.pdf$/i,
              '.notes.md',
            ),
          );
        for (const destination of [operation.destination, ...pairedNotes]) {
          const normalized = destination.toLowerCase();
          if (
            destinations.has(normalized) ||
            scan.entries.some((entry) => entry.path.toLowerCase() === normalized)
          )
            throw new Error(t('目标文件已存在：{path}', { path: destination }));
          destinations.add(normalized);
        }
      }
      const completed: string[] = [];
      try {
        for (const operation of operations) {
          const next = await library.command(projectId, operation);
          setScan(next);
          requestProjectSync(projectId);
          completed.push(operation.destination);
          if (!copy) remapTabs(operation.path, operation.destination);
        }
        if (!copy) setClipboard(null);
      } catch (reason) {
        throw new Error(
          t('已完成 {count} 个文件操作。{error}', {
            count: completed.length,
            error: errorMessage(reason),
          }),
        );
      } finally {
        if (completed.length) {
          setSelected(completed.at(-1)!);
          setSelectedPaths(
            new Set([
              ...completed,
              ...operations.slice(completed.length).map((operation) => operation.path),
            ]),
          );
          // A copy cannot be taken back without deleting; a move goes back where it came from.
          if (!copy)
            offerUndoMove(
              completed.length === 1
                ? t('已移动“{name}”', { name: filename(completed[0]) })
                : t('已移动 {count} 项', { count: completed.length }),
              completed.map((to, index) => ({ from: operations[index].path, to })),
            );
        }
      }
    });
  }

  async function trashBatch(batch: string[]) {
    if (readOnly || batch.length < 2) return;
    if (!(await confirmAction(t('将选中的 {count} 项移入系统回收站？', { count: batch.length }))))
      return;
    let done = 0;
    for (const path of batch) {
      if (!(await mutate({ op: 'delete', path }))) break;
      done++;
    }
    if (done) toast(t('已将 {count} 项移入回收站', { count: done }));
  }

  async function translateBatch(batchPdfs: string[]) {
    if (!batchPdfs.length) return;
    await run(async () => {
      const papers: LibraryPaper[] = [];
      for (const path of batchPdfs)
        papers.push(
          scan.papers.find((p) => p.path === path) ?? (await library.open(projectId, path)),
        );
      // The last one asked for goes first in line, so the others are asked in reverse and
      // the first is left to its own pane.
      for (const other of papers.slice(1).reverse())
        void translator.open(projectId, other.id).catch(() => {});
      openTranslation(papers[0].id);
      await refresh();
      if (papers.length > 1) toast(t('已优先翻译 {count} 篇', { count: papers.length }));
    });
  }

  return {
    mutate,
    choose,
    detach,
    importFiles,
    transferMany,
    trashBatch,
    translateBatch,
  };
}
