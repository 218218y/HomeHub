import { join } from 'node:path';
import { optional, safeId, write } from './paths.mts';
import { safelyReportFailure } from './rpc.mts';
import type { Failure } from './rpc.mts';

const statuses = ['queued', 'running', 'completed', 'failed', 'interrupted'] as const;
type Status = (typeof statuses)[number];
type Entry = Partial<Failure> & {
  id: string;
  action: string;
  args: string[];
  status: Status;
  clientRequest?: boolean;
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
  result?: unknown;
};
const pending = (entry: Entry) => entry.status === 'queued' || entry.status === 'running';
const requestTTL = 24 * 60 * 60 * 1000;
// A legacy supervisor interprets the ff namespace as a far-future timestamp
// and refuses to accept those IDs as new requests.
const requestTime = (id: string) => Number.parseInt(id.startsWith('ff') ? id.slice(2, 14) : id.slice(0, 12), 16);
const protect = (entry: Entry, cutoff: number) => entry.clientRequest === true && requestTime(entry.id) >= cutoff;
const invalidRequest = (message: string) => Object.assign(new Error(message), { expose: true });

function validEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  return (
    safeId(item.id) &&
    typeof item.action === 'string' &&
    Array.isArray(item.args) &&
    item.args.every(arg => typeof arg === 'string') &&
    statuses.some(status => status === item.status) &&
    (item.clientRequest === undefined || typeof item.clientRequest === 'boolean') &&
    ['queuedAt', 'startedAt', 'endedAt', 'error', 'errorId', 'errorCode'].every(
      key => item[key] === undefined || typeof item[key] === 'string',
    )
  );
}

export async function operations(
  directory: string,
  run: (action: string, args: string[]) => unknown,
  reportFailure: (
    error: unknown,
    action: string,
    component: string | undefined,
    id: string,
  ) => Failure | Promise<Failure> = error => ({
    error:
      error instanceof Error && 'expose' in error && error.expose
        ? error.message
        : 'Operation failed. See the local event log.',
  }),
  progress: (entry: Readonly<Pick<Entry, 'id' | 'action' | 'args'>>, code: string) => void = () => {},
) {
  const file = join(directory, 'operations.json');
  const expiration = join(directory, 'operations-expiry.json');
  const input: unknown = await optional(file, []);
  if (
    !Array.isArray(input) ||
    !input.every(validEntry) ||
    new Set(input.map(entry => entry.id)).size !== input.length
  ) {
    throw new Error('Invalid operations journal');
  }
  const checkpoint: unknown = await optional(expiration, { format: 1, cutoff: 0 });
  if (
    !checkpoint ||
    typeof checkpoint !== 'object' ||
    !('format' in checkpoint) ||
    checkpoint.format !== 1 ||
    !('cutoff' in checkpoint) ||
    typeof checkpoint.cutoff !== 'number' ||
    !Number.isSafeInteger(checkpoint.cutoff) ||
    checkpoint.cutoff < 0
  ) {
    throw new Error('Invalid operations expiry checkpoint');
  }
  let cutoff = checkpoint.cutoff;
  let observedCutoff = cutoff;
  let records: Entry[] = input;
  let dirty = records.some(pending);
  if (dirty) {
    const endedAt = new Date().toISOString();
    records = records.map(entry => (pending(entry) ? { ...entry, status: 'interrupted', endedAt } : entry));
  }
  let saving = Promise.resolve();
  let journalUnavailable = false;
  let expiryUnavailable = false;

  function mutate(change: (entries: Entry[]) => Entry[] | Promise<Entry[]>, terminal = false) {
    const transaction = saving.then(async () => {
      const next = await change(records);
      if (next === records && !dirty && !journalUnavailable) return;
      try {
        await write(file, next);
      } catch (error) {
        journalUnavailable = true;
        if (!terminal) throw error;
        records = next;
        dirty = true;
        return;
      }
      records = next;
      dirty = false;
      journalUnavailable = false;
    });
    saving = transaction.catch(() => {});
    return transaction;
  }
  function set(id: string, fields: Partial<Entry>, terminal = false) {
    return mutate(entries => entries.map(entry => (entry.id === id ? { ...entry, ...fields } : entry)), terminal);
  }
  const flush = () =>
    dirty || journalUnavailable || expiryUnavailable
      ? mutate(async entries => {
          if (expiryUnavailable) {
            try {
              await advanceExpiry(Date.now());
            } catch {
              /* Keep retrying the expiry checkpoint without interrupting the supervisor. */
            }
          }
          return entries;
        }, true)
      : Promise.resolve();
  await flush();
  async function advanceExpiry(now: number) {
    observedCutoff = Math.max(observedCutoff, now - requestTTL);
    const next = observedCutoff;
    if (next <= cutoff) return;
    try {
      // Publish the rejection boundary before making any expired entry
      // eligible for rotation. The legacy record array stays readable.
      await write(expiration, { format: 1, cutoff: next });
      cutoff = next;
      expiryUnavailable = false;
    } catch (error) {
      expiryUnavailable = true;
      throw error;
    }
  }
  async function execute(entry: Entry) {
    try {
      await set(entry.id, { status: 'running', startedAt: new Date().toISOString() });
    } catch {
      await set(
        entry.id,
        {
          status: 'interrupted',
          endedAt: new Date().toISOString(),
          error: 'Maintenance could not start because its journal is unavailable.',
        },
        true,
      );
      return;
    }
    progress(entry, 'started');
    let outcome: { status: 'completed'; result: unknown } | ({ status: 'failed' } & Failure);
    try {
      outcome = { status: 'completed', result: await run(entry.action, entry.args) };
    } catch (error) {
      const failure = await safelyReportFailure(() => reportFailure(error, entry.action, entry.args[0], entry.id));
      outcome = { status: 'failed', ...failure };
    }
    progress(entry, outcome.status === 'failed' ? (outcome.errorCode ?? 'failed') : 'completed');
    await set(entry.id, { ...outcome, endedAt: new Date().toISOString() }, true);
  }
  return {
    get: (id?: string) => (id ? records.find(entry => entry.id === id) || null : records.toReversed().slice(0, 100)),
    pending: () => records.some(pending),
    status: () => (journalUnavailable || expiryUnavailable ? 'journalUnavailable' : 'ready'),
    flush,
    async enqueue(action: string, args: string[], requestId?: string) {
      let entry: Entry | undefined;
      let existing: Entry | undefined;
      await mutate(async entries => {
        const now = Date.now();
        await advanceExpiry(now);
        if (requestId !== undefined) {
          if (!safeId(requestId)) throw invalidRequest('Invalid maintenance request ID');
          existing = entries.find(item => item.id === requestId);
          if (existing) {
            if (
              !existing.clientRequest ||
              existing.action !== action ||
              existing.args.length !== args.length ||
              existing.args.some((arg, index) => arg !== args[index])
            ) {
              throw invalidRequest('Maintenance request ID already belongs to another action');
            }
            return entries;
          }
          if (!requestId.startsWith('ff')) throw invalidRequest('Legacy maintenance request cannot be replayed');
          const issued = requestTime(requestId);
          if (issued < cutoff || issued > now + 60_000) throw invalidRequest('Maintenance request has expired');
          if (entries.filter(item => protect(item, cutoff)).length >= 512) {
            throw invalidRequest('Maintenance request limit reached');
          }
        }
        if (entries.filter(pending).length >= 8 || entries.some(other => pending(other) && other.args[0] === args[0])) {
          throw invalidRequest('A maintenance operation is already pending for this component');
        }
        const recent = new Set(entries.filter(other => !pending(other)).slice(-99));
        entry = {
          id: requestId ?? crypto.randomUUID().replaceAll('-', ''),
          action,
          args: [...args],
          status: 'queued',
          queuedAt: new Date(now).toISOString(),
          ...(requestId && { clientRequest: true }),
        };
        return [...entries.filter(other => pending(other) || recent.has(other) || protect(other, cutoff)), entry];
      });
      if (existing) return existing;
      if (!entry) throw new Error('Maintenance request was not recorded');
      void execute(entry);
      return entry;
    },
  };
}
