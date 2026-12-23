import { createHash } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DevComponent } from './config.mts';

// A deliberately small, read-only event transport for the two existing browser
// clients. No application data is accepted over WebSocket. HMR uses Vite's own socket.
export function frame(payload: string | Uint8Array, opcode = 1) {
  const data = Buffer.from(payload);
  const header = Buffer.alloc(data.length < 126 ? 2 : data.length <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (data.length < 126) header[1] = data.length;
  else if (data.length <= 65535) {
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}
export function eventTransport(
  server: Server,
  component: Pick<DevComponent, 'id' | 'port' | 'origin'>,
  snapshot: () => unknown,
) {
  const streams = new Set<ServerResponse>();
  const sockets = new Set<Duplex>();
  function send() {
    const data = JSON.stringify(snapshot());
    for (const res of streams) {
      if (res.writableLength > 256 * 1024) res.destroy();
      else res.write(`data: ${data}\n\n`);
    }
    for (const socket of sockets) {
      if (socket.writableLength > 256 * 1024) socket.destroy();
      else socket.write(frame(data));
    }
  }
  function sse(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    streams.add(res);
    res.on('close', () => streams.delete(res));
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  }
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.headers['sec-websocket-protocol'] === 'vite-hmr') return;
    if (component.id === 'camera' && (req.url?.startsWith('/stream?') || req.url?.startsWith('/api/devices/'))) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    if (req.url !== '/api/events') return;
    if (
      !['lighting', 'climate'].includes(component.id) ||
      req.headers.host !== `127.0.0.1:${component.port}` ||
      req.headers.origin !== component.origin ||
      req.headers['sec-websocket-version'] !== '13' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] || '')
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    let pending = Buffer.alloc(0);
    function incoming(chunk: Buffer) {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > 4096) return socket.destroy();
      while (pending.length >= 2) {
        const first = pending.readUInt8(0);
        const second = pending.readUInt8(1);
        const op = first & 15;
        const length = second & 127;
        // Clients only need close, ping and pong control frames; reject everything else.
        if (first !== (0x80 | op) || ![8, 9, 10].includes(op) || !(second & 128) || length > 125)
          return socket.destroy();
        if (pending.length < 6 + length) return;
        const data = Buffer.from(pending.subarray(6, 6 + length));
        for (let i = 0; i < data.length; i++) data[i] = data.readUInt8(i) ^ pending.readUInt8(2 + (i % 4));
        pending = pending.subarray(6 + length);
        if (op === 8) {
          socket.end(frame(data, 8));
          return;
        }
        if (op === 9) socket.write(frame(data, 10));
      }
    }
    socket.on('data', incoming);
    if (head.length) incoming(head);
    if (!socket.destroyed) socket.write(frame(JSON.stringify(snapshot())));
  }
  server.on('upgrade', upgrade);
  const interval = setInterval(send, 4000);
  interval.unref();
  return {
    sse,
    send,
    close() {
      clearInterval(interval);
      server.off('upgrade', upgrade);
      for (const res of streams) res.end();
      for (const socket of sockets) socket.destroy();
      streams.clear();
      sockets.clear();
    },
  };
}
