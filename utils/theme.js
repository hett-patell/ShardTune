import { get, set } from './storage.js';

const themes = new Set([
  'default', 'editorial-light', 'editorial-dark', 'terminal',
  'signal-deck', 'record-sleeve', 'night-drive',
]);

export function initTheme() {
  const root = document.documentElement;
  const buttons = document.querySelectorAll('[data-theme-value]');
  let changedDuringStartup = false;

  function apply(value) {
    const theme = themes.has(value) ? value : 'default';
    root.dataset.theme = theme;
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button.dataset.themeValue === theme));
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.theme) return;
    // A storage event is newer than the startup snapshot still in flight.
    changedDuringStartup = true;
    apply(changes.theme.newValue);
  });
  get('theme').then(value => {
    if (!changedDuringStartup) apply(value);
  });

  for (const button of buttons) {
    button.addEventListener('click', () => set('theme', button.dataset.themeValue));
  }
}
