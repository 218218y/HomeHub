import https from 'node:https';
import { Readable } from 'node:stream';
import tls from 'node:tls';

export const localAuthorityHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.home\.arpa$/;

export function projectOrigin(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid cluster project URL');
  const url = URL.parse(value);
  if (
    url &&
    value === url.origin &&
    ((url.protocol === 'https:' &&
      url.port === '' &&
      (/^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname) || localAuthorityHost.test(url.hostname))) ||
      (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== ''))
  )
    return url.origin;
  throw new Error('Invalid cluster project URL');
}

type ProjectRequest = { method: 'GET' | 'POST' | 'DELETE'; headers: HeadersInit; body?: string };

export function projectRequest(
  origin: string,
  path: string,
  { method, headers, body }: ProjectRequest,
): Promise<Response> {
  const url = new URL(origin + path);
  if (url.origin !== origin) throw new Error('Invalid cluster request destination');
  const signal = AbortSignal.timeout(5000);
  const lan = localAuthorityHost.test(url.hostname);
  const windowsCloud =
    process.platform === 'win32' && url.protocol === 'https:' && /^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname);
  if (!lan) {
    const response = fetch(url.href, {
      method,
      headers,
      ...(body !== undefined && { body }),
      signal,
      cache: 'no-store',
      redirect: 'error',
    });
    if (!windowsCloud) return response;
    return response.catch((error: unknown) => {
      // An untrusted issuer aborts the TLS handshake before an HTTP request is sent.
      const cause = error instanceof Error ? error.cause : null;
      if (
        !cause ||
        typeof cause !== 'object' ||
        !('code' in cause) ||
        !['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(String(cause.code))
      )
        throw error;
      return httpsProjectRequest(url, { method, headers, ...(body !== undefined && { body }) }, signal, [
        ...tls.getCACertificates('default'),
        ...tls.getCACertificates('system'),
      ]);
    });
  }
  return httpsProjectRequest(
    url,
    { method, headers, ...(body !== undefined && { body }) },
    signal,
    tls.getCACertificates('system'),
  );
}

function httpsProjectRequest(
  url: URL,
  { method, headers, body }: ProjectRequest,
  signal: AbortSignal,
  trusted: string[],
): Promise<Response> {
  const payload = body === undefined ? undefined : Buffer.from(body);
  const fields = new Headers(headers);
  fields.set('cache-control', 'no-store');
  if (payload) fields.set('content-length', String(payload.length));
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method,
        headers: Object.fromEntries(fields),
        signal,
        agent: false,
        ca: trusted,
        rejectUnauthorized: true,
      },
      reply => {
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
      },
    );
    request.once('error', reject);
    request.end(payload);
  });
}
