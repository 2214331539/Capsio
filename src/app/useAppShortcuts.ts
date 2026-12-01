import type { WorkspaceId } from '../domain/context';
import { bindingFor, eventToShortcut, isEditableTarget } from '../platform/shortcuts';
import { emit } from '../platform/events';
import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ShortcutSettings } from '../domain/shortcuts';
import type { Location } from './session';

/**
 * The window's own shortcuts: Ctrl+\ for the sidebar, ? for the shortcut list, and the app.*
 * commands as bound in Settings → Shortcuts. Editors and open dialogs keep their keys.
 */
export function useAppShortcuts({
  shortcuts,
  activeLocation,
  setSidebarOpen,
  setDialog,
  toggleTool,
  navigate,
  openTool,
  patchLocation,
}: {
  shortcuts: ShortcutSettings | undefined;
  workspace?: WorkspaceId;
  activeLocation: RefObject<{ projectId?: string; workspace: WorkspaceId }>;
  setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setDialog: (dialog: { kind: 'shortcuts' | 'search' }) => void;
  toggleTool: (tool: 'assistant' | 'notes') => void;
  navigate: (workspace: WorkspaceId) => void;
  openTool: (tool: 'assistant' | 'notes') => void;
  patchLocation: (patch: Partial<Location>) => void;
}) {
  const latest = useRef({
    shortcuts,
    activeLocation,
    setSidebarOpen,
    setDialog,
    toggleTool,
    navigate,
    openTool,
    patchLocation,
  });
  latest.current = {
    shortcuts,
    activeLocation,
    setSidebarOpen,
    setDialog,
    toggleTool,
    navigate,
    openTool,
    patchLocation,
  };
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const current = latest.current;
      if ((event.ctrlKey || event.metaKey) && event.key === '\\' && !event.shiftKey) {
        event.preventDefault();
        current.setSidebarOpen((open) => !open);
        return;
      }
      // "?" lists every shortcut, as in Gmail, GitHub and Linear.
      if (
        event.key === '?' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !isEditableTarget(event.target) &&
        !document.querySelector('dialog[open], [role="menu"]')
      ) {
        event.preventDefault();
        current.setDialog({ kind: 'shortcuts' });
        return;
      }
      const shortcut = eventToShortcut(event);
      if (!shortcut) return;
      const settings = current.shortcuts;
      const command = [
        'app.openAssistant',
        'app.openNotes',
        'app.openLiterature',
        'app.openExperiments',
        'app.openCode',
        'app.focusSearch',
        'app.newConversation',
      ].find((value) => {
        const binding = bindingFor(settings, value as Parameters<typeof bindingFor>[1]);
        return binding?.enabled !== false && binding?.keys === shortcut;
      });
      if (!command || (isEditableTarget(event.target) && command !== 'app.focusSearch')) return;
      if (document.querySelector('dialog[open]') && command !== 'app.focusSearch') return;
      event.preventDefault();
      if (command === 'app.focusSearch') {
        if (!document.querySelector('dialog[open]')) current.setDialog({ kind: 'search' });
      } else if (command === 'app.openAssistant') {
        // The assistant lives inside projects only.
        if (current.activeLocation.current.projectId) current.toggleTool('assistant');
      } else if (command === 'app.openNotes') current.navigate('notes');
      else if (command === 'app.openLiterature') current.navigate('literature');
      else if (command === 'app.openExperiments') current.navigate('experiments');
      else if (command === 'app.openCode') {
        current.patchLocation({ workspace: 'experiments', view: 'files' });
      } else if (command === 'app.newConversation') {
        current.openTool('assistant');
        emit('capsio-new-conversation');
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, []);
}
