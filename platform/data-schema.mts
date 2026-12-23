import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { read, write } from './paths.mts';
import { snapshotSpec, versionOk } from './schema-contract.mts';
import type { ComponentSchema, SnapshotSpec } from './schema-contract.mts';
import type { DataTransform } from './data-migrations.mts';

const marker = '.homehub-data.json';
const mismatch = () =>
  Object.assign(new Error('This data schema requires an explicit component migration.'), {
    code: 'DATA_SCHEMA_MISMATCH',
    expose: true,
  });

export function releaseDataSchema(record: unknown): number {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) throw mismatch();
  const schema = 'dataSchema' in record && record.dataSchema !== undefined ? record.dataSchema : 1;
  if (!versionOk(schema)) throw mismatch();
  return schema;
}

export function dataLayout(spec: ComponentSchema, version: number): SnapshotSpec {
  const snapshot = snapshotSpec(spec, version);
  if (!snapshot) throw mismatch();
  return snapshot;
}

export function requireDataSchema(spec: ComponentSchema, first: unknown, ...records: unknown[]): SnapshotSpec {
  const version = releaseDataSchema(first);
  if (records.some(record => releaseDataSchema(record) !== version)) throw mismatch();
  return dataLayout(spec, version);
}

export async function generationSchema(directory: string): Promise<number> {
  if (!(await fs.lstat(directory)).isDirectory()) throw mismatch();
  const path = join(directory, marker);
  const info = await fs.lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return 1;
  if (!info.isFile()) throw mismatch();
  const record: unknown = await read(path);
  if (
    typeof record !== 'object' ||
    record === null ||
    !('format' in record) ||
    record.format !== 1 ||
    !('version' in record) ||
    !versionOk(record.version)
  )
    throw mismatch();
  return record.version;
}

export async function requireGeneration(directory: string, release: unknown): Promise<void> {
  if ((await generationSchema(directory)) !== releaseDataSchema(release)) throw mismatch();
}

// Version increments are an explicit sequence. A partial candidate can be discarded
// without modifying the source generation or recording a completed migration.
export function migrationPlan(
  from: unknown,
  to: unknown,
  migrations: ReadonlyMap<number, DataTransform> = new Map(),
): DataTransform[] {
  if (!versionOk(from) || !versionOk(to) || to < from || to - from > migrations.size) throw mismatch();
  const steps = [];
  for (let version = from; version < to; version++) {
    const migrate = migrations.get(version);
    if (typeof migrate !== 'function') throw mismatch();
    steps.push(migrate);
  }
  return steps;
}

export async function prepareGeneration(
  directory: string,
  from: number,
  to: number,
  migrations?: ReadonlyMap<number, DataTransform>,
  validate?: DataTransform,
): Promise<void> {
  for (const migrate of migrationPlan(from, to, migrations)) await migrate(directory);
  if (validate) await validate(directory);
  await write(join(directory, marker), { format: 1, version: to, ...(from !== to && { migratedFrom: from }) });
}
