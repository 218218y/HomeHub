import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { DeviceError, mediaQueueLimit, videoType } from './device-protocol.mts';

// A page watches a camera over a WebSocket: browsers allow only six HTTP connections to one site, so
// a held request for every camera, or a recording read by one, soon left none for anything else.
// PTZ and archive commands stay on the authenticated HTTP API.
export const leaseCheckMs = 15000;
export interface Peer extends Duplex {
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

/**
 * Accepts a WebSocket (RFC 6455) that mostly sends. The page answers with control frames, and with short texts where
 * `receiveText` reads them; anything else ends the connection.
 */
export function acceptSocket(
  socket: Peer,
  key: string,
  { checkMs = 0, receiveText }: { checkMs?: number; receiveText?: (text: string) => boolean } = {},
) {
  const abort = new AbortController();
  let pending: Buffer = Buffer.alloc(0);
  let closing = false;
  let answered = true;
  const stop = () => abort.abort();
  socket.once('close', stop);
  socket.once('end', () => socket.destroy());
  socket.on('error', () => socket.destroy());
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.setTimeout(0);
  if (socket.destroyed) stop();
  else
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );

  function send(opcode: number, payload: Buffer, written?: () => void) {
    if (closing || socket.destroyed || socket.writableLength + payload.length + 10 > mediaQueueLimit) {
      socket.destroy();
      throw new DeviceError('cameraUnavailable');
    }
    socket.write(frame(opcode, payload), written && (() => written()));
  }
  const text = (value: object) => send(1, Buffer.from(JSON.stringify(value)));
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
    // Only masked, unfragmented frames of at most 125 bytes are legal.
    // Process incrementally, including upgrade head and split TCP frames.
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 2) {
      const opcode = pending[0]! & 15;
      const length = pending[1]! & 127;
      if (
        pending[0] !== (0x80 | opcode) ||
        !(pending[1]! & 128) ||
        length > 125 ||
        !(receiveText ? [1, 8, 9, 10] : [8, 9, 10]).includes(opcode)
      ) {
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
      } else if (opcode === 10) answered = true;
      else if (!receiveText!(payload.toString('utf8'))) {
        close(1002);
        return;
      }
    }
  }
  return {
    signal: abort.signal,
    get closing() {
      return closing;
    },
    text,
    binary: (bytes: Buffer, written?: () => void) => send(2, bytes, written),
    close,
    /** Reads what the page sends, beginning with what arrived together with its request. */
    listen(head: Buffer) {
      socket.on('data', receive);
      if (head.length) receive(head);
    },
  };
}

export async function serveLiveSocket(socket: Peer, head: Buffer, key: string, stream: Stream, checkMs = 0) {
  if (socket.destroyed) return;
  const connection = acceptSocket(socket, key, { checkMs });
  const { signal, binary, close } = connection;
  const text = (type: string, value?: unknown) => connection.text({ type, value });
  let format = false;
  connection.listen(head);
  try {
    if (!signal.aborted)
      await stream(signal, (kind, bytes) => {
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
        else if (kind === 'M' && format) binary(bytes);
      });
    close(1000);
  } catch (error) {
    if (!signal.aborted && !connection.closing && !socket.destroyed) {
      try {
        text('error', error instanceof DeviceError ? error.message : 'cameraUnavailable');
      } catch {
        /* Socket closed. */
      }
      close(1011);
    }
  }
}
