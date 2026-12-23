import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { stateDir, optional, read, write } from './paths.mjs';
import { isComponentState } from './component-state.mts';
import type { ComponentState, VersionPointer } from './component-state.mts';
import { releaseDataSchema } from './data-schema.mts';
import { isReleaseIdentity } from './release-contract.mts';

export const tokenFile = join(stateDir, 'operator.token');

export async function init(): Promise<void> {
  await fs.mkdir(stateDir, { recursive: true });
  const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  await fs.writeFile(tokenFile, token, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function token(): Promise<string> {
  const value = await fs.readFile(tokenFile, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid operator token');
  return value;
}
export async function state(id: string): Promise<ComponentState | null> {
  const value: unknown = await optional(join(stateDir, id + '.json'), null);
  if (!isComponentState(value)) throw new Error('Invalid component state');
  return value;
}
export const save = (id: string, config: ComponentState): Promise<void> => write(join(stateDir, id + '.json'), config);
const transactionFile = (id: string) => join(stateDir, id + '.transaction.json');

export async function readTransaction(id: string): Promise<unknown> {
  const record: unknown = await read(transactionFile(id)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (record === null) throw new Error('Invalid version transaction');
  return record === undefined ? null : record;
}

export const beginTransaction = (
  id: string,
  record: { from: VersionPointer | null; candidate: VersionPointer },
): Promise<void> => write(transactionFile(id), record);
export const endTransaction = (id: string): Promise<void> => fs.rm(transactionFile(id), { force: true });

export async function metadata(directory: string) {
  const record: unknown = await read(join(directory, 'release.json'));
  const dataSchema = releaseDataSchema(record);
  if (!isReleaseIdentity(record)) throw new Error('Invalid release metadata');
  const { buildId, version, commit, dirty, builtAt, apiVersion } = record;
  return { buildId, version, commit, dirty, builtAt, apiVersion, dataSchema };
}
