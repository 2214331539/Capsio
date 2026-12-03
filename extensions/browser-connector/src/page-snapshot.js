/**
 * DOM snapshot collector injected on-demand via `chrome.scripting.executeScript`.
 * Must remain completely self-contained (no external imports or closures).
 */
export function collectPageSnapshot() {
  const metas = Array.from(document.querySelectorAll('meta[name], meta[property]')).map((el) => ({
    name: el.getAttribute('name') || '',
    property: el.getAttribute('property') || '',
    content: el.getAttribute('content') || '',
  }));

  const scholarRows = [];
  if (location.hostname.includes('scholar.google')) {
    const rows = document.querySelectorAll('.gs_r.gs_or.gs_scl, .gs_r');
    for (const row of rows) {
      const titleLink = row.querySelector('.gs_rt a');
      const titleHeading = row.querySelector('.gs_rt');
      const pdfLink = row.querySelector('.gs_or_ggsm a, .gs_ggsd a');
      const metaLine = row.querySelector('.gs_a')?.textContent || '';
      const snippet = row.querySelector('.gs_rs')?.textContent || '';
      const title = (titleLink?.textContent || titleHeading?.textContent || '')
        .replace(/^\[[A-Z]+\]\s*/i, '')
        .trim();
      if (!title && !pdfLink) continue;
      scholarRows.push({
        title,
        sourceUrl: titleLink?.getAttribute('href') || '',
        pdfUrl: pdfLink?.getAttribute('href') || '',
        metaLine,
        snippet,
      });
    }
  }

  const links = [];
  const seen = new Set();
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') || '';
    if (!href || seen.has(href)) continue;
    seen.add(href);
    links.push({
      href,
      text: (anchor.textContent || anchor.getAttribute('aria-label') || anchor.getAttribute('title') || '').slice(0, 200),
    });
    if (links.length >= 250) break;
  }

  const headingEl =
    document.querySelector('h1.title, h1.paper-title, h1.document-title, h1.c-article-title, h1[data-test="paper-title"], article h1, main h1, h1');
  const heading = (headingEl?.textContent || '')
    .replace(/^Title:\s*/i, '')
    .trim();

  const abstractEl =
    document.querySelector('blockquote.abstract, .abstract-text, #abstract, section.abstract p, [data-test="abstract"]');
  const abstractText = (abstractEl?.textContent || '')
    .replace(/^Abstract:\s*/i, '')
    .trim()
    .slice(0, 4000);

  return {
    url: location.href,
    title: document.title || '',
    contentType: document.contentType || '',
    metas,
    scholarRows,
    links,
    heading,
    abstractText,
  };
}
