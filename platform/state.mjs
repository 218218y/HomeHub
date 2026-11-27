import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { data, stateDir, optional, read, safeId, write } from './paths.mjs';

export const tokenFile = join(stateDir, 'operator.token');
export const eventFile = join(data, 'events.json');

export async function init() {
  await fs.mkdir(stateDir, { recursive: true });
  const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  await fs.writeFile(tokenFile, token, { flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function token() {
  const value = await fs.readFile(tokenFile, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid operator token');
  return value;
}
const validRecord = record => record && safeId(record.buildId) && safeId(record.generation);
export const validateState = value => value === null || Boolean(value && validRecord(value.active) &&
  (value.previous === null || validRecord(value.previous)) && ['running', 'stopped'].includes(value.desired));
export async function state(id) {
  const value = await optional(join(stateDir, id + '.json'), null);
  if (!validateState(value)) throw new Error('Invalid component state');
  return value;
}
export const save = (id, config) => write(join(stateDir, id + '.json'), config);
const transactionFile = id => join(stateDir, id + '.transaction.json');
export const pendingTransaction = id => optional(transactionFile(id), null);
export const beginTransaction = (id, record) => write(transactionFile(id), record);
export const endTransaction = id => fs.rm(transactionFile(id), { force: true });
export const metadata = directory => read(join(directory, 'release.json')).then(record => ({
  buildId: record.buildId, version: record.version, commit: record.commit, dirty: record.dirty,
  builtAt: record.builtAt, apiVersion: record.apiVersion, dataSchema: record.dataSchema ?? 1,
}));
let pending = Promise.resolve();
export function event(id, action, outcome) {
  const entry = { date: new Date().toISOString(), id, action, outcome };
  const current = pending.then(async () => {
    const events = await optional(eventFile, []);
    await write(eventFile, [...events.slice(-149), entry]);
  });
  pending = current.catch(() => {});
  return current;
}
export function events() { return optional(eventFile, []); }
