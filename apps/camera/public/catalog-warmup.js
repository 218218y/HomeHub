// One request that reads the list of recordings of a camera ahead of time, beside its live picture. The camera page and
// the home page decide when to ask.
import { readJson } from './bounded-json.js';

/** How long after its first picture a live camera is asked for its list. */
export const settledMs = 1500;
const failedMs = 30000;

/**
 * @typedef {{updated: boolean, busy: boolean, retryMs: number}} Warmup
 * `updated`: the service has a list that is new to the page. `busy`: the camera wants no other connection meanwhile.
 * `retryMs`: when to ask again.
 */

/**
 * @param {string} mount @param {string} id @param {AbortSignal} signal @param {typeof fetch} [request]
 * @returns {Promise<Warmup>}
 */
export async function warmCatalog(mount, id, signal, request = fetch) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(58000)]);
  try {
    const response = await request(mount + '/api/devices/' + id + '/catalog-warmup', {
      method: 'POST',
      headers: { 'X-Camera-Action': 'catalog-warmup' },
      signal: deadline,
    });
    const { status, retryInMs, reason } =
      /** @type {{status?: string, retryInMs?: number, reason?: string}} */
      (await readJson(response, deadline, 64 * 1024));
    if (
      response.ok &&
      ['refreshed', 'fresh', 'deferred'].includes(status ?? '') &&
      retryInMs !== undefined &&
      Number.isFinite(retryInMs)
    )
      return {
        updated: status !== 'deferred',
        busy: status === 'deferred' && reason === 'connectionCooldown',
        retryMs: Math.min(300000, Math.max(1000, retryInMs)),
      };
  } catch {
    /* The list that was saved stays, and so does the button that reads the card. */
  }
  return { updated: false, busy: false, retryMs: failedMs };
}
