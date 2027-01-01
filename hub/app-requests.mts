import { clientHeader, cookieNames, type NativeApp } from './frontend/native-shortcut-contract.mts';
import {
  decodeDreameShortcut,
  dreameIdentity,
  dreameShortcutActions,
  type DreameIntent,
  type DreameKind,
  type DreameSettingIntent,
} from './frontend/dreame-shortcut-contract.mts';
import { dreameExchange } from './shortcut-http.mts';
import { traceHeaders } from './request-log.mts';
import { randomUUID } from 'node:crypto';

// How the Hub speaks to the applications on this computer: exactly as the page of each one does.

export type Row = Record<string, unknown>;
export const object = (value: unknown): value is Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(object) : []);
export const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** An application that answered, and refused. */
export class Refused extends Error {
  readonly status: number;
  /** Whether a device may have been spoken to. */
  readonly dispatched: boolean;
  /** What the application said, as a code or in words for a person. */
  readonly reason: string;
  constructor(status: number, dispatched: boolean, reason: string) {
    super('Refused');
    this.status = status;
    this.dispatched = dispatched;
    this.reason = reason;
  }
}

async function answer(response: Response): Promise<unknown> {
  const isJson = /^application\/json\b/i.test(response.headers.get('content-type') ?? '');
  const value: unknown = isJson ? await response.json() : void (await response.body?.cancel());
  if (response.ok) return value;
  const reason = object(value) ? text(value.detail) || text(value.error) : '';
  throw new Refused(response.status, response.headers.get('x-homehub-dispatch') !== 'none', reason);
}

/** The session that a page of an application is given when it opens. */
async function pageCookie(url: string, name: string, signal: AbortSignal) {
  const page = await fetch(url, { redirect: 'error', signal, headers: { 'sec-fetch-site': 'same-origin' } });
  const cookie = page.headers
    .getSetCookie()
    .map(value => value.split(';')[0] ?? '')
    .find(value => value.startsWith(name + '='));
  if (page.ok && cookie) return { page, cookie };
  await page.body?.cancel();
  throw new Error('Session unavailable');
}

export async function askNative(
  app: NativeApp,
  origin: string,
  path: string,
  signal: AbortSignal,
  method = 'GET',
  body?: Row,
) {
  const name = cookieNames[app];
  const headers: Record<string, string> = {
    ...traceHeaders(),
    [clientHeader(app)]: 'web',
    'sec-fetch-site': 'same-origin',
  };
  if (name) {
    const { page, cookie } = await pageCookie(origin + '/', name, signal);
    await page.body?.cancel();
    headers.cookie = cookie;
  }
  if (method !== 'GET') headers.origin = origin;
  if (body) headers['content-type'] = 'application/json';
  return answer(
    await fetch(origin + path, {
      method,
      redirect: 'error',
      signal,
      headers,
      body: body ? JSON.stringify(body) : null,
    }),
  );
}

export async function askCamera(origin: string, path: string, signal: AbortSignal, action = '', body?: Row) {
  return answer(
    await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal,
      headers: {
        ...traceHeaders(),
        origin,
        'sec-fetch-site': 'same-origin',
        ...(body && { 'content-type': 'application/json', 'x-camera-action': action }),
      },
      body: body ? JSON.stringify(body) : null,
    }),
  );
}

/** The robot that is chosen on this computer, and what it reported last. Null while there is none. */
export async function robotSession(origin: string, signal: AbortSignal) {
  const { page, cookie } = await pageCookie(origin + '/api/v1/session', 'dreame_local', signal);
  const session = await answer(page);
  const found = object(session) && object(session.snapshot) ? session.snapshot : {};
  const device = object(found.device) ? found.device : {};
  if (!dreameIdentity(device.id)) return null;
  const snapshot = decodeDreameShortcut(device.id, session);
  const settings = object(found.deviceSettings) ? found.deviceSettings : {};
  const childLock = typeof settings.childLock === 'boolean' ? settings.childLock : undefined;
  return snapshot && { snapshot, cookie, childLock };
}

/** The schedules that the robot itself keeps. */
export async function robotSchedules(origin: string, signal: AbortSignal) {
  const session = await robotSession(origin, signal);
  if (!session) return null;
  const { id, name } = session.snapshot.device;
  const query = new URLSearchParams({
    runtimeDevice: id,
    runtimeGeneration: session.snapshot.runtimeGeneration ?? '',
  });
  const reply = await fetch(origin + '/api/v1/schedules?' + query, {
    redirect: 'error',
    signal,
    headers: { ...traceHeaders(), 'sec-fetch-site': 'same-origin', cookie: session.cookie },
  });
  return { id, name, list: await answer(reply) };
}

type RobotOrder = { kind: DreameKind } | { childLock: boolean };
/** Sends the robot one command, if it can carry it out now, and tells what became of it. */
export async function commandRobot(origin: string, id: string, order: RobotOrder, signal: AbortSignal) {
  const session = await robotSession(origin, signal);
  if (session?.snapshot.device.id !== id) return 'rejected';
  const sent = { id: randomUUID(), issuedAt: Date.now() };
  let intent: DreameIntent | DreameSettingIntent;
  if ('childLock' in order) intent = { ...sent, ...order };
  else {
    if (!dreameShortcutActions(session.snapshot).includes(order.kind)) return 'rejected';
    const run = session.snapshot.sharedRun;
    const shared = run && !run.mapHold && ['pause', 'resume', 'stop'].includes(order.kind);
    intent = { ...sent, ...order, ...(shared && { run: run.id }) };
  }
  const { status, value } = await dreameExchange(origin, id, intent, undefined, signal, false);
  if (status === 409) return 'rejected';
  return status === 200 && 'status' in value ? value.status : '';
}
