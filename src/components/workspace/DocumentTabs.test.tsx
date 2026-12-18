import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DocumentTabs } from './DocumentTabs';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const tabs = [
  { id: 'library', title: 'Library', pinned: true },
  { id: 'a', title: 'A' },
  { id: 'b', title: 'B' },
  { id: 'c', title: 'C' },
];

it('closes a tab with the middle button but never the pinned one', () => {
  const close = vi.fn();
  render(<DocumentTabs tabs={tabs} activeId="a" panelId="p" onSelect={() => {}} onClose={close} />);
  fireEvent(
    screen.getByRole('tab', { name: 'B' }).parentElement!,
    new MouseEvent('auxclick', { bubbles: true, button: 1 }),
  );
  fireEvent(
    screen.getByRole('tab', { name: 'Library' }).parentElement!,
    new MouseEvent('auxclick', { bubbles: true, button: 1 }),
  );
  expect(close).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledWith('b');
});

it('drags a tab past its neighbours and reports the new order without selecting it', () => {
  // Each tab is 100px wide, laid out left to right.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const index = [...(this.parentElement?.children ?? [])].indexOf(this);
    return { left: index * 100, width: 100, top: 0, height: 30 } as DOMRect;
  });
  const reorder = vi.fn();
  const select = vi.fn();
  render(
    <DocumentTabs
      tabs={tabs}
      activeId="a"
      panelId="p"
      onSelect={select}
      onClose={() => {}}
      onReorder={reorder}
    />,
  );
  const card = screen.getByRole('tab', { name: 'A' }).parentElement!;
  card.setPointerCapture = () => {};
  card.hasPointerCapture = () => false;
  fireEvent.pointerDown(card, { button: 0, clientX: 150, pointerId: 1 });
  fireEvent.pointerMove(card, { clientX: 360, pointerId: 1 });
  fireEvent.pointerUp(card, { clientX: 360, pointerId: 1 });
  fireEvent.click(screen.getByRole('tab', { name: 'A' }));
  expect(reorder).toHaveBeenCalledWith(['library', 'b', 'c', 'a']);
  expect(select).not.toHaveBeenCalled();
});

it('does not scroll back to the active tab when closing an inactive tab and locks width until pointer leaves', () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    width: 140,
    top: 0,
    height: 30,
  } as DOMRect);
  let current = tabs;
  const { rerender, container } = render(
    <DocumentTabs
      tabs={current}
      activeId="a"
      panelId="p"
      onSelect={() => {}}
      onClose={(id) => {
        current = current.filter((item) => item.id !== id);
      }}
    />,
  );
  // Initial mount scrolls activeId into view once.
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  scrollIntoView.mockClear();

  // Close inactive tab C: width locks at 140px and active tab A is NOT scrolled back into view.
  fireEvent.click(screen.getByRole('button', { name: '关闭 C' }));
  rerender(
    <DocumentTabs tabs={current} activeId="a" panelId="p" onSelect={() => {}} onClose={() => {}} />,
  );
  expect(scrollIntoView).not.toHaveBeenCalled();
  expect(container.querySelector('.document-tabs')?.getAttribute('data-width-locked')).toBe('true');
  const tabBCard = screen.getByRole('tab', { name: 'B' }).parentElement as HTMLElement;
  expect(tabBCard.style.width).toBe('140px');
  // Pinned tab never gets locked width.
  const pinnedCard = screen.getByRole('tab', { name: 'Library' }).parentElement as HTMLElement;
  expect(pinnedCard.style.width).toBe('');

  // Leaving the tab strip releases the width lock.
  fireEvent.pointerLeave(container.querySelector('.document-tabs')!);
  expect(container.querySelector('.document-tabs')?.getAttribute('data-width-locked')).toBeNull();
  expect(tabBCard.style.width).toBe('');
});
