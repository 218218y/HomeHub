// @ts-check
// The head loads this classic script before application code (including on a cold navigation).
(() => {
  /**
   * @typedef {import('./react/presentation.ts').ThemePreference} Preference
   * @typedef {{mode: Preference, revision: string | null}} Choice The revision of the global choice that it follows.
   */
  const root = document.documentElement;
  const app = root.dataset.presentation;
  const hub = app === 'hub' || app === 'portal';
  const climate = app === 'climate';
  const dreame = app === 'dreame';
  /** @type {Record<string, string>} */
  const keys = {
    hub: 'camera-hub.theme',
    portal: 'homehub.portal-theme',
    camera: 'camera-hub.theme',
    lighting: 'homehub.theme',
    switcher: 'switcher-theme',
    aircare: 'aircare-theme',
    climate: 'climate.display-theme',
    dreame: 'dreame.theme',
  };
  const key = keys[app ?? ''] ?? '';
  if (!key) return;
  // Every application opens light until the person chooses otherwise (globally on Home or per app).
  const fallback = 'light';
  /** @type {(value: unknown) => value is Preference} */
  const valid = value => value === 'light' || value === 'dark' || (value === 'system' && (climate || app === 'portal'));
  const media = matchMedia('(prefers-color-scheme: dark)');
  /** @type {HTMLMetaElement | null} */
  const meta = document.querySelector('meta[name="theme-color"]');
  const port = location.port || (location.protocol === 'https:' ? '443' : '80');
  const prefix = 'homehub_palette_v1_';
  const cookieName = prefix + port;
  const overrideKey = key + '.override.v1';
  let legacyHandoff = app === 'camera' ? /^#homehub-theme=(light|dark)$/.exec(location.hash) : null;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Preference} */
  let preference = fallback;
  /** @type {'light' | 'dark' | undefined} */
  let resolved;
  let language = 'he';
  /** @type {Choice | undefined} */
  let globalChoice;
  /** @type {Choice | undefined} */
  let localChoice;
  /** @type {Choice | undefined} */
  let volatileChoice;
  /** @type {Choice | undefined} */
  let volatileGlobal;
  let explicitChoice = false;
  /** @type {string | undefined} */
  let volatileLanguage;
  /** @type {Preference | undefined} */
  let cachedFallback;

  /** @param {string} key */
  function get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  /** @param {string} key @param {string} value */
  function put(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
  /** @returns {Choice | undefined} */
  function readGlobal() {
    // Cookies are shared by ports on the same host; localStorage is not. This is only
    // a non-sensitive presentation preference, scoped to the actual installation's
    // configured ports (including DEV offsets). A single cookie is the atomic broadcast.
    try {
      for (const item of document.cookie.split(';')) {
        const match = /^homehub_palette_v1_(\d+)=(light|dark)\.([a-f0-9]{32})\.([0-9-]+)$/.exec(item.trim());
        if (!match) continue;
        const [, owner, mode, revision = '', ports = ''] = match;
        if (hub ? owner === port : ports.split('-').includes(port))
          return { mode: mode === 'dark' ? 'dark' : 'light', revision };
      }
    } catch {
      /* Storage restrictions must not stop the UI. */
    }
    return undefined;
  }
  /** @returns {Choice | undefined} */
  function readLocal() {
    try {
      const choice = JSON.parse(get(overrideKey) ?? 'null');
      if (choice && valid(choice.mode) && (choice.revision === null || /^[a-f0-9]{32}$/.test(choice.revision)))
        return choice;
    } catch {
      /* Ignore invalid historical preferences. */
    }
    return undefined;
  }
  /** @param {Preference} value */
  function apply(value, nextLanguage = language) {
    const next = valid(value) ? value : fallback;
    const mode = next === 'system' ? (media.matches ? 'dark' : 'light') : next;
    const changed = preference !== next || resolved !== mode || language !== nextLanguage;
    preference = next;
    resolved = mode;
    language = nextLanguage;
    if (dreame) {
      root.lang = language;
      root.dir = language === 'en' ? 'ltr' : 'rtl';
    }
    if (!changed && root.dataset.theme === mode) return;
    root.dataset.theme = mode;
    const color = getComputedStyle(root).getPropertyValue('--page').trim();
    if (meta && color) meta.content = color;
    if (changed) listeners.forEach(listener => listener());
  }
  /** @returns {Preference} */
  function effective() {
    const revision = globalChoice?.revision ?? null;
    if (!hub && localChoice && localChoice.revision === revision) return localChoice.mode;
    if (globalChoice) return globalChoice.mode;
    const stored = get(key);
    return valid(stored) ? stored : (cachedFallback ?? (legacyHandoff?.[1] === 'dark' ? 'dark' : fallback));
  }
  function restore() {
    globalChoice = volatileGlobal ?? readGlobal();
    localChoice = volatileChoice ?? readLocal();
    apply(effective(), dreame ? (volatileLanguage ?? (get('dreame.lang') === 'en' ? 'en' : 'he')) : language);
  }
  /** @param {'light' | 'dark'} mode */
  function broadcast(mode) {
    // A new revision invalidates every previous app override, even if an app
    // was closed at the time. No requests to hardware or app APIs are needed.
    const revision = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(
      '',
    );
    const ports = [...new Set([port, ...(root.dataset.themePorts || '').split(',').filter(p => /^\d{1,5}$/.test(p))])];
    try {
      document.cookie = `${cookieName}=${mode}.${revision}.${ports.join('-')}; Path=/; Max-Age=34560000; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`;
    } catch {
      /* Keep the current page functional with cookies disabled. */
    }
    const saved = readGlobal();
    volatileGlobal = saved?.revision === revision ? undefined : { mode, revision };
    globalChoice = volatileGlobal ?? saved;
  }
  restore();
  if (legacyHandoff) {
    cachedFallback = legacyHandoff[1] === 'dark' ? 'dark' : 'light';
    history.replaceState(history.state, '', location.pathname + location.search);
    legacyHandoff = null;
  }
  window.homeHubPresentation = {
    get preference() {
      return preference;
    },
    get resolvedTheme() {
      return resolved ?? fallback;
    },
    get explicitChoice() {
      return explicitChoice || Boolean(globalChoice || localChoice);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(value) {
      if (dreame && (value === 'en' || value === 'he')) {
        volatileLanguage = put('dreame.lang', value) ? undefined : value;
        apply(preference, value);
        return;
      }
      if (!valid(value)) return;
      explicitChoice = true;
      if (hub) {
        broadcast(value === 'system' ? (media.matches ? 'dark' : 'light') : value);
        put(key, value);
      } else {
        // Read the latest broadcast before recording an independent choice.
        globalChoice = volatileGlobal ?? readGlobal();
        localChoice = { mode: value, revision: globalChoice?.revision ?? null };
        volatileChoice = put(overrideKey, JSON.stringify(localChoice)) ? undefined : localChoice;
        put(key, value); // Preserve the existing app preference for older versions.
      }
      apply(value);
    },
    cache(value) {
      // Climate's existing server preference is a migration/default source only;
      // a delayed overview must never replace a browser's explicit choice. Its
      // stored 'system' is the historical default, saved along with unrelated
      // display changes, so it is not a choice and leaves the light default.
      if (!climate || !valid(value) || value === 'system') return;
      const current = readGlobal();
      if (current?.revision !== globalChoice?.revision) restore();
      if (globalChoice || localChoice || explicitChoice) return;
      cachedFallback = value;
      put(key, value);
      apply(value);
    },
    restore,
  };
  media.addEventListener('change', () => {
    if (preference === 'system') apply(preference);
  });
  addEventListener('storage', event => {
    if (event.key === key || event.key === overrideKey || event.key === 'dreame.lang' || event.key === null) restore();
  });
  addEventListener('pageshow', event => {
    if (event.persisted) restore();
  });
  addEventListener('focus', restore);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) restore();
  });
  // CookieStore is not supported by all installed browser versions. A lightweight
  // periodic check is the fallback and also covers cross-port notifications.
  window.cookieStore?.addEventListener('change', event => {
    if (
      [...event.changed, ...event.deleted].some(cookie => cookie.name?.startsWith(prefix)) &&
      !volatileGlobal &&
      readGlobal()?.revision !== globalChoice?.revision
    )
      restore();
  });
  setInterval(() => {
    if (!volatileGlobal && readGlobal()?.revision !== globalChoice?.revision) restore();
  }, 1000);
})();
