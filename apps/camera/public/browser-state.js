import { home } from './runtime.js';
import { layoutKey, themeKey, validLayout } from './layout-preference.js';

/** @param {unknown} value */
const validTheme = value => value === 'light' || value === 'dark';

/** @type {Map<string, (value: unknown) => boolean>} */
const validators = new Map([
  [layoutKey, validLayout],
  [themeKey, validTheme],
]);
const marker = 'camera-hub.homehub-migration';
let hasLayout = false;
try {
  hasLayout = validLayout(localStorage.getItem(layoutKey));
} catch {
  /* Use the session defaults. */
}

async function migrate() {
  try {
    const savedTheme = localStorage.getItem(themeKey);
    const savedLayout = localStorage.getItem(layoutKey);
    if (
      home === location.origin ||
      (hasLayout && validTheme(savedTheme)) ||
      (localStorage.getItem(marker) === home &&
        (savedLayout === null || hasLayout) &&
        (savedTheme === null || validTheme(savedTheme)))
    )
      return;
  } catch {
    return;
  }
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.referrerPolicy = 'origin';
  frame.title = 'העברת העדפות מצלמות';
  frame.src = home + '/camera-browser-state';
  await new Promise((/** @type {(value?: undefined) => void} */ resolve) => {
    function finish() {
      clearTimeout(timeout);
      removeEventListener('message', receive);
      frame.remove();
      resolve();
    }
    /** @param {MessageEvent} event */
    function receive(event) {
      if (
        event.source !== frame.contentWindow ||
        event.origin !== home ||
        event.data?.type !== 'homehub-camera-preferences'
      )
        return;
      try {
        let complete = event.data.available !== false;
        for (const [key, valid] of validators) {
          const local = localStorage.getItem(key);
          if (valid(local) || (key === themeKey && window.homeHubPresentation?.explicitChoice)) continue;
          const incoming = event.data.values?.[key];
          if (typeof incoming !== 'string' || !valid(incoming)) {
            if (incoming !== undefined || local !== null) complete = false;
            continue;
          }
          const backup = key + '.before-homehub-migration';
          if (local !== null && localStorage.getItem(backup) === null) localStorage.setItem(backup, local);
          // The head already chose this document's palette. Keep the imported theme for the next visit.
          localStorage.setItem(key, incoming);
        }
        if (complete) localStorage.setItem(marker, home);
      } catch {
        /* Browser storage may be blocked. */
      }
      finish();
    }
    const timeout = setTimeout(finish, 1000);
    frame.addEventListener('load', () => frame.contentWindow?.postMessage('homehub-camera-preferences', home));
    addEventListener('message', receive);
    document.body.append(frame);
  });
}

export const browserState = window.parent === window ? migrate() : Promise.resolve();
export const layoutState = hasLayout ? undefined : browserState;
