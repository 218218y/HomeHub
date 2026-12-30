// Reads the list of recordings of a camera, and holds the connection that recordings are played on.
import { decodeArchiveCatalog, readArchiveJson } from './archive-contracts.js';
import { recordingConnection } from './archive-media-lifecycle.js';
import { checked } from './camera-http.js';

/** @typedef {import('./archive-controller.js').Target} Target */

/**
 * @template {Target} T
 * @param {{
 *   mount?: string, fetcher?: typeof fetch | undefined,
 *   claim?: ((group: string | undefined) => void) | undefined,
 *   liveOwner?: ((target: T) => string | undefined) | undefined,
 *   releaseLive?: ((target: T) => void) | undefined
 * }} host
 */
export function archiveRequests({ claim, liveOwner, releaseLive, mount = '', fetcher }) {
  const connection = recordingConnection(mount, fetcher ? { fetcher } : {});
  const read = fetcher ?? fetch;

  /** @param {T} target */
  function pathFor(target) {
    return mount + '/api/devices/' + target.id + '/archive';
  }

  /** @param {T} target @returns {string | undefined | Promise<string | undefined>} */
  function ownerFor(target, replace = false) {
    if (replace) releaseLive?.(target);
    return (
      (!replace && liveOwner?.(target)) || (target.features?.direct ? connection.open(target.id, replace) : undefined)
    );
  }

  /** The list of one day, without holding the camera. @param {T} target @param {URLSearchParams} params @param {AbortSignal} signal @param {number} timeout */
  async function day(target, params, signal, timeout) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const response = await checked(read(pathFor(target) + '?' + params, { signal: deadline }));
    const date = params.get('date');
    return readArchiveJson(response, deadline, value => decodeArchiveCatalog(value, date === null ? {} : { date }));
  }

  /** The list that the service keeps. @param {T} target @param {URLSearchParams} params @param {AbortSignal} signal */
  function lookupCache(target, params, signal) {
    params.set('cacheOnly', '1');
    return day(target, params, signal, 5000);
  }

  /** The list on the card, which the service reads beside a live picture. @param {T} target @param {URLSearchParams} params @param {AbortSignal} signal */
  const lookupCard = (target, params, signal) => day(target, params, signal, 30000);

  /** Holds the camera for playback without reading its list.
   * @param {T} target @param {boolean} replace */
  function hold(target, replace) {
    claim?.(target.features?.group);
    return ownerFor(target, replace);
  }

  /** The recording at one moment, on the connection that will play it.
   * @param {T} target @param {URLSearchParams} params @param {AbortSignal} signal */
  async function lookup(target, params, signal, fresh = false) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const query = { at: Number(params.get('at')) };
    /** @param {boolean} replace */
    const run = async replace => {
      deadline.throwIfAborted();
      const owner = await hold(target, replace);
      deadline.throwIfAborted();
      if (owner) params.set('view', owner);
      const response = await checked(read(pathFor(target) + '?' + params, { signal: deadline }));
      const result = await readArchiveJson(response, deadline, value => decodeArchiveCatalog(value, query));
      deadline.throwIfAborted();
      return { result, owner };
    };
    try {
      return await run(fresh);
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'sessionExpired' || !target.features?.direct) throw error;
      return run(true);
    }
  }

  function release() {
    connection.close();
    claim?.(undefined);
  }

  return { mount, pathFor, ownerFor, hold, lookupCache, lookupCard, lookup, release };
}
