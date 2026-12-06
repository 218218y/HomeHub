import { boundedJson, clientKey, isUuid, jsonObject, projectOrigin, tokenClaims } from './control-plane.mts';

type Session = { accessToken: string; refreshToken: string; actor: string; refreshAt: number };

export function refreshCredential(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,512}$/.test(value);
}

export class AuthRejected extends Error {}

export class NodeAuth {
  #url: string;
  #key: string;

  constructor(origin: string, key: string) {
    this.#url = projectOrigin(origin) + '/auth/v1/token';
    this.#key = clientKey(key);
  }

  signIn(email: string, password: string) {
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254 || !password || password.length > 1024) throw new AuthRejected();
    return this.#issue('password', { email, password });
  }

  refresh(refreshToken: string) {
    if (!refreshCredential(refreshToken)) throw new AuthRejected();
    return this.#issue('refresh_token', { refresh_token: refreshToken });
  }

  async #issue(grant: 'password' | 'refresh_token', credentials: Record<string, string>): Promise<Session> {
    const response = await fetch(`${this.#url}?grant_type=${grant}`, {
      method: 'POST', headers: { apikey: this.#key, 'content-type': 'application/json' },
      body: JSON.stringify(credentials), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 403, 422].includes(response.status)) throw new AuthRejected();
      throw new Error('Supabase Auth is unavailable');
    }
    const { access_token, refresh_token, expires_in } = jsonObject(await boundedJson(response, 65536));
    if (typeof access_token !== 'string' || access_token.length > 8192 || !refreshCredential(refresh_token) ||
        typeof expires_in !== 'number' || !Number.isSafeInteger(expires_in) || expires_in < 10 || expires_in > 604800) {
      throw new Error('Invalid Supabase Auth session');
    }
    const claims = tokenClaims(access_token);
    if (claims?.role !== 'authenticated' || !isUuid(claims.sub)) throw new Error('Invalid Supabase Auth actor');
    return { accessToken: access_token, refreshToken: refresh_token, actor: claims.sub,
      refreshAt: performance.now() + (expires_in - Math.min(60, expires_in / 2)) * 1000 };
  }
}
