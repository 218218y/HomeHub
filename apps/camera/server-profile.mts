// Where this camera service runs: its ports, its version, and the headers of every answer.
import { readFile } from 'node:fs/promises';
import type { OutgoingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Reply } from './device-request.mts';

export const host = '127.0.0.1';
const defaultCameraPort = 38737;
const defaultArchiveBrokerPort = 40945;
export const port = Number(process.env.CAMERA_HUB_PORT || defaultCameraPort);
export const origin = 'http://' + host + ':' + port;
const configuredBroker = process.env.CAMERA_ARCHIVE_BROKER_PORT;
if (configuredBroker !== undefined && !/^[1-9]\d{3,4}$/.test(configuredBroker)) {
  throw new Error('Invalid Camera archive broker port');
}
const archiveBrokerPort =
  configuredBroker === undefined
    ? port === defaultCameraPort
      ? defaultArchiveBrokerPort
      : null
    : Number(configuredBroker);
if (
  archiveBrokerPort !== null &&
  (archiveBrokerPort > 65535 ||
    archiveBrokerPort < 1024 ||
    archiveBrokerPort === port ||
    archiveBrokerPort === defaultCameraPort ||
    port === defaultArchiveBrokerPort ||
    (port === defaultCameraPort) !== (archiveBrokerPort === defaultArchiveBrokerPort))
) {
  throw new Error('Camera and archive broker ports must belong to the same local profile');
}
export const nativeArchive =
  archiveBrokerPort === null ? null : { origin, broker: 'http://127.0.0.1:' + archiveBrokerPort };
export const engine = 'http://127.0.0.1:' + Number(process.env.CAMERA_GO2RTC_PORT || 38736);
export const home = 'http://127.0.0.1:' + Number(process.env.HOMEHUB_PORT || 38732);
export const version = process.env.HOMEHUB_RELEASE_VERSION || '1.0.0';
export const engineVersion = await readFile(new URL('./release.json', import.meta.url), 'utf8').then(
  text => {
    const expected = JSON.parse(text).go2rtcVersion;
    if (expected === undefined) return null;
    if (typeof expected !== 'string' || !/^\d+\.\d+\.\d+$/.test(expected))
      throw new Error('Invalid Camera engine version in release manifest');
    return expected;
  },
  error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  },
);

export const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "media-src 'self' blob:",
    ["connect-src 'self'", 'ws://' + host + ':' + port, nativeArchive?.broker].filter(Boolean).join(' '),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function send(
  res: Reply,
  status: number,
  type = 'text/plain',
  content: string | Buffer = '',
  extraHeaders: OutgoingHttpHeaders = {},
) {
  res.writeHead(status, {
    ...securityHeaders,
    ...extraHeaders,
    'Content-Type': type.startsWith('font/') ? type : type + '; charset=utf-8',
  });
  res.end(content);
}

/** Refuses a WebSocket before it is one. */
export function rejectUpgrade(socket: Duplex, status: string) {
  if (!socket.destroyed) socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}
