import { describe, expect, it } from 'vitest';
import { clearTextLayerHighlights, countMatches, highlightTextLayer } from './pdf-find';

describe('pdf-find', () => {
  it('counts non-overlapping case-insensitive matches', () => {
    expect(countMatches('Memento improves memory and MEMENTO scales', 'memento')).toBe(2);
    expect(countMatches('aaaa', 'aa')).toBe(2);
    expect(countMatches('text', '')).toBe(0);
  });

  it('highlights matches in a text layer and restores original text nodes cleanly', () => {
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    const span = document.createElement('span');
    span.textContent = 'We propose Memento for ultra-long video. Memento uses dynamic memory.';
    layer.append(span);

    const active = highlightTextLayer(layer, 'memento', 1);
    const marks = layer.querySelectorAll('mark.pdf-find-match');
    expect(marks).toHaveLength(2);
    expect(marks[0].classList.contains('is-current')).toBe(false);
    expect(marks[1].classList.contains('is-current')).toBe(true);
    expect(active).toBe(marks[1]);

    clearTextLayerHighlights(layer);
    expect(layer.querySelectorAll('mark.pdf-find-match')).toHaveLength(0);
    expect(span.textContent).toBe(
      'We propose Memento for ultra-long video. Memento uses dynamic memory.',
    );
  });
});
