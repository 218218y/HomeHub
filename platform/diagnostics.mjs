// @ts-check
import { join } from 'node:path';
import { data, optional, safeId, write } from './paths.mjs';
import { parseActivityLine } from './activity-log.mts';
import { linePrefix } from './request-log.mjs';
import { isComponentId } from './runtime-contract.mts';

const location = join(data, 'process-events.json');
const component = (/** @type {unknown} */ value) => value === 'go2rtc' || isComponentId(value);
const kinds = ['start', 'exit', 'output', 'spawnError'];
const knownErrors = ['EACCES', 'ENOENT', 'EPERM', 'EBUSY', 'EINVAL', 'EMFILE', 'UNKNOWN'];
const signals = ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT'];
/** @type {readonly (readonly [RegExp, string])[]} */
const lineTypes = [
  [/^Error: listen EADDRINUSE\b|^\[Errno 10048\]/, 'addressInUse'],
  [/^Error: .*EACCES\b|^PermissionError\b/, 'accessDenied'],
  [/^Error: .*cannot find module\b/i, 'moduleMissing'],
  [/^Error: .*SQLITE_CORRUPT\b|^sqlite3\.DatabaseError: database disk image is malformed/, 'sqliteCorrupt'],
  [/^OSError: Lighting hardware access is already held by another runtime\.$/, 'lightingHardwareBusy'],
  [/^OSError: Cannot reserve Lighting hardware access\.$/, 'lightingHardwareReservationFailed'],
  [/^Traceback \(most recent call last\):/, 'pythonTraceback'],
  [/^.{0,80}panicked at\b/, 'rustPanic'],
];
const limit = 64000;
let lastWrite = Promise.resolve();

/** @param {Record<string, any>} entry */
function summarize(entry) {
  const integer = (/** @type {unknown} */ value) => (Number.isSafeInteger(value) ? value : null);
  return {
    id: entry.id,
    buildId: entry.buildId,
    date: Number.isFinite(Date.parse(entry.date)) ? entry.date : null,
    kind: kinds.includes(entry.kind) ? entry.kind : null,
    pid: integer(entry.pid),
    exitCode: integer(entry.exitCode),
    signal: signals.includes(entry.signal) ? entry.signal : null,
    errorCode: knownErrors.includes(entry.errorCode) ? entry.errorCode : null,
    stdoutBytes: integer(entry.stdoutBytes),
    stderrBytes: integer(entry.stderrBytes),
    messages: Array.isArray(entry.messages)
      ? entry.messages.filter((/** @type {unknown} */ name) => lineTypes.some(([, label]) => name === label))
      : [],
  };
}

/**
 * @param {string} id
 * @param {string} buildId
 * @param {string} kind
 */
function processEvent(id, buildId, kind, details = {}) {
  if (!component(id) || !safeId(buildId)) return;
  const record = summarize({ ...details, date: new Date().toISOString(), id, buildId, kind });
  const next = lastWrite.then(async () => {
    const prior = await processEvents().catch(() => []);
    await write(location, [...prior.slice(-119), record]);
  });
  lastWrite = next.catch(() => {});
}

/**
 * @param {Pick<import('node:child_process').ChildProcess, 'once' | 'pid'> & { stdout: import('node:stream').Readable | null, stderr: import('node:stream').Readable | null }} child
 * @param {string} id
 * @param {string} buildId
 * @param {unknown} preflight
 * @param {(activity: import('./activity-log.mts').Activity) => void} [activity]
 */
export function observeProcess(child, id, buildId, preflight, activity) {
  if (preflight) {
    child.stdout?.resume();
    child.stderr?.resume();
    return;
  }
  const counts = { stdoutBytes: 0, stderrBytes: 0 };
  const messages = new Set();
  for (const stream of /** @type {const} */ (['stdout', 'stderr'])) {
    let fragment = '';
    let examined = 0;
    child[stream]?.on('data', (/** @type {Buffer} */ bytes) => {
      const count = /** @type {const} */ (`${stream}Bytes`);
      counts[count] = Math.min(limit, counts[count] + bytes.length);
      const lines = (fragment + bytes.toString('utf8')).split(/\r?\n/);
      fragment = (lines.pop() ?? '').slice(0, 1100);
      for (const line of lines) {
        if (stream === 'stdout' && line.startsWith(linePrefix)) {
          const entry = parseActivityLine(line.slice(linePrefix.length));
          if (entry) activity?.(entry);
          continue;
        }
        if (examined >= limit) continue;
        examined += line.length + 1;
        for (const [pattern, name] of lineTypes) {
          if (!messages.has(name) && pattern.test(line.slice(0, 1024))) {
            messages.add(name);
            processEvent(id, buildId, 'output', { pid: child.pid, ...counts, messages: [name] });
            activity?.({ level: 'error', action: 'process', code: name });
          }
        }
      }
    });
  }
  child.once('spawn', () => {
    processEvent(id, buildId, 'start', { pid: child.pid });
    activity?.({ level: 'info', action: 'process', code: 'start' });
  });
  child.once('error', (/** @type {NodeJS.ErrnoException} */ error) =>
    processEvent(id, buildId, 'spawnError', { errorCode: error.code }),
  );
  child.once('close', (exitCode, signal) => {
    processEvent(id, buildId, 'exit', { pid: child.pid, exitCode, signal, ...counts, messages: [...messages] });
    activity?.({ level: exitCode === 0 ? 'info' : 'error', action: 'process', code: 'exit' });
  });
}

export async function processEvents() {
  const list = await optional(location, []);
  return Array.isArray(list)
    ? list
        .filter(entry => entry && component(entry.id) && safeId(entry.buildId))
        .slice(-120)
        .map(summarize)
    : [];
}
