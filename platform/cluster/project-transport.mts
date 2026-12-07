import https from 'node:https';
import { Readable } from 'node:stream';
import tls from 'node:tls';

export const localAuthorityHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.home\.arpa$/;

type ProjectRequest = { method: 'GET' | 'POST' | 'DELETE'; headers: HeadersInit; body?: string };

export function projectRequest(origin: string, path: string, { method, headers, body }: ProjectRequest): Promise<Response> {
  const url = new URL(origin + path);
  if (url.origin !== origin) throw new Error('Invalid cluster request destination');
  const signal = AbortSignal.timeout(5000);
  if (!localAuthorityHost.test(url.hostname)) {
    return fetch(url.href, { method, headers, ...(body !== undefined && { body }),
      signal, cache: 'no-store', redirect: 'error' });
  }

  // Only the dedicated LAN coordinator uses the Windows certificate store.
  const payload = body === undefined ? undefined : Buffer.from(body);
  const fields = new Headers(headers);
  fields.set('cache-control', 'no-store');
  if (payload) fields.set('content-length', String(payload.length));
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method, headers: Object.fromEntries(fields), signal, agent: false,
      ca: tls.getCACertificates('system'), rejectUnauthorized: true,
    }, reply => {
      const status = reply.statusCode ?? 0;
      if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
        reply.destroy();
        reject(new Error('Invalid cluster response status'));
        return;
      }
      if (status === 204 || status === 205) {
        reply.resume();
        resolve(new Response(null, { status }));
        return;
      }
      const stream = Readable.toWeb(reply, { strategy: { highWaterMark: 1 } });
      resolve(new Response(stream as ReadableStream<Uint8Array>, { status }));
    });
    request.once('error', reject);
    request.end(payload);
  });
}
