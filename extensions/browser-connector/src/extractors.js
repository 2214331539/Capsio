/**
 * Pure paper & PDF extraction logic for the Capsio Browser Connector.
 * Zero browser-extension runtime dependencies so every adapter is unit-testable in Node.
 */

const ARXIV_ID_RE = /(?:^|\/)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)(?:\.pdf)?(?:$|[?#])/i;

/**
 * Resolves a potentially relative URL against a base page URL.
 * @param {string | undefined | null} raw
 * @param {string} baseUrl
 * @returns {string | null}
 */
export function resolveHttpUrl(raw, baseUrl) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('mailto:')) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Extracts a 4-digit publication year from a date or citation string.
 * @param {string | undefined | null} value
 * @returns {string | undefined}
 */
export function extractYear(value) {
  if (!value || typeof value !== 'string') return undefined;
  const match = value.match(/\b(19\d{2}|20\d{2})\b/);
  return match ? match[1] : undefined;
}

/**
 * Cleans whitespace from extracted strings.
 * @param {string | undefined | null} value
 * @returns {string}
 */
export function cleanText(value) {
  if (!value || typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Detects an arXiv identifier from an arXiv / Hugging Face Papers URL.
 * @param {string} rawUrl
 * @returns {string | undefined}
 */
export function extractArxivId(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'arxiv.org' ||
      host.endsWith('.arxiv.org') ||
      host === 'ar5iv.org' ||
      host === 'ar5iv.labs.arxiv.org' ||
      host === 'alphaxiv.org' ||
      host === 'www.alphaxiv.org'
    ) {
      const cleaned = parsed.pathname.replace(/^\/(?:abs|pdf|html|src|e-print)\//i, '/');
      const match = cleaned.match(ARXIV_ID_RE);
      return match ? match[1] : undefined;
    }
    if (host === 'huggingface.co' && /^\/papers\/[^/]+/i.test(parsed.pathname)) {
      const tail = parsed.pathname.replace(/^\/papers\//i, '/');
      const match = tail.match(ARXIV_ID_RE);
      return match ? match[1] : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Attempts to turn a scholarly landing page URL directly into its canonical PDF URL.
 * @param {string} rawUrl
 * @returns {{ pdfUrl: string, badge: string, arxivId?: string } | null}
 */
export function deriveDirectPdfFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;

    // Direct .pdf file URL
    if (/\.pdf$/i.test(path)) {
      const arxivId = extractArxivId(rawUrl);
      return {
        pdfUrl: parsed.href,
        badge: arxivId ? 'arXiv PDF' : 'PDF',
        ...(arxivId ? { arxivId } : {}),
      };
    }

    // arXiv / ar5iv / alphaXiv / Hugging Face Papers
    const arxivId = extractArxivId(rawUrl);
    if (arxivId) {
      const badge = host === 'huggingface.co' ? 'HF Papers' : 'arXiv';
      return {
        pdfUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
        badge,
        arxivId,
      };
    }

    // OpenReview forum / pdf
    if (host === 'openreview.net' || host.endsWith('.openreview.net')) {
      const id = parsed.searchParams.get('id');
      if (id && (/^\/forum\/?$/i.test(path) || /^\/pdf\/?$/i.test(path))) {
        return {
          pdfUrl: `https://openreview.net/pdf?id=${encodeURIComponent(id)}`,
          badge: 'OpenReview',
        };
      }
    }

    // ACL Anthology: https://aclanthology.org/2024.acl-long.1/ -> .pdf
    if (host === 'aclanthology.org' && /^\/[A-Za-z0-9._-]+\/?$/.test(path)) {
      const slug = path.replace(/^\/|\/$/g, '');
      if (slug && !['events', 'venues', 'people', 'volumes', 'info', 'faq'].includes(slug)) {
        return {
          pdfUrl: `https://aclanthology.org/${slug}.pdf`,
          badge: 'ACL Anthology',
        };
      }
    }

    // IEEE Xplore document page -> stampPDF endpoint
    if (host === 'ieeexplore.ieee.org') {
      const docMatch = path.match(/^\/document\/(\d+)/i);
      if (docMatch) {
        return {
          pdfUrl: `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=${docMatch[1]}&ref=`,
          badge: 'IEEE Xplore',
        };
      }
      const stampId = parsed.searchParams.get('arnumber');
      if (/^\/stamp\/stamp\.jsp$/i.test(path) && stampId) {
        return {
          pdfUrl: `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=${encodeURIComponent(stampId)}&ref=`,
          badge: 'IEEE Xplore',
        };
      }
    }

    // ACM Digital Library: /doi/10.1145/... or /doi/abs/10.1145/...
    if (host === 'dl.acm.org') {
      const doiMatch = path.match(/^\/doi\/(?:abs\/|fullHtml\/|epdf\/)?(10\.\d+\/.+)$/i);
      if (doiMatch) {
        return {
          pdfUrl: `https://dl.acm.org/doi/pdf/${doiMatch[1]}`,
          badge: 'ACM DL',
        };
      }
    }

    // bioRxiv / medRxiv: /content/10.1101/... -> .full.pdf
    if (host === 'www.biorxiv.org' || host === 'www.medrxiv.org' || host === 'biorxiv.org' || host === 'medrxiv.org') {
      const bioMatch = path.match(/^(\/content\/10\.\d+\/[^/?#]+?)(?:\.(?:full|abstract))?$/i);
      if (bioMatch) {
        return {
          pdfUrl: `${parsed.origin}${bioMatch[1]}.full.pdf`,
          badge: host.includes('medrxiv') ? 'medRxiv' : 'bioRxiv',
        };
      }
    }

    // Nature: /articles/s41586-... -> .pdf
    if (host === 'www.nature.com' || host === 'nature.com') {
      const natureMatch = path.match(/^(\/articles\/[a-z0-9-]+)$/i);
      if (natureMatch) {
        return {
          pdfUrl: `${parsed.origin}${natureMatch[1]}.pdf`,
          badge: 'Nature',
        };
      }
    }

    // Springer Link: /article/10.1007/... -> /content/pdf/10.1007/...pdf
    if (host === 'link.springer.com') {
      const spMatch = path.match(/^\/(?:article|chapter)\/(10\.\d+\/.+)$/i);
      if (spMatch) {
        return {
          pdfUrl: `https://link.springer.com/content/pdf/${spMatch[1]}.pdf`,
          badge: 'Springer',
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Builds a clean, readable suggested PDF filename from extracted metadata.
 * @param {{ title?: string, year?: string, pdfUrl?: string, arxivId?: string }} paper
 * @returns {string}
 */
export function buildSuggestedFilename(paper) {
  let base = cleanText(paper.title);
  if (!base && paper.arxivId) {
    base = `arXiv-${paper.arxivId}`;
  }
  if (!base && paper.pdfUrl) {
    try {
      const parsed = new URL(paper.pdfUrl);
      const last = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
      base = last.replace(/\.pdf$/i, '');
    } catch {
      base = '';
    }
  }
  base = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const year = extractYear(paper.year);
  if (base && year && !base.includes(year)) {
    base = `${base} (${year})`;
  }
  if (base.length > 115) {
    base = base.slice(0, 115).trim();
  }
  base = base.replace(/[. ]+$/, '');
  return `${base || 'paper'}.pdf`;
}

/**
 * Parses Google Scholar author/venue metadata line, e.g. "A Vaswani, N Shazeer - NeurIPS, 2017 - proceedings.neurips.cc"
 * @param {string} line
 */
function parseScholarMetaLine(line) {
  const cleaned = cleanText(line);
  if (!cleaned) return { authors: [], venue: undefined, year: undefined };
  const parts = cleaned.split(/\s+-\s+/);
  const authors = (parts[0] || '')
    .split(',')
    .map((a) => a.replace(/…|\.\.\./g, '').trim())
    .filter(Boolean);
  const venueAndYear = parts[1] || '';
  const year = extractYear(venueAndYear) || extractYear(cleaned);
  const venue = cleanText(venueAndYear.replace(/,?\s*\b(19\d{2}|20\d{2})\b/, '')) || undefined;
  return { authors, venue, year };
}

/**
 * Collects metadata from `<meta>` tags extracted in the page snapshot.
 * @param {Array<{ name?: string, property?: string, content?: string }>} metas
 */
function parseMetaTags(metas = []) {
  /** @type {Record<string, string[]>} */
  const map = {};
  for (const item of metas) {
    const key = cleanText(item.name || item.property).toLowerCase();
    const content = cleanText(item.content);
    if (!key || !content) continue;
    if (!map[key]) map[key] = [];
    map[key].push(content);
  }
  const first = (...keys) => {
    for (const k of keys) {
      if (map[k]?.length) return map[k][0];
    }
    return undefined;
  };
  const all = (...keys) => {
    const out = [];
    for (const k of keys) {
      if (map[k]?.length) out.push(...map[k]);
    }
    return out;
  };

  return {
    title: first('citation_title', 'dc.title', 'og:title'),
    pdfUrl: first('citation_pdf_url'),
    authors: all('citation_author', 'dc.creator'),
    year: extractYear(
      first(
        'citation_publication_date',
        'citation_date',
        'citation_online_date',
        'citation_year',
        'dc.date',
      ),
    ),
    venue: first(
      'citation_journal_title',
      'citation_conference_title',
      'citation_inbook_title',
      'citation_technical_report_institution',
      'citation_publisher',
    ),
    doi: first('citation_doi', 'dc.identifier.doi'),
    arxivId: first('citation_arxiv_id'),
    abstractText: first('citation_abstract', 'dc.description', 'description', 'og:description'),
  };
}

/**
 * Strips site branding suffixes from browser `<title>` strings.
 * @param {string} rawTitle
 */
function cleanDocumentTitle(rawTitle) {
  let title = cleanText(rawTitle);
  title = title
    .replace(/^\[[\d.v]+\]\s*/i, '')
    .replace(/\s*[-|–—]\s*(arXiv|OpenReview|Hugging Face|IEEE Xplore|ACM Digital Library|Google Scholar|Semantic Scholar|SpringerLink|Nature|ScienceDirect).*$/i, '')
    .replace(/\.pdf$/i, '')
    .trim();
  return title;
}

/**
 * Detects a readable source badge from a URL hostname.
 * @param {string} rawUrl
 */
function badgeForUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('arxiv.org') || host.includes('ar5iv')) return 'arXiv';
    if (host.includes('openreview.net')) return 'OpenReview';
    if (host.includes('huggingface.co')) return 'HF Papers';
    if (host.includes('scholar.google')) return 'Google Scholar';
    if (host.includes('ieee.org')) return 'IEEE';
    if (host.includes('acm.org')) return 'ACM';
    if (host.includes('nature.com')) return 'Nature';
    if (host.includes('springer.com')) return 'Springer';
    if (host.includes('sciencedirect.com')) return 'ScienceDirect';
    if (host.includes('aclanthology.org')) return 'ACL';
    if (host.includes('mlr.press')) return 'PMLR';
    if (host.includes('neurips.cc')) return 'NeurIPS';
    if (host.includes('thecvf.com')) return 'CVF';
    if (host.includes('biorxiv.org')) return 'bioRxiv';
    if (host.includes('medrxiv.org')) return 'medRxiv';
    if (host.includes('semanticscholar.org')) return 'Semantic Scholar';
    if (host.includes('ncbi.nlm.nih.gov')) return 'PubMed';
  } catch {
    return 'Web PDF';
  }
  return 'PDF';
}

/**
 * Main extraction entry point: turns a serialized page snapshot into deduplicated paper candidates.
 * @param {{
 *   url: string,
 *   title?: string,
 *   contentType?: string,
 *   metas?: Array<{ name?: string, property?: string, content?: string }>,
 *   links?: Array<{ href?: string, text?: string }>,
 *   scholarRows?: Array<{ title?: string, sourceUrl?: string, pdfUrl?: string, metaLine?: string, snippet?: string }>,
 *   heading?: string,
 *   abstractText?: string
 * }} snapshot
 */
export function extractCandidatesFromSnapshot(snapshot) {
  const pageUrl = snapshot?.url || '';
  if (!/^https?:\/\//i.test(pageUrl)) {
    return [];
  }

  /** @type {Array<Record<string, any>>} */
  const results = [];
  const seenUrls = new Set();

  const pushCandidate = (candidate) => {
    const resolvedPdf = resolveHttpUrl(candidate.pdfUrl, pageUrl);
    if (!resolvedPdf) return;
    const key = resolvedPdf.replace(/#.*$/, '');
    if (seenUrls.has(key)) return;
    seenUrls.add(key);

    const arxivId = candidate.arxivId || extractArxivId(resolvedPdf) || extractArxivId(candidate.sourceUrl || pageUrl);
    const title = cleanText(candidate.title) || (arxivId ? `arXiv ${arxivId}` : '');
    const normalized = {
      id: key,
      pdfUrl: resolvedPdf,
      sourceUrl: resolveHttpUrl(candidate.sourceUrl, pageUrl) || pageUrl,
      title,
      authors: Array.isArray(candidate.authors) ? candidate.authors.map(cleanText).filter(Boolean) : [],
      year: extractYear(candidate.year),
      venue: cleanText(candidate.venue) || undefined,
      doi: cleanText(candidate.doi) || undefined,
      arxivId,
      abstract: cleanText(candidate.abstract) || undefined,
      badge: candidate.badge || badgeForUrl(resolvedPdf),
    };
    normalized.filename = buildSuggestedFilename(normalized);
    results.push(normalized);
  };

  // 1. Google Scholar search results page (multi-paper batch import!)
  if (Array.isArray(snapshot.scholarRows) && snapshot.scholarRows.length > 0) {
    for (const row of snapshot.scholarRows) {
      const explicitPdf = resolveHttpUrl(row.pdfUrl, pageUrl);
      const sourceUrl = resolveHttpUrl(row.sourceUrl, pageUrl);
      const derived = !explicitPdf && sourceUrl ? deriveDirectPdfFromUrl(sourceUrl) : null;
      const pdfUrl = explicitPdf || derived?.pdfUrl;
      if (!pdfUrl) continue;
      const meta = parseScholarMetaLine(row.metaLine || '');
      pushCandidate({
        pdfUrl,
        sourceUrl: sourceUrl || pdfUrl,
        title: cleanText(row.title),
        authors: meta.authors,
        year: meta.year,
        venue: meta.venue,
        abstract: row.snippet,
        arxivId: derived?.arxivId,
        badge: derived?.badge || 'Google Scholar',
      });
    }
    if (results.length > 0) return results;
  }

  const meta = parseMetaTags(snapshot.metas);
  const direct = deriveDirectPdfFromUrl(pageUrl);
  const fallbackTitle = cleanText(meta.title) || cleanText(snapshot.heading) || cleanDocumentTitle(snapshot.title || '');
  const fallbackAbstract = cleanText(meta.abstractText) || cleanText(snapshot.abstractText) || undefined;

  // 2. Direct PDF viewer tab
  if (snapshot.contentType === 'application/pdf' || /\.pdf(?:$|[?#])/i.test(pageUrl)) {
    pushCandidate({
      pdfUrl: pageUrl,
      sourceUrl: pageUrl,
      title: fallbackTitle,
      authors: meta.authors,
      year: meta.year,
      venue: meta.venue,
      doi: meta.doi,
      arxivId: meta.arxivId || direct?.arxivId,
      abstract: fallbackAbstract,
      badge: direct?.badge || 'PDF',
    });
    return results;
  }

  // 3. Explicit citation_pdf_url meta tag (Highwire Press / Google Scholar standard)
  if (meta.pdfUrl) {
    pushCandidate({
      pdfUrl: meta.pdfUrl,
      sourceUrl: pageUrl,
      title: fallbackTitle,
      authors: meta.authors,
      year: meta.year,
      venue: meta.venue,
      doi: meta.doi,
      arxivId: meta.arxivId || direct?.arxivId,
      abstract: fallbackAbstract,
      badge: direct?.badge || badgeForUrl(pageUrl),
    });
  }

  // 4. Known academic site URL mapping (arXiv, OpenReview, HF Papers, IEEE, ACM, Nature, Springer, etc.)
  if (results.length === 0 && direct?.pdfUrl) {
    pushCandidate({
      pdfUrl: direct.pdfUrl,
      sourceUrl: pageUrl,
      title: fallbackTitle,
      authors: meta.authors,
      year: meta.year,
      venue: meta.venue,
      doi: meta.doi,
      arxivId: meta.arxivId || direct.arxivId,
      abstract: fallbackAbstract,
      badge: direct.badge,
    });
  }

  // 5. Fallback scan of links on the page that clearly point to a paper PDF
  if (results.length === 0 && Array.isArray(snapshot.links)) {
    const scored = [];
    for (const link of snapshot.links) {
      const href = resolveHttpUrl(link.href, pageUrl);
      if (!href) continue;
      const text = cleanText(link.text);
      const lowerHref = href.toLowerCase();
      const lowerText = text.toLowerCase();
      const derivedLink = deriveDirectPdfFromUrl(href);

      let score = 0;
      if (/\.pdf(?:$|[?#])/i.test(lowerHref)) score += 6;
      if (derivedLink?.pdfUrl) score += 5;
      if (/\bpdf\b/i.test(lowerText) || lowerText.includes('下载pdf') || lowerText.includes('全文')) score += 4;
      if (/download|full.?text|article/i.test(lowerHref) && /pdf/i.test(lowerHref)) score += 4;
      if (score < 5) continue;

      scored.push({
        score,
        pdfUrl: derivedLink?.pdfUrl || href,
        sourceUrl: derivedLink ? href : pageUrl,
        title: text && text.length > 10 && !/^(download\s*)?pdf$/i.test(text) ? text : fallbackTitle,
        badge: derivedLink?.badge || 'PDF 链接',
        arxivId: derivedLink?.arxivId,
      });
    }

    scored.sort((a, b) => b.score - a.score);
    for (const item of scored.slice(0, 12)) {
      pushCandidate({
        pdfUrl: item.pdfUrl,
        sourceUrl: item.sourceUrl,
        title: item.title,
        authors: scored.length === 1 ? meta.authors : [],
        year: scored.length === 1 ? meta.year : undefined,
        venue: scored.length === 1 ? meta.venue : undefined,
        doi: scored.length === 1 ? meta.doi : undefined,
        arxivId: item.arxivId,
        badge: item.badge,
      });
    }
  }

  return results;
}

/**
 * Extracts a single import candidate from a right-clicked link (context menu).
 * @param {string} linkUrl
 * @param {string | undefined} linkText
 * @param {string | undefined} pageUrl
 * @param {string | undefined} pageTitle
 */
export function extractFromLink(linkUrl, linkText, pageUrl, pageTitle) {
  const resolved = resolveHttpUrl(linkUrl, pageUrl || 'https://example.com');
  if (!resolved) return null;
  const derived = deriveDirectPdfFromUrl(resolved);
  const pdfUrl = derived?.pdfUrl || resolved;
  const arxivId = derived?.arxivId || extractArxivId(resolved);
  const cleanLinkText = cleanText(linkText);
  const useLinkText =
    cleanLinkText &&
    cleanLinkText.length > 6 &&
    !/^(\[?pdf\]?|download(\s+pdf)?|view\s+pdf|下载\s*pdf)$/i.test(cleanLinkText);
  const title = useLinkText ? cleanLinkText : cleanDocumentTitle(pageTitle || '') || (arxivId ? `arXiv ${arxivId}` : '');
  const paper = {
    id: pdfUrl,
    pdfUrl,
    sourceUrl: derived ? resolved : pageUrl || resolved,
    title,
    authors: [],
    year: undefined,
    venue: undefined,
    doi: undefined,
    arxivId,
    badge: derived?.badge || badgeForUrl(pdfUrl),
  };
  paper.filename = buildSuggestedFilename(paper);
  return paper;
}
