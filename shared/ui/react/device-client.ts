import { readJson, lostRole } from '../bounded-json.js';
import { serviceFetch } from './service-clock.ts';
export type Decoder<T> = (input: unknown) => T;
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const str = (value: unknown): value is string => typeof value === 'string';
export const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const bool = (value: unknown): value is boolean => typeof value === 'boolean';
export const nullable = <T>(value: unknown, is: (input: unknown) => input is T): value is T | null =>
  value === null || is(value);
export const array = <T>(value: unknown, is: (input: unknown) => input is T): value is T[] =>
  Array.isArray(value) && value.every(is);
export function decode<T>(input: unknown, valid: boolean): T {
  if (!valid) throw new Error('תשובת השירות אינה תקינה.');
  return input as T;
}
export const jsonObject: Decoder<Record<string, unknown>> = value => decode(value, object(value));
const commandStates = ['accepted', 'sent', 'acknowledged', 'verified', 'partial', 'uncertain', 'rejected'] as const;
export type CommandOutcome = { state: (typeof commandStates)[number]; code: string; retryable: boolean };
export function optionalOutcome(value: unknown): value is CommandOutcome | undefined {
  return (
    value === undefined ||
    (object(value) &&
      commandStates.some(state => state === value.state) &&
      str(value.code) &&
      bool(value.retryable) &&
      (!value.retryable || value.state === 'rejected'))
  );
}

export const appMount = (name: string) => (location.pathname.startsWith('/apps/' + name + '/') ? '/apps/' + name : '');

export function applicationSocket(path: string) {
  const url = new URL(path, location.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url);
}

// A page opened at home controls its devices. A page served through the gateway
// offers controls only once the account is known to have them: from the mark the
// gateway puts on the page, or, behind a platform too old to mark it, from the
// gateway's own status reply. This is presentation only; the gateway refuses
// every write from a view-only account whatever the page shows.
export type PageRole = 'control' | 'view' | 'unknown';
const accountRole = (value: unknown): value is 'control' | 'view' => value === 'control' || value === 'view';
let reportedRole: 'control' | 'view' | undefined;
// Set when the account lost control while the page was open. It only ever takes
// controls away; getting them back takes a fresh page from the gateway.
let withdrawn: 'view' | 'unknown' | undefined;
const roleListeners = new Set<() => void>();

function withdrawControl(role: 'view' | 'unknown') {
  if (withdrawn === role || withdrawn === 'view') return;
  withdrawn = role;
  for (const listener of roleListeners) listener();
}

export function subscribePageRole(listener: () => void) {
  roleListeners.add(listener);
  return () => {
    roleListeners.delete(listener);
  };
}

// Asks the gateway whether a page that shows controls may keep showing them. A
// read that fails says nothing about the account and changes nothing.
export async function recheckPageRole() {
  if (!location.pathname.startsWith('/apps/') || pageRole() !== 'control') return;
  try {
    const signal = AbortSignal.timeout(4000);
    const response = await fetch('/api/v1/status', { cache: 'no-store', signal });
    const value = await boundedJson(response, 64 * 1024, signal);
    const lost = lostRole(response.status, value);
    if (lost) withdrawControl(lost);
  } catch {
    /* The next check, or the gateway's refusal of a write, decides. */
  }
}

export function pageRole(): PageRole {
  if (withdrawn) return withdrawn;
  if (typeof document === 'undefined') return 'control';
  const marked = document.querySelector('meta[name="homehub-gateway-role"]')?.getAttribute('content');
  if (accountRole(marked)) return marked;
  if (!location.pathname.startsWith('/apps/')) return 'control';
  return reportedRole ?? 'unknown';
}

// Called once before the first render. It asks the gateway only when the page is unmarked.
export async function establishPageRole() {
  if (pageRole() !== 'unknown') return;
  try {
    const signal = AbortSignal.timeout(4000);
    const response = await fetch('/api/v1/status', { cache: 'no-store', signal });
    const value = await boundedJson(response, 64 * 1024, signal);
    if (response.ok && object(value) && accountRole(value.role)) reportedRole = value.role;
  } catch {
    /* The role stays unknown and the page stays read-only. */
  }
}

export const viewOnlyPage = () => pageRole() !== 'control';
export const viewOnlyNotice = () =>
  pageRole() === 'unknown'
    ? 'לא ניתן לברר כרגע את הרשאות החשבון, ולכן השליטה במכשירים מושבתת. רעננו את הדף.'
    : 'החשבון מוגדר לצפייה בלבד. השליטה במכשירים אינה זמינה.';

// The HomeHub gateway names why it refused a request made through the site.
export function gatewayRefusal(status: number, value: unknown) {
  if (status !== 403 || !object(value)) return undefined;
  return value.reason === 'viewOnly'
    ? 'החשבון מוגדר לצפייה בלבד.'
    : value.reason === 'homeOnly'
      ? 'הפעולה זמינה רק במחשב שבבית.'
      : undefined;
}

// An error answer to a request. A request that ended without any answer (timeout,
// dropped connection, malformed reply) throws something else. Either way a write
// may have been applied, unless `notSent` says the answer proves otherwise.
export class RequestError extends Error {
  // Declared explicitly: Node runs this file in strip-only mode, which has no parameter properties.
  readonly status: number;
  readonly notSent: boolean;
  constructor(message: string, status: number, notSent: boolean) {
    super(message);
    this.status = status;
    this.notSent = notSent;
  }
}
export const refusedRequest = (error: unknown) => error instanceof RequestError && error.notSent;

// Neither a status nor the shape of a body proves that nothing was sent: a content
// filter or a proxy can answer 4xx, in JSON, after the request reached the house. A
// service or the gateway says so itself, on the refusals it makes before acting. A
// gateway too old to mark them still names the two refusals it makes by policy.
const refusalStatuses = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422, 429]);
export function provesRefusal(response: Response, value: unknown) {
  if (!refusalStatuses.has(response.status)) return false;
  return response.headers.get('x-homehub-dispatch') === 'none' || gatewayRefusal(response.status, value) !== undefined;
}

const replyLimit = 16 * 1024 * 1024;

// `null` for a body that is absent, not UTF-8 or not JSON; a body over the limit is abandoned.
export function boundedJson(
  response: Response,
  limit = replyLimit,
  signal = AbortSignal.timeout(22000),
): Promise<unknown> {
  return readJson(response, signal, limit, true);
}

// A policy refusal is authoritative across the open dashboard. Other
// applications may still be controlled after a local-only refusal.
export function policyError(response: Response, value: unknown) {
  const refusal = gatewayRefusal(response.status, value);
  if (refusal && object(value) && value.reason === 'viewOnly') withdrawControl('view');
  if (refusal) return new RequestError(refusal, response.status, true);
}

export function deviceClient(
  base: string,
  headers: Record<string, string>,
  options: {
    error?: (code: string) => string;
    fallback?: (status: number) => string | undefined;
    renew?: () => Promise<void>;
    timeout?: number;
  } = {},
) {
  return async function request<T>(
    path: string,
    parse: Decoder<T>,
    method = 'GET',
    data?: unknown,
    signal?: AbortSignal,
    delivery?: Pick<RequestInit, 'keepalive'>,
  ) {
    const limit = AbortSignal.timeout(options.timeout ?? 22000);
    const deadline = signal ? AbortSignal.any([signal, limit]) : limit;
    const send = () =>
      serviceFetch(base + path, {
        method,
        keepalive: delivery?.keepalive === true,
        headers: { ...headers, ...(data !== undefined && { 'Content-Type': 'application/json' }) },
        ...(data !== undefined && { body: JSON.stringify(data) }),
        cache: 'no-store',
        signal: deadline,
      });
    let response = await send();
    if (response.status === 401 && options.renew && (method === 'GET' || method === 'HEAD')) {
      await response.body?.cancel().catch(() => {});
      await options.renew();
      signal?.throwIfAborted();
      limit.throwIfAborted();
      response = await send();
    }
    const value = await boundedJson(response, replyLimit, deadline);
    if (!response.ok) {
      const notSent = provesRefusal(response, value);
      const refusal = policyError(response, value);
      if (refusal) throw refusal;
      const detail = object(value) ? value.detail : null;
      const issue = Array.isArray(detail) && object(detail[0]) ? detail[0].msg : detail;
      throw new RequestError(
        str(issue)
          ? (options.error?.(issue) ?? issue.replace(/^Value error, /, ''))
          : (options.fallback?.(response.status) ?? 'לא ניתן להשלים את הפעולה.'),
        response.status,
        notSent,
      );
    }
    return parse(value);
  };
}

export function downloadJson(filename: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
