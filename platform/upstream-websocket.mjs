// @ts-check
import { createHash } from 'node:crypto';
import { request } from 'node:http';

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {string} destination
 * @param {import('node:http').OutgoingHttpHeaders} headersForUpstream
 * @param {(status: 400 | 502) => void} fail
 */
export function relayWebSocket(req, socket, head, destination, headersForUpstream, fail) {
  const key = req.headers['sec-websocket-key'];
  if (
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key || '') ||
    req.headers['sec-websocket-protocol']
  ) {
    return fail(400);
  }
  const expectedAccept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  const headers = {
    ...headersForUpstream,
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-version': '13',
    'sec-websocket-key': key,
  };
  const upstream = request(destination, { headers, agent: false });
  socket.once('close', () => upstream.destroy());
  upstream.on('error', () => fail(502));
  upstream.setTimeout(8000, () => upstream.destroy(new Error('Upstream timed out')));
  upstream.on('response', response => {
    response.resume();
    fail(502);
  });
  upstream.on('upgrade', (response, peer, upstreamHead) => {
    const accept = response.headers['sec-websocket-accept'];
    // RFC 6455: a syntactically valid digest alone does not prove the peer
    // answered this handshake. No protocol or extension was offered upstream.
    if (
      socket.destroyed ||
      response.statusCode !== 101 ||
      accept !== expectedAccept ||
      response.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !response.headers.connection
        ?.toLowerCase()
        .split(',')
        .some(value => value.trim() === 'upgrade') ||
      response.headers['sec-websocket-protocol'] !== undefined ||
      response.headers['sec-websocket-extensions'] !== undefined
    ) {
      peer.destroy();
      return fail(502);
    }
    peer.setTimeout(0);
    socket.once('close', () => peer.destroy());
    peer.once('close', () => socket.destroy());
    peer.on('error', () => socket.destroy());
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) peer.write(head);
    socket.pipe(peer).pipe(socket);
  });
  upstream.end();
}
