import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PaperAnnotation, PaperRecord } from '../platform/library';
import { newAnnotation, readingOrder, type PdfRect } from './annotations';
import type { TextAnchor } from './text-anchor';
import { errorMessage } from '../domain/errors';

export type AnnotationRecordAdapter = {
  load(): Promise<PaperRecord | Record<string, unknown> | null>;
  save(record: PaperRecord): Promise<PaperRecord | Record<string, unknown>>;
  subscribe?(listener: (record: PaperRecord) => void): () => void;
};

function extractAnnotations(
  record: PaperRecord | Record<string, unknown> | null,
): PaperAnnotation[] {
  if (!record || typeof record !== 'object') return [];
  const raw = (record as { annotations?: unknown }).annotations;
  return Array.isArray(raw) ? (raw as PaperAnnotation[]) : [];
}

/** Shared serialized annotation-record store used by both desktop and mobile PDF readers. */
export function usePaperAnnotations(
  adapter: AnnotationRecordAdapter | undefined,
  onError?: (message: string) => void,
) {
  const [annotations, setAnnotations] = useState<PaperAnnotation[]>([]);
  const annotationsNow = useRef<PaperAnnotation[]>(annotations);
  annotationsNow.current = annotations;
  const savedRef = useRef<PaperRecord>({});
  const savingRef = useRef(Promise.resolve());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!adapter) {
      savedRef.current = {};
      annotationsNow.current = [];
      setAnnotations([]);
      return;
    }
    let live = true;
    void adapter
      .load()
      .then((value) => {
        if (!live) return;
        savedRef.current = (value as PaperRecord | null) ?? {};
        const list = extractAnnotations(value);
        annotationsNow.current = list;
        setAnnotations(list);
      })
      .catch((reason) => {
        if (live) onErrorRef.current?.(errorMessage(reason));
      });
    const stop = adapter.subscribe?.((value) => {
      savedRef.current = value;
      const list = extractAnnotations(value);
      annotationsNow.current = list;
      setAnnotations(list);
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [adapter]);

  const commit = useCallback(
    (next: PaperAnnotation[]) => {
      annotationsNow.current = next;
      setAnnotations(next);
      if (!adapter) return Promise.resolve(false);
      const nextRecord: PaperRecord = {
        ...savedRef.current,
        version: Number(savedRef.current.version) || 1,
        annotations: next,
      };
      const job = savingRef.current
        .then(() => adapter.save(nextRecord))
        .then((value) => {
          savedRef.current = (value as PaperRecord) ?? nextRecord;
          const synced = extractAnnotations(value);
          if (synced.length !== annotationsNow.current.length) {
            annotationsNow.current = synced;
            setAnnotations(synced);
          }
          return true;
        })
        .catch((reason) => {
          onErrorRef.current?.(errorMessage(reason));
          return false;
        });
      savingRef.current = job.then(() => undefined);
      return job;
    },
    [adapter],
  );

  const create = useCallback(
    (
      kind: PaperAnnotation['kind'],
      pageIndex: number,
      rects: PdfRect[],
      text: string,
      color: string,
      anchor?: TextAnchor,
    ) => {
      const made = newAnnotation(kind, pageIndex, rects, text, color, anchor);
      const saved = commit([...annotationsNow.current, made]);
      return { annotation: made, saved };
    },
    [commit],
  );

  const update = useCallback(
    (next: PaperAnnotation) =>
      commit(annotationsNow.current.map((item) => (item.id === next.id ? next : item))),
    [commit],
  );

  const remove = useCallback(
    (id: string) => {
      const list = annotationsNow.current;
      const index = list.findIndex((item) => item.id === id);
      if (index < 0) return null;
      const removed = list[index];
      const saved = commit(list.filter((item) => item.id !== id));
      return {
        removed,
        saved,
        restore: () => {
          const current = annotationsNow.current;
          if (current.some((item) => item.id === removed.id)) return;
          void commit([...current.slice(0, index), removed, ...current.slice(index)]);
        },
      };
    },
    [commit],
  );

  const ordered = useMemo(() => readingOrder(annotations), [annotations]);

  return { annotations, ordered, commit, create, update, remove };
}
