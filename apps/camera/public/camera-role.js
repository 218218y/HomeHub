// @ts-check
// The gateway marks the page with the account's role when it serves it. This notices
// when that permission is taken away while the page stays open. It never grants
// anything back: that takes a fresh page. The gateway refuses every write from a
// view-only account whatever the page shows.

import { lostRole, readJson } from './bounded-json.js';

/**
 * Whether the page offers what changes a camera. A mount is a transport, not a permission: a mounted page without a
 * role (including one from an older gateway) offers nothing. At home there is no mount.
 * @param {string} mount
 */
export const mayControl = mount =>
  !mount || document.querySelector('meta[name="homehub-gateway-role"]')?.getAttribute('content') === 'control';

/**
 * @param {() => void} onLost
 * @param {{ fetch?: typeof fetch, document?: Document, window?: Window, interval?: number }} [environment]
 */
export function watchControl(onLost, environment = {}) {
  const request = environment.fetch ?? globalThis.fetch.bind(globalThis);
  const page = environment.document ?? globalThis.document;
  const view = environment.window ?? globalThis.window;
  let done = false;
  const lifetime = new AbortController();
  let busy = false;

  async function check() {
    if (done || busy || page.visibilityState !== 'visible') return;
    busy = true;
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(4000)]);
      const response = await request('/api/v1/status', { cache: 'no-store', signal });
      const value = await readJson(response, signal, 64 * 1024, true);
      if (!done && lostRole(response.status, value)) {
        stop();
        onLost();
      }
    } catch {
      /* A read that fails says nothing about the account. */
    } finally {
      busy = false;
    }
  }

  const listener = () => {
    void check();
  };
  const timer = setInterval(listener, environment.interval ?? 60_000);
  page.addEventListener('visibilitychange', listener);
  view.addEventListener('pageshow', listener);
  function stop() {
    done = true;
    lifetime.abort();
    clearInterval(timer);
    page.removeEventListener('visibilitychange', listener);
    view.removeEventListener('pageshow', listener);
  }
  return { check, stop };
}
