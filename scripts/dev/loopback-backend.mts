import { randomBytes } from 'node:crypto';
import { get } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProxyOptions } from 'vite';
import type { DevComponent } from './config.mts';

export type BackendRoute = { path: string; prefix?: boolean; ws?: boolean };
type Backend = { routes: readonly BackendRoute[]; cookieName: string; ready: () => boolean };
type Answer = { ok: boolean; cookies: string[]; body: string };

export function loopbackBackend(component: DevComponent, { routes, cookieName, ready }: Backend) {
  const key = randomBytes(32).toString('hex');
  const host = new URL(component.origin).host;
  const target = 'http://127.0.0.1:' + component.backendPort;
  const headers = { Host: host, 'X-HomeHub-Dev-Proxy': key };
  const matches = (route: BackendRoute, path: string) =>
    route.prefix ? path.startsWith(route.path) : path === route.path;

  function request(path: string) {
    return new Promise<Answer>((resolve, reject) => {
      const req = get(target + path, { headers, signal: AbortSignal.timeout(1500) }, async res => {
        try {
          let body = '';
          for await (const chunk of res.setEncoding('utf8')) {
            body += chunk;
            if (body.length > 64 * 1024) throw new Error('Unexpected backend control response size.');
          }
          resolve({ ok: res.statusCode === 200, cookies: res.headers['set-cookie'] || [], body });
        } catch (error) {
          reject(error);
        }
      });
      req.once('error', reject);
    });
  }

  const proxy: Record<string, ProxyOptions> = Object.fromEntries(
    routes.map(route => [
      '^' + route.path + (route.prefix ? '' : '$'),
      {
        target,
        ws: route.ws === true,
        proxyTimeout: 12000,
        bypass(req: IncomingMessage, res: ServerResponse | undefined) {
          if (
            !res &&
            (req.headers.host !== host ||
              req.headers.origin !== component.origin ||
              req.headers['sec-websocket-protocol'])
          )
            return false;
          if (!ready()) {
            if (!res) return false;
            res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ detail: 'sandboxUnavailable' }));
            return req.url;
          }
          const cookies = (req.headers.cookie || '')
            .split(';')
            .map(value => value.trim())
            .filter(value => value.startsWith(cookieName + '='));
          const [cookie] = cookies;
          if (cookies.length === 1 && cookie) req.headers.cookie = cookie;
          else delete req.headers.cookie;
          delete req.headers.authorization;
          delete req.headers.forwarded;
          for (const name of Object.keys(req.headers)) {
            if (name.startsWith('x-forwarded-')) delete req.headers[name];
          }
          req.headers['x-homehub-dev-proxy'] = key;
        },
        configure(proxyServer) {
          proxyServer.on('proxyRes', response => {
            const location = response.headers.location;
            if (!location) return;
            try {
              if (new URL(location, component.origin).origin === component.origin) return;
            } catch {
              /* Reject malformed redirects. */
            }
            delete response.headers.location;
          });
        },
      },
    ]),
  );

  return {
    key,
    request,
    proxy,
    accepts: (path: string) => routes.some(route => matches(route, path)),
    async bootstrap() {
      if (!ready()) return null;
      try {
        const { ok, cookies } = await request('/');
        const [cookie] = cookies;
        return ok && cookies.length === 1 && cookie?.startsWith(cookieName + '=') ? cookie : null;
      } catch {
        return null;
      }
    },
  };
}
