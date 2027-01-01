import {
  clientHeader,
  commandPlan,
  cookieNames,
  readPath,
  type Action,
  type Target,
} from './native-shortcut-contract.mts';
import { RequestError, policyError, provesRefusal } from '../../shared/ui/react/device-client.ts';
import { readJson } from '../../shared/ui/bounded-json.js';
import { serviceFetch } from '../../shared/ui/react/service-clock.ts';

/** A request of a card on the home page. The service sees which client asks, and nothing is kept or redirected. */
export function shortcutFetch(path: RequestInfo | URL, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('X-HomeHub-Client', 'shortcut');
  return serviceFetch(path, { ...init, headers, cache: 'no-store', redirect: 'error' });
}

export async function request(target: Target, gateway: boolean, signal: AbortSignal, action?: Action) {
  const local = `/api/v1/shortcuts/${target.app}/${target.id}`;
  const base = `/apps/${target.app}`;
  const plan = action ? commandPlan(target, action) : { path: readPath(target), method: 'GET', body: undefined };
  const send = () =>
    fetch(gateway ? base + plan.path : local, {
      method: gateway ? plan.method : action ? 'POST' : 'GET',
      headers: {
        [gateway ? clientHeader(target.app) : 'x-homehub-client']: gateway ? 'web' : 'shortcut',
        ...(action && { 'Content-Type': 'application/json' }),
      },
      body: action ? JSON.stringify(gateway ? plan.body : action) : undefined,
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  let reply = await send();
  // Only reads may be retried. A service restart invalidates its scoped cookie.
  if (!action && gateway && reply.status === 401 && cookieNames[target.app]) {
    await reply.body?.cancel();
    const page = await fetch(base + '/', { cache: 'no-store', redirect: 'error', signal });
    await page.body?.cancel();
    if (!page.ok) throw new Error('Session unavailable');
    signal.throwIfAborted();
    reply = await send();
  }
  if (!reply.ok) {
    const body = await readJson(reply, signal, 64 * 1024).catch(() => undefined);
    const refusal = gateway && policyError(reply, body);
    if (refusal) throw refusal;
    throw new RequestError('הפעולה לא נשלחה למכשיר.', reply.status, provesRefusal(reply, gateway ? body : undefined));
  }
  const value = await readJson(reply, signal, 1024 * 1024);
  if (value === null) throw new Error('Invalid service reply');
  signal.throwIfAborted();
  return value;
}
