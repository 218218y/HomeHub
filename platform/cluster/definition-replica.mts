import { DatabaseSync } from 'node:sqlite';
import { isCursor } from './catalog.mts';
import type { Adapter } from './catalog.mts';
import { definitionRecord, document } from './definition-contract.mts';
import type { DefinitionChange } from './definition-contract.mts';

export function checkProfileReferences(definitions: DefinitionChange[]) {
  const profiles = new Set(definitions.filter(row => row.kind === 'profile' && row.value).map(row => row.id));
  if (definitions.some(row => row.kind === 'schedule' && row.value?.profile && !profiles.has(row.value.profile))) {
    throw new Error('Shared definitions refer to a missing profile');
  }
}

export class DefinitionReplica {
  #db: DatabaseSync;
  #scope: string;
  #adapter: Adapter;

  constructor(path: string, scope: { origin: string; home: string; nodeId: string; adapter: Adapter }) {
    this.#db = new DatabaseSync(path);
    this.#scope = JSON.stringify([1, scope.origin, scope.home, scope.nodeId, scope.adapter]);
    this.#adapter = scope.adapter;
    try {
      this.#db.exec(`PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS definition_cursor (singleton INTEGER PRIMARY KEY CHECK (singleton=1), scope TEXT NOT NULL, revision INTEGER);
        CREATE TABLE IF NOT EXISTS definitions (id TEXT PRIMARY KEY, document TEXT NOT NULL);`);
      this.#db.prepare('INSERT OR IGNORE INTO definition_cursor (singleton,scope) VALUES (1,?)').run(this.#scope);
      this.cursor();
    } catch (error) { this.close(); throw error; }
  }

  close() { this.#db.close(); }

  cursor() {
    const row = this.#db.prepare('SELECT scope,revision FROM definition_cursor WHERE singleton=1').get();
    if (!row || row.scope !== this.#scope || (row.revision !== null && !isCursor(row.revision))) {
      throw new Error('Definitions replica has a different scope');
    }
    return row.revision;
  }

  apply(after: number | null, page: unknown) {
    const { adapter, kind, cursor, items } = document(page, ['adapter', 'kind', 'cursor', 'items']);
    if (adapter !== this.#adapter || kind !== (after === null ? 'snapshot' : 'delta') || !isCursor(cursor) ||
        (after !== null && cursor < after) || !Array.isArray(items) || items.length > 1875) throw new Error('Invalid shared definitions page');
    const records = items.map(item => definitionRecord(this.#adapter, item));
    if (new Set(records.map(record => record.id)).size !== records.length ||
        records.some(record => record.revision > cursor || (after === null ? record.value === null : record.revision <= after)) ||
        (after !== null && cursor > after && !records.some(record => record.revision === cursor))) {
      throw new Error('Invalid shared definitions revisions');
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.cursor() !== after) throw new Error('Definitions cursor advanced during fetch');
      if (kind === 'snapshot') this.#db.exec('DELETE FROM definitions');
      const put = this.#db.prepare('INSERT INTO definitions (id,document) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document');
      const remove = this.#db.prepare('DELETE FROM definitions WHERE id=?');
      for (const record of records) {
        if (record.value === null) remove.run(record.id);
        else put.run(record.id, JSON.stringify(record));
      }
      const definitions = this.#db.prepare('SELECT document FROM definitions ORDER BY id').all()
        .map(row => definitionRecord(this.#adapter, JSON.parse(String(row.document))));
      checkProfileReferences(definitions);
      this.#db.prepare('UPDATE definition_cursor SET revision=? WHERE singleton=1').run(cursor);
      this.#db.exec('COMMIT');
      return { adapter: this.#adapter, cursor, items: definitions };
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
}
