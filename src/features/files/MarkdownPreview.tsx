import { useMemo, useRef } from 'react';
import { t } from '../../i18n';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { LocalImage } from '../../components/ai/LocalImage';
import { isTauri } from '../../platform/native';
import { locateFile, type ResearchBackend } from '../../platform/research';
import { localImagePath, localPath } from '../notes/Markdown';
import { mathRemarkPlugins, mathRehypePlugins, normalizeMathDelimiters } from '../notes/math';

const remarkPlugins = [remarkGfm, ...mathRemarkPlugins];
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

function resolveRelative(baseFilePath: string, relative: string): string | null {
  const dir = baseFilePath.replace(/\\/g, '/').split('/').slice(0, -1);
  const parts = relative.replace(/\\/g, '/').split('/');
  const resolved = [...dir];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!resolved.length) return null;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.length ? resolved.join('/') : null;
}

/** Loads local images referenced from a Markdown file inside a project workspace. */
export function markdownImageLoader(
  projectId: string,
  documentPath: string,
  backend: Pick<ResearchBackend, 'readBinary'>,
  workspaceRoot?: string,
) {
  if (!backend.readBinary) return undefined;
  const readBinary = backend.readBinary;
  return async (src: string): Promise<Blob | null> => {
    const ext = src.split('.').at(-1)?.toLowerCase() ?? '';
    const mime = IMAGE_MIME[ext] ?? 'application/octet-stream';
    const absolute = localPath(src);
    if (absolute) {
      if (!isTauri()) return null;
      const located = await locateFile(projectId, absolute).catch(() => null);
      if (!located) return null;
      const bytes = await readBinary(projectId, located.path, located.root);
      return new Blob([new Uint8Array(bytes)], { type: mime });
    }
    const resolved = resolveRelative(documentPath, src);
    if (resolved) {
      try {
        const bytes = await readBinary(projectId, resolved, workspaceRoot);
        return new Blob([new Uint8Array(bytes)], { type: mime });
      } catch {
        /* Fall back to project-wide lookup below. */
      }
    }
    if (!isTauri()) return null;
    const located = await locateFile(projectId, src).catch(() => null);
    if (!located) return null;
    const bytes = await readBinary(projectId, located.path, located.root);
    return new Blob([new Uint8Array(bytes)], { type: mime });
  };
}

export default function MarkdownPreview({
  content,
  loadImage,
}: {
  content: string;
  loadImage?: (path: string) => Promise<Blob | null>;
}) {
  const loadRef = useRef(loadImage);
  loadRef.current = loadImage;
  const hasLoader = Boolean(loadImage);

  const urlTransform = useMemo(
    () =>
      hasLoader
        ? (url: string, key: string) =>
            /^(https?:|mailto:|#)/i.test(url) || (key === 'src' && localImagePath(url) !== null)
              ? url
              : ''
        : undefined,
    [hasLoader],
  );

  const components = useMemo<Components>(
    () => ({
      img: ({ alt, src }) => {
        const loader = hasLoader ? loadRef.current : undefined;
        const path = typeof src === 'string' ? localImagePath(src) : null;
        if (path && loader) return <LocalImage src={path} alt={alt} load={loader} />;
        return (
          <span className="sf-markdown-image">
            {t('[图片：{alt} · 外部图片不自动加载]', { alt: alt || t('未命名') })}
          </span>
        );
      },
      a: ({ children, href }) => (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      ),
    }),
    [hasLoader],
  );

  const rendered = useMemo(
    () => (content ? normalizeMathDelimiters(content) : t('*尚无内容*')),
    [content],
  );

  return (
    <article className="sf-markdown-preview" aria-label={t('Markdown 预览')}>
      <ReactMarkdown
        urlTransform={urlTransform}
        remarkPlugins={remarkPlugins}
        rehypePlugins={mathRehypePlugins}
        components={components}
      >
        {rendered}
      </ReactMarkdown>
    </article>
  );
}
