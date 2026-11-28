import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { stateDir, optional, read, write } from './paths.mjs';
import { isComponentState } from './component-state.mts';

export const tokenFile = join(stateDir, 'operator.token');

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
export async function state(id) {
  const value = await optional(join(stateDir, id + '.json'), null);
  if (!isComponentState(value)) throw new Error('Invalid component state');
  return value;
}
export const save = (id, config) => write(join(stateDir, id + '.json'), config);
const transactionFile = id => join(stateDir, id + '.transaction.json');
export const readTransaction = id => read(transactionFile(id)).then(record => {
  if (record === null) throw new Error('Invalid version transaction');
  return record;
}, error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
export const beginTransaction = (id, record) => write(transactionFile(id), record);
export const endTransaction = id => fs.rm(transactionFile(id), { force: true });
export const metadata = directory => read(join(directory, 'release.json')).then(record => ({
  buildId: record.buildId, version: record.version, commit: record.commit, dirty: record.dirty,
  builtAt: record.builtAt, apiVersion: record.apiVersion, dataSchema: record.dataSchema ?? 1,
}));
