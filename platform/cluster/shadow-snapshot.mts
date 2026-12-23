import { isCursor, validatedCatalog } from './catalog.mts';
import { definitionRecord, document } from './definition-contract.mts';
import { checkProfileReferences } from './definition-replica.mts';

export type ShadowRevisions = { catalog: number; climate: number; lighting: number };

function definitions(input: unknown, adapter: 'climate' | 'lighting', revision: number, devices: Set<string>) {
  const { adapter: owner, kind, cursor, items } = document(input, ['adapter', 'kind', 'cursor', 'items']);
  if (owner !== adapter || kind !== 'snapshot' || cursor !== revision || !Array.isArray(items) || items.length > 1875) {
    throw new Error('Invalid shadow definitions');
  }
  const rows = items.map(item => definitionRecord(adapter, item));
  if (new Set(rows.map(item => item.id)).size !== rows.length) throw new Error('Duplicate shadow definition');
  checkProfileReferences(rows);
  for (const record of rows) {
    if (!record.value || record.revision > revision) throw new Error('Invalid shadow definition revision');
    const targets =
      record.kind === 'schedule'
        ? record.value.devices
        : record.kind === 'group'
          ? Object.keys(record.value.actions)
          : [];
    if (targets.some(id => !devices.has(id))) throw new Error('Shadow definition has no catalog device');
  }
  return rows;
}

export function shadowSnapshot(input: unknown, known: ShadowRevisions | null) {
  if (input !== null && typeof input === 'object' && 'state' in input && input.state === 'pending') {
    document(input, ['state']);
    return { state: 'pending' as const };
  }
  const { state, revisions: raw, snapshot } = document(input, ['state', 'revisions', 'snapshot']);
  if (state !== 'approved') throw new Error('Invalid shadow membership');
  const { catalog, climate, lighting } = document(raw, ['catalog', 'climate', 'lighting']);
  if (
    !isCursor(catalog) ||
    !isCursor(climate) ||
    !isCursor(lighting) ||
    (known && (catalog < known.catalog || climate < known.climate || lighting < known.lighting))
  ) {
    throw new Error('Invalid shadow revisions');
  }
  const revisions = { catalog, climate, lighting };
  if (snapshot === null) {
    if (!known || known.catalog !== catalog || known.climate !== climate || known.lighting !== lighting) {
      throw new Error('Missing changed shadow snapshot');
    }
    return { state: 'approved' as const, revisions, snapshot };
  }
  const snaps = document(snapshot, ['catalog', 'climate', 'lighting']);
  const inventory = validatedCatalog(snaps.catalog, null);
  if (inventory.cursor !== catalog) throw new Error('Inconsistent shadow catalog');
  const targets = (adapter: string) =>
    new Set(inventory.items.filter(row => row.value?.adapter === adapter).map(row => row.id));
  return {
    state: 'approved' as const,
    revisions,
    snapshot: {
      devices: inventory.items,
      climate: definitions(snaps.climate, 'climate', climate, targets('climate')),
      lighting: definitions(snaps.lighting, 'lighting', lighting, targets('lighting')),
    },
  };
}
