import { createStore } from 'zustand/vanilla';

/** Which model asked for the upgrade card, if any; null while it is closed. */
export const upgradeStore = createStore<{ open: boolean; model: string }>(() => ({
  open: false,
  model: '',
}));

/** Opens the upgrade card, from the model list or a "plan does not include" notice. */
export function openUpgrade(model = '') {
  upgradeStore.setState({ open: true, model });
}
