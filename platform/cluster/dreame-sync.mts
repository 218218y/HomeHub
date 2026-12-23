import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isUuid, jsonObject, projectOrigin } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { reviewedJson } from './reviewed-json.mts';
import { homeSettings } from '../home-settings.mts';

const documentLimit = 8192;
const validInteger = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const hexDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

export type DreameScope = { origin: string; home: string; device: string; floor: string };
export type DreameCollection = 'exclusions' | 'passes';
type Envelope = { v: 1; keyId: string; nonce: string; tag: string; ciphertext: string };
export type DreameRow = { id: string; revision: number; value: Envelope };
export type DreameMutation = { id: string; mutationId: string; expectedRevision: number; value: Envelope | null };

export function dreameOrigin(origin: unknown): string {
  return projectOrigin(origin === 'production' ? homeSettings.cloudProject : origin);
}

export function dreameScope(origin: unknown, home: unknown, device: unknown, floor: unknown): DreameScope {
  if (
    !isUuid(home) ||
    !isUuid(device) ||
    typeof floor !== 'string' ||
    !/^(0|-?[1-9]\d{0,18})$/.test(floor) ||
    BigInt.asIntN(64, BigInt(floor)) !== BigInt(floor)
  )
    throw new Error('Invalid Dreame shortcut scope');
  return { origin: dreameOrigin(origin), home, device, floor };
}

// A stable namespace in the existing encrypted store keeps format-1 presets
// invisible to legacy replicas and gives this collection its own quota and grant.
export function dreamePassScope(scope: DreameScope): DreameScope {
  const bytes = createHash('sha256')
    .update('HomeHub Dreame regular presets v1\0')
    .update(scope.device)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 15) | 128;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const h = bytes.toString('hex');
  return {
    ...scope,
    device: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
  };
}

function encoded(value: unknown, min: number, max = min): value is string {
  if (typeof value !== 'string' || value.length > Math.ceil((max * 4) / 3) || !/^[A-Za-z0-9_-]+$/.test(value))
    return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length >= min && bytes.length <= max && bytes.toString('base64url') === value;
}

export function dreameKey(value: unknown): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) {
    throw new Error('Enter a 32-byte base64url Dreame sync key');
  }
  return Buffer.from(value, 'base64url');
}

export function dreameEnvelope(input: unknown): Envelope {
  const { v, keyId, nonce, tag, ciphertext } = document(input, ['v', 'keyId', 'nonce', 'tag', 'ciphertext']);
  if (
    v !== 1 ||
    !encoded(keyId, 32) ||
    !encoded(nonce, 12) ||
    !encoded(tag, 16) ||
    !encoded(ciphertext, 1, documentLimit)
  ) {
    throw new Error('Invalid encrypted Dreame shortcut');
  }
  return { v, keyId, nonce, tag, ciphertext };
}

const optionalLevel = (value: unknown, options: string[]) =>
  value === null || (typeof value === 'string' && options.includes(value));

export function dreameShortcut(input: unknown, id: string) {
  const saved = document(input, [
    'format',
    'id',
    'name',
    'mode',
    'sweepPasses',
    'settings',
    'baseSignature',
    'strategy',
    'calibration',
  ]);
  const { name, mode, sweepPasses, baseSignature, strategy } = saved;
  const settingsFields = ['suction', 'route', 'water', 'wetness'];
  if (Object.hasOwn(jsonObject(saved.settings), 'sweepRoute')) settingsFields.push('sweepRoute');
  const settings = document(saved.settings, settingsFields);
  const { revision, roomIds, tableExclusion, marginMm, mopPasses } = document(saved.calibration, [
    'revision',
    'roomIds',
    'tableExclusion',
    'marginMm',
    'mopPasses',
  ]);
  if (
    saved.format !== 2 ||
    saved.id !== id ||
    typeof name !== 'string' ||
    name !== name.trim() ||
    !name ||
    [...name].length > 40 ||
    /\p{Cc}/u.test(name) ||
    (mode !== 'sweep' && mode !== 'mop') ||
    (sweepPasses !== null && (mode !== 'mop' || !validInteger(sweepPasses, 1, 2))) ||
    !isUuid(baseSignature) ||
    (strategy !== null && strategy !== 'rooms' && strategy !== 'zones') ||
    !optionalLevel(settings.suction, ['quiet', 'standard', 'strong', 'turbo', 'max']) ||
    !optionalLevel(settings.route, ['quick', 'standard', 'intensive', 'slow']) ||
    (Object.hasOwn(settings, 'sweepRoute') &&
      (typeof settings.sweepRoute !== 'string' ||
        !['standard', 'quick'].includes(settings.sweepRoute) ||
        (mode !== 'sweep' && sweepPasses === null))) ||
    !optionalLevel(settings.water, ['low', 'medium', 'high']) ||
    (settings.wetness !== null && (settings.water !== null || !validInteger(settings.wetness, 1, 32))) ||
    typeof revision !== 'string' ||
    !revision ||
    Buffer.byteLength(revision) > 80 ||
    !Array.isArray(roomIds) ||
    roomIds.length < 1 ||
    roomIds.length > 63 ||
    new Set(roomIds).size !== roomIds.length ||
    !roomIds.every(room => validInteger(room, 1, 63)) ||
    !Array.isArray(tableExclusion) ||
    tableExclusion.length !== 4 ||
    !tableExclusion.every(Number.isFinite) ||
    tableExclusion[0] >= tableExclusion[2] ||
    tableExclusion[1] >= tableExclusion[3] ||
    !validInteger(marginMm, 0, 65535) ||
    !validInteger(mopPasses, 1, 2)
  ) {
    throw new Error('Invalid Dreame shortcut. Re-save legacy shortcuts using the current map before publishing.');
  }
  return saved;
}

export function dreamePassPreset(input: unknown, id: string, extended = false) {
  const fields = ['format', 'id', 'name', 'mode', 'sweepPasses', 'mopPasses', 'mapRevision', 'target'];
  if (extended && Object.hasOwn(jsonObject(input), 'area')) fields.push('area');
  const plan = document(input, fields);
  const { name, mode, sweepPasses, mopPasses, mapRevision } = plan;
  const target = jsonObject(plan.target);
  const knownMode = mode === 'both' || mode === 'sweepThenMop' || (extended && (mode === 'sweep' || mode === 'mop'));
  if (
    plan.format !== (extended ? 3 : 1) ||
    plan.id !== id ||
    id === '00000000-0000-0000-0000-000000000000' ||
    typeof name !== 'string' ||
    !name ||
    name !== name.trim() ||
    [...name].length > 40 ||
    /\p{Cc}/u.test(name) ||
    !knownMode ||
    !validInteger(sweepPasses, 1, 3) ||
    !validInteger(mopPasses, 1, 3) ||
    typeof mapRevision !== 'string' ||
    !mapRevision ||
    Buffer.byteLength(mapRevision) > 80
  ) {
    throw new Error('Invalid Dreame pass preset');
  }
  if (target.scope === 'all') document(target, ['scope']);
  else if (target.scope === 'rooms') {
    document(target, ['scope', 'rooms']);
    const { rooms } = target;
    if (
      !Array.isArray(rooms) ||
      !rooms.length ||
      rooms.length > 63 ||
      new Set(rooms).size !== rooms.length ||
      !rooms.every(room => validInteger(room, 1, 63))
    )
      throw new Error('Invalid Dreame preset rooms');
  } else if (target.scope === 'zone') {
    document(target, ['scope', 'zones']);
    const { zones } = target;
    if (
      !Array.isArray(zones) ||
      !zones.length ||
      zones.length > 4 ||
      zones.some(
        zone =>
          !Array.isArray(zone) ||
          zone.length !== 4 ||
          !zone.every(
            coordinate =>
              typeof coordinate === 'number' && Number.isFinite(coordinate) && Math.abs(coordinate) < 100000,
          ) ||
          zone[0] >= zone[2] ||
          zone[1] >= zone[3],
      ) ||
      new Set(zones.map(zone => JSON.stringify(zone))).size !== zones.length
    )
      throw new Error('Invalid Dreame preset zones');
  } else throw new Error('Invalid Dreame preset selection');
  if (fields.includes('area')) {
    const area = jsonObject(plan.area);
    if (!isUuid(area.id)) throw new Error('Invalid saved Dreame area');
    dreameShortcut(area, area.id);
  }
  return plan;
}

function scopeData(scope: DreameScope, id?: string): Buffer {
  return Buffer.from(
    JSON.stringify(['HomeHub Dreame Shortcut v1', scope.origin, scope.home, scope.device, scope.floor, id ?? null]),
  );
}

function keyIdentifier(scope: DreameScope, key: Buffer): string {
  return createHmac('sha256', key).update(scopeData(scope)).digest('base64url');
}

export function sealDreame(
  scope: DreameScope,
  id: string,
  value: unknown,
  key: Buffer,
  collection: DreameCollection = 'exclusions',
): Envelope {
  const saved = collection === 'passes' ? dreamePassPreset(value, id) : dreameShortcut(value, id);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(scopeData(scope, id));
  const input = Buffer.from(JSON.stringify(saved));
  try {
    if (input.length > documentLimit) throw new Error('Dreame shortcut exceeds its size limit');
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]).toString('base64url');
    return {
      v: 1,
      keyId: keyIdentifier(scope, key),
      nonce: nonce.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      ciphertext,
    };
  } finally {
    input.fill(0);
  }
}

export function openDreame(
  scope: DreameScope,
  id: string,
  encrypted: Envelope,
  key: Buffer,
  collection: DreameCollection = 'exclusions',
) {
  if (encrypted.keyId !== keyIdentifier(scope, key)) throw new Error('Dreame sync key does not match this floor');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.nonce, 'base64url'), {
    authTagLength: 16,
  });
  decipher.setAAD(scopeData(scope, id));
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64url'));
  const first = decipher.update(Buffer.from(encrypted.ciphertext, 'base64url'));
  try {
    const last = decipher.final();
    const plaintext = Buffer.concat([first, last]);
    try {
      const plan: unknown = JSON.parse(plaintext.toString('utf8'));
      return collection === 'passes' ? dreamePassPreset(plan, id) : dreameShortcut(plan, id);
    } finally {
      last.fill(0);
      plaintext.fill(0);
    }
  } catch {
    throw new Error('Dreame shortcut failed authentication or validation');
  } finally {
    first.fill(0);
  }
}

export async function stageDreame(args: string[], input: unknown) {
  const [origin, home, device, floor, id, expected, source, sourceHash, destination] = args;
  const expectedRevision = Number(expected);
  if (
    args.length !== 9 ||
    !isUuid(id) ||
    !expected ||
    !/^(0|[1-9]\d{0,15})$/.test(expected) ||
    !validInteger(expectedRevision, 0) ||
    !source ||
    !destination ||
    !(source === 'delete' ? sourceHash === '-' && expectedRevision > 0 : hexDigest(sourceHash))
  ) {
    throw new Error(
      'Use cluster-dreame-stage PROJECT HOME_UUID DEVICE_UUID FLOOR SHORTCUT_UUID REVISION SOURCE SHA256 STAGED_FILE',
    );
  }
  const scope = dreameScope(origin, home, device, floor);
  const key = dreameKey(input);
  try {
    let value = null;
    if (source !== 'delete' && sourceHash) {
      const reviewed = await reviewedJson(source, sourceHash, 'Dreame shortcut', 65536);
      const saved = Array.isArray(reviewed) ? reviewed.filter(item => jsonObject(item).id === id) : [reviewed];
      if (saved.length !== 1) throw new Error('Select exactly one saved Dreame shortcut with the requested ID');
      value = sealDreame(scope, id, saved[0], key);
    }
    const mutation = { id, mutationId: randomUUID(), expectedRevision, value };
    const file = JSON.stringify({ format: 1, ...scope, mutation });
    await writeFile(destination, file, { flag: 'wx', mode: 0o600 });
    return { mutationId: mutation.mutationId, stagedSha256: createHash('sha256').update(file).digest('hex') };
  } finally {
    key.fill(0);
  }
}

export async function reviewedDreame(path: unknown, digest: unknown, key: Buffer) {
  if (typeof path !== 'string' || !path || !hexDigest(digest))
    throw new Error('Select a staged Dreame mutation and its SHA-256');
  const file = document(await reviewedJson(path, digest, 'Dreame mutation', 16384), [
    'format',
    'origin',
    'home',
    'device',
    'floor',
    'mutation',
  ]);
  const scope = dreameScope(file.origin, file.home, file.device, file.floor);
  const { id, mutationId, expectedRevision, value } = document(file.mutation, [
    'id',
    'mutationId',
    'expectedRevision',
    'value',
  ]);
  if (
    file.format !== 1 ||
    file.origin !== scope.origin ||
    !isUuid(id) ||
    !isUuid(mutationId) ||
    !validInteger(expectedRevision, 0) ||
    (value === null && expectedRevision === 0)
  )
    throw new Error('Invalid staged Dreame mutation');
  const encrypted = value === null ? null : dreameEnvelope(value);
  if (encrypted) openDreame(scope, id, encrypted, key);
  return { scope, mutation: { id, mutationId, expectedRevision, value: encrypted } };
}

export function dreameRows(items: unknown, cursor = Number.MAX_SAFE_INTEGER, max = 12): DreameRow[] {
  if (!Array.isArray(items) || items.length > max) throw new Error('Invalid Dreame shortcut records');
  let previous = 0;
  const ids = new Set<string>();
  return items.map(item => {
    const { id, revision, value } = document(item, ['id', 'revision', 'value']);
    if (!isUuid(id) || ids.has(id) || !validInteger(revision, previous + 1, cursor)) {
      throw new Error('Invalid Dreame shortcut revision');
    }
    ids.add(id);
    previous = revision;
    return { id, revision, value: dreameEnvelope(value) };
  });
}

export function dreameCloudSnapshot(input: unknown) {
  const { cursor, head, items } = document(input, ['cursor', 'head', 'items']);
  if (!validInteger(cursor, 0) || head !== cursor) throw new Error('Invalid Dreame shortcut snapshot');
  return { cursor, items: dreameRows(items, cursor) };
}

export function dreameSnapshot(input: unknown, scope: DreameScope, key: Buffer) {
  const { cursor, items } = dreameCloudSnapshot(input);
  return {
    format: 1,
    ...scope,
    cursor,
    shortcuts: items.map(row => ({ ...row, value: openDreame(scope, row.id, row.value, key) })),
  };
}

export function dreameReceipt(input: unknown) {
  const { status, revision } = document(input, ['status', 'revision']);
  if ((status !== 'applied' && status !== 'conflict') || !validInteger(revision, status === 'applied' ? 1 : 0)) {
    throw new Error('Invalid Dreame shortcut receipt');
  }
  return { status, revision };
}
