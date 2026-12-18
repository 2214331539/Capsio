import {
  DEFAULT_PORT,
  hasPdfMagic,
  importToCapsio,
  listCapsioProjects,
} from './connector-client.js';
import { extractCandidatesFromSnapshot, extractFromLink, resolveHttpUrl } from './extractors.js';
import { collectPageSnapshot } from './page-snapshot.js';

const STORAGE_KEY = 'capsioConnectorPrefs';
const MENU_LINK_ID = 'capsio-import-link';
const MENU_PAGE_ID = 'capsio-import-page';

async function loadPrefs() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return {
    port: DEFAULT_PORT,
    projectId: '',
    folder: '',
    openInApp: true,
    ...(data[STORAGE_KEY] || {}),
  };
}

async function saveLastStatus(status) {
  await chrome.storage.local.set({ capsioLastImport: { ...status, at: Date.now() } });
}

function setBadge(text, color, clearAfterMs = 4000) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
  if (clearAfterMs > 0) {
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' });
    }, clearAfterMs);
  }
}

const MAX_BROWSER_PDF_BYTES = 100 * 1024 * 1024;

/** Reads a fetch response up to `maxBytes` so a huge or hostile response cannot OOM the worker. */
async function readBoundedBytes(res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!res.body?.getReader) {
    const buffer = await res.arrayBuffer();
    return buffer.byteLength <= maxBytes ? new Uint8Array(buffer) : null;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Fetches a PDF inside the user's authenticated browser session (carrying campus/publisher cookies).
 * Also unwraps single-level HTML PDF viewer iframes (such as IEEE Xplore stamp frames).
 * @param {string} pdfUrl
 * @param {number} depth
 * @returns {Promise<Uint8Array | null>}
 */
async function fetchPdfInBrowser(pdfUrl, depth = 0) {
  try {
    const res = await fetch(pdfUrl, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const bytes = await readBoundedBytes(res, MAX_BROWSER_PDF_BYTES);
    if (!bytes) return null;
    if (hasPdfMagic(bytes)) {
      return bytes;
    }

    // Some academic portals (e.g., IEEE Xplore) wrap the real PDF inside an HTML iframe.
    if (depth === 0 && bytes.byteLength < 512 * 1024) {
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('html')) {
        const html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        const match = html.match(
          /<(?:iframe|embed|object)[^>]+(?:src|data)=["']([^"']+(?:\.pdf|getPDF|stampPDF)[^"']*)["']/i,
        );
        if (match?.[1]) {
          const nested = resolveHttpUrl(match[1].replace(/&amp;/g, '&'), res.url || pdfUrl);
          if (nested && nested !== pdfUrl) {
            return await fetchPdfInBrowser(nested, 1);
          }
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Imports a single paper candidate into Capsio Desktop.
 */
async function importSinglePaper({ port, projectId, folder, openInApp, paper }) {
  const pdfBytes = await fetchPdfInBrowser(paper.pdfUrl);
  const meta = {
    projectId,
    folder: folder || '',
    filename: paper.filename || undefined,
    title: paper.title || undefined,
    authors: Array.isArray(paper.authors) ? paper.authors : [],
    year: paper.year || undefined,
    venue: paper.venue || undefined,
    doi: paper.doi || undefined,
    arxivId: paper.arxivId || undefined,
    sourceUrl: paper.sourceUrl || undefined,
    abstract: paper.abstract || undefined,
    openInApp: Boolean(openInApp),
  };

  return await importToCapsio(port, {
    pdfBytes,
    pdfUrl: pdfBytes ? undefined : paper.pdfUrl,
    meta,
  });
}

async function importBatch({ port, projectId, folder, openInApp, papers }) {
  setBadge('…', '#2563eb', 0);
  const results = [];
  let succeeded = 0;
  let failed = 0;

  for (let i = 0; i < papers.length; i++) {
    const paper = papers[i];
    // Only focus & open the final paper when importing a batch.
    const shouldOpen = Boolean(openInApp) && i === papers.length - 1;
    try {
      const outcome = await importSinglePaper({
        port,
        projectId,
        folder,
        openInApp: shouldOpen,
        paper,
      });
      succeeded++;
      results.push({
        id: paper.id,
        ok: true,
        status: outcome.status,
        filename: outcome.filename,
        path: outcome.path,
      });
    } catch (error) {
      failed++;
      results.push({
        id: paper.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (failed === 0 && succeeded > 0) {
    setBadge('✓', '#16a34a', 4500);
  } else if (succeeded > 0) {
    setBadge(`${succeeded}/${papers.length}`, '#d97706', 5000);
  } else {
    setBadge('!', '#dc2626', 5000);
  }

  await saveLastStatus({ succeeded, failed, total: papers.length, results });
  return { ok: failed === 0, succeeded, failed, results };
}

function registerContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_LINK_ID,
      title: '导入此论文链接到 Capsio',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: MENU_PAGE_ID,
      title: '导入当前页面论文到 Capsio',
      contexts: ['page'],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenus();
});

async function resolveDefaultProject(prefs) {
  const projects = await listCapsioProjects(prefs.port);
  const ready = projects.filter((project) => project.hasLibrary);
  if (ready.length === 0) {
    throw new Error('Capsio 中尚无已配置文献库文件夹的项目，请先在 Capsio 中打开项目的文献页。');
  }
  const matched = ready.find((project) => project.id === prefs.projectId);
  return {
    projectId: matched ? matched.id : ready[0].id,
    folder: matched ? prefs.folder : '',
  };
}

async function extractFromTab(tab) {
  if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    return [];
  }
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: collectPageSnapshot,
    });
    if (result) {
      return extractCandidatesFromSnapshot(result);
    }
  } catch {
    // Built-in PDF viewer tabs reject executeScript; fall back to URL extraction.
  }
  return extractCandidatesFromSnapshot({
    url: tab.url,
    title: tab.title || '',
    contentType: /\.pdf(?:$|[?#])/i.test(tab.url) ? 'application/pdf' : '',
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    const prefs = await loadPrefs();
    const target = await resolveDefaultProject(prefs);
    let papers = [];

    if (info.menuItemId === MENU_LINK_ID && info.linkUrl) {
      const candidate = extractFromLink(info.linkUrl, info.selectionText, tab?.url, tab?.title);
      if (candidate) papers = [candidate];
    } else if (info.menuItemId === MENU_PAGE_ID) {
      const found = await extractFromTab(tab);
      if (found.length > 0) papers = [found[0]];
    }

    if (papers.length === 0) {
      setBadge('?', '#d97706', 4000);
      await saveLastStatus({
        succeeded: 0,
        failed: 1,
        total: 1,
        results: [{ ok: false, error: '当前页面或链接未识别到可导入的论文 PDF。' }],
      });
      return;
    }

    await importBatch({
      port: prefs.port,
      projectId: target.projectId,
      folder: target.folder,
      openInApp: prefs.openInApp,
      papers,
    });
  } catch (error) {
    setBadge('!', '#dc2626', 5000);
    await saveLastStatus({
      succeeded: 0,
      failed: 1,
      total: 1,
      results: [{ ok: false, error: error instanceof Error ? error.message : String(error) }],
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'CAPSIO_IMPORT_BATCH') {
    importBatch(message.payload)
      .then((summary) => sendResponse(summary))
      .catch((error) =>
        sendResponse({
          ok: false,
          succeeded: 0,
          failed: message.payload?.papers?.length || 1,
          results: [{ ok: false, error: error instanceof Error ? error.message : String(error) }],
        }),
      );
    return true;
  }
  return false;
});
