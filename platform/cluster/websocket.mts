// A small RFC 6455 client over node:https / node:http. Node's built-in WebSocket cannot take a trust
// store, and some filtered networks (and Windows machines behind them) only work with the system's
// certificates, the same way projectRequest handles them for plain requests.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

const magic = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const maxMessage = 256 * 1024;

export type Connection = {
  send(text: string): void;
  close(): void;
  readonly open: boolean;
};

export type Handlers = {
  message(text: string): void;
  close(reason: string): void;
};

type Options = { headers?: Record<string, string>; ca?: string[]; timeout?: number };

export function connectWebSocket(
  address: string,
  handlers: Handlers,
  { headers = {}, ca, timeout = 10_000 }: Options = {},
): Promise<Connection> {
  const url = new URL(address);
  const secure = url.protocol === 'wss:';
  if (!secure && url.protocol !== 'ws:') throw new Error('Invalid WebSocket address');
  url.protocol = secure ? 'https:' : 'http:';
  const key = randomBytes(16).toString('base64');
  const expected = createHash('sha1')
    .update(key + magic)
    .digest('base64');
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http).request(url, {
      agent: false,
      timeout,
      headers: {
        ...headers,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
      },
      ...(secure && ca && { ca, rejectUnauthorized: true }),
    });
    request.once('error', reject);
    request.once('timeout', () =>
      request.destroy(Object.assign(new Error('WebSocket handshake timed out'), { name: 'TimeoutError' })),
    );
    request.once('response', reply => {
      reply.resume();
      reject(Object.assign(new Error(`WebSocket upgrade refused (${reply.statusCode})`), { status: reply.statusCode }));
    });
    request.once('upgrade', (reply, socket, head) => {
      request.removeAllListeners('timeout');
      if (reply.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        reject(new Error('Invalid WebSocket handshake'));
        return;
      }
      socket.setTimeout(0);
      socket.setNoDelay(true);
      resolve(attach(socket, head, handlers));
    });
    request.end();
  });
}

function attach(socket: Duplex, head: Buffer, handlers: Handlers): Connection {
  let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let open = true;
  let closed = false;

  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    open = false;
    socket.destroy();
    handlers.close(reason);
  };

  const frame = (opcode: number, payload: Buffer) => {
    const mask = randomBytes(4);
    const length = payload.length;
    const header =
      length < 126
        ? Buffer.from([0x80 | opcode, 0x80 | length])
        : length < 65536
          ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 255])
          : (() => {
              const big = Buffer.alloc(10);
              big[0] = 0x80 | opcode;
              big[1] = 0x80 | 127;
              big.writeBigUInt64BE(BigInt(length), 2);
              return big;
            })();
    const body = Buffer.from(payload);
    for (let index = 0; index < body.length; index++) body[index] = body[index]! ^ mask[index & 3]!;
    return Buffer.concat([header, mask, body]);
  };

  const write = (opcode: number, payload: Buffer) => {
    if (!open || socket.destroyed) return;
    socket.write(frame(opcode, payload));
  };

  const consume = () => {
    for (;;) {
      if (buffered.length < 2) return;
      const first = buffered[0]!;
      const second = buffered[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if ((first & 0x70) !== 0 || (second & 0x80) !== 0) return finish('protocol');
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        const wide = buffered.readBigUInt64BE(2);
        if (wide > BigInt(maxMessage)) return finish('too-large');
        length = Number(wide);
        offset = 10;
      }
      if (length > maxMessage) return finish('too-large');
      if (buffered.length < offset + length) return;
      const payload = buffered.subarray(offset, offset + length);
      buffered = buffered.subarray(offset + length);
      if (opcode >= 8) {
        if (!fin || length > 125) return finish('protocol');
        if (opcode === 8) {
          write(8, payload.subarray(0, 2));
          return finish('closed');
        }
        if (opcode === 9) write(10, payload);
        continue;
      }
      if (opcode === 1 || opcode === 2) {
        if (fragments.length) return finish('protocol');
      } else if (opcode !== 0 || !fragments.length) return finish('protocol');
      fragmentBytes += length;
      if (fragmentBytes > maxMessage) return finish('too-large');
      fragments.push(Buffer.from(payload));
      if (!fin) continue;
      const message = Buffer.concat(fragments).toString('utf8');
      fragments = [];
      fragmentBytes = 0;
      try {
        handlers.message(message);
      } catch {
        /* a bad handler must not break the framing */
      }
      if (closed) return;
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    consume();
  });
  socket.once('error', () => finish('error'));
  socket.once('close', () => finish('closed'));
  socket.once('end', () => finish('closed'));
  if (head.length) {
    buffered = Buffer.from(head);
    consume();
  }

  return {
    get open() {
      return open;
    },
    send(text: string) {
      write(1, Buffer.from(text));
    },
    close() {
      if (!open) return;
      write(8, Buffer.from([0x03, 0xe8]));
      finish('local');
    },
  };
}
