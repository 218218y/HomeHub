import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

type Api = Pick<ControlPlane, 'origin' | 'home' | 'dreameAliases' | 'changeDreameAlias'>;
type Alias = { id: number; name: string; alias: string; marks?: { mode: string; passes: number }[] };
type Row = { value: Alias | null; revision: number };
type Receipt = { editId: string; conflict: boolean };
const modes = new Set(['sweep', 'mop', 'both', 'sweepThenMop']);
const idValid = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 0xffffffff;

function alias(value: unknown, id: number): Alias | null {
  if (value === null) return null;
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

function row(value: unknown, id: number): Row {
  const entry = jsonObject(value);
  if (typeof entry.revision !== 'number' || !Number.isSafeInteger(entry.revision) || entry.revision <= 0)
    throw new Error('Invalid alias revision');
  return { value: alias(entry.value, id), revision: entry.revision };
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
  const scope = JSON.stringify([api.origin, api.home]);
  const cloud = jsonObject(await api.dreameAliases());
  const localDevices = new Set([
    ...(await devices(legacyDirectory, '.json')),
    ...(await devices(syncDirectory, '.edits.json')),
    ...(await devices(syncDirectory, '.cloud.json')),
    ...Object.keys(cloud),
  ]);
  let writes = 0;
  let complete = true;
  const deadline = performance.now() + 8000;
  await fs.mkdir(syncDirectory, { recursive: true });
  for (const device of localDevices) {
    if (!isUuid(device)) throw new Error('Invalid Dreame alias device');
    const file = join(syncDirectory, device + '.cloud.json');
    const previous = jsonObject(await optional(file, {}));
    const acknowledged = previous.scope === scope ? jsonObject(previous.processed) : {};
    const items: Record<string, Row> = {};
    const processed: Record<string, Receipt> = {};
    for (const [key, value] of Object.entries(jsonObject(cloud[device] ?? {}))) {
      if (!idValid(Number(key)) || String(Number(key)) !== key) throw new Error('Invalid Dreame alias ID');
      items[key] = row(value, Number(key));
    }
    const edits = jsonObject(await optional(join(syncDirectory, device + '.edits.json'), {}));
    const legacy = await optional(join(legacyDirectory, device + '.json'), []);
    if (!Array.isArray(legacy) || legacy.length > 128) throw new Error('Invalid legacy aliases');
    // Legacy data supplies initial values only. Tombstones prevent re-import.
    for (const value of legacy) {
      const id = Number(jsonObject(value).id);
      if (!idValid(id)) throw new Error('Invalid legacy alias ID');
      if (items[id] || Object.hasOwn(edits, id)) continue;
      if (writes >= 8 || performance.now() >= deadline) {
        complete = false;
        continue;
      }
      writes++;
      const result = jsonObject(await api.changeDreameAlias(device, id, alias(value, id), 0, randomUUID(), null));
      if (result.row !== null) items[id] = row(result.row, id);
    }
    for (const [key, input] of Object.entries(edits)) {
      const id = Number(key);
      const edit = jsonObject(input);
      if (
        !idValid(id) ||
        String(id) !== key ||
        !isUuid(edit.editId) ||
        typeof edit.baseRevision !== 'number' ||
        !Number.isSafeInteger(edit.baseRevision) ||
        edit.baseRevision < 0 ||
        (edit.priorEdit !== null && !isUuid(edit.priorEdit))
      )
        throw new Error('Invalid Dreame alias edit');
      const receipt = acknowledged[key] as Receipt | undefined;
      if (receipt?.editId === edit.editId && typeof receipt.conflict === 'boolean') {
        processed[key] = receipt;
        continue;
      }
      if (edit.editScope !== null && edit.editScope !== scope) continue;
      if (writes >= 8 || performance.now() >= deadline) {
        complete = false;
        continue;
      }
      writes++;
      const result = jsonObject(
        await api.changeDreameAlias(device, id, alias(edit.value, id), edit.baseRevision, edit.editId, edit.priorEdit),
      );
      if (typeof result.conflict !== 'boolean') throw new Error('Invalid Dreame alias mutation result');
      if (result.row !== null) items[key] = row(result.row, id);
      processed[key] = { editId: edit.editId, conflict: result.conflict };
    }
    const next = { scope, items, processed };
    if (!isDeepStrictEqual(previous, next)) await write(file, next);
  }
  return complete;
}
