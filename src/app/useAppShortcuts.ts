import type { WorkspaceId } from '../domain/context';
import { bindingFor, eventToShortcut, isEditableTarget } from '../platform/shortcuts';
import { emit } from '../platform/events';
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ShortcutSettings } from '../domain/shortcuts';
import type { Location } from './session';

/**
 * The window's own shortcuts: Ctrl+\ for the sidebar, ? for the shortcut list, and the app.*
 * commands as bound in Settings → Shortcuts. Editors and open dialogs keep their keys.
 */
export function useAppShortcuts({
  shortcuts,
  workspace,
  activeLocation,
  setSidebarOpen,
  setDialog,
  toggleTool,
  navigate,
  openTool,
  patchLocation,
}: {
  shortcuts: ShortcutSettings | undefined;
  workspace: WorkspaceId;
  activeLocation: RefObject<{ projectId?: string; workspace: WorkspaceId }>;
  setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setDialog: (dialog: { kind: 'shortcuts' | 'search' }) => void;
  toggleTool: (tool: 'assistant' | 'notes') => void;
  navigate: (workspace: WorkspaceId) => void;
  openTool: (tool: 'assistant' | 'notes') => void;
  patchLocation: (patch: Partial<Location>) => void;
}) {
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if ((event.ctrlKey || event.metaKey) && event.key === '\\' && !event.shiftKey) {
        event.preventDefault();
        setSidebarOpen((open) => !open);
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
        setDialog({ kind: 'shortcuts' });
        return;
      }
      const shortcut = eventToShortcut(event);
      if (!shortcut) return;
      const settings = shortcuts;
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
        if (!document.querySelector('dialog[open]')) setDialog({ kind: 'search' });
      } else if (command === 'app.openAssistant') {
        // The assistant lives inside projects only.
        if (activeLocation.current.projectId) toggleTool('assistant');
      } else if (command === 'app.openNotes') navigate('notes');
      else if (command === 'app.openLiterature') navigate('literature');
      else if (command === 'app.openExperiments') navigate('experiments');
      else if (command === 'app.openCode') {
        patchLocation({ workspace: 'experiments', view: 'files' });
      } else if (command === 'app.newConversation') {
        openTool('assistant');
        emit('capsio-new-conversation');
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [shortcuts, navigate, openTool, patchLocation, workspace]);
}
