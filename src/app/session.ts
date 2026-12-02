import type { WorkspaceId } from '../domain/context';
import { storageKeys } from '../domain/storage-keys';
import { readStorage } from '../platform/storage';
import { CENTER_PAGES, type CenterPage } from '../features/projects/model';

/** Where each project was left, the open panel and the widths: the window layout people
 *  come back to, saved per kind of window. */
export type Location = {
  workspace: WorkspaceId;
  view: string;
  paperId: string | null;
  browserId?: string;
  runId?: string | null;
  paths: Partial<Record<WorkspaceId, string | null>>;
  views?: Partial<Record<WorkspaceId, string>>;
};
export type UISession = {
  version: 2;
  projectId: string | null;
  space: string;
  page: CenterPage;
  locations: Record<string, Location>;
  dock: 'assistant' | 'notes';
  dockOpen: boolean;
  sidebarWidth: number;
  leftWidth: number;
  rightWidth: number;
  /** Each module keeps its own right panel width; others use `rightWidth`. */
  rightWidths?: Record<string, number>;
};
export const SIDEBAR_WIDTH = 232;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 360;
export const SIDEBAR_RAIL_WIDTH = 52;
export const SIDEBAR_COLLAPSE_THRESHOLD = 165;
const defaults: UISession = {
  version: 2,
  projectId: null,
  space: 'personal',
  page: 'mine',
  locations: {},
  dock: 'assistant',
  dockOpen: false,
  sidebarWidth: SIDEBAR_WIDTH,
  leftWidth: 240,
  rightWidth: 340,
};
export const locationDefault: Location = {
  workspace: 'literature',
  view: '',
  paperId: null,
  paths: {},
};
export const MIN_DOCK_WIDTH = 280;
export const MIN_CENTRAL_WIDTH = 320;
export function readSession(storageKey: string = storageKeys.ui): UISession {
  try {
    const value = JSON.parse(
      readStorage(storageKey) ??
        readStorage(storageKeys.ui) ??
        readStorage(storageKeys.uiBefore) ??
        'null',
    );
    if ([1, 2].includes(value?.version) && value.locations && typeof value.locations === 'object')
      return {
        ...defaults,
        ...value,
        version: 2,
        locations: Object.fromEntries(
          Object.entries(value.locations)
            .filter(([, entry]) => entry && typeof entry === 'object')
            .map(([id, entry]) => {
              const location = entry as Location;
              return [
                id,
                {
                  ...location,
                  paths: location.paths ?? {},
                  views: { ...location.views, [location.workspace]: location.view },
                },
              ];
            }),
        ),
        page: CENTER_PAGES.includes(value.page) ? value.page : 'mine',
        dock: value.dock === 'notes' ? 'notes' : 'assistant',
        dockOpen: value.dock === 'notes' && value.dockOpen === true,
        sidebarWidth: Math.max(
          SIDEBAR_MIN_WIDTH,
          Math.min(SIDEBAR_MAX_WIDTH, Number(value.sidebarWidth) || SIDEBAR_WIDTH),
        ),
        leftWidth: Math.max(180, Math.min(300, Number(value.leftWidth) || 240)),
        rightWidth: Math.max(
          MIN_DOCK_WIDTH,
          Number.isFinite(Number(value.rightWidth)) ? Number(value.rightWidth) || 340 : 340,
        ),
        rightWidths: Object.fromEntries(
          Object.entries(value.rightWidths ?? {})
            .map(([module, width]) => [module, Number(width)] as const)
            .filter(([, width]) => Number.isFinite(width) && width >= MIN_DOCK_WIDTH),
        ),
      };
  } catch {
    /* UI preferences are optional. */
  }
  return structuredClone(defaults);
}
