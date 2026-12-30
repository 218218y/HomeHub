import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, previousReceipts, replicaScope, sendEdits } from './settings-replica.mts';

type Api = Pick<ControlPlane, 'home' | 'origin' | 'climateTimers' | 'changeClimateTimer'>;

const rowKey = /^(shortcuts|(timer|auto-off):[0-9a-f]{12})$/;
const limit = 401;

const isMinutes = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1440;

/** The timer of a unit, the time it always gets, or the lengths that the page offers. Null is none. */
function timer(input: unknown, key: string) {
  if (input === null) return null;
  const value = jsonObject(input);
  if (key.startsWith('timer:')) {
    const { offAt, canceled } = value;
    if (typeof canceled !== 'boolean' || !(offAt === null || isRevision(offAt, 1_000_000_000)))
      throw new Error('Invalid climate timer');
    return { offAt, canceled };
  }
  const { minutes } = value;
  if (key === 'shortcuts' ? !Array.isArray(minutes) || !minutes.every(isMinutes) : !isMinutes(minutes))
    throw new Error('Invalid climate timer length');
  return { minutes };
}

function row(input: unknown, key: string) {
  const { revision, value } = jsonObject(input);
  if (!isRevision(revision, 1)) throw new Error('Invalid climate timer revision');
  return { revision, value: timer(value, key) };
}

/** rank tells the application how many computers of the home act on a timer before this one. */
export async function syncClimateTimers(directory: string, api: Api, rank: number) {
  const file = join(directory, 'climate-timers-cloud.json');
  const scope = replicaScope(api);
  const previous = jsonObject(await optional(file, {}));
  const entries = Object.entries(jsonObject(await api.climateTimers()));
  const edits = Object.entries(jsonObject(await optional(join(directory, 'climate-timers-edits.json'), {})));
  if (entries.length > limit || [...entries, ...edits].some(([key]) => !rowKey.test(key)))
    throw new Error('Invalid climate timer rows');
  const items = Object.fromEntries(entries.map(([key, input]) => [key, row(input, key)]));
  const { processed, complete } = await sendEdits(
    { name: 'climate timer', value: timer, row, change: (...change) => api.changeClimateTimer(...change) },
    edits.map(([key, edit]) => [key, jsonObject(edit)]),
    { items, receipts: previousReceipts(previous, scope), accepts: editScope => editScope === scope },
  );
  await write(file, { scope, items, processed, rank, readAt: Date.now() });
  return complete;
}
