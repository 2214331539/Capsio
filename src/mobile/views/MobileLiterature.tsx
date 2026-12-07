import { useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  Cloud,
  CloudDownload,
  FilePlus2,
  Languages,
  Link2,
  Pin,
  RefreshCw,
  Search,
  StickyNote,
  X,
} from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import type { MobilePaper } from '../../platform/mobile';
import { BottomSheet } from '../components/BottomSheet';
import { ShareImportSheet } from '../components/ShareImportSheet';
import { useMobileApp } from '../state/MobileContext';

function formatSize(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MobileLiterature({
  onOpenPaper,
}: {
  onOpenPaper(paper: MobilePaper, initialMode?: 'original' | 'translation'): void;
}) {
  const {
    backend,
    projects,
    activeProject,
    activeProjectId,
    setActiveProjectId,
    papers,
    syncing,
    syncNow,
    refreshProjectContent,
    refreshCacheStats,
  } = useMobileApp();

  const [query, setQuery] = useState('');
  const [selectedFolder, setSelectedFolder] = useState('');
  const [onlyTranslated, setOnlyTranslated] = useState(false);
  const [onlyOffline, setOnlyOffline] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [linkImportOpen, setLinkImportOpen] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [folderCaching, setFolderCaching] = useState(false);
  const [folderStatus, setFolderStatus] = useState('');
  const [uploading, setUploading] = useState(false);
  const [actionError, setActionError] = useState('');
  const [pullDistance, setPullDistance] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const touchStartY = useRef<number | null>(null);

  const folderPapers = useMemo(() => {
    if (!selectedFolder) return papers;
    return papers.filter(
      (p) => p.folder === selectedFolder || p.folder.startsWith(`${selectedFolder}/`),
    );
  }, [papers, selectedFolder]);
  const allFolderPinned =
    folderPapers.length > 0 && folderPapers.every((paper) => paper.pinned);

  async function toggleFolderOffline(folderTarget = selectedFolder) {
    if (!activeProjectId || folderCaching) return;
    const targetPapers = folderTarget
      ? papers.filter((p) => p.folder === folderTarget || p.folder.startsWith(`${folderTarget}/`))
      : papers;
    if (targetPapers.length === 0) return;
    const targetAllPinned = targetPapers.every((paper) => paper.pinned);

    setFolderCaching(true);
    setActionError('');
    setFolderStatus('');
    try {
      if (targetAllPinned) {
        const count = await backend.unpinFolder(activeProjectId, folderTarget);
        setFolderStatus(t('已取消 {count} 篇论文的离线固定', { count }));
      } else {
        const result = await backend.pinFolder(activeProjectId, folderTarget, true);
        const mb = (result.totalBytes / (1024 * 1024)).toFixed(1);
        setFolderStatus(
          t('已离线缓存 {done}/{total} 篇（{size} MB）', {
            done: result.downloaded + result.alreadyCached,
            total: result.total,
            size: mb,
          }),
        );
        if (result.errors.length > 0) setActionError(result.errors.slice(0, 2).join('；'));
      }
      await Promise.all([refreshProjectContent(activeProjectId), refreshCacheStats()]);
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setFolderCaching(false);
    }
  }

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const paper of papers) {
      if (paper.folder) set.add(paper.folder);
    }
    return [...set].sort();
  }, [papers]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return papers.filter((paper) => {
      if (selectedFolder && paper.folder !== selectedFolder) return false;
      if (onlyTranslated && !paper.hasTranslation) return false;
      if (onlyOffline && !paper.cachedOriginal && !paper.cachedTranslation) return false;
      if (!needle) return true;
      return (
        paper.title.toLowerCase().includes(needle) ||
        paper.filename.toLowerCase().includes(needle) ||
        paper.authors.some((a) => a.toLowerCase().includes(needle)) ||
        (paper.venue ?? '').toLowerCase().includes(needle) ||
        paper.folder.toLowerCase().includes(needle)
      );
    });
  }, [onlyOffline, onlyTranslated, papers, query, selectedFolder]);

  async function togglePin(paper: MobilePaper, event: React.MouseEvent) {
    event.stopPropagation();
    if (busyPath) return;
    setBusyPath(paper.path);
    setActionError('');
    try {
      await backend.setPaperPinned(paper.projectId, paper.path, !paper.pinned);
      await refreshProjectContent(paper.projectId);
      await refreshCacheStats();
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setBusyPath(null);
    }
  }

  async function handleFileSelected(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !activeProjectId) return;
    setUploading(true);
    setActionError('');
    try {
      const buffer = await file.arrayBuffer();
      await backend.uploadPdf(activeProjectId, selectedFolder, file.name, buffer);
      await refreshProjectContent(activeProjectId);
      await refreshCacheStats();
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setUploading(false);
    }
  }

  function handleTouchStart(event: React.TouchEvent<HTMLDivElement>) {
    if (syncing) return;
    const scroller = scrollRef.current;
    if (scroller && scroller.scrollTop <= 0) {
      touchStartY.current = event.touches[0]?.clientY ?? null;
    } else {
      touchStartY.current = null;
    }
  }

  function handleTouchMove(event: React.TouchEvent<HTMLDivElement>) {
    if (touchStartY.current === null || syncing) return;
    const scroller = scrollRef.current;
    if (scroller && scroller.scrollTop > 0) {
      touchStartY.current = null;
      setPullDistance(0);
      return;
    }
    const delta = (event.touches[0]?.clientY ?? 0) - touchStartY.current;
    if (delta > 6) {
      setPullDistance(Math.min(72, Math.round(delta * 0.45)));
    } else {
      setPullDistance(0);
    }
  }

  function handleTouchEnd() {
    if (pullDistance >= 52 && !syncing) {
      void syncNow(false);
    }
    touchStartY.current = null;
    setPullDistance(0);
  }

  const showFolderBar =
    !!activeProjectId &&
    folderPapers.length > 0 &&
    (selectedFolder !== '' || folderStatus !== '' || folderCaching);

  return (
    <div className="cm-page cm-page-tinted">
      <div className="cm-header-zone">
        <header className="cm-topbar">
          <button
            type="button"
            className="cm-project-trigger"
            onClick={() => setPickerOpen(true)}
            aria-label={t('切换项目')}
          >
            <span
              className="cm-project-dot"
              style={{ background: activeProject?.color || 'var(--sf-tone-2)' }}
              aria-hidden="true"
            />
            <span className="truncate">{activeProject?.name ?? t('云端文献')}</span>
            <ChevronDown size={16} className="cm-project-caret" aria-hidden="true" />
          </button>

          <div className="cm-topbar-actions">
            {activeProjectId ? (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/pdf,.pdf"
                  hidden
                  onChange={(e) => void handleFileSelected(e)}
                />
                <button
                  type="button"
                  className="cm-icon-btn"
                  aria-label={t('通过链接导入论文')}
                  onClick={() => setLinkImportOpen(true)}
                >
                  <Link2 size={18} />
                </button>
                <button
                  type="button"
                  className="cm-icon-btn"
                  aria-label={t('上传论文 PDF')}
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FilePlus2 size={18} />
                </button>
              </>
            ) : null}
            <button
              type="button"
              className="cm-icon-btn"
              aria-label={t('同步云端')}
              disabled={syncing}
              onClick={() => void syncNow(false)}
            >
              <RefreshCw size={18} className={syncing ? 'cm-spin' : undefined} />
            </button>
          </div>
        </header>

        <div className="cm-search-bar">
          <Search size={15} className="cm-search-icon" aria-hidden="true" />
          <input
            type="search"
            aria-label={t('搜索论文标题、作者或文件夹')}
            placeholder={t('搜索论文标题、作者、会议…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="cm-clear-btn"
              aria-label={t('清空搜索')}
              onClick={() => setQuery('')}
            >
              <X size={15} />
            </button>
          ) : null}
        </div>

        <div className="cm-chip-strip" role="toolbar" aria-label={t('筛选条件')}>
          <button
            type="button"
            className={`cm-chip${selectedFolder === '' ? ' is-active' : ''}`}
            onClick={() => {
              setSelectedFolder('');
              setFolderStatus('');
            }}
          >
            {t('全部')} ({papers.length})
          </button>
          <button
            type="button"
            className={`cm-chip${onlyTranslated ? ' is-active' : ''}`}
            onClick={() => setOnlyTranslated((v) => !v)}
          >
            <Languages size={13} aria-hidden="true" />
            <span>{t('含译文')}</span>
          </button>
          <button
            type="button"
            className={`cm-chip${onlyOffline ? ' is-active' : ''}`}
            onClick={() => setOnlyOffline((v) => !v)}
          >
            <CloudDownload size={13} aria-hidden="true" />
            <span>{t('已缓存')}</span>
          </button>
          {folders.map((folder) => (
            <button
              key={folder}
              type="button"
              className={`cm-chip${selectedFolder === folder ? ' is-active' : ''}`}
              onClick={() => {
                setSelectedFolder(selectedFolder === folder ? '' : folder);
                setFolderStatus('');
              }}
            >
              {folder}
            </button>
          ))}
        </div>

        {showFolderBar ? (
          <div className="cm-folder-bar">
            <span className="truncate">
              {folderStatus ||
                (selectedFolder
                  ? t('文件夹「{name}」· {count} 篇', {
                      name: selectedFolder,
                      count: folderPapers.length,
                    })
                  : t('当前项目共 {count} 篇论文', { count: folderPapers.length }))}
            </span>
            <button
              type="button"
              className="cm-btn-secondary cm-btn-compact"
              disabled={folderCaching}
              onClick={() => void toggleFolderOffline(selectedFolder)}
            >
              {folderCaching ? (
                <RefreshCw size={13} className="cm-spin" />
              ) : (
                <CloudDownload size={13} />
              )}
              <span>
                {folderCaching
                  ? t('缓存中…')
                  : allFolderPinned
                    ? t('取消整组固定')
                    : selectedFolder
                      ? t('整文件夹离线缓存')
                      : t('整项目离线缓存')}
              </span>
            </button>
          </div>
        ) : null}
      </div>

      {actionError ? (
        <div className="cm-inline-alert" role="alert">
          {actionError}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className="cm-scroll-list"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        {pullDistance > 0 || syncing ? (
          <div
            className="cm-pull-indicator"
            style={{
              height: syncing ? 34 : Math.max(24, pullDistance * 0.55),
              opacity: syncing ? 1 : Math.min(1, pullDistance / 48),
            }}
          >
            <RefreshCw size={13} className={syncing ? 'cm-spin' : undefined} aria-hidden="true" />
            <span>
              {syncing
                ? t('正在同步云端…')
                : pullDistance >= 52
                  ? t('松开立即同步')
                  : t('下拉同步云端')}
            </span>
          </div>
        ) : null}

        {projects.length === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">
              <BookOpen size={24} strokeWidth={1.6} />
            </div>
            <h3>{t('暂无云端项目')}</h3>
            <p>
              {t('在 PC 端 Capsio 登录同一账号并开启云同步后，项目论文与译文会自动出现在这里。')}
            </p>
            <button
              type="button"
              className="cm-btn-secondary"
              disabled={syncing}
              onClick={() => void syncNow(false)}
            >
              {syncing ? t('同步中…') : t('刷新云端项目')}
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">
              <BookOpen size={24} strokeWidth={1.6} />
            </div>
            <h3>{papers.length === 0 ? t('该项目还没有论文') : t('没有匹配的论文')}</h3>
            <p>
              {papers.length === 0
                ? t('你可以点击右上角上传本地 PDF，或在 PC 端同步文献库。')
                : t('换个关键词或清除筛选条件试试。')}
            </p>
          </div>
        ) : (
          <div className="cm-paper-grid">
            {filtered.map((paper) => {
              const cached = paper.cachedOriginal || paper.cachedTranslation;
              const isBusy = busyPath === paper.path;
              const subLine = [paper.year, paper.venue, paper.authors.slice(0, 3).join(', ')]
                .filter(Boolean)
                .join(' · ');

              return (
                <article
                  key={`${paper.projectId}:${paper.path}`}
                  className="cm-paper-card"
                  onClick={() =>
                    onOpenPaper(
                      paper,
                      paper.progress?.mode === 'translation' && paper.hasTranslation
                        ? 'translation'
                        : 'original',
                    )
                  }
                >
                  <div className="cm-paper-thumb" aria-hidden="true">
                    <span className="cm-paper-thumb-lines">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className="cm-paper-thumb-ext">PDF</span>
                    {paper.hasTranslation ? <span className="cm-paper-thumb-tr">译</span> : null}
                    {paper.pinned || cached ? (
                      <span
                        className={`cm-paper-thumb-dot${paper.pinned ? ' is-pinned' : ''}`}
                      />
                    ) : null}
                  </div>

                  <div className="cm-paper-body">
                    <h3 className="cm-paper-title">{paper.title}</h3>
                    {subLine ? <p className="cm-paper-sub truncate">{subLine}</p> : null}
                    <div className="cm-paper-meta-row">
                      {paper.folder ? <span className="cm-tag">{paper.folder}</span> : null}
                      {paper.hasNote ? (
                        <span className="cm-tag">
                          <StickyNote size={10} aria-hidden="true" />
                          {t('笔记')}
                        </span>
                      ) : null}
                      {paper.progress ? (
                        <span className="cm-tag">
                          {t('第 {page} 页', { page: paper.progress.page })}
                        </span>
                      ) : null}
                      <span className="cm-paper-size">
                        {paper.pinned
                          ? t('已固定离线')
                          : cached
                            ? t('已缓存')
                            : formatSize(paper.sizeBytes)}
                      </span>
                    </div>
                  </div>

                  <div className="cm-paper-actions">
                    {paper.hasTranslation ? (
                      <button
                        type="button"
                        className="cm-tr-pill"
                        aria-label={t('阅读译文')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenPaper(paper, 'translation');
                        }}
                      >
                        <Languages size={12} aria-hidden="true" />
                        <span>{t('译文')}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`cm-pin-btn${paper.pinned ? ' is-pinned' : cached ? ' is-cached' : ''}`}
                      aria-label={paper.pinned ? t('取消离线固定') : t('缓存到本地离线阅读')}
                      disabled={isBusy}
                      onClick={(e) => void togglePin(paper, e)}
                    >
                      {isBusy ? (
                        <RefreshCw size={15} className="cm-spin" />
                      ) : paper.pinned ? (
                        <Pin size={15} />
                      ) : cached ? (
                        <CloudDownload size={15} />
                      ) : (
                        <Cloud size={15} />
                      )}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <ShareImportSheet
        open={linkImportOpen}
        share={null}
        defaultFolder={selectedFolder}
        onClose={() => setLinkImportOpen(false)}
      />

      <BottomSheet
        open={pickerOpen}
        title={t('选择项目')}
        subtitle={
          activeProject
            ? t('当前项目共 {count} 篇论文', { count: papers.length })
            : undefined
        }
        expandable={false}
        onClose={() => setPickerOpen(false)}
      >
        <div className="cm-project-list">
          {projects.map((project) => {
            const isCurrent = project.id === activeProjectId;
            return (
              <button
                key={project.id}
                type="button"
                className={`cm-project-option${isCurrent ? ' is-active' : ''}`}
                onClick={() => {
                  setActiveProjectId(project.id);
                  setSelectedFolder('');
                  setFolderStatus('');
                  setPickerOpen(false);
                }}
              >
                <span
                  className="cm-project-dot"
                  style={{ background: project.color || 'var(--sf-tone-2)' }}
                  aria-hidden="true"
                />
                <div className="cm-project-option-body">
                  <strong>{project.name}</strong>
                  {project.description ? <small>{project.description}</small> : null}
                </div>
                {isCurrent ? (
                  <Check size={16} className="cm-project-check" aria-hidden="true" />
                ) : (
                  <span className="cm-role-pill">{project.role}</span>
                )}
              </button>
            );
          })}
        </div>

        {activeProjectId && papers.length > 0 ? (
          <div className="cm-sheet-footer-action">
            <button
              type="button"
              className="cm-btn-secondary cm-btn-full"
              disabled={folderCaching}
              onClick={() => {
                setPickerOpen(false);
                void toggleFolderOffline('');
              }}
            >
              <CloudDownload size={15} />
              <span>
                {papers.every((p) => p.pinned)
                  ? t('取消当前项目全部离线固定')
                  : t('整项目离线缓存（{count} 篇）', { count: papers.length })}
              </span>
            </button>
          </div>
        ) : null}
      </BottomSheet>
    </div>
  );
}
