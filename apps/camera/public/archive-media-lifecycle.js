import { cameraErrors, checked } from './camera-http.js';

/**
 * One browser-side archive view. Pending and established leases share the same
 * identity; closing it invalidates pending work before aborting the transport.
 * The physical lease is still managed by the server, not by this client.
 * @param {string} mount
 * @param {{fetcher?: typeof fetch, timeoutMs?: number, owner?: string}} [options]
 */
export function recordingConnection(mount, { fetcher = fetch, timeoutMs = 25000, owner = crypto.randomUUID() } = {}) {
  /** @type {{id: string, controller: AbortController, ready: Promise<string>} | undefined} */
  let connection;
  function close() {
    const previous = connection;
    connection = undefined;
    previous?.controller.abort();
  }
  return {
    close,
    /** @param {string} id @param {boolean} [replace] */
    open(id, replace = false) {
      if (connection?.id === id && !replace) return connection.ready;
      close();
      const controller = new AbortController();
      const { signal } = controller;
      const path = mount + '/api/devices/' + encodeURIComponent(id) + '/session?view=' + encodeURIComponent(owner) + '&mode=archive';
      const timer = setTimeout(() => controller.abort(new DOMException('Archive connection timed out', 'TimeoutError')), timeoutMs);
      const current = { id, controller, ready: Promise.resolve().then(async () => {
        /** @type {ReadableStream<Uint8Array> | null | undefined} */
        let body;
        try {
          signal.throwIfAborted();
          const response = await checked(fetcher(path, { signal }));
          body = response.body;
          signal.throwIfAborted();
          if (!body) throw new Error(cameraErrors.clipIncomplete);
          const drained = body.pipeTo(new WritableStream(), { signal });
          void drained.catch(() => {}).finally(() => {
            if (connection === current) close();
          });
          return owner;
        } catch (error) {
          if (body && !body.locked) void body.cancel().catch(() => {});
          if (connection === current) close();
          throw error;
        } finally {
          clearTimeout(timer);
        }
      }) };
      connection = current;
      return current.ready;
    },
  };
}

/** Wait for one media event with a single cleanup path, including sync errors.
 * @param {EventTarget} target
 * @param {string | string[]} event
 * @param {AbortSignal} signal
 * @param {() => void} [action]
 * @returns {Promise<void>}
 */
export function waitForMedia(target, event, signal, action) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    /** @param {boolean} succeeded @param {unknown} [error] */
    function finish(succeeded, error) {
      if (listeners.signal.aborted) return;
      listeners.abort();
      if (succeeded) resolve(undefined);
      else reject(error);
    }
    if (signal.aborted) return finish(false, signal.reason);
    for (const name of Array.isArray(event) ? event : [event]) {
      target.addEventListener(name, () => finish(true), options);
    }
    for (const name of ['error', 'abort']) {
      target.addEventListener(name, () => finish(false, new Error(cameraErrors.clipIncomplete)), options);
    }
    signal.addEventListener('abort', () => finish(false, signal.reason), options);
    try { action?.(); }
    catch (error) { finish(false, error); }
  }).then(() => signal.throwIfAborted());
}
