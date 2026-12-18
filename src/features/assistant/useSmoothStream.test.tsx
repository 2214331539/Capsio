import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSmoothStream } from './useSmoothStream';

function Harness({ text, streaming }: { text: string; streaming: boolean }) {
  const shown = useSmoothStream(text, streaming);
  return <div data-testid="out">{shown}</div>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders initial text synchronously and snaps immediately when streaming completes', () => {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  const view = render(<Harness text="初始" streaming />);
  expect(screen.getByTestId('out').textContent).toBe('初始');

  // Append a bursty chunk: text advances progressively across animation frames.
  view.rerender(<Harness text="初始后面接了一段很长的流式增量内容测试平滑输出效果" streaming />);
  expect(screen.getByTestId('out').textContent).toBe('初始');
  expect(frames.length).toBeGreaterThan(0);

  act(() => {
    frames.shift()?.(performance.now() + 16);
  });
  const mid = screen.getByTestId('out').textContent!;
  expect(mid.length).toBeGreaterThan(2);
  expect(mid.length).toBeLessThan('初始后面接了一段很长的流式增量内容测试平滑输出效果'.length);

  // Turning streaming off snaps immediately on the same render.
  view.rerender(
    <Harness text="初始后面接了一段很长的流式增量内容测试平滑输出效果" streaming={false} />,
  );
  expect(screen.getByTestId('out').textContent).toBe(
    '初始后面接了一段很长的流式增量内容测试平滑输出效果',
  );
});
