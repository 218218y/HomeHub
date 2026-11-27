import { dataDirectory as directory } from './runtime-paths.mjs';
import { readSettings, serialSettings, writeSettings } from './settings-file.mjs';

const text = value => typeof value === 'string' && value.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(value);
const validId = id => /^(?:device-)?[0-9a-f]{24}$/.test(id);
const validLabels = value => text(value?.alias) && text(value?.room);
const writes = serialSettings();

export async function cameraPresentation(location = directory) {
  try {
    const entries = Object.entries(await readSettings(new URL('camera-presentation.json', location)));
    const labels = new Map(entries.filter(([id, value]) => validId(id) && validLabels(value))
      .map(([id, { alias, room }]) => [id, { alias, room }]));
    return { labels, issue: labels.size !== entries.length ? 'presentationInvalid' : null };
  } catch (error) {
    return { labels: new Map(), issue: error instanceof SyntaxError ? 'presentationInvalid' : 'presentationUnreadable' };
  }
}

export async function presentationInput(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2048) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!text(value?.alias) || !text(value?.room) || Object.keys(value).length !== 2) return null;
    return { alias: value.alias.trim(), room: value.room.trim() };
  } catch {
    return null;
  }
}

export function saveCameraPresentation(id, value, location = directory) {
  return writes(async () => {
    const file = new URL('camera-presentation.json', location);
    const entries = await readSettings(file);
    const previous = entries[id];
    if (!validId(id) || !validLabels(value) || (Object.hasOwn(entries, id) && !validLabels(previous))) {
      throw new SyntaxError('Invalid camera presentation settings');
    }
    const next = { ...previous, alias: value.alias, room: value.room };
    if (next.alias || next.room || Object.keys(next).length > 2) entries[id] = next;
    else delete entries[id];
    await writeSettings(file, entries);
  });
}
