import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mts';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import {
  isRevision,
  previousReceipts,
  replicaScope,
  sendEdits,
  WriteBudget,
  type Edit,
  type InitialValue,
} from './settings-replica.mts';

type Api = Pick<ControlPlane, 'origin' | 'home' | 'dreameAliases' | 'changeDreameAlias'>;
type Alias = { id: number; name: string; alias: string; marks?: { mode: string; passes: number }[] };
type Row = { value: Alias | null; revision: number };
const modes = new Set(['sweep', 'mop', 'both', 'sweepThenMop']);
const idValid = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 0xffffffff;
function aliasId(key: string) {
  const id = Number(key);
  if (!idValid(id) || String(id) !== key) throw new Error('Invalid Dreame alias ID');
  return id;
}

function alias(value: unknown, key: string): Alias | null {
  if (value === null) return null;
  const id = aliasId(key);
  const input = jsonObject(value);
  const { name, alias: label, marks = [] } = input;
  if (
    input.id !== id ||
    typeof name !== 'string' ||
    !name ||
    [...name].length > 200 ||
    typeof label !== 'string' ||
    [...label].length > 40 ||
    label.trim() !== label ||
    /[\x00-\x1f\x7f]/u.test(label) ||
    !Array.isArray(marks) ||
    marks.length > 4 ||
    (!label && !marks.length) ||
    !marks.every(mark => mark && modes.has(mark.mode) && [1, 2, 3].includes(mark.passes)) ||
    new Set(marks.map(mark => mark.mode)).size !== marks.length
  )
    throw new Error('Invalid Dreame alias');
  return {
    id,
    name,
    alias: label,
    ...(marks.length ? { marks: marks.map(mark => ({ mode: mark.mode, passes: mark.passes })) } : {}),
  };
}

function row(value: unknown, key: string): Row {
  const entry = jsonObject(value);
  if (!isRevision(entry.revision, 1)) throw new Error('Invalid alias revision');
  return { value: alias(entry.value, key), revision: entry.revision };
}

async function devices(directory: string, suffix: string) {
  const names = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names
    .filter(name => name.endsWith(suffix))
    .map(name => name.slice(0, -suffix.length))
    .filter(isUuid);
}

export async function syncDreameAliases(directory: string, api: Api) {
  const legacyDirectory = join(directory, 'shortcut-aliases');
  const syncDirectory = join(directory, 'shortcut-alias-sync');
  const scope = replicaScope(api);
  const cloud = jsonObject(await api.dreameAliases());
  const localDevices = new Set([
    ...(await devices(legacyDirectory, '.json')),
    ...(await devices(syncDirectory, '.edits.json')),
    ...(await devices(syncDirectory, '.cloud.json')),
    ...Object.keys(cloud),
  ]);
  // Every robot shares the time and the number of changes of one pass.
  const budget = new WriteBudget();
  let complete = true;
  await fs.mkdir(syncDirectory, { recursive: true });
  for (const device of localDevices) {
    if (!isUuid(device)) throw new Error('Invalid Dreame alias device');
    const file = join(syncDirectory, device + '.cloud.json');
    const previous = jsonObject(await optional(file, {}));
    const items: Record<string, Row> = {};
    for (const [key, value] of Object.entries(jsonObject(cloud[device] ?? {}))) {
      aliasId(key);
      items[key] = row(value, key);
    }
    const edits = jsonObject(await optional(join(syncDirectory, device + '.edits.json'), {}));
    const legacy = await optional(join(legacyDirectory, device + '.json'), []);
    if (!Array.isArray(legacy) || legacy.length > 128) throw new Error('Invalid legacy aliases');
    // Legacy data supplies initial values only. Tombstones prevent re-import.
    const initial = legacy
      .map((value): [string, InitialValue] => [String(jsonObject(value).id), { value, initial: true }])
      .filter(([key]) => aliasId(key) && !Object.hasOwn(edits, key));
    const changes = Object.entries(edits).map(([key, edit]): [string, Edit] => {
      aliasId(key);
      return [key, jsonObject(edit)];
    });
    const result = await sendEdits(
      {
        name: 'Dreame alias',
        value: alias,
        row,
        change: (key, ...change) => api.changeDreameAlias(device, aliasId(key), ...change),
      },
      [...initial, ...changes],
      {
        items,
        receipts: previousReceipts(previous, scope),
        accepts: editScope => editScope === null || editScope === scope,
        budget,
      },
    );
    complete &&= result.complete;
    const next = { scope, items, processed: result.processed };
    if (!isDeepStrictEqual(previous, next)) await write(file, next);
  }
  return complete;
}
