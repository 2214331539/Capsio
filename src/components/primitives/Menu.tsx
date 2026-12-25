import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { reportError } from '../../platform/error-reports';
import './primitives.css';

export type MenuAnchor = {
  x: number;
  /** Top edge by default; bottom edge when placement is top. */
  y: number;
  placement?: 'top' | 'bottom';
  trigger?: HTMLElement | null;
};

/** Shared pointer/keyboard menu. Exit retention is visual only; actions run immediately. */
export function Menu({
  anchor,
  label,
  className,
  children,
  onClose,
  nested = false,
}: {
  anchor: MenuAnchor | null;
  label: string;
  className?: string;
  children: ReactNode;
  onClose(): void;
  /** Opened from inside another menu (a right-click on one of its items): using it keeps that menu open. */
  nested?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [present, setPresent] = useState(!!anchor);
  const lastAnchor = useRef(anchor);
  const content = useRef(children);
  if (anchor) content.current = children;
  const close = useRef(onClose);
  // The item being pressed: a press that never becomes a click is reported, to find out why.
  const pressed = useRef<{ label: string; at: number } | null>(null);
  close.current = onClose;
  if (anchor) lastAnchor.current = anchor;

  const open = !!anchor;
  const anchorX = anchor?.x ?? 0;
  const anchorY = anchor?.y ?? 0;
  const anchorPlacement = anchor?.placement ?? 'bottom';
  const anchorTrigger = anchor?.trigger ?? null;

  useLayoutEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    if (!ref.current || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setPresent(false);
      return;
    }
    const duration =
      parseFloat(getComputedStyle(ref.current).getPropertyValue('--sf-motion-exit')) || 0;
    const timer = window.setTimeout(() => setPresent(false), duration);
    return () => clearTimeout(timer);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !present || !ref.current) return;
    const menu = ref.current;
    const position = () => {
      // Constrain upward menus before measuring so long lists stay above the trigger.
      menu.style.maxHeight =
        anchorPlacement === 'top' ? `${Math.max(0, Math.min(360, anchorY - 8))}px` : '';
      // offset sizes are not affected by the entry transform.
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      const left = Math.max(8, Math.min(anchorX, innerWidth - width - 8));
      const wanted = anchorPlacement === 'top' ? anchorY - height : anchorY;
      const top = Math.max(8, Math.min(wanted, innerHeight - height - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
      // Grow out of the point it was opened from.
      const originX = Math.max(0, Math.min(width, anchorX - left));
      const originY = Math.max(0, Math.min(height, anchorY - top));
      menu.style.transformOrigin = `${originX}px ${originY}px`;
    };
    position();
    (
      menu.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ??
      menu.querySelector<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)') ??
      menu.querySelector<HTMLButtonElement>('button:not([tabindex="-1"]):not(:disabled)')
    )?.focus({ preventScroll: true });
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [open, anchorX, anchorY, anchorPlacement, present]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (ref.current?.contains(target) || target?.closest?.('[data-nested-menu]')) return;
      close.current();
    };
    const dismissed = (reason: string) => () => {
      const item = pressed.current;
      if (item && Date.now() - item.at < 1000)
        reportError(
          new Error('Menu closed by window ' + reason + ' while "' + item.label + '" was pressed'),
          'menu',
        );
      close.current();
    };
    // Another program can take focus for a moment when the mouse goes down (a selection
    // translator, a screenshot tool); closing then made the menu inert and swallowed the
    // click. The menu closes only once the window has really lost focus, never mid-press.
    let blurTimer = 0;
    const blur = () => {
      const item = pressed.current;
      if (item && Date.now() - item.at < 1000)
        reportError(new Error('Window lost focus while "' + item.label + '" was pressed'), 'menu');
      window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        if (!document.hasFocus() && !pressed.current) close.current();
      }, 300);
    };
    const focus = () => window.clearTimeout(blurTimer);
    // Resolve the underlying element that opened the menu. Because useEffect runs after
    // useLayoutEffect has already positioned ref.current at (anchorX, anchorY), skip
    // elements inside the menu itself when inspecting the hit stack.
    let anchorElement: Element | null = anchorTrigger;
    if (!anchorElement && typeof document.elementsFromPoint === 'function') {
      anchorElement =
        document.elementsFromPoint(anchorX, anchorY).find((el) => !ref.current?.contains(el)) ??
        null;
    }
    if (!anchorElement && typeof document.elementFromPoint === 'function') {
      const hit = document.elementFromPoint(anchorX, anchorY);
      if (hit && !ref.current?.contains(hit)) anchorElement = hit;
    }
    const resize = dismissed('resize');
    const scroll = (event: Event) => {
      const target = event.target;
      if (!target) return;
      if (target instanceof Node && ref.current?.contains(target)) return;
      // Programmatic auto-scroll (such as the Agent transcript following streaming output)
      // must never dismiss an open context menu.
      if (target instanceof HTMLElement && target.dataset.autoScrolling === 'true') return;
      if (
        target === window ||
        target === document ||
        target === document.documentElement ||
        target === document.body
      ) {
        close.current();
        return;
      }
      // Only dismiss when the scrolling container actually holds the menu's trigger/anchor.
      // Scrolling in an unrelated sibling pane (e.g. right-side Agent streaming) leaves
      // menus opened in other panes intact.
      if (anchorElement && target instanceof Node) {
        if (target.contains(anchorElement)) close.current();
        return;
      }
      close.current();
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    window.addEventListener('resize', resize);
    window.addEventListener('scroll', scroll, true);
    return () => {
      window.clearTimeout(blurTimer);
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
      window.removeEventListener('resize', resize);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [open, anchorX, anchorY, anchorTrigger]);

  if (!present) return null;
  const restore = () => {
    const trigger = lastAnchor.current?.trigger;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  };
  return createPortal(
    <div
      ref={ref}
      className={className ? `sf-menu sf-popover ${className}` : 'sf-menu sf-popover'}
      role="menu"
      aria-label={label}
      data-state={anchor ? 'open' : 'closed'}
      data-placement={lastAnchor.current?.placement ?? 'bottom'}
      aria-hidden={!anchor || undefined}
      inert={!anchor}
      data-native-overlay={anchor ? 'true' : undefined}
      data-nested-menu={nested || undefined}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        const item = (event.target as HTMLElement).closest<HTMLButtonElement>(
          'button[role^="menuitem"]',
        );
        if (!item) return;
        const press = { label: (item.textContent ?? '').trim().slice(0, 40), at: Date.now() };
        pressed.current = press;
        window.setTimeout(() => {
          if (pressed.current !== press) return;
          pressed.current = null;
          reportError(new Error(`Menu item "${press.label}" was pressed but did not run`), 'menu');
        }, 1500);
      }}
      onClickCapture={() => {
        pressed.current = null;
      }}
      // Closing after the item's own handler: React applies the capture phase's updates
      // before a click bubbles, and with reduced motion the menu then leaves at once, so
      // closing first meant the item's action never ran.
      onClick={(event) => {
        const item = (event.target as HTMLElement).closest<HTMLButtonElement>(
          'button[role^="menuitem"]',
        );
        if (!item || item.disabled || item.dataset.keepMenuOpen === 'true') return;
        // Focus goes back to the trigger unless the item moved it on, to a dialog it opened.
        const active = document.activeElement;
        if (!active || active === document.body || ref.current?.contains(active)) restore();
        close.current();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          restore();
          close.current();
          return;
        }
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') {
          if (event.key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            restore();
            close.current();
          }
          return;
        }
        if (event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          restore();
          close.current();
          return;
        }
        const menuItems = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
            'button[role^="menuitem"]:not(:disabled)',
          ),
        ];
        const items = menuItems.length
          ? menuItems
          : [
              ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                'button:not([tabindex="-1"]):not(:disabled)',
              ),
            ];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const target =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : event.key === 'ArrowDown'
                ? (index + 1) % items.length
                : event.key === 'ArrowUp'
                  ? (index + items.length - 1) % items.length
                  : -1;
        if (target >= 0) {
          event.preventDefault();
          items[target]?.focus();
        }
      }}
    >
      {content.current}
    </div>,
    lastAnchor.current?.trigger?.closest('dialog[open]') || document.body,
  );
}

export function menuAnchor(
  event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>,
): MenuAnchor {
  const rect = event.currentTarget.getBoundingClientRect();
  const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0);
  return {
    x: pointer ? event.clientX : rect.left,
    y: pointer ? event.clientY : rect.bottom + 4,
    trigger: event.currentTarget,
  };
}
