import { join } from 'node:path';
import { data, optional, safeId, write } from './paths.mts';
import { parseActivityLine } from './activity-log.mts';
import { linePrefix } from './request-log.mts';
import { isComponentId } from './runtime-contract.mts';
import { isRecord } from './record.mts';

const location = join(data, 'process-events.json');
const component = (value: unknown) => value === 'go2rtc' || isComponentId(value);
const kinds = ['start', 'exit', 'output', 'spawnError'];
const knownErrors = ['EACCES', 'ENOENT', 'EPERM', 'EBUSY', 'EINVAL', 'EMFILE', 'UNKNOWN'];
const signals = ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT'];
const lineTypes: readonly (readonly [RegExp, string])[] = [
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

const oneOf = (known: readonly string[], value: unknown) =>
  typeof value === 'string' && known.includes(value) ? value : null;

function summarize(entry: Record<string, unknown>) {
  const integer = (value: unknown) => (Number.isSafeInteger(value) ? value : null);
  return {
    id: entry.id,
    buildId: entry.buildId,
    date: typeof entry.date === 'string' && Number.isFinite(Date.parse(entry.date)) ? entry.date : null,
    kind: oneOf(kinds, entry.kind),
    pid: integer(entry.pid),
    exitCode: integer(entry.exitCode),
    signal: oneOf(signals, entry.signal),
    errorCode: oneOf(knownErrors, entry.errorCode),
    stdoutBytes: integer(entry.stdoutBytes),
    stderrBytes: integer(entry.stderrBytes),
    messages: Array.isArray(entry.messages)
      ? entry.messages.filter((name: unknown) => lineTypes.some(([, label]) => name === label))
      : [],
  };
}

function processEvent(id: string, buildId: string, kind: string, details = {}) {
  if (!component(id) || !safeId(buildId)) return;
  const record = summarize({ ...details, date: new Date().toISOString(), id, buildId, kind });
  const next = lastWrite.then(async () => {
    const prior = await processEvents().catch(() => []);
    await write(location, [...prior.slice(-119), record]);
  });
  lastWrite = next.catch(() => {});
}

const expectedExits = new WeakSet<object>();
/** The supervisor is about to end a process that cannot be asked to stop. That is no fault. */
export const expectExit = (child: object) => {
  expectedExits.add(child);
};

export function observeProcess(
  child: Pick<import('node:child_process').ChildProcess, 'once' | 'pid'> & {
    stdout: import('node:stream').Readable | null;
    stderr: import('node:stream').Readable | null;
  },
  id: string,
  buildId: string,
  preflight: unknown,
  activity?: (activity: import('./activity-log.mts').Activity) => void,
) {
  if (preflight) {
    child.stdout?.resume();
    child.stderr?.resume();
    return;
  }
  const counts = { stdoutBytes: 0, stderrBytes: 0 };
  const messages = new Set();
  for (const stream of ['stdout', 'stderr'] as const) {
    let fragment = '';
    let examined = 0;
    child[stream]?.on('data', (bytes: Buffer) => {
      const count = `${stream}Bytes` as const;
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
  child.once('error', (error: NodeJS.ErrnoException) =>
    processEvent(id, buildId, 'spawnError', { errorCode: error.code }),
  );
  child.once('close', (exitCode, signal) => {
    processEvent(id, buildId, 'exit', { pid: child.pid, exitCode, signal, ...counts, messages: [...messages] });
    activity?.({
      level: exitCode === 0 || expectedExits.has(child) ? 'info' : 'error',
      action: 'process',
      code: 'exit',
    });
  });
}

export async function processEvents() {
  const list = await optional(location, []);
  return Array.isArray(list)
    ? list
        .filter(entry => isRecord(entry) && component(entry.id) && safeId(entry.buildId))
        .slice(-120)
        .map(summarize)
    : [];
}
