import { DatabaseSync } from 'node:sqlite';
import { isUuid, jsonObject } from './control-plane.mts';

export type Adapter = 'climate' | 'lighting';
export type DeviceMetadata = { adapter: Adapter; vendorRef: string; name: string; room: string };
type Device = { id: string; revision: number; value: DeviceMetadata | null };
type CatalogPage = { kind: 'snapshot' | 'delta'; cursor: number; items: Device[] };
export type CatalogMutation = {
  mutationId: string;
  id: string;
  expectedRevision: number;
  value: DeviceMetadata | null;
};

export function label(value: unknown, allowEmpty = false): value is string {
  return (
    typeof value === 'string' &&
    (allowEmpty || value.length > 0) &&
    Array.from(value).length <= 80 &&
    value === value.replace(/^ +| +$/g, '') &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value)
  );
}

export function deviceMetadata(input: unknown): DeviceMetadata {
  const { adapter, vendorRef, name, room, ...unknownFields } = jsonObject(input);
  if (
    (adapter !== 'climate' && adapter !== 'lighting') ||
    typeof vendorRef !== 'string' ||
    !(adapter === 'climate' ? /^[a-f0-9]{12}$/ : /^0x[a-f0-9]{1,32}$/).test(vendorRef) ||
    !label(name) ||
    !label(room, true) ||
    Object.keys(unknownFields).length
  )
    throw new Error('Invalid catalog metadata');
  return { adapter, vendorRef, name, room };
}

export function isCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function deviceRecord(input: unknown): Device {
  const { id, revision, value } = jsonObject(input);
  if (!isUuid(id) || !isCursor(revision) || revision === 0) throw new Error('Invalid catalog device revision');
  return { id, revision, value: value === null ? null : deviceMetadata(value) };
}

export function catalogMutation(input: unknown): CatalogMutation {
  const { mutationId, id, expectedRevision, value, ...unknownFields } = jsonObject(input);
  if (
    !isUuid(mutationId) ||
    !isUuid(id) ||
    !isCursor(expectedRevision) ||
    (value === null && expectedRevision === 0) ||
    Object.keys(unknownFields).length
  )
    throw new Error('Invalid catalog mutation');
  return { mutationId, id, expectedRevision, value: value === null ? null : deviceMetadata(value) };
}

export function catalogResult(input: unknown) {
  const { status, current } = jsonObject(input);
  if ((status !== 'applied' && status !== 'conflict') || (status === 'applied' && current === null)) {
    throw new Error('Invalid catalog mutation receipt');
  }
  return { status, current: current === null ? null : deviceRecord(current) };
}

export function validatedCatalog(input: unknown, after: number | null): CatalogPage {
  const { kind, cursor, items } = jsonObject(input);
  if (
    (kind !== 'snapshot' && kind !== 'delta') ||
    !isCursor(cursor) ||
    (after !== null && cursor < after) ||
    !Array.isArray(items) ||
    items.length > (kind === 'snapshot' ? 200 : 256)
  ) {
    throw new Error('Invalid catalog page');
  }
  const records = items.map(deviceRecord);
  if (kind === 'delta') {
    if (
      after === null ||
      records.some((item, index) => item.revision !== after + index + 1) ||
      cursor !== after + records.length
    ) {
      throw new Error('Gap in catalog changes');
    }
  } else if (
    records.some(item => !item.value || item.revision > cursor) ||
    new Set(records.map(item => item.id)).size !== records.length
  ) {
    throw new Error('Invalid catalog snapshot');
  }
  return { kind, cursor, items: records };
}

export class CatalogReplica {
  #db: DatabaseSync;
  #scope: string;

  constructor(path: string, binding: { origin: string; home: string; nodeId: string }) {
    this.#db = new DatabaseSync(path);
    this.#scope = JSON.stringify([1, binding.origin, binding.home, binding.nodeId]);
    try {
      this.#db.exec(`PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS replica (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), scope TEXT, cursor INTEGER);
        CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, document TEXT NOT NULL);`);
      this.#db.prepare('INSERT OR IGNORE INTO replica (singleton, scope) VALUES (1, ?)').run(this.#scope);
      this.cursor();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  cursor() {
    const row = this.#db.prepare('SELECT scope, cursor FROM replica WHERE singleton = 1').get();
    if (!row || row.scope !== this.#scope || (row.cursor !== null && !isCursor(row.cursor))) {
      throw new Error('Catalog replica does not match this cluster profile');
    }
    return row.cursor;
  }

  apply(after: number | null, input: unknown) {
    const page = validatedCatalog(input, after);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.cursor() !== after) throw new Error('Catalog cursor advanced during fetch');
      if (page.kind === 'snapshot') this.#db.exec('DELETE FROM devices');
      const upsert = this.#db.prepare(
        'INSERT INTO devices (id, document) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document',
      );
      const remove = this.#db.prepare('DELETE FROM devices WHERE id = ?');
      for (const item of page.items) {
        if (item.value === null) remove.run(item.id);
        else upsert.run(item.id, JSON.stringify(item));
      }
      this.#db.prepare('UPDATE replica SET cursor = ? WHERE singleton = 1').run(page.cursor);
      const items = this.#db
        .prepare('SELECT document FROM devices ORDER BY id')
        .all()
        .map(row => deviceRecord(JSON.parse(String(row.document))));
      this.#db.exec('COMMIT');
      return { cursor: page.cursor, items };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function inventoryPreview(adapter: Adapter, path: string) {
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 3000; BEGIN');
    if (adapter === 'climate') {
      const rows = source.prepare('SELECT id, body FROM devices ORDER BY id LIMIT 201').all();
      if (rows.length > 200) throw new Error('Lab device catalog limit reached');
      return rows.flatMap(row => {
        const { name, area, hidden } = jsonObject(JSON.parse(String(row.body)));
        if (hidden === true) return [];
        return deviceMetadata({ adapter, vendorRef: row.id, name, room: area ?? '' });
      });
    }
    const rows = source
      .prepare("SELECT id, data FROM records WHERE kind = 'settings' AND id IN ('device', 'name')")
      .all();
    const device = rows.find(row => row.id === 'device');
    if (!device) return [];
    const { id } = jsonObject(JSON.parse(String(device.data)));
    const name = rows.find(row => row.id === 'name');
    return [
      deviceMetadata({ adapter, vendorRef: id, name: name ? JSON.parse(String(name.data)) : 'המנורה שלי', room: '' }),
    ];
  } finally {
    source.close();
  }
}
