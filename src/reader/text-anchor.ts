import type { TextAnchor } from '../platform/library';
import { mergeLines, type PdfRect } from './annotations';

export type { TextAnchor };

/**
 * Where a highlight is by its words, so the paper and its translation can show it on the same
 * sentences. The translation keeps each paragraph where the paper had it but its lines break
 * elsewhere, so the same rectangles would cover other words. A highlight remembers its
 * paragraph's box and which of its sentences it covers; the other version finds the paragraph
 * in the same place and marks the same sentences, or the same share of it when the sentences
 * do not pair up.
 */

/** A text item as pdf.js gives it, in PDF points. */
export type TextRun = { str: string; transform: number[]; width: number; height: number };

/** A paragraph on a page: its text and where each character of it is. */
export type Block = { text: string; box: PdfRect; chars: (PdfRect | null)[] };

const latin = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c);

type Line = { text: string; chars: (PdfRect | null)[]; box: PdfRect; height: number };

function lineOf(runs: TextRun[]): Line {
  const sorted = [...runs].sort((a, b) => a.transform[4] - b.transform[4]);
  const line: Line = {
    text: '',
    chars: [],
    box: [Infinity, Infinity, -Infinity, -Infinity],
    height: 0,
  };
  let right = -Infinity;
  for (const run of sorted) {
    const [, , , , x, y] = run.transform;
    const height = run.height || Math.hypot(run.transform[2], run.transform[3]) || 10;
    const letters = [...run.str];
    if (!letters.length) continue;
    // Words set as separate items have a gap between them, not a space.
    if (latin(line.text.at(-1)) && latin(letters[0]) && x - right > height * 0.15) {
      line.text += ' ';
      line.chars.push(null);
    }
    const step = run.width / letters.length;
    letters.forEach((letter, index) => {
      line.text += letter;
      line.chars.push([
        x + step * index,
        y - height * 0.22,
        x + step * (index + 1),
        y + height * 0.88,
      ]);
    });
    right = x + run.width;
    line.height = Math.max(line.height, height);
    line.box = [
      Math.min(line.box[0], x),
      Math.min(line.box[1], y - height * 0.22),
      Math.max(line.box[2], right),
      Math.max(line.box[3], y + height * 0.88),
    ];
  }
  return line;
}

/** The page's paragraphs, from its text items: lines by baseline, paragraphs by spacing. */
export function blocksOf(items: readonly unknown[]): Block[] {
  const runs = items.filter(
    (item): item is TextRun =>
      !!item &&
      typeof (item as TextRun).str === 'string' &&
      Array.isArray((item as TextRun).transform) &&
      (item as TextRun).str.trim() !== '',
  );
  // Lines: items whose baselines are within half a line of each other, top of the page first.
  const byTop = [...runs].sort((a, b) => b.transform[5] - a.transform[5]);
  const groups: TextRun[][] = [];
  for (const run of byTop) {
    const height = run.height || 10;
    const group = groups.find((g) => Math.abs(g[0].transform[5] - run.transform[5]) < height * 0.5);
    if (group) group.push(run);
    else groups.push([run]);
  }
  const lines = groups.map(lineOf).filter((line) => line.text.trim());
  // Paragraphs: a line joins the one above when it is close below it and they overlap sideways.
  const blocks: (Block & { last: Line })[] = [];
  for (const line of lines) {
    const block = blocks.at(-1);
    const near =
      block &&
      block.last.box[1] - line.box[3] < Math.max(block.last.height, line.height) * 0.9 &&
      Math.min(block.box[2], line.box[2]) - Math.max(block.box[0], line.box[0]) > 0;
    if (block && near) {
      if (latin(block.text.at(-1)) && latin(line.text[0])) {
        block.text += ' ';
        block.chars.push(null);
      }
      block.text += line.text;
      block.chars.push(...line.chars);
      block.box = [
        Math.min(block.box[0], line.box[0]),
        Math.min(block.box[1], line.box[1]),
        Math.max(block.box[2], line.box[2]),
        Math.max(block.box[3], line.box[3]),
      ];
      block.last = line;
    } else blocks.push({ text: line.text, chars: [...line.chars], box: [...line.box], last: line });
  }
  return blocks.map(({ text, box, chars }) => ({ text, box, chars }));
}

/** Where each sentence of a paragraph starts and ends, in Chinese or English. */
export function sentences(text: string): [number, number][] {
  const ends: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if ('。！？；!?;'.includes(c)) ends.push(i + 1);
    // A full stop ends an English sentence when a capital or a number follows its space.
    else if (c === '.' && /\s/.test(text[i + 1] ?? '') && /[A-Z0-9“"(\[]/.test(text[i + 2] ?? ''))
      ends.push(i + 1);
  }
  const spans: [number, number][] = [];
  let start = 0;
  for (const end of ends) {
    if (text.slice(start, end).trim()) spans.push([start, end]);
    start = end;
  }
  if (text.slice(start).trim()) spans.push([start, text.length]);
  return spans.length ? spans : [[0, text.length]];
}

const area = (r: PdfRect) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
function overlap(a: PdfRect, b: PdfRect) {
  return area([
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ]);
}
const centreIn = (c: PdfRect, rects: PdfRect[]) => {
  const x = (c[0] + c[2]) / 2;
  const y = (c[1] + c[3]) / 2;
  return rects.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]);
};

/** The anchor of a selection on a page with these paragraphs, or null if it is not in one. */
export function anchorFor(blocks: Block[], rects: PdfRect[]): Omit<TextAnchor, 'from'> | null {
  let best: { block: Block; start: number; end: number } | null = null;
  for (const block of blocks) {
    const inside = block.chars.flatMap((char, index) =>
      char && centreIn(char, rects) ? [index] : [],
    );
    if (inside.length && (!best || inside.length > best.end - best.start))
      best = { block, start: inside[0], end: inside[inside.length - 1] + 1 };
  }
  if (!best) return null;
  const { block, start, end } = best;
  const spans = sentences(block.text);
  const at = (index: number) =>
    Math.max(
      0,
      spans.findIndex(([from, to]) => index >= from && index < to),
    );
  const length = Math.max(1, block.text.length);
  return {
    box: block.box,
    sentences: [at(start), at(end - 1)],
    count: spans.length,
    share: [start / length, end / length],
  };
}

/** Where an anchor made on the other version falls on this page, or null if it cannot tell. */
export function rectsFor(anchor: TextAnchor, blocks: Block[]): PdfRect[] | null {
  const smaller = (block: Block) => Math.min(area(block.box), area(anchor.box)) || 1;
  const target = blocks
    .map((block) => ({ block, shared: overlap(block.box, anchor.box) / smaller(block) }))
    .filter((candidate) => candidate.shared > 0.3)
    .sort((a, b) => b.shared - a.shared)[0]?.block;
  if (!target) return null;
  const spans = sentences(target.text);
  let start: number;
  let end: number;
  if (spans.length === anchor.count) {
    start = spans[anchor.sentences[0]][0];
    end = spans[anchor.sentences[1]][1];
  } else {
    // The sentences do not pair up: the same share of the paragraph, out to whole sentences.
    const length = target.text.length;
    const from = Math.min(length - 1, Math.floor(anchor.share[0] * length));
    const to = Math.max(from + 1, Math.ceil(anchor.share[1] * length));
    start = spans.find(([, b]) => from < b)?.[0] ?? 0;
    end = [...spans].reverse().find(([a]) => to > a)?.[1] ?? length;
  }
  const chars = target.chars
    .slice(start, end)
    .filter((char, index): char is PdfRect => !!char && target.text[start + index].trim() !== '');
  return chars.length ? mergeLines(chars) : null;
}
