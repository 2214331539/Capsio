import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type { LibraryScan } from '../../platform/library';
import { filename, isBelowPath, parent, pathFromElement } from './library-paths';

export type PointerDragVisual = {
  paths: string[];
  x: number;
  y: number;
  copy: boolean;
  target: string | null;
};

const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 34;
const EDGE_SCROLL_MAX_STEP = 14;
const AUTO_EXPAND_DELAY_MS = 650;

/**
 * Pointer-based drag-to-move for literature items (tree rows and table rows).
 *
 * Native HTML5 `draggable` on Windows WebView2 enters an OLE `DoDragDrop` modal loop that
 * swallows mouse wheel events. Driving internal moves with Pointer Events keeps wheel
 * scrolling responsive while holding a paper, adds gentle edge auto-scroll and hover-to-expand
 * on collapsed folders, and leaves native HTML5 drag/drop dedicated to external OS file drops.
 */
export function useLibraryPointerDrag({
  busy,
  readOnly,
  scan,
  selectedPaths,
  collapsed,
  treeRef,
  selectedBundle,
  setSelectedPaths,
  setDropTarget,
  setDropCopy,
  onExpandFolder,
  transferMany,
}: {
  busy: boolean;
  readOnly: boolean;
  scan: LibraryScan;
  selectedPaths: Set<string>;
  collapsed: Set<string>;
  treeRef: RefObject<HTMLDivElement | null>;
  selectedBundle(path: string): string[];
  setSelectedPaths(paths: Set<string>): void;
  setDropTarget(target: string | null): void;
  setDropCopy(copy: boolean): void;
  onExpandFolder(folder: string): void;
  transferMany(paths: string[], folder: string, copy: boolean): Promise<void>;
}) {
  const [visual, setVisual] = useState<PointerDragVisual | null>(null);
  const latest = useRef({
    busy,
    readOnly,
    scan,
    selectedPaths,
    collapsed,
    selectedBundle,
    setSelectedPaths,
    setDropTarget,
    setDropCopy,
    onExpandFolder,
    transferMany,
  });
  latest.current = {
    busy,
    readOnly,
    scan,
    selectedPaths,
    collapsed,
    selectedBundle,
    setSelectedPaths,
    setDropTarget,
    setDropCopy,
    onExpandFolder,
    transferMany,
  };

  const cleanupRef = useRef<(() => void) | null>(null);
  const suppressCleanupRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      cleanupRef.current?.();
      suppressCleanupRef.current?.();
    },
    [],
  );

  const findScrollContainer = useCallback((): HTMLElement | null => {
    const treeEl = treeRef.current;
    if (!treeEl) return null;
    if (treeEl.scrollHeight > treeEl.clientHeight + 1) return treeEl;
    const dock = treeEl.closest<HTMLElement>('.sf-side-resources');
    if (dock && dock.scrollHeight > dock.clientHeight + 1) return dock;
    return treeEl;
  }, [treeRef]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const cur = latest.current;
      if (cur.busy || cur.readOnly || !cur.scan.root) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      if (!targetEl) return;
      if (targetEl.closest('input, textarea, a, .library-row-actions')) return;
      const sourcePath = pathFromElement(targetEl);
      if (!sourcePath) return;

      // Cancel any stale session before starting a fresh press.
      cleanupRef.current?.();

      const startX = event.clientX;
      const startY = event.clientY;
      let active = false;
      let paths: string[] = [];
      let copy = !!(event.ctrlKey || event.metaKey);
      let currentTarget: string | null = null;
      let lastX = startX;
      let lastY = startY;
      let rafId = 0;
      let expandFolder: string | null = null;
      let expandTimer: ReturnType<typeof setTimeout> | null = null;

      const clearExpandTimer = () => {
        if (expandTimer) {
          clearTimeout(expandTimer);
          expandTimer = null;
        }
        expandFolder = null;
      };

      const computeTargetAt = (x: number, y: number): string | null => {
        const treeEl = treeRef.current;
        if (!treeEl) return null;
        const rect = treeEl.getBoundingClientRect();
        const insideTree = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        if (!insideTree) {
          clearExpandTimer();
          return null;
        }
        const stack =
          typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(x, y) : [];
        let hoveredPath = '';
        for (const el of stack) {
          if (!treeEl.contains(el)) continue;
          const id = pathFromElement(el);
          if (id) {
            hoveredPath = id;
            break;
          }
        }
        const { scan: liveScan, collapsed: liveCollapsed } = latest.current;
        const entry = hoveredPath
          ? liveScan.entries.find((item) => item.path === hoveredPath)
          : null;
        const folder = entry ? (entry.directory ? hoveredPath : parent(hoveredPath)) : '';

        // Prevent dropping a dragged folder into itself or its own descendant.
        if (paths.some((p) => isBelowPath(folder, p))) {
          clearExpandTimer();
          return null;
        }

        // Hovering over a collapsed folder opens it automatically so nested drops feel natural.
        if (entry?.directory && liveCollapsed.has(hoveredPath)) {
          if (expandFolder !== hoveredPath) {
            clearExpandTimer();
            expandFolder = hoveredPath;
            const folderToOpen = hoveredPath;
            expandTimer = setTimeout(() => {
              latest.current.onExpandFolder(folderToOpen);
              expandTimer = null;
            }, AUTO_EXPAND_DELAY_MS);
          }
        } else {
          clearExpandTimer();
        }
        return folder;
      };

      const syncVisual = (x: number, y: number, nextCopy: boolean) => {
        currentTarget = computeTargetAt(x, y);
        latest.current.setDropTarget(currentTarget);
        latest.current.setDropCopy(nextCopy);
        setVisual({ paths, x, y, copy: nextCopy, target: currentTarget });
      };

      const stepEdgeScroll = () => {
        if (!active) return;
        const scroller = findScrollContainer();
        if (scroller) {
          const rect = scroller.getBoundingClientRect();
          const inX = lastX >= rect.left - 16 && lastX <= rect.right + 16;
          if (inX) {
            let dy = 0;
            if (lastY >= rect.top && lastY < rect.top + EDGE_SCROLL_ZONE_PX) {
              const ratio = 1 - (lastY - rect.top) / EDGE_SCROLL_ZONE_PX;
              dy = -Math.ceil(ratio * EDGE_SCROLL_MAX_STEP);
            } else if (lastY <= rect.bottom && lastY > rect.bottom - EDGE_SCROLL_ZONE_PX) {
              const ratio = 1 - (rect.bottom - lastY) / EDGE_SCROLL_ZONE_PX;
              dy = Math.ceil(ratio * EDGE_SCROLL_MAX_STEP);
            }
            if (dy !== 0) {
              const before = scroller.scrollTop;
              scroller.scrollTop += dy;
              if (scroller.scrollTop !== before) syncVisual(lastX, lastY, copy);
            }
          }
        }
        rafId = requestAnimationFrame(stepEdgeScroll);
      };

      const onWheel = (wheelEvent: WheelEvent) => {
        if (!active) return;
        const scroller = findScrollContainer();
        if (!scroller) return;
        const scale =
          wheelEvent.deltaMode === 1 ? 28 : wheelEvent.deltaMode === 2 ? scroller.clientHeight : 1;
        const dy = wheelEvent.deltaY * scale;
        const dx = wheelEvent.deltaX * scale;
        if (dy === 0 && dx === 0) return;
        wheelEvent.preventDefault();
        scroller.scrollTop += dy;
        scroller.scrollLeft += dx;
        syncVisual(lastX, lastY, copy);
      };

      const onKey = (keyEvent: KeyboardEvent) => {
        if (!active) return;
        if (keyEvent.key === 'Escape') {
          keyEvent.preventDefault();
          finish(false);
          return;
        }
        const nextCopy = !!(keyEvent.ctrlKey || keyEvent.metaKey);
        if (nextCopy !== copy) {
          copy = nextCopy;
          syncVisual(lastX, lastY, copy);
        }
      };

      const onMove = (moveEvent: PointerEvent) => {
        lastX = moveEvent.clientX;
        lastY = moveEvent.clientY;
        if (!active) {
          if (Math.hypot(lastX - startX, lastY - startY) < DRAG_THRESHOLD_PX) return;
          const live = latest.current;
          if (live.busy || live.readOnly || !live.scan.root) {
            finish(false);
            return;
          }
          active = true;
          paths = live.selectedBundle(sourcePath);
          if (!paths.length) {
            finish(false);
            return;
          }
          if (!live.selectedPaths.has(sourcePath)) live.setSelectedPaths(new Set([sourcePath]));
          copy = !!(moveEvent.ctrlKey || moveEvent.metaKey);
          document.body.classList.add('is-library-pointer-dragging');
          window.addEventListener('wheel', onWheel, { passive: false });
          window.addEventListener('keydown', onKey);
          window.addEventListener('keyup', onKey);
          window.addEventListener('blur', onCancel);
          rafId = requestAnimationFrame(stepEdgeScroll);
        }
        copy = !!(moveEvent.ctrlKey || moveEvent.metaKey);
        syncVisual(lastX, lastY, copy);
      };

      const suppressNextClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
      };

      const finish = (commit: boolean) => {
        const wasActive = active;
        const dropFolder = currentTarget;
        const dropPaths = paths;
        const dropCopy = copy;
        active = false;
        clearExpandTimer();
        if (rafId) cancelAnimationFrame(rafId);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('wheel', onWheel);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('keyup', onKey);
        window.removeEventListener('blur', onCancel);
        document.body.classList.remove('is-library-pointer-dragging');
        cleanupRef.current = null;

        if (!wasActive) return;

        latest.current.setDropTarget(null);
        latest.current.setDropCopy(false);
        setVisual(null);

        // Suppress only the single trailing click fired right after pointerup on the tree so
        // dropping does not open a row, and always clean up on unmount.
        suppressCleanupRef.current?.();
        let clearSuppress = () => {};
        const onTrailingClick = (clickEvent: MouseEvent) => {
          clearSuppress();
          if (treeRef.current?.contains(clickEvent.target as Node | null)) {
            suppressNextClick(clickEvent);
          }
        };
        const suppressTimer = setTimeout(() => clearSuppress(), 80);
        clearSuppress = () => {
          clearTimeout(suppressTimer);
          window.removeEventListener('click', onTrailingClick, true);
          if (suppressCleanupRef.current === clearSuppress) suppressCleanupRef.current = null;
        };
        suppressCleanupRef.current = clearSuppress;
        window.addEventListener('click', onTrailingClick, true);

        if (
          commit &&
          dropFolder !== null &&
          dropPaths.length &&
          (dropCopy || dropPaths.some((p) => parent(p) !== dropFolder))
        ) {
          void latest.current.transferMany(dropPaths, dropFolder, dropCopy);
        }
      };

      const onUp = (upEvent: PointerEvent) => {
        if (active) {
          lastX = upEvent.clientX;
          lastY = upEvent.clientY;
          copy = !!(upEvent.ctrlKey || upEvent.metaKey);
          currentTarget = computeTargetAt(lastX, lastY);
        }
        finish(true);
      };

      const onCancel = () => finish(false);

      cleanupRef.current = () => finish(false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [findScrollContainer, treeRef],
  );

  return {
    pointerDrag: visual,
    onPointerDown,
    dragLabel: visual
      ? visual.paths.length > 1
        ? `${visual.paths.length}`
        : filename(visual.paths[0] ?? '')
      : '',
  };
}
