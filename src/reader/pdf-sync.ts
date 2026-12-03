/**
 * Moving between a paper and its translation. The translation keeps the paper's pages, so a
 * place in one is the same page and point in the other, as SyncTeX moves between a LaTeX
 * source and its PDF.
 */
import { storageKeys } from '../domain/storage-keys';
import { emit, on } from '../platform/events';
import { readStorage, writeStorage } from '../platform/storage';

/** A page (from 1) and a point on it, in PDF points. */
export type PdfSpot = { page: number; point: [number, number] };

/** A reading position broadcast between original and translated versions of the same paper. */
export type PdfScrollPosition = { page: number; ratio: number };

/** A place asked of a reader that is still opening; it shows once the reader is ready. */
const pending = new Map<string, { spot: PdfSpot; at: number }>();
const WAIT = 15_000;

/** Shows a place in the reader of `assetId`, now or as soon as it opens. */
export function showPdfSpot(assetId: string, spot: PdfSpot) {
  pending.set(assetId, { spot, at: Date.now() });
  emit('capsio-pdf-spot', { assetId });
}

/** The place waiting for this reader, taken so it shows once. */
export function takePdfSpot(assetId: string): PdfSpot | null {
  const waiting = pending.get(assetId);
  pending.delete(assetId);
  return waiting && Date.now() - waiting.at < WAIT ? waiting.spot : null;
}

/** Calls `show` with each place asked of this reader. Returns the way to stop. */
export function listenPdfSpot(assetId: string, show: (spot: PdfSpot) => void) {
  return on('capsio-pdf-spot', (detail) => {
    if (detail?.assetId !== assetId) return;
    const spot = takePdfSpot(assetId);
    if (spot) show(spot);
  });
}

/** Whether synchronized scrolling between original and translated PDFs is enabled (on by default). */
export function isPdfScrollSyncEnabled(): boolean {
  return readStorage(storageKeys.readerScrollSync) !== '0';
}

/** Persists the bilingual scroll-sync preference and informs open readers. */
export function setPdfScrollSyncEnabled(enabled: boolean) {
  writeStorage(storageKeys.readerScrollSync, enabled ? '1' : '0');
  emit('capsio-pdf-scroll-sync-changed', enabled);
}

/** Listens for changes to the bilingual scroll-sync toggle. */
export function listenPdfScrollSyncToggle(onChange: (enabled: boolean) => void) {
  return on('capsio-pdf-scroll-sync-changed', (enabled) => onChange(Boolean(enabled)));
}

/** Broadcasts a reader's current page and intra-page ratio (0..1) to its bilingual counterpart. */
export function publishPdfScroll(
  paperId: string,
  fromAssetId: string,
  page: number,
  ratio: number,
) {
  if (!paperId || !isPdfScrollSyncEnabled()) return;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  emit('capsio-pdf-scroll', { paperId, fromAssetId, page, ratio: clamped });
}

/** Listens for synchronized scroll updates coming from the other version of the same paper. */
export function listenPdfScroll(
  paperId: string,
  selfAssetId: string,
  apply: (position: PdfScrollPosition) => void,
) {
  return on('capsio-pdf-scroll', (detail) => {
    if (!detail || detail.paperId !== paperId || detail.fromAssetId === selfAssetId) return;
    if (!isPdfScrollSyncEnabled()) return;
    apply({ page: detail.page, ratio: detail.ratio });
  });
}

/** The asset id a paper's translation is read under. */
export const translationAsset = (paperId: string, fingerprint: string) =>
  `translation:${paperId}:${fingerprint}`;
