// @ts-check
// One line for every action, in the format of docs/activity-log.md. An application writes it to its
// standard output; Platform adds the time and the component and owns the only file.
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestHeader = 'x-homehub-request';
export const linePrefix = 'homehub-log ';
const identifier = /^[a-f0-9]{32}$/;
/** @type {AsyncLocalStorage<string>} */
const current = new AsyncLocalStorage();

/** @typedef {{ level?: 'info' | 'warn' | 'error', action: string, code: string, request?: string | undefined, run?: string, ms?: number }} Activity */

export const newRequestId = () => crypto.randomUUID().replaceAll('-', '');

/** Only fixed route words are kept: an identifier, a name or a ticket in the path is not. @param {string} path */
export function routeName(path) {
  const words = (path.split(/[?#]/, 1)[0] ?? '').split('/').slice(1, 11);
  return (
    '/' + words.map(word => (/^(?:[a-z]{1,24}(?:-[a-z]{1,24}){0,3}|v\d)$/.test(word) || !word ? word : ':id')).join('/')
  ).slice(0, 100);
}

/** @param {number} status @returns {'info' | 'warn' | 'error'} */
export const statusLevel = status => (status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info');

let guarded = false;
/** @param {Activity} activity */
export function logActivity(activity) {
  if (process.env.HOMEHUB_LOG !== '1') return;
  // The log is never a reason to stop: without a reader the line is lost.
  if (!guarded) {
    guarded = true;
    process.stdout.on('error', () => {});
  }
  process.stdout.write(linePrefix + JSON.stringify({ level: 'info', request: current.getStore(), ...activity }) + '\n');
}

/** For a request that this action sends to another component. @returns {Record<string, string>} */
export function traceHeaders() {
  const request = current.getStore();
  return request ? { [requestHeader]: request } : {};
}

/**
 * Runs an application's handler for a request. An action, unlike a read, gets one line and an ID: the
 * one that the gateway or the Hub gave it, or a new one.
 * @template T
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {() => T} handle
 */
export function observeRequest(req, res, handle) {
  const method = req.method ?? '';
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return handle();
  const given = req.headers[requestHeader];
  const request = typeof given === 'string' && identifier.test(given) ? given : newRequestId();
  const started = performance.now();
  res.setHeader('X-HomeHub-Request', request);
  res.once('close', () =>
    logActivity({
      request,
      action: method + ' ' + routeName(req.url ?? ''),
      ms: Math.round(performance.now() - started),
      ...(res.writableFinished
        ? { level: statusLevel(res.statusCode), code: 'http' + res.statusCode }
        : { level: 'warn', code: 'aborted' }),
    }),
  );
  return current.run(request, handle);
}
