import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildSuggestedFilename,
  deriveDirectPdfFromUrl,
  extractArxivId,
  extractCandidatesFromSnapshot,
  extractFromLink,
} from '../src/extractors.js';
import {
  ancestorFolderPaths,
  buildFolderTree,
  normalizeFolderPath,
} from '../src/folder-tree.js';
import { hasPdfMagic, utf8ToBase64 } from '../src/connector-client.js';

test('extracts arXiv landing page with citation metadata', () => {
  const candidates = extractCandidatesFromSnapshot({
    url: 'https://arxiv.org/abs/2501.12948v1',
    title: '[2501.12948] DeepSeek-R1: Incentivizing Reasoning Capability in LLMs',
    metas: [
      { name: 'citation_title', content: 'DeepSeek-R1: Incentivizing Reasoning Capability in LLMs' },
      { name: 'citation_author', content: 'DeepSeek-AI' },
      { name: 'citation_date', content: '2025/01/22' },
      { name: 'citation_pdf_url', content: 'https://arxiv.org/pdf/2501.12948' },
      { name: 'citation_arxiv_id', content: '2501.12948' },
    ],
  });

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].pdfUrl, 'https://arxiv.org/pdf/2501.12948');
  assert.equal(candidates[0].arxivId, '2501.12948');
  assert.equal(candidates[0].year, '2025');
  assert.deepEqual(candidates[0].authors, ['DeepSeek-AI']);
  assert.equal(
    candidates[0].filename,
    'DeepSeek-R1 Incentivizing Reasoning Capability in LLMs (2025).pdf',
  );
});

test('maps Hugging Face Papers and OpenReview forums directly to PDFs', () => {
  const hf = extractCandidatesFromSnapshot({
    url: 'https://huggingface.co/papers/2412.19437',
    title: 'Paper page - DeepSeek-V3 Technical Report',
    heading: 'DeepSeek-V3 Technical Report',
  });
  assert.equal(hf.length, 1);
  assert.equal(hf[0].pdfUrl, 'https://arxiv.org/pdf/2412.19437.pdf');
  assert.equal(hf[0].badge, 'HF Papers');
  assert.equal(hf[0].arxivId, '2412.19437');

  const or = extractCandidatesFromSnapshot({
    url: 'https://openreview.net/forum?id=abcXYZ123',
    title: 'Memento: All-Day Proactive Assistant | OpenReview',
    heading: 'Memento: All-Day Proactive Assistant',
    metas: [
      { name: 'citation_conference_title', content: 'ICLR 2026' },
      { name: 'citation_publication_date', content: '2026-01-25' },
    ],
  });
  assert.equal(or.length, 1);
  assert.equal(or[0].pdfUrl, 'https://openreview.net/pdf?id=abcXYZ123');
  assert.equal(or[0].badge, 'OpenReview');
  assert.equal(or[0].venue, 'ICLR 2026');
  assert.equal(or[0].year, '2026');
});

test('extracts multiple batch candidates from Google Scholar search results', () => {
  const candidates = extractCandidatesFromSnapshot({
    url: 'https://scholar.google.com/scholar?q=attention+is+all+you+need',
    title: 'attention is all you need - Google Scholar',
    scholarRows: [
      {
        title: 'Attention is all you need',
        sourceUrl: 'https://proceedings.neurips.cc/paper/2017/hash/abc.html',
        pdfUrl: 'https://proceedings.neurips.cc/paper/2017/file/abc-Paper.pdf',
        metaLine: 'A Vaswani, N Shazeer, N Parmar - NeurIPS, 2017 - proceedings.neurips.cc',
        snippet: 'The dominant sequence transduction models...',
      },
      {
        title: 'No PDF available paper',
        sourceUrl: 'https://example.org/no-pdf-page',
        pdfUrl: '',
        metaLine: 'J Doe - Journal, 2020 - example.org',
      },
      {
        title: 'FlashAttention: Fast and Memory-Efficient Exact Attention',
        sourceUrl: 'https://arxiv.org/abs/2205.14135',
        pdfUrl: '',
        metaLine: 'T Dao, DY Fu, S Ermon - NeurIPS, 2022 - arxiv.org',
      },
    ],
  });

  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].pdfUrl, 'https://proceedings.neurips.cc/paper/2017/file/abc-Paper.pdf');
  assert.equal(candidates[0].year, '2017');
  assert.deepEqual(candidates[0].authors, ['A Vaswani', 'N Shazeer', 'N Parmar']);
  assert.equal(candidates[1].pdfUrl, 'https://arxiv.org/pdf/2205.14135.pdf');
  assert.equal(candidates[1].arxivId, '2205.14135');
});

test('handles direct PDF tab and publisher URL rules (IEEE, ACM, Nature, Springer, ACL)', () => {
  const direct = extractCandidatesFromSnapshot({
    url: 'https://arxiv.org/pdf/1706.03762.pdf',
    title: '1706.03762.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(direct.length, 1);
  assert.equal(direct[0].arxivId, '1706.03762');
  assert.equal(direct[0].badge, 'arXiv PDF');

  assert.equal(
    deriveDirectPdfFromUrl('https://ieeexplore.ieee.org/document/9876543')?.pdfUrl,
    'https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=9876543&ref=',
  );
  assert.equal(
    deriveDirectPdfFromUrl('https://dl.acm.org/doi/abs/10.1145/3589132.3625610')?.pdfUrl,
    'https://dl.acm.org/doi/pdf/10.1145/3589132.3625610',
  );
  assert.equal(
    deriveDirectPdfFromUrl('https://www.nature.com/articles/s41586-024-07487-w')?.pdfUrl,
    'https://www.nature.com/articles/s41586-024-07487-w.pdf',
  );
  assert.equal(
    deriveDirectPdfFromUrl('https://link.springer.com/article/10.1007/s11263-024-02000-1')?.pdfUrl,
    'https://link.springer.com/content/pdf/10.1007/s11263-024-02000-1.pdf',
  );
  assert.equal(
    deriveDirectPdfFromUrl('https://aclanthology.org/2024.acl-long.1/')?.pdfUrl,
    'https://aclanthology.org/2024.acl-long.1.pdf',
  );
});

test('right-click link extraction, filename sanitization, PDF magic check, and UTF-8 Base64', () => {
  const fromLink = extractFromLink(
    'https://arxiv.org/abs/2307.09288',
    'Llama 2: Open Foundation Models',
    'https://news.ycombinator.com/',
    'Hacker News',
  );
  assert.equal(fromLink.pdfUrl, 'https://arxiv.org/pdf/2307.09288.pdf');
  assert.equal(fromLink.filename, 'Llama 2 Open Foundation Models.pdf');

  assert.equal(extractArxivId('https://arxiv.org/abs/cs/0701001v2'), 'cs/0701001v2');
  assert.equal(
    buildSuggestedFilename({ title: 'A/B: Test? *Paper*', year: '2025' }),
    'A B Test Paper (2025).pdf',
  );

  assert.equal(hasPdfMagic(new TextEncoder().encode('%PDF-1.7\n...')), true);
  assert.equal(hasPdfMagic(new TextEncoder().encode('<html>sign in</html>')), false);

  const encoded = utf8ToBase64(JSON.stringify({ title: '中文论文标题' }));
  const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  assert.equal(decoded.title, '中文论文标题');
});

test('popup.css enforces [hidden] so flex containers cannot stay visible when hidden', () => {
  const css = readFileSync(new URL('../src/popup.css', import.meta.url), 'utf8');
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/i);
});

test('folder-tree builds nested folder hierarchy and ancestor paths cleanly', () => {
  assert.equal(normalizeFolderPath('  Survey\\2026//Video/ '), 'Survey/2026/Video');
  assert.equal(normalizeFolderPath('.././Baseline'), 'Baseline');

  const tree = buildFolderTree(['Result', 'Survey/2026/Video', 'Baseline', 'Survey/2025']);
  assert.deepEqual(
    tree.map((node) => node.name),
    ['Baseline', 'Result', 'Survey'],
  );
  const survey = tree.find((node) => node.name === 'Survey');
  assert.equal(survey.path, 'Survey');
  assert.deepEqual(
    survey.children.map((node) => node.path),
    ['Survey/2025', 'Survey/2026'],
  );
  assert.deepEqual(
    survey.children[1].children.map((node) => node.path),
    ['Survey/2026/Video'],
  );

  assert.deepEqual(ancestorFolderPaths('Survey/2026/Video'), ['Survey', 'Survey/2026']);
  assert.deepEqual(ancestorFolderPaths('Baseline'), []);
});

test('popup markup uses sidebar-style folder tree dropdown without noisy status clutter', () => {
  const html = readFileSync(new URL('../src/popup.html', import.meta.url), 'utf8');
  assert.match(html, /role="tree"/);
  assert.doesNotMatch(html, /statusPill|已自动加入后台翻译/);
});
