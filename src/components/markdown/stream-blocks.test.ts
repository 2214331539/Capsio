import { expect, it } from 'vitest';
import { splitMarkdownBlocks, splitRevealPhrases } from './stream-blocks';

it('splits paragraphs while keeping fenced code and display math blocks intact', () => {
  const md = [
    '第一段内容',
    '',
    '```python',
    'def f(x):',
    '',
    '    return x + 1',
    '```',
    '',
    '$$',
    'a = b',
    '',
    'c = d',
    '$$',
    '',
    '最后一段',
  ].join('\n');
  const blocks = splitMarkdownBlocks(md);
  expect(blocks).toHaveLength(4);
  expect(blocks[0]).toBe('第一段内容');
  expect(blocks[1]).toContain('def f(x):');
  expect(blocks[1]).toContain('return x + 1');
  expect(blocks[2]).toContain('a = b');
  expect(blocks[2]).toContain('c = d');
  expect(blocks[3]).toBe('最后一段');
});

it('keeps loose ordered lists and multi-paragraph blockquotes in one block', () => {
  const md = ['1. 第一项', '', '2. 第二项', '', '   续行段落', '', '普通段落'].join('\n');
  const blocks = splitMarkdownBlocks(md);
  expect(blocks).toHaveLength(2);
  expect(blocks[0]).toContain('1. 第一项');
  expect(blocks[0]).toContain('2. 第二项');
  expect(blocks[0]).toContain('续行段落');
  expect(blocks[1]).toBe('普通段落');
});

it('falls back to a single block when reference link definitions are present', () => {
  const md = '详见[论文][p1]。\n\n[p1]: https://example.com';
  expect(splitMarkdownBlocks(md)).toEqual([md]);
});

it('splits CJK phrases and whole English words cleanly without chopping words', () => {
  const phrases = splitRevealPhrases('使用 ProactEgoMem 架构，效果显著。');
  expect(phrases.join('')).toBe('使用 ProactEgoMem 架构，效果显著。');
  expect(phrases.some((p) => p.includes('ProactEgoMem'))).toBe(true);
  expect(phrases.length).toBeGreaterThanOrEqual(4);
});
