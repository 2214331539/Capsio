import { memo, useEffect, useState } from 'react';
import { t } from '../../i18n';

type LoadImage = (src: string) => Promise<Blob | null>;

type CacheEntry = {
  load: LoadImage;
  src: string;
  url: string;
  refs: number;
};

const MAX_CACHED_IMAGES = 64;
const cache: CacheEntry[] = [];
const inFlight = new WeakMap<LoadImage, Map<string, Promise<CacheEntry | null>>>();

function findEntry(load: LoadImage, src: string) {
  const index = cache.findIndex((entry) => entry.load === load && entry.src === src);
  if (index < 0) return null;
  const [entry] = cache.splice(index, 1);
  cache.push(entry);
  return entry;
}

function evictOverflow() {
  for (let i = 0; i < cache.length && cache.length > MAX_CACHED_IMAGES;) {
    if (cache[i].refs === 0) {
      const [removed] = cache.splice(i, 1);
      URL.revokeObjectURL(removed.url);
    } else {
      i += 1;
    }
  }
}

function retainCached(load: LoadImage, src: string): CacheEntry | null {
  const entry = findEntry(load, src);
  if (entry) entry.refs += 1;
  return entry;
}

function releaseEntry(entry: CacheEntry | null) {
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  evictOverflow();
}

function loadCached(load: LoadImage, src: string): Promise<CacheEntry | null> {
  const existing = findEntry(load, src);
  if (existing) return Promise.resolve(existing);
  let pending = inFlight.get(load);
  if (!pending) {
    pending = new Map();
    inFlight.set(load, pending);
  }
  const active = pending.get(src);
  if (active) return active;
  const request = load(src)
    .then((blob) => {
      if (!blob) return null;
      const hit = findEntry(load, src);
      if (hit) return hit;
      const entry: CacheEntry = { load, src, url: URL.createObjectURL(blob), refs: 0 };
      cache.push(entry);
      evictOverflow();
      return entry;
    })
    .catch(() => null)
    .finally(() => {
      pending?.delete(src);
    });
  pending.set(src, request);
  return request;
}

/**
 * A picture the AI made on this computer (a chart in the AI workspace, say),
 * loaded through the app rather than by URL; click to open it in the center.
 */
export const LocalImage = memo(function LocalImage({
  src,
  alt,
  load,
  onOpen,
}: {
  src: string;
  alt?: string;
  load: LoadImage;
  onOpen?(src: string): void;
}) {
  const [state, setState] = useState<{
    src: string;
    load: LoadImage;
    url: string;
    failed: boolean;
  }>(() => {
    const hit = findEntry(load, src);
    return { src, load, url: hit?.url ?? '', failed: false };
  });
  useEffect(() => {
    let alive = true;
    let held = retainCached(load, src);
    if (held) {
      setState({ src, load, url: held.url, failed: false });
      return () => {
        alive = false;
        releaseEntry(held);
      };
    }
    setState((current) =>
      current.src === src && current.load === load
        ? current
        : { src, load, url: '', failed: false },
    );
    void loadCached(load, src).then((entry) => {
      if (!alive) return;
      if (!entry) {
        setState({ src, load, url: '', failed: true });
        return;
      }
      entry.refs += 1;
      held = entry;
      setState({ src, load, url: entry.url, failed: false });
    });
    return () => {
      alive = false;
      releaseEntry(held);
    };
  }, [src, load]);

  const matched = state.src === src && state.load === load;
  const url = matched ? state.url : (findEntry(load, src)?.url ?? '');
  const failed = matched && state.failed;
  const label = alt || t('未命名图片');
  if (failed) return <span className="sf-muted">{t('[图片：{alt}]', { alt: label })}</span>;
  if (!url) return <span className="sf-chat-image is-loading" aria-label={label} />;
  return (
    <button
      type="button"
      className="sf-chat-image"
      title={t('在中间打开')}
      onClick={() => onOpen?.(src)}
    >
      <img src={url} alt={label} />
    </button>
  );
});
