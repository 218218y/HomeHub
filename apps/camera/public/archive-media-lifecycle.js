import { cameraErrors, cameraFailure, checked } from './camera-http.js';

/** Hold a camera over a WebSocket. A browser allows six HTTP connections to one
 * site, and each playing recording already needs one of them.
 * Resolves once the camera is ready, with a promise for the end of the hold.
 * @param {string} mount @param {string} id @param {string} owner @param {AbortSignal} signal
 * @returns {Promise<{ended: Promise<void>}>} */
function socketLease(mount, id, owner, signal) {
  return new Promise((resolve, reject) => {
    const address = new URL(mount + '/stream', location.href);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    address.search = new URLSearchParams({ id, mode: 'archive', view: owner }).toString();
    const socket = new WebSocket(address);
    /** @type {() => void} */
    let finish = () => {};
    /** @type {Promise<void>} */
    const ended = new Promise(done => {
      finish = done;
    });
    /** @type {unknown} */
    let failure;
    // Closing waits for the other side, which may be what stopped answering.
    const cancel = () => {
      socket.close();
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    socket.addEventListener('message', ({ data }) => {
      /** @type {unknown} */
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      if (message.type === 'ready') resolve({ ended });
      else if (message.type === 'error' && 'value' in message) failure = message.value;
    });
    socket.addEventListener('close', () => {
      signal.removeEventListener('abort', cancel);
      reject(signal.aborted ? signal.reason : cameraFailure(failure));
      finish();
    });
  });
}

/** The same hold for a page whose requests must pass through its own fetcher.
 * @param {typeof fetch} fetcher @param {string} mount @param {string} id @param {string} owner @param {AbortSignal} signal
 * @returns {Promise<{ended: Promise<void>}>} */
async function requestLease(fetcher, mount, id, owner, signal) {
  const path =
    mount + '/api/devices/' + encodeURIComponent(id) + '/session?view=' + encodeURIComponent(owner) + '&mode=archive';
  const { body } = await checked(fetcher(path, { signal }));
  if (signal.aborted) {
    void body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  if (!body) throw new Error(cameraErrors.clipIncomplete);
  return { ended: body.pipeTo(new WritableStream(), { signal }).catch(() => {}) };
}

/**
 * One browser-side archive view. Pending and established leases share the same
 * identity; closing it invalidates pending work before aborting the transport.
 * The physical lease is still managed by the server, not by this client.
 * @param {string} mount
 * @param {{fetcher?: typeof fetch, timeoutMs?: number, owner?: string}} [options]
 */
export function recordingConnection(mount, { fetcher, timeoutMs = 25000, owner = crypto.randomUUID() } = {}) {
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
      const timer = setTimeout(
        () => controller.abort(new DOMException('Archive connection timed out', 'TimeoutError')),
        timeoutMs,
      );
      const current = {
        id,
        controller,
        ready: Promise.resolve().then(async () => {
          try {
            signal.throwIfAborted();
            const { ended } = await (fetcher
              ? requestLease(fetcher, mount, id, owner, signal)
              : socketLease(mount, id, owner, signal));
            signal.throwIfAborted();
            void ended.then(() => {
              if (connection === current) close();
            });
            return owner;
          } catch (error) {
            if (connection === current) close();
            throw error;
          } finally {
            clearTimeout(timer);
          }
        }),
      };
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
    try {
      action?.();
    } catch (error) {
      finish(false, error);
    }
  }).then(() => signal.throwIfAborted());
}
