import { describe, expect, it } from 'vitest';
import { appendBibtexEntry, buildLibraryCitations, pickTargetBibPath } from './library-bibtex';

describe('library-bibtex', () => {
  it('generates deterministic citekeys and BibTeX from paper references and deduplicates collisions', () => {
    const papers = [
      { id: '1', path: 'A_ProActEgoMem.pdf', notePath: 'n1', fingerprint: 'fp1' },
      { id: '2', path: 'B_FollowUp.pdf', notePath: 'n2', fingerprint: 'fp2' },
      { id: '3', path: 'NoMeta 2025.pdf', notePath: 'n3', fingerprint: 'fp3' },
    ];
    const refs = {
      fp1: {
        title: 'The Proactive Memory Agent for Video',
        authors: ['Alice Zhang', 'Bob Li'],
        year: '2026',
        venue: 'Proceedings of ICLR 2026',
        doi: '10.1234/iclr.2026',
      },
      fp2: {
        title: 'Proactive Benchmarks',
        authors: ['Zhang, Alice'],
        year: '2026',
        venue: 'Nature Machine Intelligence',
      },
    };
    const entries = buildLibraryCitations(papers, refs);
    expect(entries).toHaveLength(3);

    const byId = Object.fromEntries(entries.map((e) => [e.paperId, e]));
    expect(byId['1'].key).toBe('zhang2026proactive');
    expect(byId['1'].bibtex).toContain('@inproceedings{zhang2026proactive,');
    expect(byId['1'].bibtex).toContain('booktitle = {Proceedings of ICLR 2026}');
    expect(byId['1'].bibtex).toContain('author = {Alice Zhang and Bob Li}');
    expect(byId['1'].bibtex).toContain('doi = {10.1234/iclr.2026}');

    expect(byId['2'].key).toBe('zhang2026proactive_2');
    expect(byId['2'].bibtex).toContain('@article{zhang2026proactive_2,');
    expect(byId['2'].bibtex).toContain('journal = {Nature Machine Intelligence}');

    expect(byId['3'].key).toBe('nometa_2025');
    expect(byId['3'].title).toBe('NoMeta 2025');
    expect(byId['3'].bibtex).toContain('@misc{');
  });

  it('prefers explicit reference keys and strips unsafe characters', () => {
    const entries = buildLibraryCitations(
      [{ id: '1', path: 'paper.pdf', notePath: 'n1', fingerprint: 'fp1' }],
      { fp1: { key: 'Kundu:2026-Pro2', title: 'Pro2Bench' } },
    );
    expect(entries[0].key).toBe('Kundu:2026-Pro2');
  });

  it('appends BibTeX without duplicating existing keys', () => {
    const existing = '@article{known,\n  title = {Known}\n}\n';
    const dup = appendBibtexEntry(existing, 'known', '@article{known,\n  title = {Other}\n}');
    expect(dup.added).toBe(false);
    expect(dup.content).toBe(existing);

    const added = appendBibtexEntry(existing, 'fresh', '@misc{fresh,\n  title = {Fresh}\n}');
    expect(added.added).toBe(true);
    expect(added.content).toContain('@article{known,');
    expect(added.content).toContain('\n\n@misc{fresh,');
    expect(added.content.endsWith('\n')).toBe(true);
  });

  it('picks the .bib path declared in .tex or falls back to manuscript references.bib', () => {
    const tex = new Map([['paper/main.tex', '\\bibliography{refs}']]);
    expect(pickTargetBibPath(['paper/main.tex', 'paper/refs.bib'], 'paper', tex)).toBe(
      'paper/refs.bib',
    );
    expect(pickTargetBibPath(['paper/main.tex'], 'paper', tex)).toBe('paper/refs.bib');
    expect(pickTargetBibPath(['paper/main.tex'], 'paper')).toBe('paper/references.bib');
    expect(pickTargetBibPath(['paper/main.tex', 'paper/custom.bib'], 'paper')).toBe(
      'paper/custom.bib',
    );
  });
});
