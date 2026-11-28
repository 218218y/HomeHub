import { join } from 'node:path';
import { optional, safeId, write } from './paths.mjs';

const pending = entry => ['queued', 'running'].includes(entry.status);

export async function operations(directory, run, reportFailure = error => ({
  error: error?.expose ? error.message : 'Operation failed. See the local event log.',
})) {
  const file = join(directory, 'operations.json');
  let records = await optional(file, []);
  if (!Array.isArray(records) || records.some(entry => !entry || !safeId(entry.id) ||
    !['queued', 'running', 'completed', 'failed', 'interrupted'].includes(entry.status))) {
    throw new Error('Invalid operations journal');
  }
  let dirty = records.some(pending);
  if (dirty) {
    const endedAt = new Date().toISOString();
    records = records.map(entry => pending(entry) ? { ...entry, status: 'interrupted', endedAt } : entry);
  }
  let saving = Promise.resolve();
  let journalUnavailable = false;

  function mutate(change, terminal = false) {
    const transaction = saving.then(async () => {
      const next = change(records);
      try { await write(file, next); }
      catch (error) {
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
  function set(id, fields, terminal) {
    return mutate(entries => entries.map(entry => entry.id === id ? { ...entry, ...fields } : entry), terminal);
  }
  const flush = () => dirty || journalUnavailable ? mutate(entries => entries, true) : Promise.resolve();
  await flush();
  async function execute(entry) {
    try { await set(entry.id, { status: 'running', startedAt: new Date().toISOString() }); }
    catch {
      await set(entry.id, { status: 'interrupted', endedAt: new Date().toISOString(), error: 'Maintenance could not start because its journal is unavailable.' }, true);
      return;
    }
    let outcome;
    try {
      outcome = { status: 'completed', result: await run(entry.action, entry.args) };
    } catch (error) {
      let failure;
      try { failure = await reportFailure(error, entry.action, entry.args[0], entry.id); }
      catch { failure = { error: 'Operation failed. Diagnostics are unavailable.' }; }
      outcome = { status: 'failed', ...failure };
    }
    await set(entry.id, { ...outcome, endedAt: new Date().toISOString() }, true);
  }
  return {
    get: id => id ? records.find(entry => entry.id === id) || null : records.toReversed(),
    pending: () => records.some(pending),
    status: () => journalUnavailable ? 'journalUnavailable' : 'ready',
    flush,
    async enqueue(action, args) {
      const entry = { id: crypto.randomUUID().replaceAll('-', ''), action, args, status: 'queued', queuedAt: new Date().toISOString() };
      await mutate(entries => {
        if (entries.filter(pending).length >= 8 ||
            entries.some(other => pending(other) && other.args[0] === args[0])) {
          throw Object.assign(new Error('A maintenance operation is already pending for this component'), { expose: true });
        }
        const completed = entries.filter(other => !pending(other)).slice(-99);
        return [...completed, ...entries.filter(pending), entry];
      });
      void execute(entry);
      return entry;
    },
  };
}
