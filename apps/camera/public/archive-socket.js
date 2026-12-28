// Reads a recording over a WebSocket, as though by fetch. Every playing recording holds its connection for minutes,
// and a browser opens only six HTTP connections to one site. The service answers in archive-socket.mts.

/** @typedef {Uint8Array<ArrayBuffer>} Chunk */

/** After how many used bytes the service hears of it. It sends 2 MiB ahead and then waits. */
const reportEvery = 256 * 1024;

const interrupted = () => new TypeError('The recording was interrupted');

/** @param {string} mount @param {URL} url @param {RequestInit} options */
function socketAddress(mount, url, options) {
  const match = /\/api\/devices\/([a-f0-9]{24})\/archive\/(\d{1,10})$/.exec(url.pathname);
  if (!match?.[1] || !match[2]) throw new TypeError('Not the address of a recording: ' + url.pathname);
  const address = new URL(mount + '/stream', location.href);
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  address.search = new URLSearchParams([
    ['id', match[1]],
    ['mode', 'read'],
    ['start', match[2]],
    ...url.searchParams,
  ]).toString();
  const tab = new Headers(options.headers).get('X-Camera-Capture-Tab');
  if (tab) address.searchParams.set('tab', tab);
  return address;
}

/**
 * What has arrived and was not used yet. The service sends more only as the reader takes it.
 * @param {WebSocket} socket
 */
function arrivals(socket) {
  /** @type {Chunk[]} */
  const waiting = [];
  let used = 0;
  let complete = false;
  /** @type {unknown} */
  let failure;
  /** @type {(() => void) | undefined} */
  let wake;
  const settle = () => {
    wake?.();
    wake = undefined;
  };
  return {
    /** @param {Chunk} chunk */
    add(chunk) {
      waiting.push(chunk);
      settle();
    },
    end() {
      complete = true;
      settle();
    },
    /** @param {unknown} reason */
    fail(reason) {
      if (complete) return;
      failure ??= reason;
      settle();
    },
    body: () =>
      new ReadableStream(
        {
          async pull(controller) {
            while (!waiting.length && !complete && !failure)
              await new Promise(resolve => {
                wake = () => resolve(undefined);
              });
            const chunk = failure ? undefined : waiting.shift();
            if (failure) controller.error(failure);
            else if (!chunk) controller.close();
            else {
              controller.enqueue(chunk);
              used += chunk.length;
              if (used < reportEvery || socket.readyState !== WebSocket.OPEN) return;
              socket.send(String(used));
              used = 0;
            }
          },
          cancel() {
            complete = true;
            waiting.length = 0;
            settle();
            socket.close();
          },
        },
        { highWaterMark: 0 },
      ),
  };
}

/**
 * Takes the place of fetch for the recordings of the cameras under `mount`.
 * @param {string} mount
 * @returns {(url: URL, options?: RequestInit) => Promise<Response>}
 */
export function archiveSocketFetch(mount) {
  return (url, options = {}) =>
    new Promise((resolve, reject) => {
      const { signal } = options;
      signal?.throwIfAborted();
      const socket = new WebSocket(socketAddress(mount, url, options));
      socket.binaryType = 'arraybuffer';
      const received = arrivals(socket);
      /** @param {unknown} reason */
      const fail = reason => {
        received.fail(reason);
        reject(reason);
      };
      // Closing waits for the other side, which may be what stopped answering.
      const abort = () => {
        fail(signal?.reason);
        socket.close();
      };
      signal?.addEventListener('abort', abort, { once: true });
      socket.addEventListener('close', () => {
        signal?.removeEventListener('abort', abort);
        fail(interrupted());
      });
      socket.addEventListener('message', ({ data }) => {
        if (typeof data !== 'string') {
          received.add(new Uint8Array(data));
          return;
        }
        const message = /** @type {{type?: string, status?: number, headers?: Record<string, string>}} */ (
          JSON.parse(data)
        );
        if (message.type === 'answer') {
          resolve(new Response(received.body(), { status: message.status ?? 502, headers: message.headers ?? {} }));
        } else if (message.type === 'end') {
          received.end();
          socket.close();
        }
      });
    });
}
