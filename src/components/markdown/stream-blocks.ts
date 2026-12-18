/**
 * Splits a Markdown document into independent top-level blocks so that during
 * streaming only the trailing active block needs to be re-parsed by remark/rehype,
 * KaTeX, and syntax highlighting while all completed prefix blocks stay memoized.
 */

const REF_OR_FOOTNOTE_DEF = /^[ \t]{0,3}\[[^\]]+\]:[ \t]/m;
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;
const INDENTED_CONT = /^(?: {2,}|\t)\S/;
const BLOCKQUOTE = /^[ \t]{0,3}>/;

/** Returns stable top-level Markdown blocks without breaking fences, display math, lists, or refs. */
export function splitMarkdownBlocks(source: string): string[] {
  if (!source) return [];
  // Documents using reference link or footnote definitions must parse as one unit so cross-block
  // definitions resolve accurately.
  if (REF_OR_FOOTNOTE_DEF.test(source)) return [source];

  const lines = source.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inDollarMath = false;
  let inBracketMath = false;
  let lastNonBlank = '';

  const flush = () => {
    const joined = current.join('\n').trim();
    if (joined) blocks.push(joined);
    current = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (fenceChar) {
      current.push(line);
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      if (trimmed) lastNonBlank = line;
      continue;
    }

    if (inDollarMath) {
      current.push(line);
      if (/^\$\$[ \t]*$/.test(trimmed)) inDollarMath = false;
      if (trimmed) lastNonBlank = line;
      continue;
    }

    if (inBracketMath) {
      current.push(line);
      if (/^\\\][ \t]*$/.test(trimmed)) inBracketMath = false;
      if (trimmed) lastNonBlank = line;
      continue;
    }

    // Blank line: potential block boundary unless the following non-blank line continues a loose
    // list or multi-paragraph blockquote.
    if (!trimmed) {
      if (!current.length) continue;
      let nextIdx = i + 1;
      while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx++;
      const nextLine = nextIdx < lines.length ? lines[nextIdx] : '';

      const continueList =
        (LIST_ITEM.test(lastNonBlank) || INDENTED_CONT.test(lastNonBlank)) &&
        (LIST_ITEM.test(nextLine) || INDENTED_CONT.test(nextLine));
      const continueQuote = BLOCKQUOTE.test(lastNonBlank) && BLOCKQUOTE.test(nextLine);

      if (continueList || continueQuote) {
        current.push(line);
      } else {
        flush();
      }
      continue;
    }

    // Check opening of a fenced code block.
    const fenceMatch = FENCE_OPEN.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      // Inline triple-backtick code on one line is not a fenced block.
      const rest = line.slice(fenceMatch[0].length);
      if (marker[0] !== '`' || !rest.includes('`')) {
        fenceChar = marker[0] as '`' | '~';
        fenceLen = marker.length;
      }
      current.push(line);
      lastNonBlank = line;
      continue;
    }

    // Multi-line display math blocks: $$ ... $$ or \[ ... \]
    if (trimmed === '$$') {
      inDollarMath = true;
      current.push(line);
      lastNonBlank = line;
      continue;
    }
    if (trimmed === '\\[') {
      inBracketMath = true;
      current.push(line);
      lastNonBlank = line;
      continue;
    }

    current.push(line);
    lastNonBlank = line;
  }

  flush();
  return blocks.length ? blocks : [source];
}

const PHRASE_RE =
  /([A-Za-z0-9_./+%-]+\s*)|([，。、：；！？（）【】《》—,.!?;:]+\s*)|([\u4e00-\u9fff]{3,4})|(\s+)|([\s\S])/g;

/**
 * Splits prose into natural semantic micro-phrases (3–4 CJK chars + trailing punctuation,
 * or whole English words + space) for Gemini-style optical ink-dissolve streaming.
 * Short standalone chunks (<= 6 chars without spaces/punctuation) stay intact so brief
 * partial replies never break into awkward 1-char orphans.
 */
export function splitRevealPhrases(text: string): string[] {
  if (!text) return [];
  if (text.length <= 6 && !/[\s，。、：；！？,.!?;:]/.test(text)) return [text];
  const out: string[] = [];
  PHRASE_RE.lastIndex = 0;
  for (let match = PHRASE_RE.exec(text); match; match = PHRASE_RE.exec(text)) {
    const piece = match[0];
    if (match[2] && out.length > 0 && out[out.length - 1].length <= 5) {
      out[out.length - 1] += piece;
    } else {
      out.push(piece);
    }
  }
  return out;
}

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
};

const SKIP_REVEAL_TAGS = new Set(['pre', 'code', 'math', 'svg', 'script', 'style', 'annotation']);
// Inline formatting elements receive `sf-magic-tok` directly on themselves so their DOM identity
// stays stable across streaming -> completed transitions and bold/link spans dissolve as one unit.
const INLINE_REVEAL_TAGS = new Set(['strong', 'em', 'b', 'i', 'del', 'a', 'code']);

function hasClass(node: HastNode, token: string): boolean {
  const raw = node.properties?.className;
  if (Array.isArray(raw)) return raw.some((item) => String(item).includes(token));
  if (typeof raw === 'string') return raw.includes(token);
  return false;
}

function addClass(node: HastNode, token: string) {
  node.properties ??= {};
  const raw = node.properties.className;
  if (Array.isArray(raw)) {
    if (!raw.includes(token)) raw.push(token);
  } else if (typeof raw === 'string') {
    if (!raw.split(/\s+/).includes(token)) node.properties.className = `${raw} ${token}`.trim();
  } else {
    node.properties.className = [token];
  }
}

/**
 * Rehype plugin applied ONLY to the active streaming tail block: wraps semantic prose
 * phrases in `<span class="sf-magic-tok">` (and marks inline emphasis/links directly)
 * so newly appended phrases dissolve softly out of a 2.6px optical blur while earlier
 * phrases keep stable DOM identity.
 */
export function rehypeMagicReveal() {
  const walk = (node: HastNode) => {
    if (node.type === 'element') {
      if (hasClass(node, 'katex')) return;
      if (node.tagName && INLINE_REVEAL_TAGS.has(node.tagName)) {
        addClass(node, 'sf-magic-tok');
        return;
      }
      if (node.tagName && SKIP_REVEAL_TAGS.has(node.tagName)) return;
    }
    if (!node.children?.length) return;
    const nextChildren: HastNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && child.value && /\S/.test(child.value)) {
        const phrases = splitRevealPhrases(child.value);
        for (const phrase of phrases) {
          nextChildren.push({
            type: 'element',
            tagName: 'span',
            properties: { className: ['sf-magic-tok'] },
            children: [{ type: 'text', value: phrase }],
          });
        }
      } else {
        walk(child);
        nextChildren.push(child);
      }
    }
    node.children = nextChildren;
  };
  return (tree: HastNode) => walk(tree);
}
