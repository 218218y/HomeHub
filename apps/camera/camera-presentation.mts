import { dataDirectory as directory } from './runtime-paths.mts';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

interface Labels {
  alias: string;
  room: string;
}
// One saved camera, with the edit that still waits for the cloud.
interface Entry extends Labels {
  editId?: string;
  editScope?: string | null;
}
interface Projection {
  scope?: string;
  items?: Record<string, Labels & { revision?: number }>;
  processed?: Record<string, { editId?: string; conflict?: boolean }>;
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(value);
const validId = (id: string) => /^(?:device-)?[0-9a-f]{24}$/.test(id);
const validLabels = <T extends Partial<Labels>>(value: T | undefined): value is T & Labels =>
  text(value?.alias) && text(value?.room);
const writes = serialSettings();
const empty = { alias: '', room: '' };

async function projection(location: URL): Promise<Projection> {
  const value = await readSettings(new URL('camera-presentation-cloud.json', location));
  return value.format === 1 && typeof value.scope === 'string' && value.items && value.processed ? value : {};
}

function displayed(id: string, local: Entry | undefined, cloud: Projection) {
  const remote = cloud.items?.[id];
  const hasPendingEdit =
    local?.editId &&
    (local.editScope === null || local.editScope === cloud.scope) &&
    cloud.processed?.[id]?.editId !== local.editId;
  return !hasPendingEdit && validLabels(remote) ? remote : local;
}

// Every entry is checked by validLabels before it is used.
const readEntries = (file: URL) => readSettings(file) as Promise<Record<string, Entry>>;

export async function cameraPresentation(location = directory) {
  try {
    const entries = await readEntries(new URL('camera-presentation.json', location));
    let cloudFailed = false;
    const cloud = await projection(location).catch((): Projection => {
      cloudFailed = true;
      return {};
    });
    const labels = new Map<string, Labels>();
    let issue = cloudFailed ? 'presentationUnreadable' : null;
    for (const id of new Set([...Object.keys(entries), ...Object.keys(cloud.items ?? {})])) {
      const local = entries[id];
      const value = displayed(id, local, cloud);
      if (!validId(id) || !validLabels(value) || (local !== undefined && !validLabels(local))) {
        issue = 'presentationInvalid';
        continue;
      }
      labels.set(id, { alias: value.alias, room: value.room });
      const receipt = cloud.processed?.[id];
      if (!issue && receipt?.conflict && receipt.editId === local?.editId) issue = 'presentationConflict';
    }
    return { labels, issue };
  } catch (error) {
    return {
      labels: new Map<string, Labels>(),
      issue: error instanceof SyntaxError ? 'presentationInvalid' : 'presentationUnreadable',
    };
  }
}

export async function presentationInput(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2048) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (
      !validLabels(value) ||
      Object.keys(value).some(key => !['alias', 'room', 'expected'].includes(key)) ||
      (value.expected !== undefined && (!validLabels(value.expected) || Object.keys(value.expected).length !== 2))
    )
      return null;
    return { alias: value.alias.trim(), room: value.room.trim(), expected: value.expected };
  } catch {
    return null;
  }
}

export function saveCameraPresentation(
  id: string,
  value: Labels & { expected?: Labels | undefined },
  location = directory,
) {
  return writes(async () => {
    const file = new URL('camera-presentation.json', location);
    const entries = await readEntries(file);
    const previous = entries[id];
    if (!validId(id) || !validLabels(value) || (Object.hasOwn(entries, id) && !validLabels(previous))) {
      throw new SyntaxError('Invalid camera presentation settings');
    }
    const cloud = await projection(location);
    const current = displayed(id, previous, cloud) ?? empty;
    if (value.expected && (current.alias !== value.expected.alias || current.room !== value.expected.room)) {
      throw Object.assign(new Error('Camera presentation changed'), { code: 'presentationConflict' });
    }
    if (current.alias === value.alias && current.room === value.room) return;
    const pending =
      previous?.editId &&
      (previous.editScope === null || previous.editScope === cloud.scope) &&
      previous.editId !== cloud.processed?.[id]?.editId;
    const saved: Entry & { baseRevision: number; priorEdit: string | null } = {
      ...previous,
      alias: value.alias,
      room: value.room,
      editId: randomUUID(),
      editScope: cloud.scope ?? null,
      baseRevision: cloud.items?.[id]?.revision ?? 0,
      priorEdit: pending ? previous.editId! : null,
    };
    entries[id] = saved;
    await writeSettings(file, entries);
  });
}
