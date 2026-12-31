import { createHash } from 'node:crypto';
import { dataDirectory } from './runtime-paths.mts';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';
import { newEdit, readProjection, waiting, type LocalEdit } from './shared-setting.mts';
import { DeviceError } from './device-protocol.mts';
export type Rule = { time: string; days: number; setting: string; on: boolean };
type Entry = LocalEdit & { rules: Rule[] };
export const cameraRuleKey = (did: string) =>
  createHash('sha256')
    .update(JSON.stringify(['camera-rule', did]))
    .digest('hex')
    .slice(0, 24);
const serial = serialSettings();
export async function cameraRules(
  did: string,
  change?: { version: string; rules: Rule[] },
  writable: string[] = [],
  directory = dataDirectory,
  hashed = false,
) {
  return serial(async () => {
    const id = hashed ? did : cameraRuleKey(did);
    if (!/^[a-f0-9]{24}$/.test(id) || (hashed && change)) throw new DeviceError('invalidRequest', 400);
    const file = new URL('camera-rules.json', directory);
    const entries = (await readSettings(file)) as Record<string, Entry>;
    const cloud = await readProjection<{ rules: Rule[] }>(new URL('camera-rules-cloud.json', directory));
    if (!cloud.scope) return null;
    const entry = entries[id],
      remote = cloud.items?.[id],
      receipt = cloud.processed?.[id];
    const pending = waiting(id, entry, cloud);
    const conflict = !!receipt?.conflict && receipt.editId === entry?.editId;
    const version = createHash('sha256')
      .update(JSON.stringify([id, cloud.scope, remote?.revision, pending ? entry?.editId : null]))
      .digest('hex');
    const rules = (pending ? entry : remote)?.rules ?? [];
    if (!change) return { id, version, rules, pending, conflict };
    if (change.version !== version) throw new DeviceError('cameraSettingsUnverified', 409);
    const next = change.rules;
    if (
      !Array.isArray(next) ||
      next.length > 12 ||
      next.some(
        r =>
          !r ||
          typeof r.time !== 'string' ||
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time) ||
          !Number.isInteger(r.days) ||
          r.days < 1 ||
          r.days > 127 ||
          typeof r.on !== 'boolean' ||
          !['humanTracking', 'motionTracking'].includes(r.setting) ||
          Object.keys(r).length !== 4 ||
          (!writable.includes(r.setting) && !rules.some(old => JSON.stringify(old) === JSON.stringify(r))),
      ) ||
      new Set(next.map(r => r.time)).size !== next.length
    )
      throw new DeviceError('invalidRequest', 400);
    const edit = { ...newEdit(id, entry, cloud), rules: next };
    await writeSettings(file, { ...entries, [id]: edit });
    return {
      id,
      rules: next,
      pending: true,
      conflict: false,
      version: createHash('sha256')
        .update(JSON.stringify([id, cloud.scope, remote?.revision, edit.editId]))
        .digest('hex'),
    };
  });
}
