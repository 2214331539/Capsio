import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { WorkspaceId } from '../domain/context';
import type { CenterPage } from '../features/projects/model';
import type { WorkspaceStore } from '../stores/workspace';
import { locationDefault, type UISession } from './session';

/**
 * Back and forward walk the places the user visited: center pages (`c:<page>`) and project
 * modules (`p:<project>:<module>`). `place` is where the window is now.
 */
export function useTrail(
  store: WorkspaceStore,
  phase: string,
  place: string,
  setUI: Dispatch<SetStateAction<UISession>>,
) {
  const [trail, setTrail] = useState<{ places: string[]; index: number }>({
    places: [],
    index: -1,
  });
  const stepping = useRef(false);
  useEffect(() => {
    if (phase !== 'ready') return;
    setTrail((current) => {
      if (stepping.current) {
        stepping.current = false;
        return current;
      }
      if (current.places[current.index] === place) return current;
      const places = [...current.places.slice(0, current.index + 1), place].slice(-50);
      return { places, index: places.length - 1 };
    });
  }, [place, phase]);
  function visit(index: number) {
    const target = trail.places[index];
    if (!target || target === place) return;
    const [kind, id, module] = target.split(':');
    if (kind === 'p' && !store.getState().data?.projects.some((p) => p.id === id)) return;
    stepping.current = true;
    setTrail((current) => ({ ...current, index }));
    if (kind === 'c') setUI((s) => ({ ...s, projectId: null, page: id as CenterPage }));
    else
      setUI((s) => {
        const previous = s.locations[id] ?? locationDefault;
        const next = module as WorkspaceId;
        return {
          ...s,
          projectId: id,
          locations: {
            ...s.locations,
            [id]: { ...previous, workspace: next, view: previous.views?.[next] ?? '' },
          },
        };
      });
  }
  return { trail, visit };
}
