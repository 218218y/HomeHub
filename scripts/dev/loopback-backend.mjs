import { randomBytes } from 'node:crypto';
import { get } from 'node:http';

export function loopbackBackend(component, { routes, cookieName, ready }) {
  const key = randomBytes(32).toString('hex');
  const host = new URL(component.origin).host;
  const target = 'http://127.0.0.1:' + component.backendPort;
  const headers = { Host: host, 'X-HomeHub-Dev-Proxy': key };
  const matches = (route, path) => (route.prefix ? path.startsWith(route.path) : path === route.path);

  function request(path) {
    return new Promise((resolve, reject) => {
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

  const proxy = Object.fromEntries(
    routes.map(route => [
      '^' + route.path + (route.prefix ? '' : '$'),
      {
        target,
        ws: route.ws === true,
        proxyTimeout: 12000,
        bypass(req, res) {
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
          if (cookies.length === 1) req.headers.cookie = cookies[0];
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
    accepts: path => routes.some(route => matches(route, path)),
    async bootstrap() {
      if (!ready()) return null;
      try {
        const { ok, cookies } = await request('/');
        return ok && cookies.length === 1 && cookies[0].startsWith(cookieName + '=') ? cookies[0] : null;
      } catch {
        return null;
      }
    },
  };
}
