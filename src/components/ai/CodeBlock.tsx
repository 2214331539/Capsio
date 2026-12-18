import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { common, createLowlight } from 'lowlight';
import { t } from '../../i18n';

const lowlight = createLowlight(common);
// Highlighting a huge block costs more than it helps.
const HIGHLIGHT_LIMIT = 40_000;

type HastNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
};

function render(nodes: HastNode[] | undefined, key = 'n'): ReactNode[] {
  return (nodes ?? []).map((node, index) => {
    if (node.type === 'text') return node.value ?? '';
    if (node.type !== 'element') return null;
    const className = Array.isArray(node.properties?.className)
      ? node.properties.className.join(' ')
      : undefined;
    return (
      <span key={`${key}.${index}`} className={className}>
        {render(node.children, `${key}.${index}`)}
      </span>
    );
  });
}

/** A fenced code block in an answer: highlighted, with its language and a copy button. */
export function CodeBlock({
  code,
  language,
  deferHighlight = false,
}: {
  code: string;
  language?: string;
  /** Skip expensive syntax highlighting while the code fence is actively streaming in. */
  deferHighlight?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const highlighted = useMemo(() => {
    if (
      deferHighlight ||
      !language ||
      code.length > HIGHLIGHT_LIMIT ||
      !lowlight.registered(language)
    )
      return null;
    try {
      return render(lowlight.highlight(language, code).children as HastNode[]);
    } catch {
      return null;
    }
  }, [code, deferHighlight, language]);
  const streamingLines = useMemo(() => {
    if (!deferHighlight) return null;
    const lines = code.split('\n');
    return lines.map((line, idx) => (
      <span key={idx} className="sf-code-line">
        {line}
        {idx < lines.length - 1 ? '\n' : ''}
      </span>
    ));
  }, [code, deferHighlight]);
  return (
    <div className={`sf-code-block${deferHighlight ? ' is-streaming' : ''}`}>
      <div className="sf-code-block-head">
        <span>{language || t('代码')}</span>
        <button
          type="button"
          aria-label={copied ? t('已复制') : t('复制代码')}
          onClick={() =>
            void navigator.clipboard
              .writeText(code)
              .then(() => setCopied(true))
              .catch(() => {})
          }
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? t('已复制') : t('复制')}
        </button>
      </div>
      <pre>
        <code className={language ? `hljs language-${language}` : undefined}>
          {streamingLines ?? highlighted ?? code}
        </code>
      </pre>
    </div>
  );
}

/** The text of a hast node and everything in it. */
export function hastText(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(hastText).join('');
}
