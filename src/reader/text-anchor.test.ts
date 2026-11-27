import { expect, it } from 'vitest';
import { anchorFor, blocksOf, rectsFor, sentences, type TextRun } from './text-anchor';

/** A text item at (x, y) in PDF points, `size` high, each character `advance` wide. */
const run = (str: string, x: number, y: number, size = 10, advance = size * 0.5): TextRun => ({
  str,
  transform: [size, 0, 0, size, x, y],
  width: [...str].length * advance,
  height: size,
});

// One paragraph, in the paper and in its translation: same place, lines broken differently.
const original = [
  run('Agents recall past episodes by topic. They forget', 72, 700),
  run('less when memory is grouped.', 72, 688),
  run('A heading far below', 72, 500),
];
const translation = [
  run('智能体按主题回想过去的经历。它们在记忆分组', 72, 700, 10, 10),
  run('时遗忘更少。', 72, 688, 10, 10),
  run('远处的标题', 72, 500, 10, 10),
];

it('reads paragraphs from lines that sit close together', () => {
  const blocks = blocksOf(original);
  expect(blocks.map((block) => block.text)).toEqual([
    'Agents recall past episodes by topic. They forget less when memory is grouped.',
    'A heading far below',
  ]);
  expect(blocksOf(translation)[0].text).toBe(
    '智能体按主题回想过去的经历。它们在记忆分组时遗忘更少。',
  );
});

it('splits sentences in Chinese and English', () => {
  const text = 'It works, e.g. on 3.5 models. Then it stops! 然后结束。最后';
  expect(sentences(text).map(([a, b]) => text.slice(a, b).trim())).toEqual([
    'It works, e.g. on 3.5 models.',
    'Then it stops!',
    '然后结束。',
    '最后',
  ]);
});

it('marks the same sentence in the other version, not the same place', () => {
  const chinese = blocksOf(translation);
  // The second sentence of the translation, which runs onto the next line.
  const selected = chinese[0].chars.flatMap((char, index) => (char && index >= 14 ? [char] : []));
  const anchor = anchorFor(chinese, selected);
  expect(anchor).toMatchObject({ sentences: [1, 1], count: 2 });

  const english = blocksOf(original);
  const rects = rectsFor({ ...anchor!, from: 'translation' }, english)!;
  // "They forget" ends the first line; "less when memory is grouped." is the second.
  const first = english[0].text.indexOf('They');
  expect(rects).toHaveLength(2);
  expect(rects[0][0]).toBeCloseTo(english[0].chars[first]![0]);
  expect(rects[1][1]).toBeLessThan(690);
  // Nothing of the first sentence is marked.
  expect(rects[0][0]).toBeGreaterThan(72 + 30 * 5);
});

it('falls back to the same share of the paragraph when the sentences do not pair up', () => {
  const english = blocksOf([
    run('One long sentence with no full stop until the very end', 72, 700),
  ]);
  const chinese = blocksOf([run('第一句。第二句。第三句。', 72, 700, 10, 10)]);
  const anchor = anchorFor(
    english,
    english[0].chars.flatMap((char, index) => (char && index < 10 ? [char] : [])),
  );
  const rects = rectsFor({ ...anchor!, from: 'original' }, chinese)!;
  // The start of the paragraph, out to the end of the first sentence.
  expect(rects).toHaveLength(1);
  expect(rects[0][2]).toBeCloseTo(72 + 4 * 10);
});

it('cannot place what has no paragraph in the same place', () => {
  const english = blocksOf(original);
  const anchor = anchorFor(english, [english[0].chars[0]!]);
  expect(rectsFor({ ...anchor!, from: 'original', box: [300, 100, 400, 120] }, english)).toBeNull();
  expect(anchorFor(english, [[0, 0, 1, 1]])).toBeNull();
});
