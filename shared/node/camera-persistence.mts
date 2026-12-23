import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function readJsonRecord(file: string | URL): Promise<JsonRecord> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  const document: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isRecord(document)) throw new SyntaxError('Invalid camera settings object');
  return document;
}

export function privateAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const cameraKey = /^[a-f0-9]{64}$/;

export interface CameraSource {
  did: string;
  model: string;
  host: string;
  singleSource: boolean;
}

export function addressKey(source: Pick<CameraSource, 'did' | 'model' | 'host'>): string {
  return createHash('sha256')
    .update(JSON.stringify([source.did, source.model, source.host]))
    .digest('hex');
}

export function addressOverrides(records: JsonRecord): Map<string, string> {
  const values = new Map<string, string>();
  for (const [key, host] of Object.entries(records)) {
    if (!cameraKey.test(key) || !privateAddress(host)) throw new SyntaxError('Invalid camera address settings');
    values.set(key, host);
  }
  return values;
}

interface RecoveryEntry {
  desired: string;
  previous: string;
  channels: string[];
}

function validRecovery(entry: unknown): entry is RecoveryEntry {
  return (
    isRecord(entry) &&
    privateAddress(entry.desired) &&
    typeof entry.previous === 'string' &&
    /^[\w.:[\]%-]{1,253}$/u.test(entry.previous) &&
    Array.isArray(entry.channels) &&
    entry.channels.length > 0 &&
    entry.channels.length <= 128 &&
    new Set(entry.channels).size === entry.channels.length &&
    entry.channels.every(
      name => typeof name === 'string' && name.length > 0 && name.length <= 256 && !/[\x00-\x1f]/u.test(name),
    )
  );
}

export function addressJournal(records: JsonRecord): Record<string, RecoveryEntry> {
  for (const [key, entry] of Object.entries(records)) {
    if (!cameraKey.test(key) || !validRecovery(entry)) throw new SyntaxError('Invalid camera address recovery journal');
  }
  return records as Record<string, RecoveryEntry>;
}

export async function validateCameraSnapshot(
  directory: string,
  configured: ReadonlyMap<string, CameraSource>,
): Promise<void> {
  const [overrides, pending] = await Promise.all([
    readJsonRecord(join(directory, 'camera-addresses.json')).then(addressOverrides),
    readJsonRecord(join(directory, 'camera-address-recovery.json')).then(addressJournal),
    readJsonRecord(join(directory, 'camera-presentation.json')),
  ]);
  for (const [key, entry] of Object.entries(pending)) {
    const selected = overrides.get(key);
    if (selected !== undefined && selected !== entry.previous && selected !== entry.desired) {
      throw new SyntaxError('Camera address snapshot disagrees with its recovery journal');
    }
    const source = configured.get(entry.channels[0]!);
    // Keep orphaned records intact. They may become recoverable when the original channels return.
    if (
      !source ||
      !entry.channels.every(name => {
        const item = configured.get(name);
        return item && addressKey(item) === key;
      })
    )
      continue;
    const effective = selected ?? source.host;
    if (
      (effective !== entry.previous && effective !== entry.desired) ||
      entry.channels.some(name => !configured.get(name)?.singleSource)
    ) {
      throw new SyntaxError('Camera channel configuration cannot reconcile its recovery journal');
    }
  }
}
