// @ts-check
// The gateway marks the page with the account's role when it serves it. This notices
// when that permission is taken away while the page stays open. It never grants
// anything back: that takes a fresh page. The gateway refuses every write from a
// view-only account whatever the page shows.

/**
 * @param {() => void} onLost
 * @param {{ fetch?: typeof fetch, document?: Document, window?: Window, interval?: number }} [environment]
 */
export function watchControl(onLost, environment = {}) {
  const request = environment.fetch ?? globalThis.fetch.bind(globalThis);
  const page = environment.document ?? globalThis.document;
  const view = environment.window ?? globalThis.window;
  let done = false;

  async function check() {
    if (done || page.visibilityState !== 'visible') return;
    try {
      const response = await request('/api/v1/status', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      /** @type {unknown} */
      const value = await response.json();
      if (done || typeof value !== 'object' || value === null) return;
      const ended = response.status === 401 && 'error' in value && typeof value.error === 'string';
      if (ended || (response.ok && 'role' in value && value.role === 'view')) {
        stop();
        onLost();
      }
    } catch { /* A read that fails says nothing about the account. */ }
  }

  const listener = () => { void check(); };
  const timer = setInterval(listener, environment.interval ?? 60_000);
  page.addEventListener('visibilitychange', listener);
  view.addEventListener('pageshow', listener);
  function stop() {
    done = true;
    clearInterval(timer);
    page.removeEventListener('visibilitychange', listener);
    view.removeEventListener('pageshow', listener);
  }
  return { check, stop };
}
