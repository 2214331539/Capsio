import { afterEach, expect, it, vi } from 'vitest';
import {
  isPdfScrollSyncEnabled,
  listenPdfScroll,
  listenPdfSpot,
  publishPdfScroll,
  setPdfScrollSyncEnabled,
  showPdfSpot,
  takePdfSpot,
  translationAsset,
} from './pdf-sync';

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

it('shows a place in the reader it is meant for, once', () => {
  const original = vi.fn();
  const translation = vi.fn();
  const stops = [
    listenPdfSpot('p', original),
    listenPdfSpot(translationAsset('p', 'f'), translation),
  ];
  showPdfSpot('p', { page: 3, point: [72, 500] });
  expect(original).toHaveBeenCalledWith({ page: 3, point: [72, 500] });
  expect(translation).not.toHaveBeenCalled();
  expect(takePdfSpot('p')).toBeNull();
  stops.forEach((stop) => stop());
});

it('keeps a place for a reader still opening, but not for long', () => {
  vi.useFakeTimers();
  showPdfSpot('later', { page: 2, point: [0, 100] });
  expect(takePdfSpot('later')).toEqual({ page: 2, point: [0, 100] });
  showPdfSpot('stale', { page: 2, point: [0, 100] });
  vi.advanceTimersByTime(20_000);
  expect(takePdfSpot('stale')).toBeNull();
});

it('synchronizes scroll between original and translation without echoing to the sender', () => {
  expect(isPdfScrollSyncEnabled()).toBe(true);
  const onOriginal = vi.fn();
  const onTranslation = vi.fn();
  const stops = [
    listenPdfScroll('paper-1', 'paper-1', onOriginal),
    listenPdfScroll('paper-1', translationAsset('paper-1', 'fp'), onTranslation),
  ];
  publishPdfScroll('paper-1', 'paper-1', 4, 0.35);
  expect(onOriginal).not.toHaveBeenCalled();
  expect(onTranslation).toHaveBeenCalledWith({ page: 4, ratio: 0.35 });

  setPdfScrollSyncEnabled(false);
  expect(isPdfScrollSyncEnabled()).toBe(false);
  onTranslation.mockClear();
  publishPdfScroll('paper-1', 'paper-1', 5, 0.5);
  expect(onTranslation).not.toHaveBeenCalled();
  stops.forEach((stop) => stop());
});
