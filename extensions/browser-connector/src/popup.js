import { DEFAULT_PORT, listCapsioProjects, pingCapsio } from './connector-client.js';
import { extractCandidatesFromSnapshot, extractFromLink } from './extractors.js';
import { collectPageSnapshot } from './page-snapshot.js';

const STORAGE_KEY = 'capsioConnectorPrefs';

const els = {
  statusPill: document.getElementById('statusPill'),
  statusText: document.getElementById('statusText'),
  offlineBanner: document.getElementById('offlineBanner'),
  portLabel: document.getElementById('portLabel'),
  retryBtn: document.getElementById('retryBtn'),
  destinationSection: document.getElementById('destinationSection'),
  projectSelect: document.getElementById('projectSelect'),
  folderSelect: document.getElementById('folderSelect'),
  toggleNewFolderBtn: document.getElementById('toggleNewFolderBtn'),
  newFolderWrap: document.getElementById('newFolderWrap'),
  newFolderInput: document.getElementById('newFolderInput'),
  papersHeading: document.getElementById('papersHeading'),
  toggleAllBtn: document.getElementById('toggleAllBtn'),
  papersList: document.getElementById('papersList'),
  emptyState: document.getElementById('emptyState'),
  toggleManualBtn: document.getElementById('toggleManualBtn'),
  manualForm: document.getElementById('manualForm'),
  manualUrlInput: document.getElementById('manualUrlInput'),
  addManualBtn: document.getElementById('addManualBtn'),
  openInAppCheck: document.getElementById('openInAppCheck'),
  importBtn: document.getElementById('importBtn'),
  feedbackBox: document.getElementById('feedbackBox'),
};

const state = {
  port: DEFAULT_PORT,
  connected: false,
  importing: false,
  projects: [],
  selectedProjectId: '',
  selectedFolder: '',
  creatingFolder: false,
  openInApp: true,
  papers: [],
  selectedIds: new Set(),
  resultsById: new Map(),
};

async function loadPrefs() {
  const raw = await chrome.storage.local.get(STORAGE_KEY);
  const prefs = raw[STORAGE_KEY] || {};
  state.port = Number(prefs.port) || DEFAULT_PORT;
  state.selectedProjectId = prefs.projectId || '';
  state.selectedFolder = prefs.folder || '';
  state.openInApp = prefs.openInApp !== false;
  els.openInAppCheck.checked = state.openInApp;
  els.portLabel.textContent = String(state.port);
}

async function savePrefs() {
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      port: state.port,
      projectId: state.selectedProjectId,
      folder: state.creatingFolder ? els.newFolderInput.value.trim() : state.selectedFolder,
      openInApp: state.openInApp,
    },
  });
}

function setFeedback(kind, text) {
  if (!text) {
    els.feedbackBox.hidden = true;
    els.feedbackBox.textContent = '';
    return;
  }
  els.feedbackBox.hidden = false;
  els.feedbackBox.className = `feedback ${kind}`;
  els.feedbackBox.textContent = text;
}

function currentProject() {
  return state.projects.find((project) => project.id === state.selectedProjectId) || null;
}

function renderProjects() {
  els.projectSelect.innerHTML = '';
  if (state.projects.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无可用项目（请先在 Capsio 创建项目）';
    els.projectSelect.appendChild(opt);
    els.projectSelect.disabled = true;
    renderFolders();
    return;
  }

  els.projectSelect.disabled = false;
  const preferred = state.projects.find((p) => p.id === state.selectedProjectId && p.hasLibrary);
  const firstReady = state.projects.find((p) => p.hasLibrary) || state.projects[0];
  state.selectedProjectId = (preferred || firstReady).id;

  for (const project of state.projects) {
    const opt = document.createElement('option');
    opt.value = project.id;
    opt.textContent = project.hasLibrary
      ? project.name
      : `${project.name}（未配置文献目录）`;
    if (project.id === state.selectedProjectId) opt.selected = true;
    els.projectSelect.appendChild(opt);
  }
  renderFolders();
}

function renderFolders() {
  const project = currentProject();
  els.folderSelect.innerHTML = '';
  const rootOpt = document.createElement('option');
  rootOpt.value = '';
  rootOpt.textContent = '文献库根目录';
  els.folderSelect.appendChild(rootOpt);

  const folders = project?.folders || [];
  for (const folder of folders) {
    const opt = document.createElement('option');
    opt.value = folder;
    opt.textContent = folder;
    if (folder === state.selectedFolder) opt.selected = true;
    els.folderSelect.appendChild(opt);
  }
  if (!folders.includes(state.selectedFolder)) {
    state.selectedFolder = '';
    els.folderSelect.value = '';
  }
  updateImportButton();
}

function renderPapers() {
  els.papersList.innerHTML = '';
  const count = state.papers.length;
  els.emptyState.hidden = count > 0;
  els.toggleAllBtn.hidden = count <= 1;

  if (count === 0) {
    els.papersHeading.textContent = '识别到的论文';
    updateImportButton();
    return;
  }

  els.papersHeading.textContent =
    count === 1 ? '已识别论文（可编辑文件名）' : `已识别 ${count} 篇论文（支持批量导入）`;

  const allSelected = state.selectedIds.size === count;
  els.toggleAllBtn.textContent = allSelected ? '取消全选' : '全选';

  for (const paper of state.papers) {
    const card = document.createElement('div');
    card.className = 'paper-card';

    const top = document.createElement('div');
    top.className = 'paper-top';

    if (count > 1) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'paper-check';
      check.checked = state.selectedIds.has(paper.id);
      check.addEventListener('change', () => {
        if (check.checked) state.selectedIds.add(paper.id);
        else state.selectedIds.delete(paper.id);
        renderPapers();
      });
      top.appendChild(check);
    }

    const body = document.createElement('div');
    body.className = 'paper-body';

    const title = document.createElement('div');
    title.className = 'paper-title';
    title.textContent = paper.title || paper.filename;
    title.title = paper.title || paper.filename;
    body.appendChild(title);

    const metaRow = document.createElement('div');
    metaRow.className = 'paper-meta';
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = paper.badge || 'PDF';
    metaRow.appendChild(badge);

    if (paper.year) {
      const year = document.createElement('span');
      year.textContent = paper.year;
      metaRow.appendChild(year);
    }
    if (paper.venue) {
      const venue = document.createElement('span');
      venue.textContent = paper.venue;
      metaRow.appendChild(venue);
    }
    if (paper.authors?.length) {
      const authors = document.createElement('span');
      const shown = paper.authors.slice(0, 2).join(', ');
      authors.textContent = paper.authors.length > 2 ? `${shown} 等` : shown;
      metaRow.appendChild(authors);
    }
    body.appendChild(metaRow);

    top.appendChild(body);
    card.appendChild(top);

    if (count === 1) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'paper-filename';
      input.value = paper.filename || '';
      input.placeholder = '保存的文件名.pdf';
      input.addEventListener('input', () => {
        paper.filename = input.value;
      });
      card.appendChild(input);
    }

    const result = state.resultsById.get(paper.id);
    if (result) {
      const note = document.createElement('div');
      if (result.ok) {
        const dup = result.status === 'duplicate';
        note.className = `paper-status ${dup ? 'warn' : 'ok'}`;
        note.textContent = dup
          ? `文献库中已存在：${result.path}`
          : `已导入并加入后台翻译：${result.path}`;
      } else {
        note.className = 'paper-status err';
        note.textContent = result.error || '导入失败';
      }
      card.appendChild(note);
    }

    els.papersList.appendChild(card);
  }

  updateImportButton();
}

function updateImportButton() {
  const project = currentProject();
  const selectedCount = state.papers.filter((p) => state.selectedIds.has(p.id)).length;
  const ready = state.connected && Boolean(project?.hasLibrary) && selectedCount > 0 && !state.importing;
  els.importBtn.disabled = !ready;

  if (state.importing) {
    els.importBtn.textContent = '正在获取 PDF 并导入 Capsio…';
  } else if (!state.connected) {
    els.importBtn.textContent = '请先打开 Capsio 桌面端';
  } else if (project && !project.hasLibrary) {
    els.importBtn.textContent = '请先在 Capsio 中为该项目配置文献目录';
  } else if (selectedCount > 1) {
    els.importBtn.textContent = `导入选中的 ${selectedCount} 篇论文到 Capsio`;
  } else {
    els.importBtn.textContent = '导入到 Capsio';
  }
}

async function checkConnection() {
  els.statusPill.dataset.state = 'checking';
  els.statusText.textContent = '连接中…';
  els.offlineBanner.hidden = true;
  try {
    const info = await pingCapsio(state.port);
    state.connected = true;
    els.statusPill.dataset.state = 'online';
    els.statusText.textContent = info.version ? `已连接 v${info.version}` : '已连接 Capsio';
    els.destinationSection.hidden = false;
    state.projects = await listCapsioProjects(state.port);
    renderProjects();
  } catch {
    state.connected = false;
    els.statusPill.dataset.state = 'offline';
    els.statusText.textContent = '未连接';
    els.offlineBanner.hidden = false;
    els.destinationSection.hidden = true;
    updateImportButton();
  }
}

async function scanActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
    state.papers = [];
    state.selectedIds.clear();
    renderPapers();
    return;
  }

  let snapshot = null;
  if (tab.id) {
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: collectPageSnapshot,
      });
      snapshot = result;
    } catch {
      // Built-in PDF viewer tabs disallow executeScript; URL fallback handles them cleanly.
    }
  }
  if (!snapshot) {
    snapshot = {
      url: tab.url,
      title: tab.title || '',
      contentType: /\.pdf(?:$|[?#])/i.test(tab.url) ? 'application/pdf' : '',
    };
  }

  const found = extractCandidatesFromSnapshot(snapshot);
  state.papers = found;
  state.selectedIds = new Set(found.map((paper) => paper.id));
  renderPapers();
}

els.retryBtn.addEventListener('click', () => {
  setFeedback('', '');
  void checkConnection();
});

els.projectSelect.addEventListener('change', () => {
  state.selectedProjectId = els.projectSelect.value;
  renderFolders();
  void savePrefs();
});

els.folderSelect.addEventListener('change', () => {
  state.selectedFolder = els.folderSelect.value;
  void savePrefs();
});

els.toggleNewFolderBtn.addEventListener('click', () => {
  state.creatingFolder = !state.creatingFolder;
  els.newFolderWrap.hidden = !state.creatingFolder;
  els.toggleNewFolderBtn.textContent = state.creatingFolder ? '取消' : '+ 新建';
  if (state.creatingFolder) els.newFolderInput.focus();
});

els.openInAppCheck.addEventListener('change', () => {
  state.openInApp = els.openInAppCheck.checked;
  void savePrefs();
});

els.toggleAllBtn.addEventListener('click', () => {
  if (state.selectedIds.size === state.papers.length) {
    state.selectedIds.clear();
  } else {
    state.selectedIds = new Set(state.papers.map((p) => p.id));
  }
  renderPapers();
});

els.toggleManualBtn.addEventListener('click', () => {
  els.manualForm.hidden = !els.manualForm.hidden;
  if (!els.manualForm.hidden) els.manualUrlInput.focus();
});

els.addManualBtn.addEventListener('click', () => {
  const url = els.manualUrlInput.value.trim();
  if (!url) return;
  const candidate = extractFromLink(url, '', url, '');
  if (!candidate) {
    setFeedback('err', '请输入有效的 http/https 论文或 PDF 链接。');
    return;
  }
  setFeedback('', '');
  if (!state.papers.some((p) => p.id === candidate.id)) {
    state.papers.unshift(candidate);
  }
  state.selectedIds.add(candidate.id);
  els.manualUrlInput.value = '';
  renderPapers();
});

els.importBtn.addEventListener('click', async () => {
  const chosen = state.papers.filter((p) => state.selectedIds.has(p.id));
  if (chosen.length === 0 || state.importing) return;
  const folder = state.creatingFolder ? els.newFolderInput.value.trim() : state.selectedFolder;

  state.importing = true;
  state.resultsById.clear();
  setFeedback('', '');
  updateImportButton();
  await savePrefs();

  try {
    const summary = await chrome.runtime.sendMessage({
      type: 'CAPSIO_IMPORT_BATCH',
      payload: {
        port: state.port,
        projectId: state.selectedProjectId,
        folder,
        openInApp: state.openInApp,
        papers: chosen,
      },
    });
    for (const item of summary?.results || []) {
      if (item.id) state.resultsById.set(item.id, item);
    }
    renderPapers();

    if (summary?.ok) {
      const dups = (summary.results || []).filter((r) => r.status === 'duplicate').length;
      if (dups === summary.succeeded) {
        setFeedback('warn', `所选 ${summary.succeeded} 篇论文已在文献库中，无需重复导入。`);
      } else {
        setFeedback(
          'ok',
          `已成功导入 ${summary.succeeded} 篇论文到 Capsio，后台翻译将自动启动。`,
        );
      }
      // Refresh project folder list if a new subfolder was created.
      if (state.creatingFolder && folder) {
        state.creatingFolder = false;
        els.newFolderWrap.hidden = true;
        els.toggleNewFolderBtn.textContent = '+ 新建';
        state.selectedFolder = folder;
        state.projects = await listCapsioProjects(state.port);
        renderProjects();
      }
    } else {
      const firstErr = (summary?.results || []).find((r) => !r.ok)?.error;
      setFeedback(
        'err',
        summary?.succeeded > 0
          ? `完成 ${summary.succeeded}/${chosen.length} 篇，部分失败：${firstErr || '请查看单项提示'}`
          : firstErr || '导入失败，请确认 Capsio 桌面端正在运行。',
      );
    }
  } catch (error) {
    setFeedback('err', error instanceof Error ? error.message : String(error));
  } finally {
    state.importing = false;
    updateImportButton();
  }
});

async function init() {
  await loadPrefs();
  await Promise.all([checkConnection(), scanActiveTab()]);
}

void init();
