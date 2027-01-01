export type UiPrefs = { showHeaderButton: boolean; showHomepageButton: boolean };

let prefs: UiPrefs = { showHeaderButton: true, showHomepageButton: true };
const listeners = new Set<() => void>();

export const getUiPrefs = () => prefs;
export const subscribeUiPrefs = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export function setUiPrefs(next: UiPrefs) {
  if (next.showHeaderButton === prefs.showHeaderButton && next.showHomepageButton === prefs.showHomepageButton) return;
  prefs = { ...next };
  listeners.forEach(listener => listener());
}
