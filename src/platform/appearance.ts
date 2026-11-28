import { isTauri } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { relayPreferences, type Preferences } from '../i18n/preferences';
import { applyMotion } from './motion';

/** Puts the chosen theme, palette and language on the page. */
export function applyAppearance(prefs: Preferences, systemDark: boolean) {
  applyMotion(document.documentElement);
  document.documentElement.classList.toggle(
    'dark',
    prefs.theme === 'dark' || (prefs.theme === 'system' && systemDark),
  );
  document.documentElement.dataset.palette = prefs.palette;
  document.documentElement.lang = prefs.language;
}

/** On the desktop, a language or theme chosen in one window reaches the app's other windows. */
export function relayPreferencesAcrossWindows() {
  if (!isTauri()) return;
  relayPreferences({
    send: (change) => void emit('ui-preferences-changed', change).catch(() => {}),
    listen(receive) {
      let disposed = false;
      let unlisten: (() => void) | undefined;
      void listen('ui-preferences-changed', ({ payload }) => receive(payload))
        .then((stop) => {
          if (disposed) stop();
          else unlisten = stop;
        })
        .catch(() => {});
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  });
}
