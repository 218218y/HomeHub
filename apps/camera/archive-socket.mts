// A recording that a page reads over a WebSocket. Several cameras play side by side on the recordings page, and
// a browser opens only six HTTP connections to one site. The socket carries the same answer as the HTTP address:
// its status and headers in one message, and then its body. public/archive-socket.js reads it.
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { Writable } from 'node:stream';
import type { Reply } from './device-request.mts';
import { acceptSocket, leaseCheckMs, type Peer } from './live-socket.mts';

/** What may be on its way before the page says that it used some of it. A browser has no other way to slow a socket. */
export const socketWindow = 2 * 1024 * 1024;
const reading = new Set(['id', 'mode', 'start', 'tab']);
const tabId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** The HTTP address that answers what the socket asks for, or nothing when the request is malformed. */
export function archiveAddress(url: URL) {
  const query = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (url.searchParams.getAll(name).length !== 1) return undefined;
    if (!reading.has(name)) query.set(name, value);
  }
  const id = url.searchParams.get('id') ?? '';
  const start = url.searchParams.get('start') ?? '';
  const tab = url.searchParams.get('tab') ?? undefined;
  if (
    !/^[a-f0-9]{24}$/.test(id) ||
    !/^\d{1,10}$/.test(start) ||
    (tab !== undefined && !tabId.test(tab)) ||
    query.has('download')
  )
    return undefined;
  return { address: new URL('/api/devices/' + id + '/archive/' + start + '?' + query, url), tab };
}

class SocketReply extends Writable implements Reply {
  headersSent = false;
  readonly #socket: Peer;
  readonly #connection: ReturnType<typeof acceptSocket>;
  #unread = 0;
  #resume: (() => void) | undefined;

  constructor(socket: Peer, key: string) {
    super();
    this.#socket = socket;
    this.#connection = acceptSocket(socket, key, { checkMs: leaseCheckMs, receiveText: text => this.#used(text) });
    this.on('error', () => {});
    socket.once('close', () => this.destroy());
    if (socket.destroyed) this.destroy();
  }

  listen(head: Buffer) {
    this.#connection.listen(head);
  }

  // The page reports how many bytes it used since its last message.
  #used(text: string) {
    if (!/^[1-9]\d{0,8}$/.test(text)) return false;
    this.#unread = Math.max(0, this.#unread - Number(text));
    if (this.#unread < socketWindow) {
      const resume = this.#resume;
      this.#resume = undefined;
      resume?.();
    }
    return true;
  }

  writeHead(status: number, headers: OutgoingHttpHeaders = {}) {
    if (this.headersSent) throw new Error('The answer has already begun');
    this.headersSent = true;
    if (!this.destroyed) this.#connection.text({ type: 'answer', status, headers });
    return this;
  }

  /** The headers are never held back. */
  flushHeaders() {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.#unread += chunk.length;
    try {
      this.#connection.binary(chunk, () => {
        if (this.#unread < socketWindow) done();
        else this.#resume = done;
      });
    } catch (error) {
      done(error as Error);
    }
  }

  // The page closes the socket when it has everything, so a slow network is never cut in the last bytes.
  override _final(done: (error?: Error | null) => void) {
    try {
      this.#connection.text({ type: 'end' });
      done();
    } catch (error) {
      done(error as Error);
    }
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    this.#resume = undefined;
    if (!this.writableFinished) this.#socket.destroy();
    done(error);
  }
}

/** Answers over the socket what `handle` answers over HTTP. */
export async function serveArchiveSocket(
  req: IncomingMessage,
  socket: Peer,
  head: Buffer,
  key: string,
  { address, tab }: NonNullable<ReturnType<typeof archiveAddress>>,
  handle: (req: IncomingMessage, res: Reply, url: URL) => Promise<boolean>,
) {
  // A browser cannot add headers to a WebSocket request.
  if (tab) req.headers['x-camera-capture-tab'] = tab;
  else delete req.headers['x-camera-capture-tab'];
  const reply = new SocketReply(socket, key);
  reply.listen(head);
  await handle(req, reply, address);
}
