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
export type CommandOutcome = { state: typeof commandStates[number]; code: string; retryable: boolean };
export function optionalOutcome(value: unknown): value is CommandOutcome | undefined {
  return value === undefined || (object(value) && commandStates.some(state => state === value.state) &&
    str(value.code) && bool(value.retryable) && (!value.retryable || value.state === 'rejected'));
}

export const appMount = (name: string) => location.pathname.startsWith('/apps/' + name + '/') ? '/apps/' + name : '';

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

export function pageRole(): PageRole {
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
    const response = await fetch('/api/v1/status', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    const value: unknown = await response.json();
    if (response.ok && object(value) && accountRole(value.role)) reportedRole = value.role;
  } catch { /* The role stays unknown and the page stays read-only. */ }
}

export const viewOnlyPage = () => pageRole() !== 'control';
export const viewOnlyNotice = () => pageRole() === 'unknown'
  ? 'לא ניתן לברר כרגע את הרשאות החשבון, ולכן השליטה במכשירים מושבתת. רעננו את הדף.'
  : 'החשבון מוגדר לצפייה בלבד. השליטה במכשירים אינה זמינה.';

// The HomeHub gateway names why it refused a request made through the site.
export function gatewayRefusal(status: number, value: unknown) {
  if (status !== 403 || !object(value)) return undefined;
  return value.reason === 'viewOnly' ? 'החשבון מוגדר לצפייה בלבד.' :
    value.reason === 'homeOnly' ? 'הפעולה זמינה רק במחשב שבבית.' : undefined;
}

// An answer from the service that refused or failed a request. A request that
// ended without a usable answer (timeout, dropped connection, malformed reply)
// throws something else, and a write in that state may still have been applied.
export class RequestError extends Error {
  // Declared explicitly: Node runs this file in strip-only mode, which has no parameter properties.
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}
export const refusedRequest = (error: unknown) =>
  error instanceof RequestError && error.status >= 400 && error.status < 500;

export function deviceClient(base: string, headers: Record<string, string>, options: {
  error?: (code: string) => string;
  fallback?: (status: number) => string | undefined;
  renew?: () => Promise<void>;
  timeout?: number;
} = {}) {
  return async function request<T>(path: string, parse: Decoder<T>, method = 'GET', data?: unknown, signal?: AbortSignal) {
    const limit = AbortSignal.timeout(options.timeout ?? 22000);
    const send = () => fetch(base + path, { method, headers: { ...headers, ...(data !== undefined && { 'Content-Type': 'application/json' }) },
      body: data === undefined ? undefined : JSON.stringify(data), cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, limit]) : limit });
    let response = await send();
    if (response.status === 401 && options.renew && (method === 'GET' || method === 'HEAD')) {
      await response.body?.cancel().catch(() => {});
      await options.renew();
      signal?.throwIfAborted();
      limit.throwIfAborted();
      response = await send();
    }
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const refusal = gatewayRefusal(response.status, value);
      if (refusal) throw new RequestError(refusal, response.status);
      const detail = object(value) ? value.detail : null;
      const issue = Array.isArray(detail) && object(detail[0]) ? detail[0].msg : detail;
      throw new RequestError(str(issue) ? options.error?.(issue) ?? issue.replace(/^Value error, /, '')
        : options.fallback?.(response.status) ?? 'לא ניתן להשלים את הפעולה.', response.status);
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
