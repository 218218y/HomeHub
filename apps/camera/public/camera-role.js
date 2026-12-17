// @ts-check
// The gateway marks the page with the account's role when it serves it. This notices
// when that permission is taken away while the page stays open. It never grants
// anything back: that takes a fresh page. The gateway refuses every write from a
// view-only account whatever the page shows.

// The status answer is a few bytes. A body past this limit is abandoned unread and says nothing.
const statusLimit = 64 * 1024;

/**
 * @param {Response} response
 * @returns {Promise<unknown>} the parsed body, or `undefined` when it is absent, not JSON or too large
 */
async function boundedStatus(response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > statusLimit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return undefined;
  }
}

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
      const value = await boundedStatus(response);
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
