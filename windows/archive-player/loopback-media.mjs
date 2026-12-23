import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

// A same-input measurement endpoint. It claims one consumer and never redirects.
export async function loopbackMedia({ type, length, signal, write }) {
  const route = '/' + randomBytes(16).toString('hex');
  const abort = new AbortController();
  const active = AbortSignal.any([signal, abort.signal]);
  let claimed = false;
  let expectedHost;
  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    if (
      claimed ||
      req.method !== 'GET' ||
      req.headers.host !== expectedHost ||
      req.headers.origin !== undefined ||
      req.url !== route ||
      (req.headers.range !== undefined && req.headers.range !== 'bytes=0-')
    ) {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    claimed = true;
    res.once('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    res.writeHead(length !== undefined && req.headers.range ? 206 : 200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'none',
      Connection: 'close',
      ...(length !== undefined && { 'Content-Length': length }),
      ...(length !== undefined && req.headers.range && { 'Content-Range': 'bytes 0-' + (length - 1) + '/' + length }),
    });
    res.flushHeaders();
    void write(res, active).catch(() => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening', { signal });
  } catch (error) {
    server.close();
    throw error;
  }
  expectedHost = '127.0.0.1:' + server.address().port;
  return {
    url: 'http://' + expectedHost + route,
    claimed: () => claimed,
    close() {
      abort.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
