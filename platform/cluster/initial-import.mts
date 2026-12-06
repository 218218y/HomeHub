import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { deviceMetadata, isCursor } from './catalog.mts';
import type { Adapter } from './catalog.mts';
import { isUuid, projectOrigin } from './control-plane.mts';
import { definitionChange, document } from './definition-contract.mts';
import { checkProfileReferences } from './definition-replica.mts';

const fileLimit = 768 * 1024;

export function initialImport(input: unknown, destination: { origin: string; home: string }) {
  const { format, origin, home, importId, devices: rawDevices, climate, lighting } =
    document(input, ['format', 'origin', 'home', 'importId', 'devices', 'climate', 'lighting']);
  const project = projectOrigin(origin);
  if (format !== 1 || project !== destination.origin || !isUuid(home) || home !== destination.home ||
      !isUuid(importId) || !Array.isArray(rawDevices) || rawDevices.length < 1 || rawDevices.length > 200) {
    throw new Error('Invalid initial import or mismatched destination');
  }
  const devices = rawDevices.map(item => {
    const { id, value } = document(item, ['id', 'value']);
    if (!isUuid(id)) throw new Error('Invalid initial device identity');
    return { id, value: deviceMetadata(value) };
  });
  const targets = new Map(devices.map(({ id, value }) => [id, value.adapter]));
  if (targets.size !== devices.length || new Set(devices.map(({ value }) => value.adapter + ':' + value.vendorRef)).size !== devices.length) {
    throw new Error('Duplicate initial device identity');
  }

  function definitions(adapter: Adapter, items: unknown) {
    if (!Array.isArray(items) || items.length > 1875) throw new Error('Invalid initial definition count');
    const rows = items.map(item => definitionChange(adapter, item));
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('Duplicate initial definition identity');
    for (const row of rows) {
      if (!row.value) throw new Error('Initial definitions cannot delete records');
      const references = row.kind === 'schedule' ? row.value.devices : row.kind === 'group' ? Object.keys(row.value.actions) : [];
      if (references.some(id => targets.get(id) !== adapter)) throw new Error('Initial definition has no matching catalog device');
    }
    checkProfileReferences(rows);
    return rows;
  }
  return { format, origin: project, home, importId, devices, climate: definitions('climate', climate), lighting: definitions('lighting', lighting) };
}

export async function reviewedInitialImport(path: string, digest: string, destination: { origin: string; home: string }) {
  if (!(await lstat(path)).isFile()) throw new Error('Select a regular initial import file');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of createReadStream(path, { end: fileLimit })) {
    bytes += chunk.length;
    if (bytes > fileLimit) throw new Error('Initial import file exceeds its size limit');
    chunks.push(chunk);
  }
  const file = Buffer.concat(chunks);
  if (createHash('sha256').update(file).digest('hex') !== digest.toLowerCase()) throw new Error('Initial import file changed after review');
  return initialImport(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file)), destination);
}

export function initialImportReceipt(input: unknown) {
  const { catalog, climate, lighting } = document(input, ['catalog', 'climate', 'lighting']);
  if (!isCursor(catalog) || catalog === 0 || !isCursor(climate) || !isCursor(lighting)) throw new Error('Invalid initial import receipt');
  return { catalog, climate, lighting };
}
