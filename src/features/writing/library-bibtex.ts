import type { LibraryPaper, PaperReference } from '../../platform/library';
import { bibKeys } from './latex';

export type LibraryCitationEntry = {
  paperId: string;
  fingerprint: string;
  path: string;
  key: string;
  title: string;
  authors: string[];
  year: string;
  venue: string;
  doi?: string;
  url?: string;
  bibtex: string;
  /** Compact preview for autocomplete details and sidebar rows. */
  detail: string;
};

const STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'on',
  'in',
  'for',
  'to',
  'with',
  'and',
  'or',
  'via',
  'from',
  'by',
  'toward',
  'towards',
  'using',
  'based',
]);

const KNOWN_TYPES = new Set([
  'article',
  'inproceedings',
  'proceedings',
  'conference',
  'book',
  'incollection',
  'inbook',
  'phdthesis',
  'mastersthesis',
  'techreport',
  'unpublished',
  'misc',
]);

const CONFERENCE_PATTERN =
  /\b(?:cvpr|iccv|eccv|neurips|nips|iclr|icml|acl|emnlp|naacl|aaai|ijcai|sigir|kdd|www|icra|iros|rss|chi|uist|siggraph|proceedings|conference|workshop|symposium)\b/i;

const SAFE_EXTRA_FIELDS = new Set([
  'pages',
  'volume',
  'number',
  'publisher',
  'eprint',
  'archiveprefix',
  'primaryclass',
]);

function stripDiacritics(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function asciiSlug(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function sanitizeKey(raw: string): string {
  return stripDiacritics(raw)
    .trim()
    .replace(/[^a-zA-Z0-9_:-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function baseNameNoExt(path: string): string {
  const leaf = path.split('/').pop() ?? path;
  return leaf.replace(/\.pdf$/i, '').trim() || leaf;
}

function firstAuthorSurname(authors: string[]): string {
  const first = authors[0]?.trim();
  if (!first) return '';
  const candidate = first.includes(',')
    ? first.split(',')[0].trim()
    : (first.split(/\s+/).at(-1) ?? '');
  return asciiSlug(candidate);
}

function firstTitleWord(title: string): string {
  const tokens = stripDiacritics(title)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2);
  const meaningful = tokens.find((word) => !STOP_WORDS.has(word) && /[a-z]/.test(word));
  return meaningful ?? tokens[0] ?? '';
}

function deriveCiteKey(
  paper: LibraryPaper,
  ref: PaperReference | undefined,
  title: string,
  authors: string[],
  year: string,
): string {
  const explicit = ref?.key ? sanitizeKey(ref.key) : '';
  if (explicit) return explicit;
  const surname = firstAuthorSurname(authors);
  const word = firstTitleWord(title);
  if (surname && year && word) return `${surname}${year}${word}`;
  if (surname && year) return `${surname}${year}`;
  const stem = baseNameNoExt(paper.path);
  const slug = stripDiacritics(stem)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  if (slug && /[a-z]/.test(slug)) {
    return year && !slug.includes(year) ? `${slug}_${year}` : slug;
  }
  return `paper_${(paper.fingerprint || paper.id).slice(0, 8)}`;
}

function bibEscape(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/[{}]/g, '').trim();
}

function pickEntryType(ref: PaperReference | undefined, venue: string): string {
  const raw = ref?.kind?.trim().toLowerCase().replace(/^@/, '');
  if (raw && KNOWN_TYPES.has(raw)) return raw === 'conference' ? 'inproceedings' : raw;
  if (venue && CONFERENCE_PATTERN.test(venue)) return 'inproceedings';
  if (venue) return 'article';
  return 'misc';
}

function formatBibtex(
  key: string,
  title: string,
  authors: string[],
  year: string,
  venue: string,
  ref: PaperReference | undefined,
): string {
  const entryType = pickEntryType(ref, venue);
  const fields: [string, string][] = [];
  const push = (name: string, val?: string) => {
    const cleaned = val ? bibEscape(val) : '';
    if (cleaned) fields.push([name, cleaned]);
  };
  push('title', title);
  if (authors.length) push('author', authors.map(bibEscape).filter(Boolean).join(' and '));
  if (year) push('year', year);
  if (venue) push(entryType === 'inproceedings' ? 'booktitle' : 'journal', venue);
  push('doi', ref?.doi);
  push('url', ref?.url);
  if (ref?.fields) {
    const present = new Set(fields.map(([k]) => k));
    for (const [k, v] of Object.entries(ref.fields)) {
      const lower = k.trim().toLowerCase();
      if (SAFE_EXTRA_FIELDS.has(lower) && !present.has(lower)) {
        push(lower, v);
        present.add(lower);
      }
    }
  }
  const lines = fields.map(([name, val]) => `  ${name} = {${val}}`);
  return `@${entryType}{${key},\n${lines.join(',\n')}\n}`;
}

function buildDetail(title: string, authors: string[], year: string): string {
  const who = authors[0]?.trim()
    ? authors.length > 1
      ? `${authors[0].trim()} et al.`
      : authors[0].trim()
    : '';
  const meta = [who, year].filter(Boolean).join(' ');
  const combined = meta ? `${meta} · ${title}` : title;
  return combined.length > 84 ? `${combined.slice(0, 81)}…` : combined;
}

/** Converts project library papers and their saved reference metadata into ready-to-cite BibTeX entries. */
export function buildLibraryCitations(
  papers: LibraryPaper[],
  references: Record<string, PaperReference>,
): LibraryCitationEntry[] {
  const seenFingerprints = new Set<string>();
  const usedKeys = new Set<string>();
  const entries: LibraryCitationEntry[] = [];
  const sorted = [...papers].sort((a, b) => a.path.localeCompare(b.path));

  for (const paper of sorted) {
    const dedupe = paper.fingerprint || paper.id;
    if (seenFingerprints.has(dedupe)) continue;
    seenFingerprints.add(dedupe);

    const ref = paper.fingerprint ? references[paper.fingerprint] : undefined;
    const title = ref?.title?.trim() || baseNameNoExt(paper.path);
    const authors = (ref?.authors ?? []).map((a) => a.trim()).filter(Boolean);
    const yearMatch =
      /\b(19|20)\d{2}\b/.exec(ref?.year ?? '') ?? /\b(19|20)\d{2}\b/.exec(paper.path);
    const year = yearMatch ? yearMatch[0] : '';
    const venue = ref?.venue?.trim() ?? '';

    const baseKey = deriveCiteKey(paper, ref, title, authors, year);
    let key = baseKey;
    let suffix = 2;
    while (usedKeys.has(key.toLowerCase())) {
      key = `${baseKey}_${suffix++}`;
    }
    usedKeys.add(key.toLowerCase());

    entries.push({
      paperId: paper.id,
      fingerprint: paper.fingerprint,
      path: paper.path,
      key,
      title,
      authors,
      year,
      venue,
      doi: ref?.doi?.trim() || undefined,
      url: ref?.url?.trim() || undefined,
      bibtex: formatBibtex(key, title, authors, year, venue, ref),
      detail: buildDetail(title, authors, year),
    });
  }
  return entries;
}

/** Appends a BibTeX entry only when its citekey is not already present in the .bib content. */
export function appendBibtexEntry(
  existing: string,
  key: string,
  bibtex: string,
): { content: string; added: boolean } {
  const keys = bibKeys(existing);
  if (keys.some((item) => item === key)) return { content: existing, added: false };
  const trimmed = existing.trimEnd();
  const next = trimmed ? `${trimmed}\n\n${bibtex.trim()}\n` : `${bibtex.trim()}\n`;
  return { content: next, added: true };
}

/** Resolves the .bib file a manuscript writes citations into, preferring referenced/existing .bib files. */
export function pickTargetBibPath(
  paths: string[],
  folder: string,
  texTexts?: Map<string, string>,
): string {
  const prefix = folder ? `${folder}/` : '';
  const joinFolder = (name: string) => {
    const clean = name.replace(/^\.\//, '').replace(/^\/+/, '');
    return prefix && !clean.startsWith(prefix) ? `${prefix}${clean}` : clean;
  };
  const existingBibs = paths.filter((path) => /\.bib$/i.test(path) && path.startsWith(prefix));

  if (texTexts) {
    for (const [path, text] of texTexts) {
      if (!/\.tex$/i.test(path)) continue;
      for (const match of text.matchAll(
        /\\(?:bibliography|addbibresource)(?:\[[^\]]*\])?\{([^}]+)\}/g,
      )) {
        for (const raw of match[1].split(',')) {
          const item = raw.trim();
          if (!item) continue;
          const file = /\.bib$/i.test(item) ? item : `${item}.bib`;
          const candidate = joinFolder(file);
          const matched = existingBibs.find(
            (existing) => existing.toLowerCase() === candidate.toLowerCase(),
          );
          if (matched) return matched;
          if (!existingBibs.length) return candidate;
        }
      }
    }
  }

  for (const preferred of ['references.bib', 'refs.bib', 'bibliography.bib', 'main.bib']) {
    const target = `${prefix}${preferred}`.toLowerCase();
    const matched = existingBibs.find((existing) => existing.toLowerCase() === target);
    if (matched) return matched;
  }
  if (existingBibs.length) return [...existingBibs].sort()[0];
  return `${prefix}references.bib`;
}
