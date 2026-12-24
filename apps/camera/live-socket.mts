import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { DeviceError, mediaQueueLimit, videoType } from './device-protocol.mts';

// This endpoint is a send-only RFC 6455 stream. PTZ and archive commands stay
// on the authenticated HTTP API; no application messages are accepted here.
// A recordings page also holds its camera here: browsers allow only six HTTP
// connections to one site, and a held request for each camera used them up.
export const leaseCheckMs = 15000;
interface Peer extends Duplex {
  setTimeout: (milliseconds: number) => unknown;
}
type Stream = (signal: AbortSignal, send: (kind: string, bytes: Buffer) => void) => Promise<unknown>;

function frame(opcode: number, payload: Buffer) {
  const length = payload.length;
  const header = Buffer.alloc(length < 126 ? 2 : length <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (length < 126) header[1] = length;
  else if (length <= 65535) {
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export async function serveLiveSocket(socket: Peer, head: Buffer, key: string, stream: Stream, checkMs = 0) {
  const abort = new AbortController();
  let pending: Buffer = Buffer.alloc(0);
  let closing = false;
  let format = false;
  let answered = true;
  const stop = () => abort.abort();
  socket.once('close', stop);
  socket.once('end', () => socket.destroy());
  socket.on('error', () => socket.destroy());
  if (socket.destroyed) return;
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.setTimeout(0);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
      accept +
      '\r\n\r\n',
  );

  function send(opcode: number, payload: Buffer) {
    if (closing || socket.destroyed || socket.writableLength + payload.length + 10 > mediaQueueLimit) {
      socket.destroy();
      throw new DeviceError('cameraUnavailable');
    }
    socket.write(frame(opcode, payload));
  }
  const text = (type: string, value?: unknown) => send(1, Buffer.from(JSON.stringify({ type, value })));
  function close(code: number, payload?: Buffer) {
    if (closing) return;
    closing = true;
    stop();
    if (socket.destroyed) return;
    const body = payload ?? Buffer.from([code >> 8, code & 255]);
    socket.end(frame(8, body));
    const timer = setTimeout(() => socket.destroy(), 1000).unref();
    socket.once('close', () => clearTimeout(timer));
  }
  // A lease sends nothing else, so a device that vanished from the network would
  // keep its camera until TCP gives up. An open page always answers a ping.
  const check = checkMs
    ? setInterval(() => {
        if (closing) return;
        if (!answered) {
          socket.destroy();
          return;
        }
        answered = false;
        try {
          send(9, Buffer.alloc(0));
        } catch {
          /* The socket was destroyed. */
        }
      }, checkMs).unref()
    : undefined;
  socket.once('close', () => clearInterval(check));
  function receive(chunk: Buffer) {
    if (closing) return;
    // Only masked, unfragmented control frames (at most 125 bytes) are legal.
    // Process incrementally, including upgrade head and split TCP frames.
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 2) {
      const opcode = pending[0]! & 15;
      const length = pending[1]! & 127;
      if (pending[0] !== (0x80 | opcode) || !(pending[1]! & 128) || length > 125 || ![8, 9, 10].includes(opcode)) {
        close(1002);
        return;
      }
      if (pending.length < 6 + length) return;
      const mask = pending.subarray(2, 6);
      const payload = Buffer.from(pending.subarray(6, 6 + length));
      pending = pending.subarray(6 + length);
      for (let i = 0; i < length; i++) payload[i]! ^= mask[i % 4]!;
      if (opcode === 8) {
        if (length === 1) close(1002);
        else close(1000, payload);
        return;
      }
      if (opcode === 9) {
        try {
          send(10, payload);
        } catch {
          return;
        }
      } else answered = true;
    }
  }
  socket.on('data', receive);
  if (head.length) receive(head);
  try {
    if (!abort.signal.aborted)
      await stream(abort.signal, (kind, bytes) => {
        if (kind === 'F') {
          const type = bytes.toString('ascii');
          if (format || !videoType.test(type)) throw new DeviceError('clipIncomplete');
          format = true;
          text('mse', type);
        } else if (kind === 'ready') text('ready');
        else if (kind === 'Q' && format) {
          const type = bytes.toString('ascii');
          if (!videoType.test(type)) throw new DeviceError('clipIncomplete');
          text('mse-reconfigure', type);
        } else if (kind === 'G' && format) text('recording-source', JSON.parse(bytes.toString()));
        else if (kind === 'M' && format) send(2, bytes);
      });
    close(1000);
  } catch (error) {
    if (!abort.signal.aborted && !closing && !socket.destroyed) {
      try {
        text('error', error instanceof DeviceError ? error.message : 'cameraUnavailable');
      } catch {
        /* Socket closed. */
      }
      close(1011);
    }
  }
}
