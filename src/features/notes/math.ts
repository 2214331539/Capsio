import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import type { RootContent } from 'mdast';
import type { Extension as MarkdownExtension } from 'mdast-util-from-markdown';
import type { Code, Extension, State, Tokenizer } from 'micromark-util-types';
import type { PluggableList, Processor } from 'unified';
import 'katex/dist/katex.min.css';
import './math.css';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    capsioMath: 'capsioMath';
    capsioMathData: 'capsioMathData';
  }
}

// Extend Markdown tokenization so LaTeX delimiters cannot rewrite code or links.
const tokenizeLatex: Tokenizer = function (effects, ok, nok) {
  let closing: Code;
  return start;
  function start(code: Code) {
    if (code !== 92) return nok(code);
    effects.enter('capsioMath');
    effects.consume(code);
    return opening;
  }
  function opening(code: Code) {
    if (code !== 40 && code !== 91) return nok(code);
    closing = code === 40 ? 41 : 93;
    effects.consume(code);
    return between;
  }
  function between(code: Code): ReturnType<State> {
    if (code === null) return nok(code);
    if (code === -5 || code === -4 || code === -3) {
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return between;
    }
    effects.enter('capsioMathData');
    return inside(code);
  }
  function inside(code: Code): ReturnType<State> {
    if (code === null) return nok(code);
    if (code === -5 || code === -4 || code === -3) {
      effects.exit('capsioMathData');
      return between(code);
    }
    effects.consume(code);
    return code === 92 ? afterSlash : inside;
  }
  function afterSlash(code: Code): ReturnType<State> {
    if (code === closing) {
      effects.consume(code);
      effects.exit('capsioMathData');
      effects.exit('capsioMath');
      return ok;
    }
    if (code === 92) {
      effects.consume(code);
      return inside;
    }
    return inside(code);
  }
};

function remarkLatex(this: Processor) {
  const data = this.data() as {
    micromarkExtensions?: Extension[];
    fromMarkdownExtensions?: MarkdownExtension[];
  };
  const syntax: Extension = {
    text: { 92: { name: 'capsioMath', tokenize: tokenizeLatex } },
  };
  const nodes: MarkdownExtension = {
    enter: {
      capsioMath(token) {
        this.enter({ type: 'inlineMath', value: '' }, token);
        this.buffer();
      },
    },
    exit: {
      capsioMath(token) {
        this.resume();
        const source = this.sliceSerialize(token);
        const node = this.stack[this.stack.length - 1] as Extract<
          RootContent,
          { type: 'inlineMath' }
        >;
        node.value = source.slice(2, -2);
        node.data = {
          hName: 'code',
          hProperties: {
            className: ['language-math', source[1] === '[' ? 'math-display' : 'math-inline'],
          },
          hChildren: [{ type: 'text', value: node.value }],
        };
        this.exit(token);
      },
    },
  };
  (data.micromarkExtensions ??= []).push(syntax);
  (data.fromMarkdownExtensions ??= []).push(nodes);
}

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
};

const DISPLAY_ONLY_ENV =
  /\\begin\{(?:align|align\*|equation|equation\*|gather|gather\*|flalign|flalign\*|alignat|alignat\*)\}|\\tag\{/;

/**
 * Adapts common LaTeX constructs that models emit (`\label`, `\mathbbm`, `eqnarray`,
 * `multline`, `subequations`, and display-only environments inside inline math) so KaTeX
 * renders them cleanly without altering prose or code.
 */
function adaptKatexSource(source: string, inline: boolean): { value: string; display: boolean } {
  let value = source
    .replace(/\\label\{[^{}\n]*\}/g, '')
    .replace(/\\mathbbm(?![A-Za-z])/g, '\\mathbb')
    .replace(/\\begin\{subequations\}([\s\S]*?)\\end\{subequations\}/g, '$1')
    .replace(
      /\\begin\{multline\*?\}([\s\S]*?)\\end\{multline\*?\}/g,
      (_match, body: string) => `\\begin{aligned}${body}\\end{aligned}`,
    )
    .replace(
      /\\begin\{eqnarray\*?\}([\s\S]*?)\\end\{eqnarray\*?\}/g,
      (_match, body: string) => `\\begin{aligned}${body.replace(/&\s*=\s*&/g, '&=')}\\end{aligned}`,
    );
  const display = !inline || DISPLAY_ONLY_ENV.test(value);
  if (inline && display) value = value.trim();
  return { value, display };
}

function rehypeNormalizeMath() {
  const walk = (node: HastNode) => {
    if (node.type === 'element' && node.tagName === 'code') {
      const classes = Array.isArray(node.properties?.className)
        ? node.properties.className.map(String)
        : [];
      const isMath =
        classes.includes('language-math') ||
        classes.includes('math-inline') ||
        classes.includes('math-display');
      if (isMath && node.children?.length) {
        const raw = node.children
          .map((child) => (child.type === 'text' ? (child.value ?? '') : ''))
          .join('');
        const inline = classes.includes('math-inline') && !classes.includes('math-display');
        const adapted = adaptKatexSource(raw, inline);
        if (adapted.value !== raw) node.children = [{ type: 'text', value: adapted.value }];
        if (inline && adapted.display && node.properties) {
          node.properties.className = classes
            .filter((name) => name !== 'math-inline')
            .concat('math-display');
        }
        return;
      }
    }
    node.children?.forEach(walk);
  };
  return (tree: HastNode) => walk(tree);
}

export const mathRemarkPlugins: PluggableList = [remarkMath, remarkLatex];
export const mathRehypePlugins: PluggableList = [
  rehypeNormalizeMath,
  [rehypeKatex, { trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 20 }],
];

// Inline code spans (single or multi-backtick) and math that already has delimiters: never rewritten.
const CODE_OR_DELIMITED =
  /(`+)[^\n]*?\1|\$\$[\s\S]*?\$\$|(?<!\\)(?:\\\\)*\\\[[\s\S]*?(?<!\\)(?:\\\\)*\\\]|(?<!\\)(?:\\\\)*\\\([\s\S]*?(?<!\\)(?:\\\\)*\\\)|(?<![\\$])\$(?!\$)[^$\n]+?(?<!\\)(?:\\\\)*\$/g;
const INLINE_DOLLAR = /(?<![\\$])\$(?!\$)([^$\n]+?)(?<!\\)(?:\\\\)*\$/g;
const INLINE_DOUBLE_DOLLAR = /(?<!\\)\$\$([^$\n]+?)(?<!\\)\$\$/g;
const INLINE_PAREN = /(?<!\\)((?:\\\\)*)\\\(([^\n]+?)(?<!\\)(?:\\\\)*\\\)/g;
const ENVIRONMENT =
  /\\begin\{(aligned|align\*?|equation\*?|gather\*?|gathered|cases|split|multline\*?|eqnarray\*?|subequations|array|[pbvBV]?matrix)\}[\s\S]*?\\end\{\1\}/g;

// Matches closed fenced code blocks and an unclosed trailing fence (while streaming).
const FENCE_RE =
  /(?:^|\n)([ \t]{0,3})(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]{0,3}\2[ \t]*(?=\n|$)|$)|$)/g;

/**
 * Splits `source` into alternating prose and fenced code segments, preserving
 * both completed fences and an unclosed fence at the end during streaming.
 */
function splitCodeFences(source: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; text: string }[] = [];
  let cursor = 0;
  FENCE_RE.lastIndex = 0;
  for (let match = FENCE_RE.exec(source); match; match = FENCE_RE.exec(source)) {
    const start = match[0].startsWith('\n') ? match.index + 1 : match.index;
    if (start > cursor) parts.push({ code: false, text: source.slice(cursor, start) });
    parts.push({ code: true, text: source.slice(start, match.index + match[0].length) });
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) parts.push({ code: false, text: source.slice(cursor) });
  return parts;
}

/** Formats a display-math body as a standalone `$$` block, keeping blockquote or list indentation. */
function formatDisplayBlock(content: string, linePrefix: string): string {
  const quotePrefix = /^([ \t]*>)+[ \t]*/.exec(linePrefix)?.[0] ?? '';
  const indent = quotePrefix || linePrefix;
  const bodyLines = content.split('\n').map((line) => {
    if (quotePrefix) return line.replace(/^(?:[ \t]*>)+[ \t]?/, '');
    if (indent && line.startsWith(indent)) return line.slice(indent.length);
    return line;
  });
  while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
  while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
  if (bodyLines.length) {
    bodyLines[0] = bodyLines[0].trimStart();
    bodyLines[bodyLines.length - 1] = bodyLines[bodyLines.length - 1].trimEnd();
  }
  return [
    `${indent}$$`,
    ...bodyLines.map((line) =>
      quotePrefix ? `${quotePrefix}${line}` : line ? `${indent}${line}` : '',
    ),
    `${indent}$$`,
  ].join('\n');
}

/**
 * Normalizes `\[ ... \]` and display `$$ ... $$` blocks in prose outside inline code spans
 * so CommonMark block parsing (`- `, `+ `, `> `, blank lines, text on the same line) never
 * breaks a formula.
 */
function normalizeDisplayBlocks(text: string): string {
  // Match inline code spans first so delimiters inside backticks are skipped untouched.
  const pattern =
    /(`+)[^\n]*?\1|(?<!\\)((?:\\\\)*)\\\[([\s\S]*?)(?<!\\)(?:\\\\)*\\\]|(?<!\\)((?:\\\\)*)\$\$([\s\S]*?)(?<!\\)\$\$/g;
  let out = '';
  let last = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const end = match.index + match[0].length;
    // Inline code span: copy verbatim.
    if (match[1]) {
      out += text.slice(last, end);
      last = end;
      continue;
    }
    const isBracket = match[3] !== undefined;
    const escapedBackslashes = (isBracket ? match[2] : match[4]) ?? '';
    const delimStart = match.index + escapedBackslashes.length;
    const rawBody = (isBracket ? match[3] : match[5]) ?? '';
    if (!rawBody.trim()) {
      out += text.slice(last, end);
      last = end;
      continue;
    }
    const lineStart = text.lastIndexOf('\n', delimStart - 1) + 1;
    const beforeOnLine = text.slice(lineStart, delimStart);
    const nextNewline = text.indexOf('\n', end);
    const afterOnLine = text.slice(end, nextNewline < 0 ? text.length : nextNewline);
    const multiline = rawBody.includes('\n');
    const standalone =
      last <= lineStart &&
      /^(?:[ \t]*>)*[ \t]*$/.test(beforeOnLine) &&
      /^[ \t。，.,;；:：!?！？]*$/.test(afterOnLine);
    const afterListMarker =
      last <= lineStart ? /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)$/.exec(beforeOnLine) : null;
    const needsDisplay =
      isBracket ||
      standalone ||
      multiline ||
      Boolean(afterListMarker) ||
      DISPLAY_ONLY_ENV.test(rawBody);
    if (!needsDisplay) {
      out += text.slice(last, end);
      last = end;
      continue;
    }
    const quotePrefix = /^([ \t]*>)+[ \t]*/.exec(beforeOnLine)?.[0] ?? '';
    const indentPrefix = beforeOnLine.match(/^((?:[ \t]*>)+[ \t]*|[ \t]*)/)?.[0] ?? '';
    const leadingText = text.slice(last, delimStart);
    const blockPrefix = standalone
      ? indentPrefix
      : afterListMarker
        ? ' '.repeat(afterListMarker[1].length)
        : quotePrefix;
    const beforeSep = standalone
      ? leadingText.slice(0, leadingText.length - beforeOnLine.length)
      : afterListMarker
        ? leadingText.trimEnd() + '\n'
        : leadingText.trimEnd() + (quotePrefix ? `\n${quotePrefix}\n` : '\n\n');
    const afterNeedsBreak = afterOnLine.trim().length > 0;
    const block = formatDisplayBlock(rawBody, blockPrefix);
    out += beforeSep + block + (afterNeedsBreak ? `\n${quotePrefix}` : '');
    last = end;
  }
  out += text.slice(last);
  return out;
}

/**
 * Fixes how models commonly lay out TeX so it renders: `$$` and `\[ \]` blocks whose
 * delimiters share a line with prose or the formula (shown as display math), `|` in a
 * formula inside a table cell (which would split the cell), and environments, fractions,
 * roots and small fragments such as `{A_b}` written without delimiters. Code, and math
 * that already has delimiters, are left exactly as they are.
 */
export function normalizeMathDelimiters(source: string) {
  const normalized = source.replace(/\r\n?/g, '\n');
  return splitCodeFences(normalized)
    .map((part) => (part.code ? part.text : normalizeProse(part.text)))
    .join('');
}

function normalizeProse(text: string) {
  const value = normalizeDisplayBlocks(text).replace(/^[ \t]*\|.*$/gm, (row) =>
    row
      .replace(INLINE_DOUBLE_DOLLAR, (_match, inner: string) => {
        return `$$${inner.replace(/(?<!\\)\|/g, '\\vert ')}$$`;
      })
      .replace(INLINE_DOLLAR, (match) => {
        const inner = match.slice(1, -1);
        return `$${inner.replace(/(?<!\\)\|/g, '\\vert ')}$`;
      })
      .replace(INLINE_PAREN, (_match, backslashes: string, inner: string) => {
        return `${backslashes}\\(${inner.replace(/(?<!\\)\|/g, '\\vert ')}\\)`;
      }),
  );
  let out = '';
  let last = 0;
  CODE_OR_DELIMITED.lastIndex = 0;
  for (let match = CODE_OR_DELIMITED.exec(value); match; match = CODE_OR_DELIMITED.exec(value)) {
    if (match.index > last) out += withDelimiters(value.slice(last, match.index));
    out += match[0];
    last = match.index + match[0].length;
  }
  if (last < value.length) out += withDelimiters(value.slice(last));
  return out;
}

/** TeX in plain prose that a model left without delimiters. */
function withDelimiters(prose: string) {
  // Check for an unclosed streaming delimiter BEFORE wrapping bare fragments.
  const streamingOpen = /(?<!\\)(?:\\\[|\\\()|\$\$/.test(prose);
  const value = prose.replace(
    /\{([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+|\^[A-Za-z0-9]+))\}/g,
    (_match, expression: string) => `\\(${expression}\\)`,
  );
  if (streamingOpen) return value;
  return value
    .replace(ENVIRONMENT, (environment) => `\n$$\n${environment}\n$$\n`)
    .replace(
      /(?<![\\$])((?:\\frac\{[^{}\n]+\}\{[^{}\n]+\}|\\sqrt\{[^{}\n]+\}))(?![\\$])/g,
      (_match, expression: string) => `\\(${expression}\\)`,
    );
}
