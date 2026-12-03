// The head loads this as a classic script before application code.
(() => {
  const root = document.documentElement;
  const app = root.dataset.presentation;
  const key = {
    hub: 'camera-hub.theme', camera: 'camera-hub.theme', lighting: 'homehub.theme',
    switcher: 'switcher-theme', aircare: 'aircare-theme', climate: 'climate.display-theme',
    dreame: 'dreame.lang',
  }[app];
  const climate = app === 'climate';
  const dreame = app === 'dreame';
  const fallback = dreame ? 'he' : climate ? 'system' : 'dark';
  const media = matchMedia('(prefers-color-scheme: dark)');
  const meta = document.querySelector('meta[name="theme-color"]');
  const normalize = value => dreame ? (value === 'en' ? value : 'he') :
    value === 'light' || value === 'dark' ? value : fallback;
  const handoff = app === 'camera' && /^#homehub-theme=(light|dark)$/.exec(location.hash);
  const read = () => {
    const stored = localStorage.getItem(key);
    return normalize(handoff && stored !== 'light' && stored !== 'dark' ? handoff[1] : stored);
  };
  const listeners = new Set();
  let preference = fallback;
  let resolved;
  let explicitChoice = false;

  function apply(value) {
    const next = normalize(value);
    const mode = dreame ? 'light' : next === 'system' ? media.matches ? 'dark' : 'light' : next;
    const changed = preference !== next || resolved !== mode;
    preference = next;
    resolved = mode;
    if (dreame) {
      root.lang = next;
      root.dir = next === 'en' ? 'ltr' : 'rtl';
    } else {
      root.dataset.theme = mode;
    }
    const color = getComputedStyle(root).getPropertyValue('--prepaint-' + mode).trim();
    if (meta && color) meta.content = color;
    if (changed) listeners.forEach(listener => listener());
  }
  function restore() {
    try { apply(read()); } catch { /* Preserve the in-memory choice when storage is blocked. */ }
  }
  try { apply(read()); } catch { apply(fallback); }
  if (handoff) history.replaceState(history.state, '', location.pathname + location.search);
  window.homeHubPresentation = {
    get preference() { return preference; },
    get resolvedTheme() { return resolved; },
    get explicitChoice() { return explicitChoice; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set(value, persist = true) {
      if (persist) {
        explicitChoice = true;
        try { localStorage.setItem(key, normalize(value)); } catch { /* The new setting still applies in this page. */ }
      }
      apply(value);
    },
    cache(value) {
      try { localStorage.setItem(key, normalize(value)); } catch { /* The cache is optional. */ }
    },
    restore,
  };
  if (climate) media.addEventListener('change', () => apply(preference));
  addEventListener('storage', event => {
    if (!climate && (event.key === key || event.key === null)) {
      try { if (event.storageArea === localStorage) restore(); } catch { /* Storage can be blocked. */ }
    }
  });
  addEventListener('pageshow', event => { if (event.persisted && !climate) restore(); });
})();
