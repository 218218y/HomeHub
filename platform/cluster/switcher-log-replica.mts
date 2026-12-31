import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, replicaScope } from './settings-replica.mts';

// The log of the switches. The application offers the lines that the home does not know yet, a batch at a time, and
// one question to the cloud adds them and answers every line that came after the last one here. A line never changes,
// so there is nothing to agree on and no receipt: a line that came back has arrived.

type Api = Pick<ControlPlane, 'origin' | 'home' | 'syncSwitcherLog'>;
type Line = { id: string; at: number } & Record<string, unknown>;

/** As many as the cloud keeps. */
const kept = 1000;
const word = /^[a-z_]{2,32}$/;
const isWord = (value: unknown) => typeof value === 'string' && word.test(value);

/** One thing that a switch did, and the computer of the home that tells it. */
function line(input: unknown): Line {
  const { id, device, name, action, result, at, cause, seconds, computer, place } = jsonObject(input);
  if (
    !isUuid(id) ||
    !isUuid(computer) ||
    typeof device !== 'string' ||
    !/^[0-9a-f]{24}$/.test(device) ||
    typeof name !== 'string' ||
    !isWord(action) ||
    !isWord(result) ||
    !isRevision(at, 1) ||
    (cause !== null && !isWord(cause)) ||
    (seconds !== null && !isRevision(seconds)) ||
    !['this', 'home', 'other'].includes(place as string)
  )
    throw new Error('Invalid Switcher log line');
  return { id, device, name, action, result, at, cause, seconds, computer, place };
}

function lines(input: unknown) {
  if (!Array.isArray(input)) throw new Error('Invalid Switcher log');
  return input.map(line);
}

export async function syncSwitcherLog(directory: string, api: Api, rank: number) {
  const file = join(directory, 'switcher-log-cloud.json');
  const scope = replicaScope(api);
  const saved = jsonObject(await optional(file, {}));
  const known = saved.scope === scope ? lines(saved.rows) : [];
  const cursor = saved.scope === scope && isRevision(saved.cursor) ? saved.cursor : 0;
  const offer = jsonObject(await optional(join(directory, 'switcher-log-outbox.json'), {}));
  const here = new Set(known.map(({ id }) => id));
  const events =
    offer.scope === scope && Array.isArray(offer.events)
      ? offer.events.filter(event => !here.has(jsonObject(event).id as string))
      : [];
  const answer = jsonObject(await api.syncSwitcherLog(cursor, events));
  if (!isRevision(answer.cursor, cursor)) throw new Error('Invalid Switcher log cursor');
  const rows = [...known, ...lines(answer.rows).filter(({ id }) => !here.has(id))]
    .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1))
    .slice(0, kept);
  const next = { format: 1, scope, rank, cursor: answer.cursor, rows };
  if (!isDeepStrictEqual(saved, next)) await write(file, next);
}
