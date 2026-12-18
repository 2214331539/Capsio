import { t } from '../../i18n';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '../primitives';
import { CodeBlock, hastText } from '../ai/CodeBlock';
import { LocalImage } from '../ai/LocalImage';
import { FileChip } from '../ai/FileChip';
import { Children, isValidElement, memo, useMemo, useRef, type ReactNode } from 'react';
import { mathRemarkPlugins, mathRehypePlugins, normalizeMathDelimiters } from './math';
import { openDocTarget, parseBlockLink } from '../../platform/doc-links';
import { rehypeMagicReveal, splitMarkdownBlocks } from './stream-blocks';
import type { PluggableList } from 'unified';

/** The text inside a link's children. */
function plainText(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) =>
      typeof child === 'string' || typeof child === 'number'
        ? String(child)
        : isValidElement<{ children?: ReactNode }>(child)
          ? plainText(child.props.children)
          : '',
    )
    .join('');
}

const remarkPlugins = [remarkGfm, ...mathRemarkPlugins];
const streamingTailRehypePlugins: PluggableList = [...mathRehypePlugins, rehypeMagicReveal];

/** A file on this computer, as answers write it: `C:\…`, `\\?\…`, `/…` or `file:///…`. */
const LOCAL = /^(?:file:\/\/\/?|[a-z]:[\\/]|\\\\\?\\|\/(?!\/))/i;
/** A relative image path (no URL scheme and not protocol-relative `//`). */
const RELATIVE_SRC = /^(?!(?:[a-z][\w+.-]*:|\/\/)).+/i;
/** An absolute path to a file written as inline code, e.g. `C:\work\report.png`. */
const PATH_CODE = /^(?:[a-z]:[\\/]|\/(?!\/))[^\n*?"<>|]*\.[a-z0-9]{1,8}$/i;

function decodeSafe(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The path a local link or image source names. */
export function localPath(url: string) {
  if (!LOCAL.test(url)) return null;
  const path = decodeSafe(url.replace(/^file:\/\/\/?/i, ''));
  // file:///C:/x → C:/x; file:///home/x → /home/x
  return /^[a-z]:/i.test(path) || path.startsWith('\\\\') ? path : `/${path.replace(/^\/+/, '')}`;
}

/** Relative image path inside a project (e.g. `figures/loss.png` or `./loss.png`). */
export function localImagePath(url: string) {
  return localPath(url) ?? (RELATIVE_SRC.test(url) ? decodeSafe(url) : null);
}

type Handlers = {
  onPage?: (page: number) => void;
  onLink?: (url: string) => void;
  onOpenFile?: (path: string) => void;
  loadImage?: (path: string) => Promise<Blob | null>;
};

type UrlTransform = ((url: string, key: string) => string) | undefined;

function buildMarkdownComponents({
  rich,
  notePreview,
  hasLoadImage,
  deferCodeHighlight,
  handlersRef,
}: {
  rich: boolean;
  notePreview: boolean;
  hasLoadImage: boolean;
  deferCodeHighlight: boolean;
  handlersRef: { current: Handlers };
}): Components {
  return {
    ...(rich
      ? {
          pre: ({ node }) => {
            const code = node?.children?.[0] as Parameters<typeof hastText>[0] & {
              properties?: { className?: unknown };
            };
            const classes = Array.isArray(code?.properties?.className)
              ? (code.properties.className as string[])
              : [];
            const language = classes
              .map(String)
              .find((name) => name.startsWith('language-'))
              ?.slice('language-'.length);
            const text = hastText(code).replace(/\n$/, '');
            // A block holding nothing but a file path is a file, not code.
            const path = !text.includes('\n') ? localPath(text.trim()) : null;
            if (path && PATH_CODE.test(path.replace(/^\\\\\?\\/, '')))
              return (
                <p>
                  <FileChip path={path} onOpen={handlersRef.current.onOpenFile} />
                </p>
              );
            return <CodeBlock code={text} language={language} deferHighlight={deferCodeHighlight} />;
          },
          code: ({ children: text, className }) => {
            const value = typeof text === 'string' ? text.trim() : '';
            const path = !className ? localPath(value) : null;
            return path && PATH_CODE.test(path.replace(/^\\\\\?\\/, '')) ? (
              <FileChip path={path} onOpen={handlersRef.current.onOpenFile} />
            ) : (
              <code className={className}>{text}</code>
            );
          },
        }
      : {}),
    img: ({ alt, src }) => {
      const loader = hasLoadImage ? handlersRef.current.loadImage : undefined;
      const path = rich && typeof src === 'string' ? localImagePath(src) : null;
      if (path && loader)
        return (
          <LocalImage
            src={path}
            alt={alt}
            load={loader}
            onOpen={handlersRef.current.onOpenFile}
          />
        );
      return notePreview ? (
        <span
          className="sf-note-image"
          data-note-image={src}
          role="img"
          aria-label={alt || t('未命名图片')}
        >
          {t('[图片：{alt}]', { alt: alt || t('未命名图片') })}
        </span>
      ) : (
        <span className="sf-muted">{t('[图片：{alt}]', { alt: alt || t('未命名图片') })}</span>
      );
    },
    a: ({ children: label, href }) => {
      const { onPage: openPage, onLink: openLink, onOpenFile: openFile } = handlersRef.current;
      if (openPage && !notePreview && /^capsio-page:\d+$/.test(href ?? ''))
        return (
          <Button variant="ghost" onClick={() => openPage(Number(href!.split(':')[1]))}>
            {label}
          </Button>
        );
      const path = rich && href ? localPath(href) : null;
      // A local file shows as its name with an icon, never as a raw path.
      if (path) return <FileChip path={path} label={plainText(label)} onOpen={openFile} />;
      // A project document (blockLink.ts) opens in the documents module.
      const doc = rich && href ? parseBlockLink(href) : null;
      if (doc)
        return (
          <a
            href={href}
            onClick={(event) => {
              event.preventDefault();
              openDocTarget(doc, { projectId: '', pageId: '' });
            }}
          >
            {label}
          </a>
        );
      return (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={
            openLink && /^https?:\/\//i.test(href ?? '')
              ? (event) => {
                  event.preventDefault();
                  openLink(href!);
                }
              : undefined
          }
        >
          {label}
        </a>
      );
    },
  };
}

const MarkdownBlock = memo(function MarkdownBlock({
  content,
  urlTransform,
  components,
  rehypePlugins,
}: {
  content: string;
  urlTransform: UrlTransform;
  components: Components;
  rehypePlugins: PluggableList;
}) {
  return (
    <div className="sf-md-block">
      <ReactMarkdown
        urlTransform={urlTransform}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

/**
 * Untrusted Markdown never executes HTML or loads remote images. `rich` answers
 * (the assistant's) also highlight code with a copy button, show local images
 * through `loadImage` and open local files through `onOpenFile`.
 */
export function Markdown({
  children,
  onPage,
  onLink,
  onOpenFile,
  loadImage,
  rich = false,
  notePreview = false,
  streaming = false,
}: {
  children: string;
  onPage?: (page: number) => void;
  onLink?: (url: string) => void;
  onOpenFile?: (path: string) => void;
  loadImage?: (path: string) => Promise<Blob | null>;
  rich?: boolean;
  notePreview?: boolean;
  /** Enables block-memoized streaming optimization and live caret styling. */
  streaming?: boolean;
}) {
  const handlersRef = useRef<Handlers>({ onPage, onLink, onOpenFile, loadImage });
  handlersRef.current = { onPage, onLink, onOpenFile, loadImage };
  const hasOnPage = Boolean(onPage);
  const hasLoadImage = Boolean(loadImage);

  const urlTransform = useMemo(() => {
    if (rich) {
      return (url: string, key: string) =>
        /^(https?:|mailto:|#)/i.test(url) ||
        LOCAL.test(url) ||
        (key === 'src' && RELATIVE_SRC.test(url)) ||
        parseBlockLink(url)
          ? url
          : '';
    }
    if (hasOnPage || notePreview) {
      return (url: string, key: string) =>
        notePreview && key === 'src' && !/^(?:[a-z][\w+.-]*:|[\\/])/i.test(url)
          ? url
          : /^capsio-page:\d+$/.test(url)
            ? url
            : /^(https?:|mailto:|\/|#)/i.test(url)
              ? url
              : '';
    }
    return undefined;
  }, [rich, hasOnPage, notePreview]);

  // Keep component references stable across renders so streaming updates never
  // unmount and remount `<LocalImage>` or `<CodeBlock>`.
  const components = useMemo<Components>(
    () =>
      buildMarkdownComponents({
        rich,
        notePreview,
        hasLoadImage,
        deferCodeHighlight: false,
        handlersRef,
      }),
    [rich, notePreview, hasLoadImage],
  );
  const streamingTailComponents = useMemo<Components>(
    () =>
      buildMarkdownComponents({
        rich,
        notePreview,
        hasLoadImage,
        deferCodeHighlight: true,
        handlersRef,
      }),
    [rich, notePreview, hasLoadImage],
  );

  const content = useMemo(
    () => (notePreview ? children : normalizeMathDelimiters(children)),
    [notePreview, children],
  );
  const blocks = useMemo(() => (rich ? splitMarkdownBlocks(content) : null), [rich, content]);

  if (blocks) {
    return (
      <div className="sf-markdown" data-streaming={streaming ? 'true' : undefined}>
        {blocks.map((block, index) => {
          const isTail = streaming && index === blocks.length - 1;
          return (
            <MarkdownBlock
              key={index}
              content={block}
              urlTransform={urlTransform}
              components={isTail ? streamingTailComponents : components}
              rehypePlugins={isTail ? streamingTailRehypePlugins : mathRehypePlugins}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div className="sf-markdown" data-streaming={streaming ? 'true' : undefined}>
      <ReactMarkdown
        urlTransform={urlTransform}
        remarkPlugins={remarkPlugins}
        rehypePlugins={mathRehypePlugins}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
