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
  if (records.some(pending)) {
    const endedAt = new Date().toISOString();
    records = records.map(entry => pending(entry) ? { ...entry, status: 'interrupted', endedAt } : entry);
    await write(file, records);
  }
  let saving = Promise.resolve();

  function mutate(change) {
    const transaction = saving.then(async () => {
      const next = change(records);
      await write(file, next);
      records = next;
    });
    saving = transaction.catch(() => {});
    return transaction;
  }
  function set(id, fields) {
    return mutate(entries => entries.map(entry => entry.id === id ? { ...entry, ...fields } : entry));
  }
  async function execute(entry) {
    await set(entry.id, { status: 'running', startedAt: new Date().toISOString() });
    let outcome;
    try {
      outcome = { status: 'completed', result: await run(entry.action, entry.args) };
    } catch (error) {
      outcome = { status: 'failed', ...await reportFailure(error, entry.action, entry.args[0], entry.id) };
    }
    await set(entry.id, { ...outcome, endedAt: new Date().toISOString() });
  }
  return {
    get: id => id ? records.find(entry => entry.id === id) || null : records.toReversed(),
    pending: () => records.some(pending),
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
      void execute(entry).catch(async () => {
        try { await set(entry.id, { status: 'interrupted', endedAt: new Date().toISOString() }); } catch {}
      });
      return entry;
    },
  };
}
