import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Adapter } from './catalog.mts';
import { definitionChange } from './definition-contract.mts';
import type { DefinitionChange } from './definition-contract.mts';
import { checkProfileReferences } from './definition-replica.mts';
import { isUuid, jsonObject } from './control-plane.mts';

function definitionId(adapter: Adapter, kind: DefinitionChange['kind'], sourceId: string) {
  if (isUuid(sourceId)) return sourceId;
  // UUIDv5 gives existing backup IDs a stable mapping without changing their component storage.
  const namespace = Buffer.from('03cc7a3fd86a4136b120caf3aa362adf', 'hex');
  const hash = createHash('sha1').update(namespace).update(JSON.stringify([adapter, kind, sourceId])).digest();
  hash[6] = (hash.readUInt8(6) & 0x0f) | 0x50;
  hash[8] = (hash.readUInt8(8) & 0x3f) | 0x80;
  return [hash.subarray(0, 4), hash.subarray(4, 6), hash.subarray(6, 8), hash.subarray(8, 10), hash.subarray(10, 16)]
    .map(part => part.toString('hex')).join('-');
}

function wallClock(value: unknown) {
  if (typeof value !== 'string' || !/^\d\d:\d\d(?::00(?:\.0{1,6})?)?$/.test(value)) throw new Error('Invalid source wall clock');
  return value.slice(0, 5);
}

export function definitionsPreview(adapter: Adapter, path: string, bindings: unknown) {
  const deviceIds = new Map(Object.entries(jsonObject(bindings)));
  if ([...deviceIds.values()].some(id => !isUuid(id)) || new Set(deviceIds.values()).size !== deviceIds.size) {
    throw new Error('Invalid catalog bindings');
  }
  const bound = (vendorRef: unknown) => {
    const id = typeof vendorRef === 'string' ? deviceIds.get(vendorRef) : undefined;
    if (!isUuid(id)) throw new Error('A source device has no approved catalog binding');
    return id;
  };
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 3000; BEGIN');
    const schedules = adapter === 'climate' ? source.prepare('SELECT id,body FROM schedules ORDER BY id LIMIT 1876').all()
      : source.prepare("SELECT id,data AS body FROM records WHERE kind='schedules' ORDER BY id LIMIT 1876").all();
    const named = adapter === 'climate' ? source.prepare('SELECT id,body FROM groups ORDER BY id LIMIT 1876').all()
      : source.prepare("SELECT id,data AS body FROM records WHERE kind='profiles' ORDER BY id LIMIT 1876").all();
    if (schedules.length + named.length > 1875) throw new Error('Shared definitions preview exceeded the lab limit');
    const selected: DefinitionChange[] = [];
    for (const row of named) {
      const data = jsonObject(JSON.parse(String(row.body)));
      const id = String(row.id);
      if (adapter === 'lighting') {
        selected.push(definitionChange(adapter, { id: definitionId(adapter, 'profile', id), kind: 'profile',
          value: { name: data.name, action: data.action, icon: data.icon, favorite: data.favorite } }));
      } else {
        const actions = Object.fromEntries(Object.entries(jsonObject(data.actions)).map(([vendor, action]) => [bound(vendor), action]));
        selected.push(definitionChange(adapter, { id: definitionId(adapter, 'group', id), kind: 'group', value: { name: data.name, actions } }));
      }
    }
    for (const row of schedules) {
      const saved = jsonObject(JSON.parse(String(row.body)));
      const settings = adapter === 'lighting' ? jsonObject(saved.form) : saved;
      const profile = typeof settings.profile === 'string' ? definitionId(adapter, 'profile', settings.profile) : null;
      const recurring = settings.kind !== 'once';
      if (!Array.isArray(saved.devices) || (recurring && !Array.isArray(settings.days))) {
        throw new Error('Shared schedule is missing its recorded devices or weekdays');
      }
      selected.push(definitionChange(adapter, { id: definitionId(adapter, 'schedule', String(row.id)), kind: 'schedule', value: {
        name: settings.name, devices: [...new Set(saved.devices.map(bound))].sort(), cadence: settings.kind, enabled: settings.enabled,
        days: Array.isArray(settings.days) && recurring ? [...new Set(settings.days)].sort((a, b) => Number(a) - Number(b)) : [],
        time: recurring ? wallClock(settings.time) : null, end: settings.kind === 'range' ? wallClock(settings.end) : null,
        at: recurring ? null : settings.at, profile, action: profile ? null : saved.action,
        pausedUntil: settings.paused_until ?? null, skipUtc: saved.skip ?? null,
      } }));
    }
    if (new Set(selected.map(row => row.id)).size !== selected.length) throw new Error('Preview has conflicting shared definition IDs');
    checkProfileReferences(selected);
    return selected;
  } finally { source.close(); }
}
