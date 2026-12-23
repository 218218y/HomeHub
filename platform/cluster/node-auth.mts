import { boundedJson, clientKey, isUuid, jsonObject, projectOrigin, tokenClaims } from './control-plane.mts';
import { projectRequest } from './project-transport.mts';

type Session = { accessToken: string; refreshToken: string; actor: string; refreshAt: number; expiresAt: number };

export function refreshCredential(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,512}$/.test(value);
}

export class AuthRejected extends Error {}

export class NodeAuth {
  #origin: string;
  #key: string;

  constructor(origin: string, key: string) {
    this.#origin = projectOrigin(origin);
    this.#key = clientKey(key);
  }

  signIn(email: string, password: string) {
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254 || !password || password.length > 1024)
      throw new AuthRejected();
    return this.#issue('password', { email, password });
  }

  refresh(refreshToken: string) {
    if (!refreshCredential(refreshToken)) throw new AuthRejected();
    return this.#issue('refresh_token', { refresh_token: refreshToken });
  }

  async #request(
    path: string,
    input?: Record<string, string>,
    token?: string,
    method: 'GET' | 'POST' | 'DELETE' = input ? 'POST' : 'GET',
  ): Promise<unknown> {
    const response = await projectRequest(this.#origin, '/auth/v1' + path, {
      method,
      headers: {
        apikey: this.#key,
        'content-type': 'application/json',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      ...(input && { body: JSON.stringify(input) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 403, 422].includes(response.status)) throw new AuthRejected();
      throw Object.assign(new Error('Supabase Auth is unavailable'), { status: response.status });
    }
    if (path.startsWith('/logout?') || method === 'DELETE') {
      await response.body?.cancel();
      return null;
    }
    // Supabase embeds an SVG QR code in the enrollment response even when the
    // caller uses the manual setup key. Keep the larger limit local to that endpoint.
    return boundedJson(response, path === '/factors' && method === 'POST' ? 1024 * 1024 : 65536);
  }

  async #issue(grant: 'password' | 'refresh_token', credentials: Record<string, string>): Promise<Session> {
    const requestedAt = performance.now();
    const { access_token, refresh_token, expires_in } = jsonObject(
      await this.#request(`/token?grant_type=${grant}`, credentials),
    );
    if (
      typeof access_token !== 'string' ||
      access_token.length > 8192 ||
      !refreshCredential(refresh_token) ||
      typeof expires_in !== 'number' ||
      !Number.isSafeInteger(expires_in) ||
      expires_in < 10 ||
      expires_in > 604800
    ) {
      throw new Error('Invalid Supabase Auth session');
    }
    const claims = tokenClaims(access_token);
    if (claims?.role !== 'authenticated' || !isUuid(claims.sub)) throw new Error('Invalid Supabase Auth actor');
    const expiresAt = requestedAt + expires_in * 1000;
    return {
      accessToken: access_token,
      refreshToken: refresh_token,
      actor: claims.sub,
      expiresAt,
      refreshAt: expiresAt - Math.min(60, expires_in / 2) * 1000,
    };
  }

  async #factors(session: Session) {
    const user = jsonObject(await this.#request('/user', undefined, session.accessToken));
    const factors = user.factors ?? [];
    if (user.id !== session.actor || !Array.isArray(factors)) throw new Error('Could not verify the owner account.');
    return factors.map(jsonObject);
  }

  async verifyOwner(session: Session, code: string) {
    const factors = (await this.#factors(session)).filter(
      factor => factor.factor_type === 'totp' && factor.status === 'verified',
    );
    if (!factors.length) throw new Error('Owner account has no verified TOTP factor.');
    const factor = factors[0]?.id;
    if (factors.length !== 1 || !isUuid(factor)) throw new Error('Owner management requires one verified TOTP factor.');
    return this.#verifyFactor(session, factor, code);
  }

  async startOwnerMfa(session: Session) {
    const factors = await this.#factors(session);
    if (factors.some(factor => factor.status === 'verified'))
      throw new Error('This account already has an active MFA factor.');
    const pending = factors.find(factor => factor.factor_type === 'totp' && factor.status === 'unverified');
    if (pending && isUuid(pending.id)) return { state: 'pending' as const, factorId: pending.id };
    const { id, type, totp } = jsonObject(
      await this.#request('/factors', { factor_type: 'totp' }, session.accessToken),
    );
    const { secret } = jsonObject(totp);
    if (!isUuid(id) || type !== 'totp' || typeof secret !== 'string' || !/^[A-Z2-7]{16,128}={0,6}$/.test(secret)) {
      throw new Error('Could not read the authenticator setup details.');
    }
    return { state: 'enrollmentStarted' as const, factorId: id, setupKey: secret };
  }

  async finishOwnerMfa(session: Session, factor: string, code: string | null) {
    const factors = await this.#factors(session);
    if (factors.some(entry => entry.status === 'verified'))
      throw new Error('This account already has an active MFA factor.');
    if (!factors.some(entry => entry.id === factor && entry.factor_type === 'totp' && entry.status === 'unverified')) {
      throw new Error('The pending authenticator factor was not found.');
    }
    if (code !== null) return this.#verifyFactor(session, factor, code);
    await this.#request(`/factors/${factor}`, undefined, session.accessToken, 'DELETE');
    return null;
  }

  async #verifyFactor(session: Session, factor: string, code: string) {
    if (!/^\d{6}$/.test(code)) throw new Error('Enter a six-digit authenticator code.');
    const path = `/factors/${factor}`;
    const challenge = jsonObject(await this.#request(`${path}/challenge`, {}, session.accessToken));
    if (!isUuid(challenge.id)) throw new Error('Invalid owner MFA challenge');
    const verified = jsonObject(
      await this.#request(`${path}/verify`, { challenge_id: challenge.id, code }, session.accessToken),
    );
    if (typeof verified.access_token !== 'string' || verified.access_token.length > 8192)
      throw new Error('Owner MFA returned no access token');
    const claims = tokenClaims(verified.access_token);
    if (claims?.sub !== session.actor || claims.role !== 'authenticated' || claims.aal !== 'aal2')
      throw new Error('Owner MFA was not verified');
    return verified.access_token;
  }

  signOut(accessToken: string) {
    return this.#request('/logout?scope=local', {}, accessToken);
  }
}
