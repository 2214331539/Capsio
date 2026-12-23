import { DEFAULT_PORT, listCapsioProjects, pingCapsio } from './connector-client.js';
import { extractCandidatesFromSnapshot, extractFromLink } from './extractors.js';
import { ancestorFolderPaths, buildFolderTree, normalizeFolderPath } from './folder-tree.js';
import { collectPageSnapshot } from './page-snapshot.js';

const STORAGE_KEY = 'capsioConnectorPrefs';

const els = {
  toggleManualBtn: document.getElementById('toggleManualBtn'),
  offlineBanner: document.getElementById('offlineBanner'),
  portLabel: document.getElementById('portLabel'),
  retryBtn: document.getElementById('retryBtn'),
  mainView: document.getElementById('mainView'),
  manualForm: document.getElementById('manualForm'),
  manualUrlInput: document.getElementById('manualUrlInput'),
  addManualBtn: document.getElementById('addManualBtn'),
  batchHead: document.getElementById('batchHead'),
  papersHeading: document.getElementById('papersHeading'),
  toggleAllBtn: document.getElementById('toggleAllBtn'),
  papersList: document.getElementById('papersList'),
  emptyState: document.getElementById('emptyState'),
  destinationSection: document.getElementById('destinationSection'),
  destTrigger: document.getElementById('destTrigger'),
  destPathText: document.getElementById('destPathText'),
  folderDropdown: document.getElementById('folderDropdown'),
  folderTree: document.getElementById('folderTree'),
  folderDropdownFoot: document.getElementById('folderDropdownFoot'),
  toggleNewFolderBtn: document.getElementById('toggleNewFolderBtn'),
  newFolderWrap: document.getElementById('newFolderWrap'),
  newFolderPrefix: document.getElementById('newFolderPrefix'),
  newFolderInput: document.getElementById('newFolderInput'),
  confirmNewFolderBtn: document.getElementById('confirmNewFolderBtn'),
  openInAppCheck: document.getElementById('openInAppCheck'),
  importBtn: document.getElementById('importBtn'),
  feedbackBox: document.getElementById('feedbackBox'),
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgIcon(paths, size = 14, strokeWidth = 1.5) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

const ICON_CHEVRON_RIGHT = () => svgIcon(['M6 4l4 4-4 4'], 12, 1.6);
const ICON_PROJECT = () =>
  svgIcon(['M3 3.5A1.5 1.5 0 0 1 4.5 2h8A1.5 1.5 0 0 1 14 3.5v9A1.5 1.5 0 0 1 12.5 14h-8A1.5 1.5 0 0 1 3 12.5v-9Z', 'M6 2v12'], 13, 1.45);
const ICON_FOLDER = () =>
  svgIcon(['M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z'], 13, 1.45);
const ICON_CHECK = () => svgIcon(['M3.5 8.4l3 3 6-6.4'], 13, 1.75);
const ICON_PENCIL = () => svgIcon(['M11.3 2.7l2 2L5.5 12.5 3 13l.5-2.5 7.8-7.8Z'], 12, 1.5);

const state = {
  port: DEFAULT_PORT,
  connected: false,
  importing: false,
  projects: [],
  selectedProjectId: '',
  selectedFolder: '',
  pendingFoldersByProject: new Map(),
  dropdownOpen: false,
  expandedProjects: new Set(),
  expandedFolders: new Set(),
  creatingFolder: false,
  manualOpen: false,
  editingPaperId: '',
  openInApp: true,
  papers: [],
  selectedIds: new Set(),
  resultsById: new Map(),
};

function folderExpandKey(projectId, folderPath) {
  return `${projectId}::${folderPath}`;
}

async function loadPrefs() {
  const raw = await chrome.storage.local.get(STORAGE_KEY);
  const prefs = raw[STORAGE_KEY] || {};
  state.port = Number(prefs.port) || DEFAULT_PORT;
  state.selectedProjectId = prefs.projectId || '';
  state.selectedFolder = normalizeFolderPath(prefs.folder || '');
  state.openInApp = prefs.openInApp !== false;
  els.openInAppCheck.checked = state.openInApp;
  els.portLabel.textContent = String(state.port);
}

async function savePrefs() {
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      port: state.port,
      projectId: state.selectedProjectId,
      folder: state.selectedFolder,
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

function foldersForProject(project) {
  const base = Array.isArray(project?.folders) ? project.folders : [];
  const pending = state.pendingFoldersByProject.get(project.id) || [];
  return [...base, ...pending];
}

function syncManualFormVisibility() {
  const visible = state.manualOpen || (state.connected && state.papers.length === 0);
  els.manualForm.hidden = !visible;
  els.toggleManualBtn.setAttribute('aria-expanded', String(visible));
}

function renderDestinationLabel() {
  const project = currentProject();
  els.destPathText.textContent = '';
  if (!project) {
    els.destPathText.textContent = state.connected ? '暂无可用项目' : '正在读取项目…';
    return;
  }
  const projSpan = document.createElement('span');
  projSpan.textContent = project.name;
  els.destPathText.appendChild(projSpan);

  if (!project.hasLibrary) {
    const hint = document.createElement('span');
    hint.className = 'sep';
    hint.textContent = '（未配置目录）';
    els.destPathText.appendChild(hint);
    return;
  }

  if (state.selectedFolder) {
    const parts = state.selectedFolder.split('/');
    for (const part of parts) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '/';
      els.destPathText.appendChild(sep);

      const seg = document.createElement('span');
      seg.textContent = part;
      els.destPathText.appendChild(seg);
    }
  }
}

function destinationSummaryText() {
  const project = currentProject();
  if (!project) return 'Capsio';
  return state.selectedFolder ? `${project.name} / ${state.selectedFolder}` : project.name;
}

function selectDestination(projectId, folderPath, closeAfter = true) {
  state.selectedProjectId = projectId;
  state.selectedFolder = normalizeFolderPath(folderPath);
  state.expandedProjects.add(projectId);
  for (const anc of ancestorFolderPaths(state.selectedFolder)) {
    state.expandedFolders.add(folderExpandKey(projectId, anc));
  }
  if (closeAfter) {
    state.dropdownOpen = false;
    state.creatingFolder = false;
  }
  setFeedback('', '');
  renderDestination();
  updateImportButton();
  void savePrefs();
}

function renderFolderNodes(project, nodes, depth) {
  for (const node of nodes) {
    const hasChildren = node.children.length > 0;
    const key = folderExpandKey(project.id, node.path);
    const expanded = hasChildren && state.expandedFolders.has(key);
    const selected = state.selectedProjectId === project.id && state.selectedFolder === node.path;

    const row = document.createElement('div');
    row.className = `tree-row${selected ? ' is-selected' : ''}`;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-selected', String(selected));
    row.setAttribute('aria-level', String(depth + 1));
    row.style.paddingLeft = `${6 + depth * 16}px`;

    if (hasChildren) {
      const disc = document.createElement('button');
      disc.type = 'button';
      disc.className = 'tree-disclosure';
      disc.setAttribute('aria-expanded', String(expanded));
      disc.setAttribute('aria-label', expanded ? '收起' : '展开');
      disc.appendChild(ICON_CHEVRON_RIGHT());
      disc.addEventListener('click', (event) => {
        event.stopPropagation();
        if (state.expandedFolders.has(key)) state.expandedFolders.delete(key);
        else state.expandedFolders.add(key);
        renderFolderTree();
      });
      row.appendChild(disc);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'tree-disclosure-spacer';
      row.appendChild(spacer);
    }

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.appendChild(ICON_FOLDER());
    row.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = node.name;
    label.title = `${project.name}/${node.path}`;
    row.appendChild(label);

    if (selected) {
      const check = document.createElement('span');
      check.className = 'tree-check';
      check.appendChild(ICON_CHECK());
      row.appendChild(check);
    }

    row.addEventListener('click', () => {
      selectDestination(project.id, node.path, true);
    });

    els.folderTree.appendChild(row);

    if (expanded) {
      renderFolderNodes(project, node.children, depth + 1);
    }
  }
}

function renderFolderTree() {
  els.folderTree.innerHTML = '';

  if (state.projects.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '暂无可用项目，请先在 Capsio 创建项目。';
    els.folderTree.appendChild(empty);
    els.folderDropdownFoot.hidden = true;
    return;
  }

  const ordered = [
    ...state.projects.filter((p) => p.hasLibrary),
    ...state.projects.filter((p) => !p.hasLibrary),
  ];

  for (const project of ordered) {
    const treeNodes = project.hasLibrary ? buildFolderTree(foldersForProject(project)) : [];
    const hasChildren = treeNodes.length > 0;
    const expanded = hasChildren && state.expandedProjects.has(project.id);
    const selected = state.selectedProjectId === project.id && state.selectedFolder === '';

    const row = document.createElement('div');
    row.className = `tree-row is-project${selected ? ' is-selected' : ''}${project.hasLibrary ? '' : ' is-disabled'}`;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-selected', String(selected));
    row.setAttribute('aria-level', '1');

    if (hasChildren) {
      const disc = document.createElement('button');
      disc.type = 'button';
      disc.className = 'tree-disclosure';
      disc.setAttribute('aria-expanded', String(expanded));
      disc.setAttribute('aria-label', expanded ? '收起项目目录' : '展开项目目录');
      disc.appendChild(ICON_CHEVRON_RIGHT());
      disc.addEventListener('click', (event) => {
        event.stopPropagation();
        if (state.expandedProjects.has(project.id)) state.expandedProjects.delete(project.id);
        else state.expandedProjects.add(project.id);
        renderFolderTree();
      });
      row.appendChild(disc);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'tree-disclosure-spacer';
      row.appendChild(spacer);
    }

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.appendChild(ICON_PROJECT());
    row.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = project.name;
    label.title = project.name;
    row.appendChild(label);

    if (!project.hasLibrary) {
      const hint = document.createElement('span');
      hint.className = 'tree-hint';
      hint.textContent = '未配置目录';
      row.appendChild(hint);
    } else if (selected) {
      const check = document.createElement('span');
      check.className = 'tree-check';
      check.appendChild(ICON_CHECK());
      row.appendChild(check);
    }

    if (project.hasLibrary) {
      row.addEventListener('click', () => {
        selectDestination(project.id, '', true);
      });
    }

    els.folderTree.appendChild(row);

    if (expanded) {
      renderFolderNodes(project, treeNodes, 1);
    }
  }

  const active = currentProject();
  const canCreate = Boolean(active?.hasLibrary);
  els.folderDropdownFoot.hidden = !canCreate;
  els.toggleNewFolderBtn.hidden = state.creatingFolder;
  els.newFolderWrap.hidden = !state.creatingFolder;
  if (canCreate) {
    els.newFolderPrefix.textContent = `${active.name} /`;
  }
}

function renderDestination() {
  renderDestinationLabel();
  els.destTrigger.setAttribute('aria-expanded', String(state.dropdownOpen));
  els.folderDropdown.hidden = !state.dropdownOpen;
  if (state.dropdownOpen) {
    renderFolderTree();
  }
}

function syncProjectsSelection() {
  if (state.projects.length === 0) {
    state.selectedProjectId = '';
    state.selectedFolder = '';
    renderDestination();
    updateImportButton();
    return;
  }

  const preferred = state.projects.find((p) => p.id === state.selectedProjectId && p.hasLibrary);
  const firstReady = state.projects.find((p) => p.hasLibrary) || state.projects[0];
  const chosen = preferred || firstReady;
  state.selectedProjectId = chosen.id;

  const knownFolders = foldersForProject(chosen);
  if (state.selectedFolder && !knownFolders.includes(state.selectedFolder)) {
    state.selectedFolder = '';
  }

  state.expandedProjects.add(chosen.id);
  for (const anc of ancestorFolderPaths(state.selectedFolder)) {
    state.expandedFolders.add(folderExpandKey(chosen.id, anc));
  }

  renderDestination();
  updateImportButton();
}

function commitNewFolder() {
  const project = currentProject();
  if (!project?.hasLibrary) return;
  const clean = normalizeFolderPath(els.newFolderInput.value);
  if (!clean) {
    state.creatingFolder = false;
    renderDestination();
    return;
  }
  const pending = state.pendingFoldersByProject.get(project.id) || [];
  if (!pending.includes(clean) && !(project.folders || []).includes(clean)) {
    pending.push(clean);
    state.pendingFoldersByProject.set(project.id, pending);
  }
  els.newFolderInput.value = '';
  selectDestination(project.id, clean, true);
}

function renderPapers() {
  els.papersList.innerHTML = '';
  const count = state.papers.length;
  els.emptyState.hidden = count > 0;
  els.batchHead.hidden = count <= 1;
  els.papersList.classList.toggle('is-batch', count > 1);
  syncManualFormVisibility();

  if (count === 0) {
    updateImportButton();
    return;
  }

  if (count > 1) {
    const selectedCount = state.papers.filter((p) => state.selectedIds.has(p.id)).length;
    els.papersHeading.textContent = `已识别 ${count} 篇（已选 ${selectedCount}）`;
    const allSelected = selectedCount === count;
    els.toggleAllBtn.textContent = allSelected ? '取消全选' : '全选';
  }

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

    const titleRow = document.createElement('div');
    titleRow.className = 'paper-title-row';

    const title = document.createElement('div');
    title.className = 'paper-title';
    title.textContent = paper.title || paper.filename;
    title.title = paper.title || paper.filename;
    titleRow.appendChild(title);

    if (count === 1) {
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'icon-btn paper-rename-btn';
      renameBtn.title = '修改保存文件名';
      renameBtn.setAttribute('aria-label', '修改保存文件名');
      renameBtn.setAttribute('aria-expanded', String(state.editingPaperId === paper.id));
      renameBtn.appendChild(ICON_PENCIL());
      renameBtn.addEventListener('click', () => {
        state.editingPaperId = state.editingPaperId === paper.id ? '' : paper.id;
        renderPapers();
        if (state.editingPaperId === paper.id) {
          els.papersList.querySelector('.paper-filename')?.focus();
        }
      });
      titleRow.appendChild(renameBtn);
    }
    body.appendChild(titleRow);

    if (count === 1 && state.editingPaperId === paper.id) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'paper-filename';
      input.value = paper.filename || '';
      input.placeholder = '保存的文件名.pdf';
      input.addEventListener('input', () => {
        paper.filename = input.value;
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          state.editingPaperId = '';
          renderPapers();
        }
      });
      body.appendChild(input);
    } else {
      const metaRow = document.createElement('div');
      metaRow.className = 'paper-meta';

      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = paper.badge || 'PDF';
      metaRow.appendChild(badge);

      const parts = [];
      if (paper.year) parts.push(paper.year);
      if (paper.venue) parts.push(paper.venue);
      if (paper.authors?.length) {
        const shown = paper.authors.slice(0, 2).join(', ');
        parts.push(paper.authors.length > 2 ? `${shown} 等` : shown);
      } else if (count === 1 && paper.filename && paper.filename !== paper.title) {
        parts.push(paper.filename);
      }
      if (parts.length > 0) {
        const metaText = document.createElement('span');
        metaText.textContent = parts.join(' · ');
        metaRow.appendChild(metaText);
      }
      body.appendChild(metaRow);
    }

    top.appendChild(body);
    card.appendChild(top);

    const result = state.resultsById.get(paper.id);
    if (result && (count > 1 || !result.ok)) {
      const note = document.createElement('div');
      if (result.ok) {
        const dup = result.status === 'duplicate';
        note.className = `paper-status ${dup ? 'warn' : 'ok'}`;
        note.textContent = dup ? `已存在：${result.path}` : `已存入：${result.path}`;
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
  const ready =
    state.connected && Boolean(project?.hasLibrary) && selectedCount > 0 && !state.importing;
  els.importBtn.disabled = !ready;

  if (state.importing) {
    els.importBtn.textContent = '正在存入…';
  } else if (!state.connected) {
    els.importBtn.textContent = '未连接到 Capsio';
  } else if (project && !project.hasLibrary) {
    els.importBtn.textContent = '请先为该项目配置文献目录';
  } else if (selectedCount > 1) {
    els.importBtn.textContent = `存入选中的 ${selectedCount} 篇`;
  } else {
    els.importBtn.textContent = '存入文献库';
  }
}

async function checkConnection() {
  els.offlineBanner.hidden = true;
  els.mainView.hidden = false;
  try {
    await pingCapsio(state.port);
    state.connected = true;
    state.projects = await listCapsioProjects(state.port);
    syncProjectsSelection();
    syncManualFormVisibility();
  } catch {
    state.connected = false;
    state.dropdownOpen = false;
    els.offlineBanner.hidden = false;
    els.mainView.hidden = true;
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

function submitManualLink() {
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
  state.manualOpen = false;
  renderPapers();
}

async function runImport() {
  const chosen = state.papers.filter((p) => state.selectedIds.has(p.id));
  if (chosen.length === 0 || state.importing || els.importBtn.disabled) return;

  const folder = state.selectedFolder;
  const destText = destinationSummaryText();

  state.importing = true;
  state.dropdownOpen = false;
  state.creatingFolder = false;
  state.resultsById.clear();
  setFeedback('', '');
  renderDestination();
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
        setFeedback('warn', `文献库中已存在，无需重复导入。`);
      } else if (summary.succeeded === 1) {
        setFeedback('ok', `已存入 ${destText}`);
      } else {
        setFeedback('ok', `已存入 ${summary.succeeded} 篇至 ${destText}`);
      }
      if (folder && (state.pendingFoldersByProject.get(state.selectedProjectId) || []).includes(folder)) {
        state.pendingFoldersByProject.delete(state.selectedProjectId);
        state.projects = await listCapsioProjects(state.port);
        syncProjectsSelection();
      }
    } else {
      const firstErr = (summary?.results || []).find((r) => !r.ok)?.error;
      setFeedback(
        'err',
        summary?.succeeded > 0
          ? `完成 ${summary.succeeded}/${chosen.length} 篇，部分失败：${firstErr || '请查看提示'}`
          : firstErr || '导入失败，请确认 Capsio 桌面端正在运行。',
      );
    }
  } catch (error) {
    setFeedback('err', error instanceof Error ? error.message : String(error));
  } finally {
    state.importing = false;
    updateImportButton();
  }
}

els.retryBtn.addEventListener('click', () => {
  setFeedback('', '');
  void checkConnection();
});

els.toggleManualBtn.addEventListener('click', () => {
  state.manualOpen = !state.manualOpen;
  syncManualFormVisibility();
  if (!els.manualForm.hidden) els.manualUrlInput.focus();
});

els.addManualBtn.addEventListener('click', submitManualLink);
els.manualUrlInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitManualLink();
  }
});

els.destTrigger.addEventListener('click', () => {
  state.dropdownOpen = !state.dropdownOpen;
  if (!state.dropdownOpen) state.creatingFolder = false;
  renderDestination();
});

els.toggleNewFolderBtn.addEventListener('click', () => {
  state.creatingFolder = true;
  renderDestination();
  els.newFolderInput.focus();
});

els.confirmNewFolderBtn.addEventListener('click', commitNewFolder);
els.newFolderInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    commitNewFolder();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    state.creatingFolder = false;
    renderDestination();
  }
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

els.importBtn.addEventListener('click', () => {
  void runImport();
});

document.addEventListener('click', (event) => {
  if (!state.dropdownOpen) return;
  if (!els.destinationSection.contains(event.target)) {
    state.dropdownOpen = false;
    state.creatingFolder = false;
    renderDestination();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.dropdownOpen) {
    state.dropdownOpen = false;
    state.creatingFolder = false;
    renderDestination();
    return;
  }
  if (
    event.key === 'Enter' &&
    !state.dropdownOpen &&
    !state.editingPaperId &&
    document.activeElement?.tagName !== 'INPUT' &&
    !els.importBtn.disabled
  ) {
    event.preventDefault();
    void runImport();
  }
});

async function init() {
  await loadPrefs();
  await Promise.all([checkConnection(), scanActiveTab()]);
}

void init();
