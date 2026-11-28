import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { read, write } from './paths.mjs';
import { snapshotSpec, versionOk } from './schema-contract.mts';

const marker = '.homehub-data.json';
const mismatch = () => Object.assign(new Error('This data schema requires an explicit component migration.'), {
  code: 'DATA_SCHEMA_MISMATCH', expose: true,
});

export function releaseDataSchema(record) {
  const schema = record.dataSchema === undefined ? 1 : record.dataSchema;
  if (!versionOk(schema)) throw mismatch();
  return schema;
}

export function dataLayout(spec, version) {
  const snapshot = snapshotSpec(spec, version);
  if (!snapshot) throw mismatch();
  return snapshot;
}

export function requireDataSchema(spec, first, ...records) {
  const version = releaseDataSchema(first);
  if (records.some(record => releaseDataSchema(record) !== version)) throw mismatch();
  return dataLayout(spec, version);
}

export async function generationSchema(directory) {
  if (!(await fs.lstat(directory)).isDirectory()) throw mismatch();
  const path = join(directory, marker);
  const info = await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return 1;
  if (!info.isFile()) throw mismatch();
  const record = await read(path);
  if (record?.format !== 1 || !versionOk(record.version)) throw mismatch();
  return record.version;
}

export async function requireGeneration(directory, release) {
  if (await generationSchema(directory) !== releaseDataSchema(release)) throw mismatch();
}

// Version increments are an explicit sequence. A partial candidate can be discarded
// without modifying the source generation or recording a completed migration.
export function migrationPlan(from, to, migrations = new Map()) {
  if (!versionOk(from) || !versionOk(to) || to < from || to - from > migrations.size) throw mismatch();
  const steps = [];
  for (let version = from; version < to; version++) {
    const migrate = migrations.get(version);
    if (typeof migrate !== 'function') throw mismatch();
    steps.push(migrate);
  }
  return steps;
}

export async function prepareGeneration(directory, from, to, migrations, validate) {
  for (const migrate of migrationPlan(from, to, migrations)) await migrate(directory);
  if (validate) await validate(directory);
  await write(join(directory, marker), { format: 1, version: to, ...(from !== to && { migratedFrom: from }) });
}
